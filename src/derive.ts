import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { annotate } from './actions-log.js';
import { CHANGE_LOG_PUBLISHED_BYTES, DATA_DIR, EVENT_MAP_HORIZON_DAYS, JSDELIVR_BASE, PUBLIC_DIR, PUBLISHED_BYTES_TARGET, REPO, SCHEMA_VERSION, dataPaths } from './config.js';
import { loadState, pruneEventMapShards, writeIfChanged } from './bitemporal.js';
import { pruneGeneration } from './event-map-store.js';
import {
  dayMagRange,
  ensurePartitionFormat,
  hasPagesPartition,
  isFrozenDay,
  loadInventory,
  manifestPartitions,
  removeStalePagesPartitions,
  saveInventory,
  writeDayPartition,
  writePagesPartition,
  type Inventory,
} from './partitions.js';
import { summaries, summaryFeats } from './summaries.js';
import { eventDayKey } from './bitemporal.js';
import { isoFromMs } from './util.js';
import { enrichStatusV2, updateProviderHealth, type AggregateStatus, type ProviderHealth } from './status-v2.js';
import { appendChanges, mirrorChangeLog } from './changes.js';
import { FRESHNESS_EXPECTED_INTERVAL_SECONDS, FRESHNESS_STALE_AFTER_SECONDS } from './freshness.js';
import { pagesHeaders } from './pages-headers.js';
import { liveWindowDays, nextSilentLog, readSilentLog, silentChangesAgainst, writeLiveIndex, writeSilentLog } from './live-sync.js';
import { baselineDays, baselineRecord, previousWindowLines, readBaselineRecord, readBaselineSnapshot, writeBaselineRecord } from './live-baseline.js';
import { detailWindow, writeDetailHours } from './event-detail.js';
import { fitDays } from './fit-days.js';
import { deriveSharePages } from './share-pages.js';
import { loadRegistry } from './providers.js';
import { writeLiveMonth } from './live-month.js';
import { tmpdir } from 'node:os';
import { deriveStats, loadStatsConfig, statsDays } from './stats.js';
import { dayRows, type DayRows } from './stats-table.js';

