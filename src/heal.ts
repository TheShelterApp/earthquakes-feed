import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { annotate } from './actions-log.js';
import { HEAL_EPOCH, HEAL_MAX_FOLDS_PER_RUN, HEAL_TIME_LIMIT_MS, dataPaths } from './config.js';
import { CLEARTEXT_ONLY_REASON, type FoldResult, HELD_REASON, type HealLimit, type HealPosition, type IngestResult, type Resolver } from './dedup.js';
import type { LogBuffer } from './oplog.js';
import { byIngestOrder } from './quality.js';
import type { EventNode, RawObs } from './types.js';
import { readMarkerEpoch } from './util.js';

/** knowledge/index/heal.json — which one-time heal the data branch has had (config HEAL_EPOCH).
 *  Written by aggregate in the same commit as the heal's log lines, so the heal and its marker
 *  land together or not at all: a run whose push fails leaves no marker, and the next run heals
 *  again from the state that did land. */
export interface HealMarker {
  epoch: number;
  ingest_time: string;
  /** The seq range of the heal's own lines (op:tombstone retractions, op:merge, op:correction). */
  first_seq: number | null;
  last_seq: number | null;
  /** Event-map days the heal run loaded (the retraction covers all of them). */
  horizon_days: number;
  retracted: number;
  merged: number;
  survivors: number;
}

/** The epoch the data branch has been healed to; 0 when it never was. A damaged marker throws (readMarkerEpoch). */
export function healedEpoch(root: string): number {
  return readMarkerEpoch(root, dataPaths(root).healMarker);
}

export function writeHealMarker(root: string, marker: HealMarker): void {
  const f = dataPaths(root).healMarker;
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, JSON.stringify(marker, null, 2) + '\n');
}

/** knowledge/index/heal-position.json: where the last regular heal stopped at its time limit (config
 *  HEAL_TIME_LIMIT_MS). The file exists only while a heal is spread over several runs. A missing or unreadable one starts
 *  the heal at the oldest event, which only costs time, so it never stops a run. */
export function readHealPosition(root: string): HealPosition | null {
  let text: string;
  try {
    text = readFileSync(dataPaths(root).healPosition, 'utf8');
  } catch {
    return null;
  }
  try {
    const p = JSON.parse(text) as Partial<HealPosition> | null;
    if (typeof p?.feed_id === 'string' && typeof p.event_time === 'string' && Number.isFinite(Date.parse(p.event_time))) return { feed_id: p.feed_id, event_time: p.event_time };
  } catch {
    // Reported below.
  }
  console.warn(annotate('warning', 'unreadable knowledge/index/heal-position.json: the regular heal starts at the oldest event', 'Heal position'));
  return null;
}

function saveHealPosition(root: string, position: HealPosition | null): void {
  const f = dataPaths(root).healPosition;
  if (!position) return rmSync(f, { force: true });
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, JSON.stringify(position, null, 2) + '\n');
}

export const RETRACTION_REASON = 'coordinate-less: lat 0, lon 0 and magnitude 0 or none (not located)';

/** The reason of the op:correction line of an event whose representative the current rules re-derived
 *  (Resolver.rederiveOutranked). */
export const REDERIVED_REASON = 'representative re-derived: the stored one is a row the current rules rank behind another row of the event';

/** The op:tombstone reason when a provider zeroes an id the feed holds (Resolver.withdrawZeroed). */
export const ZEROED_REASON = 'withdrawn by the provider: re-published without a location (lat 0, lon 0, magnitude 0 or none)';

export interface ZeroedResult {
  /** Rows withdrawn because their provider zeroed a known id (one op:tombstone line each). */
  withdrawn: number;
  byProvider: Record<string, number>;
}

/** aggregate's handling of the coordinate-less reports the ingest screen held back (quality.ts
 *  `screen(…, zeroed)`): a report whose id the feed holds is that provider's withdrawal and goes
 *  through Resolver.withdrawZeroed, logged as op:tombstone with ZEROED_REASON (a replay feeds it
 *  back to tombstoneProvider, which finds the same row by the same id); an unknown placeholder
 *  changes nothing and writes nothing. Deterministic order (byIngestOrder), and a report repeated
 *  across the live and revision paths withdraws once. */
export function withdrawZeroedReports(resolver: Resolver, log: LogBuffer, zeroed: RawObs[], ingestTime: string): ZeroedResult {
  const byProvider: Record<string, number> = {};
  let withdrawn = 0;
  for (const raw of [...zeroed].sort(byIngestOrder)) {
    const r = resolver.withdrawZeroed(raw, ingestTime);
    if (!r?.changed) continue;
    log.record(raw, r, 'tombstone', ZEROED_REASON);
    withdrawn++;
    byProvider[raw.provider] = (byProvider[raw.provider] ?? 0) + 1;
  }
  return { withdrawn, byProvider };
}

