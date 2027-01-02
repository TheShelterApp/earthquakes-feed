import { annotate, crashText, errorLine, logLine } from './actions-log.js';
import { advanceWatermark } from './watermark.js';
import { admissionTotals } from './admit.js';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { CLEARTEXT_PROVIDERS, CORRECTION_EPOCH, DATA_DIR, EVENT_MAP_HORIZON_DAYS, HEAL_EPOCH, HOT_WINDOW_DAYS, LATE_WITHHELD_MAX, LIVE_INDEX_DAYS, LIVE_RESOLVER_OPTIONS, PARSE_WARN_MS, SWEEP_EPOCH, dataPaths } from './config.js';
import { HISTORY_FILE_WARN_BYTES, appendObservations, eventDayKey, loadState, saveEventMap, saveMeta } from './bitemporal.js';
import { liveFloor } from './event-map-store.js';
import { onboardStep } from './onboard.js';
import { correctedEpoch, correctionFloor, runCorrection } from './correction.js';
import { Resolver } from './dedup.js';
import { PRELIMINARY_SUPERSEDED_REASON, finalsIndex, isPreliminary, supersedingFinal } from './preliminary.js';
import { healedEpoch, runFeedSideSteps, withdrawZeroedReports } from './heal.js';
import { LogBuffer } from './oplog.js';
import { activeProviders, configMap, loadRegistry, priorityMap } from './providers.js';
import { byIngestOrder, emptyTally, screen } from './quality.js';
import { COMCAT_DELETE_REASON, revisionSweep, sweepRowsAboveDeriveFloor } from './sweep.js';
import { vanishedIds } from './absence.js';
import { breakerPlan, breakerStatus, loadBreakers, saveBreakers, updateBreakers } from './breaker.js';
import { frozenProviders, loadActivity, saveActivity, silentProviders, soonestLeaf, tlsErrorStatus, tlsLeafStatus, updateActivity } from './activity.js';
import { isPinnedCertError, pinnedLeaf } from './custom.js';
import { fetchRunInputs, keepCursor, loadSweepCursors, nextCursors, saveSweepCursors, sweepOriginFloorMs, sweepSpecs } from './sweep-cursor.js';
import { recoverReports, recoverStatus, recoverSummary, recoveredReason } from './recover.js';
import { capRows, oneRowPerId, placedRowsFirst, type DedupedRows } from './row-cap.js';
import { loadLateWithheld, retryLateWithheld, saveLateWithheld } from './late-withheld.js';
import { joinCleartextRows, splitCleartext } from './cleartext.js';
import { DayBudget, LogLimit, loadLogCounts, saveLogCounts } from './budget.js';
import type { ProviderStatus, RawObs } from './types.js';
import { isoFromMs } from './util.js';

const FUTURE_LEEWAY_MS = 10 * 60_000;

/** M4 guard: head.seq must equal the max seq in the most recent log files —
 *  a mismatch means a torn or out-of-band write; refuse to append on top of it. */
function assertHeadMatchesLog(root: string, headSeq: number): void {
  const dir = dataPaths(root).observationsDir;
  const files: string[] = [];
  const walk = (d: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(d, { withFileTypes: true }).map((e) => (e.isDirectory() ? (walk(join(d, e.name)), '') : join(d, e.name)));
    } catch {
      return;
    }
    for (const f of entries) if (f && f.endsWith('.ndjson')) files.push(f);
  };
  walk(dir);
  if (!files.length) {
    if (headSeq !== 0) throw new Error(`head.seq=${headSeq} but observation log is empty`);
    return;
  }
  files.sort();
  let maxSeq = 0;
  for (const f of files.slice(-2)) {
    for (const line of readFileSync(f, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const seq = (JSON.parse(line) as { seq: number }).seq;
      if (seq > maxSeq) maxSeq = seq;
    }
  }
  if (maxSeq !== headSeq) {
    throw new Error(`seq reconciliation failed: head.seq=${headSeq} but log max seq=${maxSeq} — refusing to append (torn or out-of-band write)`);
  }
}

/** The per-source counts of both, added up. */
function sumCounts(a: Readonly<Record<string, number>>, b: Readonly<Record<string, number>>): Record<string, number> {
  const out = { ...a };
  for (const [k, n] of Object.entries(b)) out[k] = (out[k] ?? 0) + n;
  return out;
}