function main(): void {
  const nowMs = Date.now();
  const state = loadState(DATA_DIR, { sinceDays: EVENT_MAP_HORIZON_DAYS, nowMs });
  const publicV1 = join(PUBLIC_DIR, 'v1');
  // Every event of the map, and the ones published: the same unless a day is over its size limit (fit-days.ts, status
  // `shed`). Every published file is built from the second list, so a day's partition, day file, detail hours and index
  // entries agree; the change log and the deltas' bounds follow the first.
  const allNodes = [...state.eventMap.values()];
  const fit = fitDays(allNodes);
  const published = fit.nodes;
  if (fit.shedTotal) console.warn(annotate('warning', `derive: left ${fit.shedTotal} event(s) out of days over their size limit: ${JSON.stringify(fit.shed)}`, 'Day size'));
  // From which day the partitions carry `review_status` (partitions.ts PartitionFormat): fixed on the first run after
  // 2026-11-08 at the first unfrozen day, never moved; the commit step's staging (stage-data.ts) commits the new file.
  const fmt = ensurePartitionFormat(DATA_DIR, nowMs);

  // Summaries: live events plus the recently superseded ones flagged non-live (summaryFeats),
  // compact — the full superset stays in the day files/partitions written below.
  const feats = summaryFeats(published, nowMs);
  const liveCount = feats.filter((f) => f.live).length;
  const summ = summaries(feats, nowMs, publicV1, state.head.ingest_time);

  // PRB-2: window events whose line changed without a new seq since the previous run (live-sync.ts). The previous
  // run's lines come from the snapshot step (live-baseline.ts): the event map this job checked out, or, for a day the
  // previous derive did not publish from it, that derive's Pages copy; each day only when its sha256 is the one that
  // derive recorded. Storage option 4 phase 2: the committed partitions are no longer a source (the unfrozen days are
  // not on `data`); a day without a verified baseline has none for this run.
  const prevManifest = join(DATA_DIR, 'manifest.json');
  const prev = existsSync(prevManifest) ? (JSON.parse(readFileSync(prevManifest, 'utf8')) as { head_seq?: number; generated?: number }) : null;
  const prevHead = prev?.head_seq ?? null;
  const window = liveWindowDays(nowMs);
  let silentNow: string[] = [];
  if (prevHead != null) {
    const snapshot = readBaselineSnapshot(process.env.LIVE_BASELINE_DIR);
    const previous = previousWindowLines({
      days: window,
      record: readBaselineRecord(DATA_DIR),
      prev: { generated: prev?.generated ?? -1, head_seq: prevHead },
      snapshot,
    });
    silentNow = silentChangesAgainst(previous.lines, published, window, prevHead, previous.covered);
    const fromPages = previous.fromSnapshot.filter((d) => snapshot?.fromPages.has(d));
    console.log(
      `derive: silent-change baseline ${previous.fromSnapshot.length} of ${window.length} window day(s) verified` +
        (fromPages.length ? ` (${fromPages.length} from the previous derive's Pages copies: ${fromPages.join(', ')})` : '') +
        (previous.missing.length ? `, ${previous.missing.length} without a baseline` : '') +
        (previous.recordUnused ? ` (${previous.recordUnused})` : '') +
        `; silent=${silentNow.length}`,
    );
    if (previous.missing.length) {
      console.warn(
        annotate(
          'warning',
          `silent-change baseline: no verified previous partition for ${previous.missing.join(', ')}` +
            (previous.recordUnused ? ` (${previous.recordUnused})` : '') +
            ': a feature of those days changed without a new seq since the previous run is not in this run\'s deltas (the day files and their sha256 still carry it)',
        ),
      );
    }
  }
  const silentPrior = readSilentLog(DATA_DIR);

  // Partitions: every state, one file per event-day, only for the days we loaded.
  const byDay = fit.byDay;
  const inv: Inventory = loadInventory(DATA_DIR);
  let rewritten = 0;
  // Storage option 4 (round 25): an unfrozen day's partition also goes to Pages, byte for byte, at
  // /events/YYYY/MM/DD.ndjson (the v2 `pages` origin's path); the manifest's `url` names that copy. From phase 2 it is
  // the day's only published copy until it freezes (stage-data.ts keeps the unfrozen days out of the commit), and a day
  // keeps it for a day after freezing (partitions.ts PAGES_PARTITION_GRACE_DAYS).
  if (resolve(PUBLIC_DIR) === resolve(DATA_DIR)) throw new Error('derive: PUBLIC_DIR must not be the data checkout');
  const pagesNdjsonDays = new Set<string>();
  let pagesNdjsonBytes = 0;
  const baselineWanted = new Set(baselineDays(nowMs));
  const written = new Map<string, string>();
  // Statistics (APIs.md, Statistics; providers/stats.json `derive_publish`): the rows of the event-map days are
  // taken here from the features the partition writer already made (no feature is kept); writeStats reconciles the
  // window and writes the tables. A failure only drops the stats.
  const statsCfg = loadStatsConfig();
  if (statsCfg.warning) console.warn(annotate('warning', statsCfg.warning));
  const statsOn = statsCfg.mode !== 'off' && statsCfg.config != null;
  const statsDaySet = new Set(statsOn ? statsDays(nowMs) : []);
  const statsTables = new Map<string, DayRows>();
  let statsLoopError: unknown = null;
  let statsLoopMs = 0;
  for (const [day, nodes] of byDay) {
    const out = writeDayPartition(DATA_DIR, day, nodes, { publicV1, nowMs, headIngestTime: state.head.ingest_time, fmt });
    if (out.written) rewritten++;
    if (statsDaySet.has(day) && statsLoopError == null) {
      const t = performance.now();
      try {
        statsTables.set(day, dayRows(day, out.feats));
      } catch (err) {
        statsLoopError = err;
      }
      statsLoopMs += performance.now() - t;
    }
    inv[day] = { ...out.stat, ...dayMagRange(nodes, inv[day], isFrozenDay(day, nowMs), out.written) };
    if (baselineWanted.has(day)) written.set(day, out.ndjson);
    if (hasPagesPartition(day, nowMs)) {
      writePagesPartition(PUBLIC_DIR, day, out.ndjson);
      pagesNdjsonDays.add(day);
      pagesNdjsonBytes += out.stat.bytes;
    }
  }
  // A copy left in public/ from an earlier local run of a day past its grace since: never deployed (CI starts empty).
  const stale = removeStalePagesPartitions(PUBLIC_DIR, pagesNdjsonDays);
  if (stale.length) console.log(`derive: removed ${stale.length} stale Pages partition(s) from ${PUBLIC_DIR}: ${stale.join(', ')}`);
  saveInventory(DATA_DIR, inv);
  // What the next run's silent-change check verifies its snapshot against (live-baseline.ts).
  writeBaselineRecord(DATA_DIR, baselineRecord(nowMs, state.head.seq, written));
  // Days whose Pages day file exists in THIS deploy snapshot (drives truthful pages_url).
  const pagesDays = new Set(byDay.keys());

  // PRB-2: the live index (per-day files with fingerprints + seq deltas of the week window), beside the summaries.
  const silentWith = nextSilentLog(silentPrior, silentNow, prevHead ?? 0, nowMs, 0);
  const live = writeLiveIndex(feats, allNodes, { publicV1, nowMs, headSeq: state.head.seq, silent: silentWith });
  if (live.omitted.length) console.warn(annotate('warning', `live index: no ${live.omitted.join(', ')} delta this run, over ${PUBLISHED_BYTES_TARGET} bytes: clients read the day files`, 'Live deltas'));
  // Keep only what a delta can still need (head_before at or above the 24-hour delta's from_seq, also in a run that
  // leaves that delta out).
  writeSilentLog(DATA_DIR, nextSilentLog(silentWith, [], prevHead ?? 0, nowMs, live.oldestFromSeq));
  // PRB-2 (round 27): the month under the live week (all_month's M >= 2.5 days through today - 6) as per-day files with
  // fingerprints, so the app's month carpet re-reads only the days that changed (live-month.ts).
  const month = writeLiveMonth(feats, { publicV1, nowMs, headSeq: state.head.seq });
  // EVT-5: per-hour full-fat files for the event detail, over the same days as the Pages day files.
  const detail = writeDetailHours(published, pagesDays, { publicV1, nowMs, dataDir: DATA_DIR });
  // Share links (2026-11, APIs.md Share pages): a static page per significant live event of the detail window, under
  // its id and the ids it absorbed, plus the generic share/event/404.html. A failure drops them, never the feed.
  const share = deriveSharePages(published, {
    publicDir: PUBLIC_DIR,
    window: detailWindow(pagesDays, nowMs),
    providerNames: () => new Map(loadRegistry().map((p) => [p.id, p.name])),
  });
  // Statistics: "on" publishes under public/v1/stats/ with the manifest pointer, "shadow" builds and checks the same
  // files in the runner's temp directory (never deployed); a drop leaves neither files nor pointer (safeStats).
  const { stats, pointer: statsPointer } = deriveStats({
    mode: statsCfg.mode,
    config: statsCfg.config,
    tables: statsTables,
    loopError: statsLoopError,
    loopMs: statsLoopMs,
    publicDir: PUBLIC_DIR,
    shadowDir: join(process.env.RUNNER_TEMP ?? tmpdir(), 'stats-shadow'),
    dataDir: DATA_DIR,
    nowMs,
    headSeq: state.head.seq,
  });
  statsTables.clear();

  const manifest = JSON.stringify(
    {
      schema_version: SCHEMA_VERSION,
      generated: nowMs,
      generated_iso: isoFromMs(nowMs),
      head_seq: state.head.seq,
      event_count: liveCount,
      freshness: { expected_interval_seconds: 300, stale_after_seconds: 1800 },
      data_repo: REPO,
      jsdelivr_base: `${JSDELIVR_BASE}@data`,
      // Injected post-commit into the Pages manifest (derive-publish, src/pin-manifest.ts), which also pins every frozen
      // partition's `url` to it: `${jsdelivr_base%@data}@<data_commit>/<partition.path>`.
      data_commit: null,
      summaries: summ,
      partitions: manifestPartitions(inv, nowMs, pagesDays, pagesNdjsonDays),
      archives: loadArchives(),
      // Additive (round 15): the live index (APIs.md, Live index) and the per-hour detail files (APIs.md, Event detail).
      live: live.pointer,
      ...(detail ? { event_detail: detail.pointer } : {}),
      // Additive (round 27): the month index (APIs.md, Month index).
      live_month: month.pointer,
      // Additive (2026-11): the statistics index (APIs.md, Statistics), only when it was published and passed its check.
      ...(statsPointer ? { stats: statsPointer } : {}),
    },
    null,
    2,
  );
  writeIfChanged(join(publicV1, 'manifest.json'), manifest);
  writeIfChanged(join(DATA_DIR, 'manifest.json'), manifest);
  // One rule per published path (pages-headers.ts): Pages joins the headers of every matching rule.
  writeIfChanged(join(PUBLIC_DIR, '_headers'), pagesHeaders(nowMs, pagesDays));

  // SD-E3: append the idempotent change-log for this run (fan-out reads this, not state): every changed event, also one
  // a full day leaves out.
  const paths = dataPaths(DATA_DIR);
  const changesDay = isoFromMs(nowMs).slice(0, 10);
  const cursor = existsSync(paths.changesCursor) ? (JSON.parse(readFileSync(paths.changesCursor, 'utf8')) as { seq: number }).seq : 0;
  const changesFile = join(paths.changesDir, `${changesDay}.ndjson`);
  const changed = appendChanges(changesFile, allNodes, cursor);
  if (changed.appended > 0) writeIfChanged(paths.changesCursor, JSON.stringify({ seq: changed.cursor, day: changesDay }) + '\n');
  // Mirror the day's change-log to Pages/R2 on every run that has one, appended to or not (mirrorChangeLog).
  const mirrored = mirrorChangeLog(changesFile, publicV1, changesDay);
  if (mirrored === 'truncated') console.warn(annotate('warning', `v1/changes/${changesDay}.ndjson is published up to its size limit of ${CHANGE_LOG_PUBLISHED_BYTES} bytes; the later lines are only on the data branch`, 'Change log size'));
  console.log(`derive: changes appended=${changed.appended} (seq→${changed.cursor})`);

  // Publish the last aggregate's per-provider health onto Pages so /v1/status.json is a
  // real endpoint (documented in APIs.md, read by the health watchdog). It's written to
  // DATA_DIR by aggregate; without this copy it only lived on the data branch → 404.
  if (existsSync(paths.status)) {
    const raw = JSON.parse(readFileSync(paths.status, 'utf8')) as AggregateStatus;
    const generatedMs = Date.parse(raw.generated) || nowMs;
    // SD-E3: per-provider last-success history lives here (derive-owned), so lag is real.
    const prevHealth: ProviderHealth = existsSync(paths.providerHealth) ? (JSON.parse(readFileSync(paths.providerHealth, 'utf8')) as ProviderHealth) : {};
    const health = updateProviderHealth(prevHealth, raw.providers, generatedMs);
    writeIfChanged(paths.providerHealth, JSON.stringify(health) + '\n');
    // FEED-3: aggregate's per-source activity index (absent until the first aggregate after 2026-10-04).
    let lastNonEmpty: Record<string, number | null> | undefined;
    try {
      if (existsSync(paths.providerActivity)) {
        const idx = JSON.parse(readFileSync(paths.providerActivity, 'utf8')) as Record<string, { lastNonEmptyAt?: number | null }>;
        lastNonEmpty = Object.fromEntries(Object.entries(idx).map(([id, r]) => [id, r.lastNonEmptyAt ?? null]));
      }
    } catch {
      lastNonEmpty = undefined;
    }
    const v2 = enrichStatusV2(raw, {
      generatedMs,
      expectedIntervalSeconds: FRESHNESS_EXPECTED_INTERVAL_SECONDS,
      staleAfterSeconds: FRESHNESS_STALE_AFTER_SECONDS,
      health,
      ...(lastNonEmpty ? { lastNonEmpty } : {}),
      ...(process.env.RUN_ID ? { runId: process.env.RUN_ID } : {}),
    });
    // What this run left out for a size limit (APIs.md, Size of a day).
    const sizes = { shed: fit.shedTotal, shed_days: fit.shed, live_deltas_omitted: live.omitted, changes_truncated: mirrored === 'truncated' };
    writeIfChanged(join(publicV1, 'status.json'), JSON.stringify({ ...v2, ...sizes }, null, 2));
  }

  const pruneBefore = nowMs - EVENT_MAP_HORIZON_DAYS * 86_400_000;
  const pruned = pruneEventMapShards(DATA_DIR, pruneBefore);
  // Storage phase 3: the same days leave the generation, a pure local edit committed with the derive commit (the blobs
  // stay in the store until GC; the store is never asked here).
  const prunedGeneration = pruneGeneration(DATA_DIR, eventDayKey(pruneBefore));

  console.log(
    `derive: live=${liveCount} summaries=${Object.keys(summ).length} partitions=${byDay.size} rewritten=${rewritten}` +
      ` pages_ndjson=${pagesNdjsonDays.size} (${pagesNdjsonBytes} B)` +
      (pruned.length ? ` pruned_days=${pruned.length}` : '') +
      (prunedGeneration.length ? ` generation_pruned=${prunedGeneration.join(',')}` : ''),
  );
  console.log(
    `derive: live index head=${live.index.head_seq} days=${live.index.days.length} (${live.index.days.reduce((s, d) => s + d.bytes, 0)} B)` +
      ` deltas=${live.index.deltas.map((d) => `${d.name}:${d.count}/${d.bytes}B@${d.from_seq}`).join(',')}` +
      ` silent=${silentNow.length} (kept ${silentWith.length})` +
      `; month days=${month.index.days.length} ${month.index.days[0]?.date ?? '-'}..${month.index.days.at(-1)?.date ?? '-'}` +
      ` (${month.index.days.reduce((s, d) => s + d.bytes, 0)} B, ${month.index.count} live)` +
      (detail ? `; detail hours=${detail.files} (${detail.bytes} B, largest ${detail.maxBytes} B, moved ${detail.moved})` : ''),
  );
  if (share) {
    console.log(
      `derive: share pages=${share.pages} (live ${share.live}, retired ${share.retired}, left out by the cap ${share.capped})` +
        ` ${share.bytes} B, largest ${share.maxBytes} B, ${Math.round(share.ms)} ms` +
        (share.removed ? `, removed ${share.removed} stale` : '') +
        (share.rejected.length ? `, ${share.rejected.length} event(s) left out by the page check` : ''),
    );
  }
  console.log(
    `stats: ${statsCfg.mode}` +
      (stats
        ? ` days=${stats.index.days.length} missing=${stats.index.missing_days.length} from_data=${stats.fromData.length}` +
          (stats.emptyToday ? ` empty_today=${stats.emptyToday}` : '') +
          ` years=${stats.index.years.length} area=${stats.index.area.length} through=${stats.index.through ?? 'null'}` +
          ` bytes=${stats.bytes} ms=${Math.round(stats.ms + statsLoopMs)} (rows in the loop ${Math.round(statsLoopMs)}, reconciliation ${Math.round(stats.reconcileMs)}: ${stats.collapsed} collapsed, ${stats.outOfRegion} out of region)` +
          (stats.dropped.length ? ` not_published=${stats.dropped.length}` : '')
        : statsOn ? ' dropped' : ''),
  );
}

/** Archive catalog (regenerated from archives.json, source of truth written by archive.ts). */
function loadArchives(): unknown[] {
  const f = dataPaths(DATA_DIR).archivesIndex;
  if (!existsSync(f)) return [];
  return (JSON.parse(readFileSync(f, 'utf8')) as { list?: unknown[] }).list ?? [];
}

main();