export interface FeedSideResult {
  /** Rows the coordinate-less retraction withdrew (one op:tombstone line each). */
  retracted: number;
  retractedByProvider: Record<string, number>;
  /** The marker written when this run healed, else null. */
  heal: HealMarker | null;
  /** EMSC copies the re-home pass moved (Resolver.rehomeMisplacedCopies, FEED-2). */
  rehomed: number;
  /** EMSC rows moved by the re-point guard's every-run pass (Resolver.rehomeStrandedRows). */
  stranded: number;
  /** The regular heal of a run without an epoch heal (FEED-6), else null: its op:merge lines, the survivors whose
   *  revision moved, whether it stopped at HEAL_MAX_FOLDS_PER_RUN or HEAL_TIME_LIMIT_MS (`capped`), and where the time
   *  limit stopped it. */
  regularHeal: { merged: number; survivors: number; capped: boolean; stoppedAt: HealPosition | null } | null;
  /** Held solutions withdrawn from the live set, with the plain http rows beside them (Resolver.retractHeld, round 26;
   *  one op:tombstone line each). */
  held: number;
  /** Events whose representative was re-derived (Resolver.rederiveOutranked, round 27; one op:correction line each). */
  rederived: number;
  heldByProvider: Record<string, number>;
  /** Rows withdrawn because only plain http sources report their event (Resolver.retractCleartextOnly; one op:tombstone
   *  line each). */
  cleartextRetracted: number;
}

/** What feedSideSteps did, in order, before anything is logged. */
export interface FeedSideSteps {
  /** The coordinate-less retraction (empty when `withdrawals` is off). */
  retractions: { raw: RawObs; result: IngestResult }[];
  rehomed: { raw: RawObs; result: IngestResult }[];
  stranded: { raw: RawObs; result: IngestResult }[];
  rederived: EventNode[];
  heal: FoldResult;
  /** The held solutions' withdrawal (empty when `withdrawals` is off). */
  held: { raw: RawObs; result: IngestResult }[];
  /** The withdrawal of events only plain http sources report (empty when `withdrawals` is off). */
  cleartextOnly: { raw: RawObs; result: IngestResult }[];
}

/** Called after each step, before the next one runs (aggregate logs there: a log line reads the event as the step left
 *  it, and a later step may change it again). */
export interface FeedSideSink {
  retractions?(x: FeedSideSteps['retractions']): void;
  rehomed?(x: FeedSideSteps['rehomed']): void;
  stranded?(x: FeedSideSteps['stranded']): void;
  rederived?(x: FeedSideSteps['rederived']): void;
  heal?(x: FeedSideSteps['heal']): void;
  held?(x: FeedSideSteps['held']): void;
  cleartextOnly?(x: FeedSideSteps['cleartextOnly']): void;
}

/** The feed-side identity steps, in the one order every caller runs them (the rule lives here once): the coordinate-less
 *  retraction, the copy re-home pass (FEED-2), the re-point guard's pass (round 14), the representative re-derivation
 *  (round 27), the heal (Resolver.heal: every fold when `healDue`, else at most `maxFolds` within `limit`), then the
 *  held solutions' withdrawal (round 26) and that of the events only plain http sources report. It changes the
 *  Resolver's event map and returns what it did; it logs nothing itself (`sink` sees each step's result as soon as it is
 *  made). `withdrawals: false` (the offline re-merge, src/remerge.ts) skips the three steps that withdraw rows, so an
 *  offline layer never splices a row out of an immutable asset. aggregate's runFeedSideSteps passes `withdrawals: true`. */
export function feedSideSteps(
  r: Resolver,
  ingestTime: string,
  o: { healDue: boolean; maxFolds: number; withdrawals: boolean; limit?: HealLimit },
  sink: FeedSideSink = {},
): FeedSideSteps {
  const retractions = o.withdrawals ? r.retractCoordinateless(ingestTime) : [];
  sink.retractions?.(retractions);
  const rehomed = r.rehomeMisplacedCopies(ingestTime);
  sink.rehomed?.(rehomed);
  const stranded = r.rehomeStrandedRows(ingestTime);
  sink.stranded?.(stranded);
  const rederived = r.rederiveOutranked(ingestTime);
  sink.rederived?.(rederived);
  const heal = o.healDue ? r.heal(ingestTime) : r.heal(ingestTime, o.maxFolds, o.limit);
  sink.heal?.(heal);
  const held = o.withdrawals ? r.retractHeld(ingestTime) : [];
  sink.held?.(held);
  const cleartextOnly = o.withdrawals ? r.retractCleartextOnly(ingestTime) : [];
  sink.cleartextOnly?.(cleartextOnly);
  return { retractions, rehomed, stranded, rederived, heal, held, cleartextOnly };
}

/** aggregate's feed-side steps, after the provider paths of the run (feedSideSteps, withdrawals on): the coordinate-less
 *  retraction (every run; a no-op once nothing is left), the copy re-home pass (every run, FEED-2) and, when
 *  `healDue`, the one-time heal (Resolver.heal) and its marker, else the regular heal (FEED-6), then the held
 *  solutions' withdrawal (Resolver.retractHeld, round 26) and that of the events only plain http sources report
 *  (Resolver.retractCleartextOnly). Before the heal, the events whose stored representative
 *  the current rules outrank are re-derived (Resolver.rederiveOutranked, round 27). Every change is logged through
 *  `log` like the normal path: op:tombstone per withdrawn row (with a reason), op:merge per fold, op:correction per heal
 *  survivor and per re-derived event. The regular heal has HEAL_TIME_LIMIT_MS by `now` (the wall clock; tests pass their
 *  own) and starts where the last one stopped (readHealPosition). */