async function main(): Promise<void> {
  // The state store's write pace (src/state-pace.ts): a held run loads, fetches and writes nothing, so every cursor and
  // watermark stays and persist has nothing to upload. A dispatched recovery is not held.
  if (process.env.FEED_STATE_HOLD === 'true' && !process.env.FEED_RECOVER?.trim()) {
    logLine("aggregate: waiting for the state store's write pace: nothing fetched or written this run");
    return;
  }
  const nowMs = Date.now();
  const ingestTime = process.env.RUN_INGEST_TIME ?? isoFromMs(nowMs);
  const all = loadRegistry();
  const active = activeProviders(all);
  // The one-time heal (config HEAL_EPOCH) loads the whole event-map horizon, so its
  // coordinate-less retraction reaches every day file derive publishes; other runs keep the
  // fast LIVE_INDEX_DAYS load.
  const healDue = healedEpoch(DATA_DIR) < HEAL_EPOCH;
  const loadDays = healDue ? Math.max(LIVE_INDEX_DAYS, EVENT_MAP_HORIZON_DAYS) : LIVE_INDEX_DAYS;
  const state = loadState(DATA_DIR, { sinceDays: loadDays, nowMs });
  assertHeadMatchesLog(DATA_DIR, state.head.seq);
  // What one source may write to the log in a UTC day (src/budget.ts LogLimit): the buffer gives it every line.
  const paths = dataPaths(DATA_DIR);
  const loadedCounts = loadLogCounts(paths.logCounts);
  if (loadedCounts.unreadable) console.warn(annotate('warning', `unreadable ${relative(DATA_DIR, paths.logCounts)}: the log lines of the day are counted from this run on`, 'Log limit'));
  const logLimit = new LogLimit(loadedCounts.counts, nowMs);
  // Every line this run appends, and the seq clock (LogBuffer.record: the op:merge lines an
  // ingest caused before the report's own line, so seq order reads cause → effect).
  const log = new LogBuffer(state.head.seq, ingestTime, logLimit);
  // The one-time correction (config CORRECTION_EPOCH, src/correction.ts) goes first, over the days
  // the manifest does not call frozen, with a Resolver of its own, making the steps of the epochs
  // after the data branch's marker; this run's Resolver is built on the corrected event map.
  const correction = correctedEpoch(DATA_DIR) < CORRECTION_EPOCH
    ? runCorrection(DATA_DIR, state.eventMap, priorityMap(all), configMap(all), log, { nowMs, ingestTime })
    : null;
  if (correction) logLine(`aggregate: correction epoch ${correction.epoch}: ${JSON.stringify(correction)}`);
  // What one source may take up in an event day (src/budget.ts): it chooses among the reports below, and the Resolver
  // asks it before each row it stores and each pair it folds.
  const budget = new DayBudget(state.eventMap.values());
  const resolver = new Resolver(state.eventMap, priorityMap(all), configMap(all), nowMs, { ...LIVE_RESOLVER_OPTIONS, budget });

  // The sweeps (updatedafter revisions, includedeleted deletes) ask from cursors of their own
  // (knowledge/index/sweeps.json) that only a complete sweep advances, and go out before the live
  // fetches with a budget of their own (src/sweep-cursor.ts, PF-5c). The watermarks the live rows
  // advance are no longer where a sweep starts.
  const cursors = loadSweepCursors(DATA_DIR);
  const specs = sweepSpecs(active);
  // The live-fetch circuit breaker (src/breaker.ts, SHLTR-147): a source that has not answered for BREAKER_TRIP_RUNS runs
  // is not asked until its back-off has passed, then probed once; its status is a failure with `skipped: "breaker"`.
  const loadedBreakers = loadBreakers(paths.providerBreakers);
  if (loadedBreakers.dropped.length) console.warn(annotate('warning', `unreadable entries of ${relative(DATA_DIR, paths.providerBreakers)} read as closed: ${loadedBreakers.dropped.join(', ')}`, 'Breaker state'));
  const plan = breakerPlan(loadedBreakers.index, active, nowMs);
  const { live: outcomes, sweeps: sweepRuns } = await fetchRunInputs(active, specs, cursors, {
    nowMs,
    originFloorMs: sweepOriginFloorMs(nowMs, loadDays),
    skipLive: plan.skipped,
  });
  const breakers = updateBreakers(loadedBreakers.index, outcomes, plan, active, nowMs, state.head.seq);
  for (const id of Object.keys(plan.skipped)) logLine(`  breaker skipped ${id}: ${plan.skipped[id]!.error}; next probe ${plan.skipped[id]!.breaker?.next_probe}`);
  for (const id of breakers.opened) logLine(`  breaker opened ${id}: ${breakers.index[id]!.failures} runs without an answer (last: ${breakers.index[id]!.lastError}); next probe ${breakerStatus(breakers.index[id]!)?.next_probe}`);
  for (const id of breakers.reopened) logLine(`  breaker re-opened ${id}: the probe got no answer (${breakers.index[id]!.lastError}); next probe ${breakerStatus(breakers.index[id]!)?.next_probe}`);
  for (const id of breakers.closed) {
    const st = outcomes.find((o) => o.provider === id)?.status;
    logLine(`  breaker closed ${id}: the probe got an answer (${st?.ok ? `ok, ${st.events_returned ?? 0} rows` : st?.error})`);
  }
  if (breakers.massFailure) console.warn(annotate('warning', `most sources got no answer this run (a runner or network outage?): no breaker counted it`, 'Breaker'));
  const updateRuns = sweepRuns.filter((r) => r.spec.kind === 'updated');
  const deleteRuns = sweepRuns.filter((r) => r.spec.kind === 'deleted');
  for (const r of sweepRuns) {
    const st = r.status;
    logLine(
      `  sweep ${r.key}${r.catchUp ? ' (catch-up)' : ''}: since ${st.since} pages=${st.pages} rows=${st.events_returned} ${Math.round((st.latency_ms ?? 0) / 100) / 10} s ` +
        (r.complete ? `complete, cursor -> ${st.through}` : `UNFINISHED (${st.error}), cursor stays ${st.through ?? 'unset'}`),
    );
  }
  // Live path handles the hot window only; older rows (e.g. CENC's rolling year file)
  // would bypass dedup outside it (C2) — drop them; backfill owns history.
  const hotFloor = nowMs - HOT_WINDOW_DAYS * 86_400_000;
  // A hand-dispatched run's `recover` input (src/recover.ts): events a rolling source listed while the feed could not
  // read it, read back from the pages the source keeps per event, after the live fetches (one request at a time to
  // that host). Their reports take the live path below with the fetched rows.
  const recoverSpec = process.env.FEED_RECOVER?.trim() ?? '';
  const recovery = recoverSpec ? await recoverReports(recoverSpec, active, state.eventMap, hotFloor) : null;
  if (recovery) {
    const line = recoverSummary(recovery);
    if (recovery.error || recovery.failed.length || recovery.unasked.length) console.warn(annotate('warning', line, 'Recovery'));
    else logLine(line);
  }
  const recovered = new Set<RawObs>(recovery?.rows ?? []);
  const futureCeil = nowMs + FUTURE_LEEWAY_MS;
  const hot = (r: RawObs): boolean => r.eventTimeMs >= hotFloor && r.eventTimeMs <= futureCeil;
  const fetchedRows = outcomes.reduce((n, o) => n + o.obs.length, 0) + recovered.size;
  // One row per id in one answer (src/row-cap.ts oneRowPerId), over the rows of the hot window: status `duplicate_ids`.
  // A plain http source's rows are chosen later, among those an https source's event takes (joinCleartextRows). The
  // sweeps' answers already hold one row per id (sweep-cursor.ts).
  const duplicates = { total: 0, byProvider: {} as Record<string, number>, ids: [] as string[] };
  const count = (d: DedupedRows): RawObs[] => {
    duplicates.total += d.total;
    duplicates.byProvider = sumCounts(duplicates.byProvider, d.byProvider);
    duplicates.ids.push(...d.repeated);
    return d.rows;
  };
  const answeredHot = outcomes.flatMap((o) => count((CLEARTEXT_PROVIDERS.has(o.provider) ? placedRowsFirst : oneRowPerId)(o.obs.filter(hot))));
  const recoveredHot = count(oneRowPerId([...recovered].filter(hot)));
  // At most the newest FETCH_LIMIT rows (or the registry's `maxRows`) of one source's answer (src/row-cap.ts): status
  // `row_cap`. Recovered rows come from a hand-dispatched run's own short list of ids and do not count.
  const capped = capRows(answeredHot, configMap(all));
  if (capped.total) console.warn(annotate('warning', `aggregate: left out the oldest ${capped.total} rows of answers over their source's row cap: ${JSON.stringify(capped.byProvider)}`, 'Row cap'));
  const inWindow = [...capped.rows, ...recoveredHot];
  const staleDropped = fetchedRows - duplicates.total - answeredHot.length - recoveredHot.length;
  // Coordinate backstop across all three ingest paths — never silent: a nonzero
  // bad_coords_dropped in status names the scale so a provider regression is visible.
  // Coordinate-less reports (quality.ts isCoordinateless: 0,0 with M0 or none) never enter as
  // reports, counted as coordinateless_dropped; the delete sweep keeps them. They are held in
  // `zeroed`: for an id the feed already holds, zeroing is how SCEDC / NCEDC withdraw it
  // (withdrawZeroedReports below); an unknown one (NCEDC's unlocated placeholder) is dropped.
  const tally = emptyTally();
  const zeroed: RawObs[] = [];
  const screened = screen(inWindow, tally, undefined, zeroed);
  // FEED-5: a preliminary report (Mexico's SSN) whose reviewed solution is known, in this answer or in the map, is not
  // ingested; one already in the map is withdrawn below (withdrawSupersededPreliminaries).
  const knownFinals = finalsIndex([...screened, ...[...state.eventMap.values()].filter((n) => n.state === 'live').flatMap((n) => n.provenance)]);
  const preliminarySkipped = new Set(screened.filter((r) => isPreliminary(r) && supersedingFinal(r, knownFinals) != null));
  // A source asked over plain http only adds rows to events the https sources report: its reports wait until those, the
  // sweeps and the withdrawals are done (src/cleartext.ts).
  const { https, cleartext } = splitCleartext(screened.filter((r) => !preliminarySkipped.has(r)));
  // What one source may add to an event day, over the rows the feed already holds (src/budget.ts): status
  // `budget_dropped`, `budget_trimmed`. After the row cap, before the first report is ingested.
  const inBudget = budget.admit(https, recovered);
  const raws = inBudget.rows;
  // Deterministic ingest order (idempotency, design §8.10).
  raws.sort(byIngestOrder);

  // AEC reports not minted beside another agency's event (Resolver.ingest, PF-5b): status `twin_withheld`.
  const twinWithheld: string[] = [];
  for (const raw of raws) {
    const kind = resolver.reportKind(raw);
    // Over its source's limit on log lines: status `revisions_held`, or `budget_dropped` for a new id.
    if (!recovered.has(raw) && logLimit.holds(raw, kind)) continue;
    const linesBefore = log.lines.length;
    const r = resolver.ingest(raw, ingestTime);
    if (raw.providerUpdatedMs != null && !r.overBudget) {
      state.watermarks[raw.provider] = advanceWatermark(state.watermarks[raw.provider], raw.providerUpdatedMs, nowMs);
    }
    // A change, or a revision of a row that represents nothing (its own line since round 15, status `rows_revised`).
    const page = recovery?.pages.get(raw);
    log.recordIngest(raw, r, 'observe', page ? recoveredReason(page, (Date.parse(ingestTime) - raw.eventTimeMs) / 86_400_000) : undefined);
    logLimit.countRevision(raw, kind, log.lines.length - linesBefore);
    if (recovered.has(raw)) {
      const where = r.changed && r.revision === 1 && r.node.provenance.length === 1 ? 'new event' : r.changed ? 'joined' : 'unchanged';
      logLine(
        `  recovered ${raw.provider}:${raw.providerEventId} M${raw.mag ?? '?'} ${isoFromMs(raw.eventTimeMs)}: ${where} ${r.node.feedId} [${[...new Set(r.node.provenance.map((p) => p.provider))].sort().join(',')}]`,
      );
    }
    if (r.withheld) {
      twinWithheld.push(
        `${raw.provider}:${raw.providerEventId} M${raw.mag ?? '?'} ${raw.status ?? ''} beside ${r.node.feedId} [${[...new Set(r.node.provenance.map((p) => p.provider))].sort().join(',')}] ${r.withheld.km.toFixed(1)} km ${(r.withheld.dtMs / 1000).toFixed(1)} s`,
      );
    }
  }
  for (const w of twinWithheld) logLine(`  twin withheld ${w}`);

  // Revision sweep (H2, src/sweep.ts): updatedafter results revise KNOWN events; an unknown row
  // is skipped, not duped, except that a LATE_MINT_PROVIDERS row (ComCat publishes events days
  // after origin, past the live lookback) is minted while its origin is inside the hot window,
  // where the spatial match still runs, unless another provider's event sits beside it (PF-5a);
  // status counts late_minted and late_withheld.
  const screenedUpdates = screen(updateRuns.flatMap((o) => o.obs).filter((r) => r.eventTimeMs <= futureCeil), tally, undefined, zeroed);
  // A revision whose origin is below derive's load floor would move its event off the days derive publishes
  // (sweepRowsAboveDeriveFloor; only a run that loads the whole horizon asks that far back): not applied, named here.
  const { updates, belowFloor, floorMs } = sweepRowsAboveDeriveFloor(screenedUpdates, state.watermarks, nowMs);
  if (belowFloor.length) {
    console.log(
      annotate(
        'notice',
        `${belowFloor.length} revision(s) with an origin before ${isoFromMs(floorMs)} not applied: ` +
          belowFloor.slice(0, 10).map((r) => `${r.provider}:${r.providerEventId} ${isoFromMs(r.eventTimeMs)}`).join(', '),
        'Sweep below the derive floor',
      ),
    );
  }
  // The day budget again, with this run's live reports in it.
  const sweepInBudget = budget.admit(updates);
  const heldLive = sumCounts(logLimit.held, logLimit.heldNew);
  const sweep = revisionSweep(resolver, log, sweepInBudget.rows, state.watermarks, ingestTime, undefined, nowMs);
  const heldAll = sumCounts(logLimit.held, logLimit.heldNew);
  // A sweep with reports held asks for the same window again next run.
  for (const r of updateRuns) {
    const id = r.spec.provider.id;
    if ((heldAll[id] ?? 0) > (heldLive[id] ?? 0)) keepCursor(r, cursors[r.key]);
  }
  const lateWithheld = sweep.lateWithheld.length;
  for (const w of sweep.lateWithheld) {
    logLine(`  late withheld ${w.provider}:${w.providerEventId} M${w.mag ?? '?'} ${w.eventTime}: beside ${w.nearFeedId} [${w.nearProviders.join(',')}] ${w.km.toFixed(1)} km ${w.dtS.toFixed(1)} s`);
  }

  // Provider withdrawals by zeroing (live and revision paths): a coordinate-less report of a
  // KNOWN id withdraws that provider's row, like an upstream delete (op:tombstone with a reason);
  // only unknown ids are dropped at the door. Watermarks count them as seen, like any report.
  for (const raw of zeroed) {
    if (raw.providerUpdatedMs != null) {
      state.watermarks[raw.provider] = advanceWatermark(state.watermarks[raw.provider], raw.providerUpdatedMs, nowMs);
    }
  }
  const zeroedOut = withdrawZeroedReports(resolver, log, zeroed, ingestTime);

  // Delete sweep: tombstone events retracted upstream (op:tombstone; never mints). A ComCat delete also withdraws
  // the AEC row of the same id (COMCAT_ID_PROVIDERS, PF-5b), one op:tombstone line with a reason each.
  const deletes = screen(deleteRuns.flatMap((o) => o.obs), tally, new Set(['coordinateless']));
  let tombstoned = 0;
  let comcatTwinsWithdrawn = 0;
  for (const raw of deletes) {
    const r = resolver.tombstoneProvider(raw, ingestTime);
    if (r?.changed) {
      log.record(raw, r, 'tombstone');
      tombstoned++;
    }
    for (const w of resolver.withdrawComcatTwins(raw, ingestTime)) {
      log.record(w.raw, w.result, 'tombstone', COMCAT_DELETE_REASON);
      comcatTwinsWithdrawn++;
    }
  }
  // The late reports withheld beside another source's event, this run's and the earlier runs', looked at once more now that
  // the deletes are in (src/late-withheld.ts): status `late_withheld_kept` counts those that stay.
  const withheldReports = loadLateWithheld(paths.lateWithheld, nowMs);
  if (withheldReports.unreadable) console.warn(annotate('warning', `left out ${withheldReports.unreadable} unreadable entries of ${relative(DATA_DIR, paths.lateWithheld)}`, 'Late reports'));
  const retried = retryLateWithheld(resolver, log, withheldReports.reports, {
    withheld: sweep.lateWithheld.map((w) => w.report),
    deletes: [...deletes, ...zeroed],
    watermarks: state.watermarks,
    ingestTime,
    nowMs,
  });
  if (retried.dropped) console.warn(annotate('warning', `dropped the oldest ${retried.dropped} withheld late reports, over the ${LATE_WITHHELD_MAX} kept`, 'Late reports'));
  const revisions = sweep.revisions + retried.revisions;
  const lateMinted = sweep.lateMinted.length + retried.lateMinted.length;
  for (const m of [...sweep.lateMinted, ...retried.lateMinted]) {
    logLine(`  late mint ${m.feedId} ${m.provider}:${m.providerEventId} M${m.mag ?? '?'} ${m.eventTime} (${m.lagDays.toFixed(1)} d) ${m.place ?? ''}`);
  }
  // FEED-5: preliminary rows whose reviewed solution is in the map or in this run's answer leave their events
  // (op:tombstone with a reason), on days the manifest does not call frozen. Before the reports below join: an event that
  // still holds the preliminary row would not take the reviewed report, another id of the same source.
  const preliminarySuperseded = resolver.withdrawSupersededPreliminaries(correctionFloor(nowMs).floorMs, ingestTime, cleartext);
  for (const w of preliminarySuperseded) {
    log.record(w.raw, w.result, 'tombstone', PRELIMINARY_SUPERSEDED_REASON);
    logLine(`  preliminary superseded ${w.raw.provider}:${w.raw.providerEventId} by ${w.by} (${w.result.node.state === 'tombstoned' ? 'event tombstoned' : `event ${w.result.node.feedId} keeps ${w.result.node.provenance.length} row(s)`})`);
  }
  // The plain http sources' reports: each joins an event an https source reports, or is held (status `cleartext_held`).
  const joined = { droppedBy: {} as Record<string, number>, trimmed: 0 };
  const joins = joinCleartextRows(resolver, log, cleartext.sort(byIngestOrder), ingestTime, {
    admit: (rows) => {
      const a = budget.admit(rows, recovered);
      Object.assign(joined, { droppedBy: a.droppedBy, trimmed: a.trimmed });
      return a.rows;
    },
    limit: logLimit,
  });
  count(joins.once);
  if (duplicates.total) {
    const ids = duplicates.ids.slice(0, 10).join(', ') + (duplicates.ids.length > 10 ? ', …' : '');
    console.warn(annotate('warning', `aggregate: left out ${duplicates.total} rows of ids listed more than once in one answer: ${JSON.stringify(duplicates.byProvider)} (${ids})`, 'Repeated ids'));
  }
  if (joins.heldTotal) logLine(`aggregate: held ${joins.heldTotal} reports of plain http sources, no https source reports their event: ${JSON.stringify(joins.held)}`);
  const budgetDropped = [sweepInBudget.droppedBy, joined.droppedBy, budget.refused, logLimit.heldNew].reduce(sumCounts, inBudget.droppedBy);
  const budgetDroppedTotal = Object.values(budgetDropped).reduce((n, d) => n + d, 0);
  const budgetTrimmed = inBudget.trimmed + sweepInBudget.trimmed + joined.trimmed;
  if (budgetDroppedTotal) console.warn(annotate('warning', `aggregate: left out ${budgetDroppedTotal} rows of sources over their budget for an event day or for the day's log: ${JSON.stringify(budgetDropped)}`, 'Day budget'));
  if (budgetTrimmed) console.warn(annotate('warning', `aggregate: stored ${budgetTrimmed} rows without their fields, their source is near its budget for an event day`, 'Day budget'));
  if (logLimit.heldTotal) console.warn(annotate('warning', `aggregate: left out ${logLimit.heldTotal} revisions of sources over their limit on revisions: ${JSON.stringify(logLimit.held)}`, 'Revision limit'));
  for (const r of preliminarySkipped) logLine(`  preliminary skipped ${r.provider}:${r.providerEventId} (its reviewed solution is known)`);

  // Rolling-file ids that vanished (PF-5b, log only; src/absence.ts).
  const absent = vanishedIds(state.eventMap, outcomes, nowMs);
  for (const [p, a] of Object.entries(absent)) {
    if (a.count) logLine(`  absent ${p}: ${a.count} live id(s) younger than the watch window no longer listed: ${a.ids.join(', ')}${a.count > a.ids.length ? ', …' : ''}`);
  }

  // Feed-side steps (heal.ts): the coordinate-less retraction of rows published before the ingest
  // rule (the upstream-delete path, op:tombstone with a reason; a no-op once nothing is left)
  // and, once, the heal — the op:merge pass over every live node in the hot window — with its
  // marker, in the same commit as its lines, so it runs exactly once.
  const feedSide = runFeedSideSteps(DATA_DIR, resolver, log, { healDue, loadDays, ingestTime });
  const heal = feedSide.heal;
  if (heal) logLine(`aggregate: heal epoch ${heal.epoch}: ${JSON.stringify(heal)}`);
  for (const l of log.lines) if (l.op === 'merge' && heal && l.seq >= (heal.first_seq ?? Infinity)) logLine(`  heal op:merge ${l.feed_id} -> ${l.superseded_by} (${l.reason})`);
  if (feedSide.regularHeal?.merged) logLine(`aggregate: regular heal folded ${feedSide.regularHeal.merged} into ${feedSide.regularHeal.survivors} events${feedSide.regularHeal.capped ? ' (capped, more next run)' : ''}`);
  if (feedSide.regularHeal?.stoppedAt) console.warn(annotate('warning', `stopped at its time limit after ${feedSide.regularHeal.stoppedAt.feed_id}; the next run goes on from there`, 'Regular heal'));
  // EMSC copies that left their event for the one holding the agency row they copy (the reports' path and the
  // feed-side pass; Resolver.rehomeCopy, FEED-2): status `copies_rehomed`.
  for (const c of resolver.rehomedCopies) logLine(`  copy re-homed ${c}`);
  // EMSC rows moved by the re-point guard (Resolver.rehomeStranded, round 14): status `rows_rehomed`.
  for (const c of resolver.rehomedStranded) logLine(`  re-pointed row re-homed ${c}`);
  // Revisions that left the other sources' rows of their event behind (Resolver.strays; status `rows_strayed`), and joins
  // by a ComCat id of a report too far from the row that names it (Resolver.claimHolds; status `id_joins_refused`).
  for (const c of resolver.strayed) logLine(`  row marked as a stray ${c}`);
  for (const c of resolver.movesHeld) logLine(`  revision of a plain http source held ${c}`);
  for (const c of resolver.claimsRefused) logLine(`  join by ComCat id refused ${c}`);

  if (tally.bad_coords) {
    console.warn(
      annotate('warning', `aggregate: dropped ${tally.bad_coords} obs with out-of-range coordinates: ${JSON.stringify(tally.byProvider.bad_coords)}`),
    );
  }
  if (zeroedOut.withdrawn) logLine(`aggregate: withdrew ${zeroedOut.withdrawn} rows whose provider zeroed a known id: ${JSON.stringify(zeroedOut.byProvider)}`);
  if (feedSide.retracted) logLine(`aggregate: retracted ${feedSide.retracted} coordinate-less rows: ${JSON.stringify(feedSide.retractedByProvider)}`);
  // A regional agency's solutions outside its own region that no event takes (config REGION_RULES, round 26): status
  // `held_retracted`.
  if (feedSide.held) logLine(`aggregate: held ${feedSide.held} solutions outside their agency's region: ${JSON.stringify(feedSide.heldByProvider)}`);
  // Events only plain http sources report (src/cleartext.ts): status `cleartext_retracted`.
  if (feedSide.cleartextRetracted) logLine(`aggregate: withdrew ${feedSide.cleartextRetracted} rows of events only plain http sources report`);
  // Events whose stored representative the current rules outrank, re-derived (Resolver.rederiveOutranked, round 27):
  // status `rederived`.
  if (feedSide.rederived) logLine(`aggregate: re-derived the representative of ${feedSide.rederived} events`);

  const seq = log.seq;
  const newObs = log.lines;
  if (newObs.length) appendObservations(DATA_DIR, newObs);
  if (logLimit.shortenedTotal) console.warn(annotate('warning', `aggregate: wrote ${logLimit.shortenedTotal} log lines without their text, their source is over its limit for the day's log: ${JSON.stringify(logLimit.shortened)}`, 'Log limit'));
  state.head = { seq, ingest_time: ingestTime };

  // The newest origin each answer lists (future rows excluded): status `newest_origin`, and the frozen check below.
  const newestOrigin = new Map<string, number>();
  for (const o of outcomes) {
    for (const r of o.obs) if (r.eventTimeMs <= futureCeil && r.eventTimeMs > (newestOrigin.get(o.provider) ?? -Infinity)) newestOrigin.set(o.provider, r.eventTimeMs);
  }
  const providers: Record<string, ProviderStatus> = {};
  const degraded: string[] = [];
  for (const o of outcomes) {
    const newest = newestOrigin.get(o.provider);
    providers[o.provider] = newest != null ? { ...o.status, newest_origin: isoFromMs(newest) } : o.status;
    // A breaker that opened or re-opened this run shows from this run on; a skipped source already carries it.
    const open = breakers.index[o.provider] ? breakerStatus(breakers.index[o.provider]!) : undefined;
    if (open && !o.status.breaker) providers[o.provider] = { ...providers[o.provider]!, breaker: open };
    if (capped.byProvider[o.provider]) providers[o.provider] = { ...providers[o.provider]!, row_cap: capped.byProvider[o.provider] };
    if (duplicates.byProvider[o.provider]) providers[o.provider] = { ...providers[o.provider]!, duplicate_ids: duplicates.byProvider[o.provider] };
    const left = budgetDropped[o.provider] ?? 0;
    const held = logLimit.held[o.provider] ?? 0;
    if (joins.held[o.provider]) providers[o.provider] = { ...providers[o.provider]!, cleartext_held: joins.held[o.provider] };
    if (left) providers[o.provider] = { ...providers[o.provider]!, budget_dropped: left };
    if (held) providers[o.provider] = { ...providers[o.provider]!, revisions_held: held };
    if (!o.status.ok || left || held) degraded.push(o.provider);
  }
  // FEED-3: a source that keeps answering with no rows past its activity budget is silent, listed in `silent` and
  // counted in `degraded` (src/activity.ts). The first run seeds the index from the status history.
  const loadedActivity = loadActivity(paths.providerActivity, paths.statusHistoryDir);
  if (loadedActivity.seeded) logLine(`aggregate: provider activity seeded from the status history (${Object.keys(loadedActivity.index).length} sources)`);
  // Pinned sources (FEED-SEC-1): the leaf each host presented in this run, kept in the index with the others it presented
  // in the last week (one host, several leaves behind geo-DNS) so a failed handshake still shows when it expired;
  // status.json carries the first to expire per source (`tls_leaf`) and in `tls_leaves`, health warns under 7 days.
  const leaves = Object.fromEntries(
    active.filter((p) => p.tlsIntermediates?.length).flatMap((p) => {
      const leaf = pinnedLeaf(new URL(p.base).hostname);
      return leaf ? [[p.id, leaf] as const] : [];
    }),
  );
  // A pinned fetch that failed on a certificate (its chain, or the leaf itself): kept in the index for a few hours past
  // the last such run and published as `tls_errors`, so the health issue stays open while the source is cut off by it
  // (TMD, 2026-10-09 → 10-13), not only while its last leaf is under 7 days.
  const pinnedIds = new Set(active.filter((p) => p.tlsIntermediates?.length).map((p) => p.id));
  const certErrors = Object.fromEntries(
    outcomes.filter((o) => pinnedIds.has(o.provider) && !o.status.ok && isPinnedCertError(o.status.error)).map((o) => [o.provider, o.status.error!] as const),
  );
  const activity = updateActivity(loadedActivity.index, Object.fromEntries(outcomes.map((o) => [o.provider, o.status])), nowMs, leaves, certErrors);
  const silent = silentProviders(activity, active, nowMs);
  for (const id of Object.keys(silent)) if (!degraded.includes(id)) degraded.push(id);
  // FEED-3, round 14: a source that answers with rows whose newest origin stands still past its window plus budget is
  // frozen (src/activity.ts), listed in `frozen` and counted in `degraded` like a silent one.
  const frozen = frozenProviders(
    Object.fromEntries(outcomes.map((o) => [o.provider, { ok: o.status.ok, events_returned: o.status.events_returned, newestOriginMs: newestOrigin.get(o.provider) ?? null }])),
    active,
    nowMs,
  );
  for (const id of Object.keys(frozen)) if (!degraded.includes(id)) degraded.push(id);
  const tlsLeaves: Record<string, ReturnType<typeof tlsLeafStatus>> = {};
  for (const p of active) {
    const leaf = p.tlsIntermediates?.length ? soonestLeaf(activity[p.id]) : undefined;
    if (!leaf) continue;
    tlsLeaves[p.id] = tlsLeafStatus(leaf, nowMs, activity[p.id]?.tlsLeaves?.length ?? 1);
    if (providers[p.id]) providers[p.id] = { ...providers[p.id]!, tls_leaf: tlsLeaves[p.id] };
  }
  const tlsErrors: Record<string, ReturnType<typeof tlsErrorStatus>> = {};
  for (const p of active) {
    const kept = p.tlsIntermediates?.length ? activity[p.id]?.tlsError : undefined;
    if (kept) tlsErrors[p.id] = tlsErrorStatus(kept);
  }
  // The sweeps' outcomes and cursors: fail-open like the live fetch, and a sweep that did not
  // complete keeps its cursor, so the next run asks for the same window again. `epoch` is the
  // catch-up epoch (config SWEEP_EPOCH); each sweep's `epoch` is the one its cursor carries.
  const sweeps = {
    epoch: SWEEP_EPOCH,
    updated: Object.fromEntries(updateRuns.map((r) => [r.spec.provider.id, r.status])),
    deleted: Object.fromEntries(deleteRuns.map((r) => [r.spec.provider.id, r.status])),
  };
  const sweepsFailed = sweepRuns.filter((r) => !r.complete).map((r) => r.key);
  const sweepsCatchUp = sweepRuns.filter((r) => r.catchUp).map((r) => r.key);
  const slow = Object.fromEntries(outcomes.filter((o) => (o.status.parse_ms ?? 0) > PARSE_WARN_MS).map((o) => [o.provider, o.status.parse_ms]));
  if (Object.keys(slow).length) console.warn(annotate('warning', `aggregate: reading the answer took over ${PARSE_WARN_MS} ms: ${JSON.stringify(slow)}`));
  // Rows not admitted (src/admit.ts) or left out for a parser's size limit (src/custom.ts), and `fields` members left out
  // for a limit (ProviderStatus.fields_dropped): never silent.
  const fetches = [...outcomes, ...sweepRuns.map((r) => ({ provider: r.spec.provider.id, status: r.status }))];
  const rejected = admissionTotals(fetches, 'rows_rejected');
  if (rejected.total) console.warn(annotate('warning', `aggregate: left out ${rejected.total} rows (an unusable id or origin time, or over a size limit): ${JSON.stringify(rejected.byProvider)}`));
  const dropped = admissionTotals(fetches, 'fields_dropped');
  if (dropped.total) console.warn(annotate('warning', `aggregate: removed ${dropped.total} fields over a size limit: ${JSON.stringify(dropped.byProvider)}`));
  // Reports under a new id that found their event full (config MAX_PROVIDER_ROWS_PER_EVENT): status `rows_held`.
  const rowsHeld = resolver.rowsHeld.size;
  if (rowsHeld) console.warn(annotate('warning', `aggregate: ${rowsHeld} rows not stored, their event holds the most rows of one source: ${[...resolver.rowsHeld].slice(0, 10).join(', ')}${rowsHeld > 10 ? ', …' : ''}`, 'Rows held'));
  const status = {
    generated: ingestTime,
    head_seq: seq,
    events_indexed: state.eventMap.size,
    observations_returned: fetchedRows,
    stale_dropped: staleDropped,
    bad_coords_dropped: tally.bad_coords,
    coordinateless_dropped: tally.coordinateless,
    rows_rejected: rejected.total,
    fields_dropped: dropped.total,
    row_cap: capped.total,
    duplicate_ids: duplicates.total,
    rows_held: rowsHeld,
    budget_dropped: budgetDroppedTotal,
    budget_trimmed: budgetTrimmed,
    revisions_held: logLimit.heldTotal,
    log_lines_shortened: logLimit.shortenedTotal,
    cleartext_held: joins.heldTotal,
    ...(feedSide.cleartextRetracted ? { cleartext_retracted: feedSide.cleartextRetracted } : {}),
    coordinateless_withdrawn: zeroedOut.withdrawn,
    coordinateless_retracted: feedSide.retracted,
    ...(feedSide.held ? { held_retracted: feedSide.held } : {}),
    ...(feedSide.rederived ? { rederived: feedSide.rederived } : {}),
    new_observations: newObs.length,
    revisions,
    late_minted: lateMinted,
    late_withheld: lateWithheld,
    late_withheld_kept: withheldReports.reports.size,
    tombstoned,
    comcat_twins_withdrawn: comcatTwinsWithdrawn,
    twin_withheld: twinWithheld.length,
    preliminary_superseded: preliminarySuperseded.length,
    preliminary_skipped: preliminarySkipped.size,
    ...(recovery ? { recovered: recoverStatus(recovery) } : {}),
    absent,
    merged: log.merged,
    copies_rehomed: resolver.rehomedCopies.length,
    rows_rehomed: resolver.rehomedStranded.length,
    rows_revised: log.rowsRevised,
    ...(resolver.strayed.length ? { rows_strayed: resolver.strayed.length } : {}),
    ...(resolver.claimsRefused.size ? { id_joins_refused: resolver.claimsRefused.size } : {}),
    ...(feedSide.regularHeal ? { heal_merged: feedSide.regularHeal.merged, ...(feedSide.regularHeal.capped ? { heal_capped: true } : {}) } : {}),
    ...(heal ? { heal } : {}),
    ...(correction ? { correction } : {}),
    duration_ms: Math.round(Date.now() - nowMs),
    degraded,
    silent,
    frozen,
    tls_leaves: tlsLeaves,
    tls_errors: tlsErrors,
    providers,
    sweeps,
  };
  saveEventMap(DATA_DIR, state.eventMap, { floorDay: eventDayKey(nowMs - loadDays * 86_400_000) });
  // Storage phase 3b: saveEventMap writes day files (the store's layout) once git no longer tracks the event map, hour
  // shards while it still does (the transition run). The days the run did not touch move to day files in the commit
  // step, after the untrack (src/event-map-store.ts `stage`), so no layout change ever reaches the index.
  const history = saveMeta(DATA_DIR, state.head, state.watermarks, status);
  if (history.historyBytes > HISTORY_FILE_WARN_BYTES) {
    console.warn(
      annotate('warning', `${relative(DATA_DIR, history.historyFile)} is ${(history.historyBytes / 1e6).toFixed(1)} MB, over ${HISTORY_FILE_WARN_BYTES / 1e6} MB (a day is about 1.3 MB): the status line has grown, and every aggregate commit rewrites the day file and the month asset it rolls into grows with it (APIs.md Run logs)`, 'Status history size'),
    );
  }
  saveActivity(paths.providerActivity, activity);
  saveBreakers(paths.providerBreakers, breakers.index);
  saveLogCounts(paths.logCounts, logLimit.counts());
  saveLateWithheld(paths.lateWithheld, withheldReports.reports);
  saveSweepCursors(DATA_DIR, nextCursors(cursors, sweepRuns));

  // Onboard a newly-added source's recent live window [liveDay, now-lookback] into the
  // event_map (one paced chunk/run) so it has NO gap between the live path and deep backfill.
  // Runs after the main save (loads the just-saved shards fresh); fail-safe — never breaks
  // the critical aggregate run. derive rebuilds the touched partitions on its next run.
  try {
    const ob = await onboardStep(DATA_DIR, all, active, liveFloor(DATA_DIR, nowMs), nowMs, ingestTime);
    if (ob.provider) logLine(`onboard: ${JSON.stringify(ob)}`);
    if (ob.warning) console.warn(annotate('warning', `onboard: ${ob.warning}`));
    if (ob.screened?.bad_coords) console.warn(annotate('warning', `onboard: dropped ${ob.screened.bad_coords} obs with out-of-range coordinates from ${ob.provider}`));
  } catch (err) {
    console.error(`onboard: step failed (non-fatal): ${errorLine(err)}`);
  }

  logLine(
    `aggregate: seq=${seq} indexed=${state.eventMap.size} fetched=${fetchedRows} stale_dropped=${staleDropped} new=${newObs.length} revisions=${revisions} late_minted=${lateMinted} late_withheld=${lateWithheld} tombstoned=${tombstoned} merged=${log.merged} ` +
      (comcatTwinsWithdrawn ? `comcat_twins_withdrawn=${comcatTwinsWithdrawn} ` : '') +
      (twinWithheld.length ? `twin_withheld=${twinWithheld.length} ` : '') +
      `providers=${outcomes.filter((o) => o.status.ok).length}/${outcomes.length}` +
      (Object.keys(plan.skipped).length ? ` breaker_skipped=${Object.keys(plan.skipped).length}[${Object.keys(plan.skipped).join(',')}]` : '') +
      (breakers.opened.length ? ` breaker_opened=[${breakers.opened.join(',')}]` : '') +
      (breakers.reopened.length ? ` breaker_reopened=[${breakers.reopened.join(',')}]` : '') +
      (breakers.closed.length ? ` breaker_closed=[${breakers.closed.join(',')}]` : '') +
      (tally.bad_coords ? ` bad_coords_dropped=${tally.bad_coords}` : '') +
      (tally.coordinateless ? ` coordinateless_dropped=${tally.coordinateless}` : '') +
      (rejected.total ? ` rows_rejected=${rejected.total}` : '') +
      (dropped.total ? ` fields_dropped=${dropped.total}` : '') +
      (capped.total ? ` row_cap=${capped.total}` : '') +
      (duplicates.total ? ` duplicate_ids=${duplicates.total}` : '') +
      (rowsHeld ? ` rows_held=${rowsHeld}` : '') +
      (budgetDroppedTotal ? ` budget_dropped=${budgetDroppedTotal}` : '') +
      (budgetTrimmed ? ` budget_trimmed=${budgetTrimmed}` : '') +
      (logLimit.heldTotal ? ` revisions_held=${logLimit.heldTotal}` : '') +
      (logLimit.shortenedTotal ? ` log_lines_shortened=${logLimit.shortenedTotal}` : '') +
      (joins.heldTotal ? ` cleartext_held=${joins.heldTotal}` : '') +
      (feedSide.cleartextRetracted ? ` cleartext_retracted=${feedSide.cleartextRetracted}` : '') +
      (zeroedOut.withdrawn ? ` coordinateless_withdrawn=${zeroedOut.withdrawn}` : '') +
      (feedSide.retracted ? ` coordinateless_retracted=${feedSide.retracted}` : '') +
      (feedSide.held ? ` held_retracted=${feedSide.held}` : '') +
      (feedSide.rederived ? ` rederived=${feedSide.rederived}` : '') +
      (heal ? ` heal_epoch=${heal.epoch} heal_merged=${heal.merged}` : '') +
      (correction ? ` correction_epoch=${correction.epoch} from_epoch=${correction.from_epoch}` : '') +
      (correction?.afad ? ` afad_retimed=${correction.afad.retimed} afad_moved_out=${correction.afad.moved_out} afad_merged=${correction.afad.merged}` : '') +
      (correction?.comcat_id ? ` comcat_id_merged=${correction.comcat_id.merged}` : '') +
      (correction?.nrcan ? ` nrcan_filled=${correction.nrcan.filled} nrcan_chosen=${correction.nrcan.chosen} nrcan_merged=${correction.nrcan.merged}` : '') +
      (degraded.length ? ` degraded=[${degraded.join(',')}]` : '') +
      (Object.keys(silent).length ? ` silent=[${Object.entries(silent).map(([id, e]) => `${id}:${Math.round(e.silent_hours)}h`).join(',')}]` : '') +
      (Object.keys(frozen).length ? ` frozen=[${Object.entries(frozen).map(([id, e]) => `${id}:${Math.round(e.newest_origin_age_hours)}h`).join(',')}]` : '') +
      (Object.keys(tlsLeaves).length ? ` tls_leaf_days=[${Object.entries(tlsLeaves).map(([id, l]) => `${id}:${l.days_left}`).join(',')}]` : '') +
      (Object.keys(tlsErrors).length ? ` tls_errors=[${Object.keys(tlsErrors).join(',')}]` : '') +
      (sweep.stale ? ` sweep_stale_skipped=${sweep.stale}` : '') +
      ` sweeps_failed=[${sweepsFailed.join(',')}]` +
      (sweepsCatchUp.length ? ` sweeps_catch_up=[${sweepsCatchUp.join(',')}]` : ''),
  );
}

main().catch((err) => {
  console.error(crashText('aggregate failed:', err));
  process.exit(1);
});
