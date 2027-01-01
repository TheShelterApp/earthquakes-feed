import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { errorLine } from './actions-log.js';
import { admissionFields } from './admit.js';
import { FETCH_LIMIT, QUERY_LOOKBACK_MS, dataPaths, envNumber } from './config.js';
import { backfillCfg } from './backfill-cfg.js';
import { eventDayKey, loadEventMap, saveEventMap } from './bitemporal.js';
import { Resolver } from './dedup.js';
import { configMap, fetchProviderWindow, liveLookbackMs, priorityMap, type WindowOutcome } from './providers.js';
import { byIngestOrder, emptyTally, screen } from './quality.js';
import type { Head, ProviderConfig } from './types.js';

const DAY = 86_400_000;
const ONBOARD_CHUNK_DAYS = envNumber('ONBOARD_CHUNK_DAYS', 7);
/** A pending source with this many failed tries in a row is warned about (about a day of 5-minute runs). */
export const ONBOARD_WARN_FAILURES = 288;

interface Pending {
  recentBackTo: string; // walks back from now-lookback toward liveDay
  windowDays: number;
  /** Failed fetches in a row; absent after a chunk that was merged. */
  failures?: number;
  /** When the source was last asked; absent: never. */
  lastTriedMs?: number;
}
interface OnboardState {
  onboarded: string[];
  pending: Record<string, Pending>;
}

const dayStartMs = (d: string): number => Date.parse(`${d}T00:00:00Z`);

type FetchWindow = (p: ProviderConfig, startMs: number, endMs: number, minmag?: number) => Promise<WindowOutcome>;

export interface OnboardResult {
  bootstrapped?: boolean;
  provider?: string;
  filledFrom?: string;
  changed?: number;
  done?: boolean;
  overflow?: boolean;
  note?: string;
  /** Set from ONBOARD_WARN_FAILURES failed tries in a row on; aggregate prints it as a warning. */
  warning?: string;
  /** What the ingest screen kept out of this chunk (the live path's door) — reported, never
   *  silent. */
  screened?: { bad_coords: number; coordinateless: number };
  /** Rows of this chunk the fetch layer dropped for an unusable origin time (admit.ts) or an adapter left out for
   *  their size (custom.ts); absent when none was. */
  rows_rejected?: number;
  /** Members of `fields` admission removed from this chunk's rows (admit.ts); absent when none was. */
  fields_dropped?: number;
}

/**
 * Fill the recent LIVE window [liveDay, now-QUERY_LOOKBACK] for a newly-added source, so it
 * has NO coverage gap between the live 2-day path and deep backfill. One paced chunk per run, of the
 * pending source asked longest ago (one never asked first, ties by id), so sources take turns:
 * fetch the chunk, load the event_map shards it spans, dedup-merge the new source in
 * (load-merge-save — never clobbers aggregate's concurrent live updates), save. Writes only
 * event_map shards ≥ liveDay (never moves the boundary); derive rebuilds their partitions.
 * Marker-seq only (no log append / seq advance), like deep backfill, so it can't bloat the
 * log or break the head.seq/M4 invariant. Bootstrap seeds a current source as already-onboarded
 * only when its live lookback reaches back to the live floor (liveDay): such a source grew with
 * the live window from day one. A source whose lookback stops short of the floor is queued like a
 * later addition, because backfill walks only below the floor and the live path only above
 * now - lookback: on 2026-07-05 the forward-only list sources set the floor to 06-28 while the
 * 48-hour sources reached back to 07-03 05:42 only, and [06-28, 07-03 05:42) stayed empty for the
 * 15 sources seeded then (the seam, repaired by remediation editions; APIs.md, History and backfill).
 */