export function runFeedSideSteps(
  root: string,
  resolver: Resolver,
  log: LogBuffer,
  opts: { healDue: boolean; loadDays: number; ingestTime: string; now?: () => number },
): FeedSideResult {
  const firstSeq = log.seq + 1;
  const retractedByProvider: Record<string, number> = {};
  const heldByProvider: Record<string, number> = {};
  let heal: HealMarker | null = null;
  let regularHeal: FeedSideResult['regularHeal'] = null;
  const limit: HealLimit = { ms: HEAL_TIME_LIMIT_MS, now: opts.now ?? Date.now, after: opts.healDue ? null : readHealPosition(root) };
  const steps = feedSideSteps(resolver, opts.ingestTime, { healDue: opts.healDue, maxFolds: HEAL_MAX_FOLDS_PER_RUN, withdrawals: true, limit }, {
    retractions(retractions) {
      for (const { raw, result } of retractions) {
        log.record(raw, result, 'tombstone', RETRACTION_REASON);
        retractedByProvider[raw.provider] = (retractedByProvider[raw.provider] ?? 0) + 1;
      }
    },
    // EMSC copies standing in an event whose rows they do not copy while another event holds the agency row they copy
    // (Resolver.rehomeMisplacedCopies, FEED-2): an op:tombstone line with a reason, then the row's op:observe line in
    // its new event. A no-op once nothing is misplaced.
    rehomed(rehomed) {
      for (const { raw, result } of rehomed) log.record(raw, result);
    },
    // EMSC rows left in an event after EMSC re-pointed their id to another quake (Resolver.rehomeStranded, round 14): the
    // same lines as a re-homed copy. A no-op once nothing is stranded.
    stranded(stranded) {
      for (const { raw, result } of stranded) log.record(raw, result);
    },
    // Events whose stored representative the current rules outrank (Resolver.rederiveOutranked, round 27): one
    // op:correction line each, before the heal so the merge pass sees where the rules place them. A no-op once none is
    // left.
    rederived(rederived) {
      log.recordCorrections(rederived, REDERIVED_REASON);
    },
    heal({ merges, survivors, capped, stoppedAt }) {
      if (opts.healDue) {
        log.recordHeal(merges, survivors, HEAL_EPOCH);
        const wrote = log.seq >= firstSeq;
        heal = {
          epoch: HEAL_EPOCH,
          ingest_time: opts.ingestTime,
          first_seq: wrote ? firstSeq : null,
          last_seq: wrote ? log.seq : null,
          horizon_days: opts.loadDays,
          retracted: Object.values(retractedByProvider).reduce((a, b) => a + b, 0),
          merged: merges.length,
          survivors: survivors.length,
        };
        writeHealMarker(root, heal);
        saveHealPosition(root, null);
        return;
      }
      // The regular heal (FEED-6, config HEAL_MAX_FOLDS_PER_RUN): the same pass every other run, capped, logged like the
      // epoch heal (op:merge lines, then one op:correction line per survivor, reason "heal: absorbed …"); the marker is
      // the epoch heal's only.
      log.recordFolds(merges, survivors, 'heal');
      regularHeal = { merged: merges.length, survivors: survivors.length, capped, stoppedAt };
      // A heal that stopped at the fold limit keeps the place it started from: what it folded is gone, so the next run
      // comes to the rest sooner. One that looked at every event starts at the oldest again.
      if (stoppedAt || !capped) saveHealPosition(root, stoppedAt);
    },
    // A regional agency's solutions outside its own region that no event takes (config REGION_RULES `hold`, round 26):
    // after the heal, so an event the heal folds is not withdrawn; op:tombstone lines with HELD_REASON. A no-op once
    // nothing is held.
    held(held) {
      for (const { raw, result } of held) {
        log.record(raw, result, 'tombstone', HELD_REASON);
        heldByProvider[raw.provider] = (heldByProvider[raw.provider] ?? 0) + 1;
      }
    },
    // Events whose rows are all of plain http sources (src/cleartext.ts): the same lines with CLEARTEXT_ONLY_REASON. A
    // no-op once none is left.
    cleartextOnly(rows) {
      for (const { raw, result } of rows) log.record(raw, result, 'tombstone', CLEARTEXT_ONLY_REASON);
    },
  });
  return {
    retracted: steps.retractions.length,
    retractedByProvider,
    heal,
    rehomed: steps.rehomed.length,
    stranded: steps.stranded.length,
    regularHeal,
    held: steps.held.length,
    heldByProvider,
    cleartextRetracted: steps.cleartextOnly.length,
    rederived: steps.rederived.length,
  };
}
