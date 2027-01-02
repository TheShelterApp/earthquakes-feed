import type { LogLimit } from './budget.js';
import { CLEARTEXT_PROVIDERS } from './config.js';
import type { Resolver } from './dedup.js';
import type { LogBuffer } from './oplog.js';
import { idOf, keeping, oneRowPerId, type DedupedRows } from './row-cap.js';
import type { RawObs } from './types.js';

/**
 * The sources asked over plain http (config CLEARTEXT_PROVIDERS: SSN and KOERI) on the live path. They add their row to
 * an event an https source reports (EMSC's copy of their own solution counts as one) and nothing more:
 *
 * - aggregate takes their reports out of the ingest loop and applies them last, after the other sources' reports and the
 *   sweeps (joinCleartextRows), so they decide nothing about those: no event exists, and no grid cell fills, because of
 *   them. A report no such event takes is held: it writes nothing, and is looked at again when the source lists it
 *   again, which both do for hours to days.
 * - Their row never represents an event that holds another source's, and an event left with their rows alone leaves the
 *   live set (Resolver, config IdentityRules `cleartextAddsOnly`).
 * - They fill no history: onboarding and backfill skip them (backfill-cfg.ts).
 */
export function splitCleartext(rows: readonly RawObs[]): { https: RawObs[]; cleartext: RawObs[] } {
  const https: RawObs[] = [];
  const cleartext: RawObs[] = [];
  for (const r of rows) (CLEARTEXT_PROVIDERS.has(r.provider) ? cleartext : https).push(r);
  return { https, cleartext };
}

export interface CleartextJoins {
  /** Reports held, per source: no event of an https source takes them, or the revision would leave its event's https rows
   *  behind (IngestResult.moveHeld). */
  held: Record<string, number>;
  heldTotal: number;
  /** One row per id among the reports that have such an event, and what was left out for it. The rows of an id are
   *  tried in the order of row-cap.ts oneRowPerId until the event takes one: a row it holds counts in `held`, a row not
   *  tried because another of its id came first counts here. So a row the event holds never displaces one it takes. */
  once: DedupedRows;
}

/**
 * Applies the reports of plain http sources, in the order given, to the events https sources report
 * (Resolver.joinHttpsEvent), one log line per change. `admit` (the day budget, budget.ts DayBudget.admit) chooses among
 * the ones that have such an event, so a held report takes no share of its source's budget; a further row of an id,
 * tried when the event holds the first, is weighed by the Resolver's own budget check alone. `limit` is the source's
 * limit on log lines, as for any report.
 */
export function joinCleartextRows(
  resolver: Resolver,
  log: LogBuffer,
  rows: readonly RawObs[],
  ingestTime: string,
  opts: { admit?: (rows: RawObs[]) => RawObs[]; limit?: LogLimit } = {},
): CleartextJoins {
  const held: Record<string, number> = {};
  let heldTotal = 0;
  const hold = (r: RawObs): void => {
    held[r.provider] = (held[r.provider] ?? 0) + 1;
    heldTotal++;
  };
  const placed: RawObs[] = [];
  for (const raw of rows) {
    if (resolver.findsHttpsEvent(raw)) placed.push(raw);
    else hold(raw);
  }
  /** False when the events hold the report back; true when it is applied or a limit of its source leaves it out. */
  const join = (raw: RawObs): boolean => {
    const kind = resolver.reportKind(raw);
    if (opts.limit?.holds(raw, kind)) return true;
    const linesBefore = log.lines.length;
    const r = resolver.joinHttpsEvent(raw, ingestTime);
    // null: an earlier report of this run took the event's place for its source (two ids of one source are two quakes).
    if (!r || r.moveHeld) return false;
    log.recordIngest(raw, r);
    opts.limit?.countRevision(raw, kind, log.lines.length - linesBefore);
    return true;
  };
  const once = oneRowPerId(placed);
  const preferred = new Map(once.rows.map((r) => [idOf(r), r]));
  const tried = new Set(once.rows);
  for (const admitted of opts.admit ? opts.admit(once.rows) : once.rows) {
    const id = idOf(admitted);
    // `row` is the one of `placed`; the day budget may have given `admitted` as a copy of it without its fields.
    let row = preferred.get(id)!;
    let raw: RawObs | undefined = admitted;
    let others: RawObs[] | undefined;
    while (raw && !join(raw)) {
      hold(raw);
      others = (others ?? placed.filter((r) => idOf(r) === id)).filter((r) => r !== row);
      raw = oneRowPerId(others).rows[0];
      if (raw) tried.add((row = raw));
    }
  }
  return { held, heldTotal, once: keeping(placed, (r) => tried.has(r)) };
}