export async function onboardStep(
  root: string,
  all: ProviderConfig[],
  providers: ProviderConfig[],
  liveDay: string,
  nowMs: number,
  ingestTime: string,
  fetchWindow: FetchWindow = fetchProviderWindow,
): Promise<OnboardResult> {
  const f = dataPaths(root).onboardCursor;
  mkdirSync(dataPaths(root).indexDir, { recursive: true });
  const eligible = providers.filter((p) => backfillCfg(p) != null).map((p) => p.id);

  if (!existsSync(f)) {
    const ceilDay = eventDayKey(nowMs - QUERY_LOOKBACK_MS);
    const st: OnboardState = { onboarded: [], pending: {} };
    for (const id of eligible) {
      const p = providers.find((x) => x.id === id)!;
      // The live path asks [now - lookback, now]; backfill fills only below liveDay. A gap between the two is this
      // source's to fill now, from the ceiling down to the floor.
      if (dayStartMs(liveDay) < nowMs - liveLookbackMs(p)) st.pending[id] = { recentBackTo: ceilDay, windowDays: backfillCfg(p)!.initialWindowDays };
      else st.onboarded.push(id);
    }
    writeFileSync(f, JSON.stringify(st, null, 2) + '\n');
    return { bootstrapped: true };
  }

  const st = JSON.parse(readFileSync(f, 'utf8')) as OnboardState;
  const recentCeilMs = nowMs - QUERY_LOOKBACK_MS; // the live path owns [now-lookback, now]
  const recentCeilDay = eventDayKey(recentCeilMs);

  // Detect newly-added eligible sources → queue them for recent-window fill.
  for (const id of eligible) {
    if (!st.onboarded.includes(id) && !(id in st.pending)) {
      const cfg = backfillCfg(providers.find((p) => p.id === id)!)!;
      st.pending[id] = { recentBackTo: recentCeilDay, windowDays: cfg.initialWindowDays };
    }
  }

  const save = (): void => writeFileSync(f, JSON.stringify(st, null, 2) + '\n');
  const triedAt = (id: string): number => st.pending[id]!.lastTriedMs ?? 0;
  const pendingIds = Object.keys(st.pending).sort((a, b) => triedAt(a) - triedAt(b) || (a < b ? -1 : 1));
  if (!pendingIds.length) {
    save();
    return { note: 'nothing pending' };
  }

  // One pending source, one paced chunk this run.
  const id = pendingIds[0]!;
  const p = providers.find((x) => x.id === id);
  const cfg = p ? backfillCfg(p) : null;
  const cur = st.pending[id]!;
  if (!p || !cfg) {
    delete st.pending[id];
    save();
    return { provider: id, note: 'no longer eligible; dropped' };
  }

  const endMs = Math.min(dayStartMs(cur.recentBackTo), recentCeilMs);
  const startMs = Math.max(dayStartMs(liveDay), endMs - cur.windowDays * DAY);
  if (startMs >= endMs) {
    // Reached the live-owned floor: recent window complete. Deep backfill (its cursor is at
    // liveDay) continues older history from here — contiguous, no gap.
    st.onboarded.push(id);
    delete st.pending[id];
    save();
    return { provider: id, done: true };
  }

  // Saved before the source is asked: a step that fails from here on still leaves it behind the others.
  cur.lastTriedMs = nowMs;
  save();
  const failed = (error: string): OnboardResult => {
    cur.failures = (cur.failures ?? 0) + 1;
    save();
    const warning = cur.failures >= ONBOARD_WARN_FAILURES ? `${id} has failed ${cur.failures} tries in a row (last error: ${error}); its recent window is not filled` : undefined;
    return { provider: id, note: `fetch failed: ${error}`, ...(warning ? { warning } : {}) };
  };
  let res: WindowOutcome;
  try {
    res = await fetchWindow(p, startMs, endMs, cfg.minmag);
  } catch (err) {
    return failed(errorLine(err));
  }
  // Overflow with room to narrow: shrink and retry next run (ingest nothing this run).
  if (res.overflow && cur.windowDays > 1) {
    cur.windowDays = Math.max(1, Math.floor(cur.windowDays / 2));
    save();
    return { provider: id, overflow: true, note: `narrowed to ${cur.windowDays}d` };
  }
  if (!res.status.ok) return failed(res.status.error ?? 'unknown');

  // Load the event_map shards spanning the chunk, merge the source in, save (load-merge-save).
  const sinceDays = Math.ceil((nowMs - startMs) / DAY) + 2;
  const map = loadEventMap(root, { sinceDays, nowMs });
  // merge=false: no log line on this path, so no op:merge fold either (see Resolver).
  const resolver = new Resolver(map, priorityMap(all), configMap(all), nowMs, { hotFloorMs: 0, merge: false });
  const head = JSON.parse(readFileSync(dataPaths(root).head, 'utf8')) as Head;
  const liveFloorMs = dayStartMs(liveDay);
  // The same door as the live path: no out-of-range or coordinate-less report enters the map;
  // the counts are part of the result (aggregate prints it). A coordinate-less report of an id
  // the map already holds is NOT withdrawn here: that retires a published event, which only
  // aggregate's logged path does (Resolver.withdrawZeroed there, an op:tombstone line) — the
  // same reason this path never folds.
  const tally = emptyTally();
  const raws = screen(res.obs, tally)
    .filter((o) => o.eventTimeMs >= liveFloorMs)
    .sort(byIngestOrder);
  let changed = 0;
  for (const raw of raws) {
    const r = resolver.ingest(raw, ingestTime);
    if (r.changed) {
      r.node.lastSeq = head.seq;
      if (r.node.firstSeenSeq < 0) r.node.firstSeenSeq = head.seq;
      changed++;
    }
  }
  saveEventMap(root, map);

  cur.recentBackTo = eventDayKey(startMs);
  delete cur.failures;
  // Saturated day (overflow even at 1-day): accept partial + reset window; else grow when sparse.
  if (res.overflow) cur.windowDays = cfg.initialWindowDays;
  else if (res.obs.length < 0.3 * FETCH_LIMIT) cur.windowDays = Math.min(cfg.maxWindowDays, Math.ceil(cur.windowDays * 1.5));
  save();
  return {
    provider: id,
    filledFrom: cur.recentBackTo,
    changed,
    overflow: res.overflow,
    screened: { bad_coords: tally.bad_coords, coordinateless: tally.coordinateless },
    ...admissionFields(res.status.rows_rejected ?? 0, res.status.fields_dropped ?? 0),
  };
}
