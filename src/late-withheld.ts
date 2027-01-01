import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { admitRow } from './admit.js';
import { HOT_WINDOW_DAYS, LATE_WITHHELD_MAX, TEMPORAL_MS } from './config.js';
import type { Resolver } from './dedup.js';
import type { LogBuffer } from './oplog.js';
import { byIngestOrder } from './quality.js';
import { revisionSweep, type SweepResult } from './sweep.js';
import type { RawObs, Watermarks } from './types.js';
import { isRecord } from './util.js';

/**
 * The late reports withheld beside another source's event (Resolver.reviseOrMintInHotWindow), kept so that each run looks
 * at them again: the sweep's cursor has moved past such a report, so no later answer lists it, while the event it was
 * withheld beside can move, or leave the feed. knowledge/index/late-withheld.json on the data branch, in the run's
 * commit; no file when nothing is withheld.
 */
export interface WithheldReport {
  /** The ingest time of the run that withheld it first. */
  since: string;
  report: RawObs;
}

/** A report is one entry, whatever its version: `provider:native id`. */
export type WithheldReports = Map<string, WithheldReport>;

const keyOf = (raw: RawObs): string => `${raw.provider}:${raw.providerEventId}`;
const textOrNull = (v: unknown): boolean => v === null || typeof v === 'string';
const numberOrNull = (v: unknown): boolean => v === null || (typeof v === 'number' && Number.isFinite(v));

function isReport(v: unknown): v is RawObs {
  return (
    isRecord(v) &&
    typeof v['provider'] === 'string' &&
    typeof v['providerEventId'] === 'string' &&
    [v['eventTimeMs'], v['lat'], v['lon']].every((n) => typeof n === 'number' && Number.isFinite(n)) &&
    [v['providerUpdatedMs'], v['depth'], v['mag']].every(numberOrNull) &&
    [v['status'], v['magType'], v['place']].every(textOrNull) &&
    Array.isArray(v['knownAliasIds']) &&
    v['knownAliasIds'].every((a) => typeof a === 'string') &&
    isRecord(v['fields'])
  );
}

/** The stored reports. An entry that is not one, or that admission (admit.ts) would refuse, is left out and counted in
 *  `unreadable`, as is a file that does not parse. */
export function loadLateWithheld(path: string, nowMs: number): { reports: WithheldReports; unreadable: number } {
  const reports: WithheldReports = new Map();
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return { reports, unreadable: 0 };
  }
  let unreadable = 0;
  try {
    const list: unknown = JSON.parse(text);
    if (!Array.isArray(list)) return { reports, unreadable: 1 };
    for (const e of list as unknown[]) {
      const report = isRecord(e) && typeof e['since'] === 'string' && isReport(e['report']) ? admitRow(e['report'], nowMs) : null;
      if (report) reports.set(keyOf(report), { since: (e as unknown as WithheldReport).since, report });
      else unreadable++;
    }
  } catch {
    return { reports: new Map(), unreadable: 1 };
  }
  return { reports, unreadable };
}

export function saveLateWithheld(path: string, reports: WithheldReports): void {
  if (!reports.size) return rmSync(path, { force: true });
  mkdirSync(dirname(path), { recursive: true });
  const list = [...reports].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, e]) => e);
  writeFileSync(path, JSON.stringify(list, null, 1) + '\n');
}

/**
 * aggregate's second look at the withheld reports, after the run's sweeps and upstream deletes. `reports` is updated in
 * place: the run's own withheld reports (`withheld`) come in, each in place of an older version of itself; then a report
 * leaves without being added when a delete or withdrawal of this run names one of its ids, when the feed has its row, or when its origin
 * is below the hot window's floor. What is left takes the sweep's path again (revisionSweep): it joins an event that
 * takes it by now, is added when no event stands beside it any more, or stays. At most LATE_WITHHELD_MAX stay, the newest
 * origins; `dropped` counts the others.
 */
export function retryLateWithheld(
  resolver: Resolver,
  log: LogBuffer,
  reports: WithheldReports,
  run: { withheld: readonly RawObs[]; deletes: readonly RawObs[]; watermarks: Watermarks; ingestTime: string; nowMs: number },
): SweepResult & { dropped: number } {
  for (const raw of run.withheld) reports.set(keyOf(raw), { since: reports.get(keyOf(raw))?.since ?? run.ingestTime, report: raw });
  const idsOf = (raw: RawObs): string[] => [keyOf(raw), ...raw.knownAliasIds];
  const deleted = new Set(run.deletes.flatMap(idsOf));
  const floorMs = run.nowMs - HOT_WINDOW_DAYS * 86_400_000 + TEMPORAL_MS;
  for (const [key, { report }] of reports) {
    if (idsOf(report).some((id) => deleted.has(id)) || resolver.knows(report) || report.eventTimeMs < floorMs) reports.delete(key);
  }
  const again = [...reports.values()].map((e) => e.report).sort(byIngestOrder);
  const result = revisionSweep(resolver, log, again, run.watermarks, run.ingestTime, undefined, run.nowMs);
  for (const [key, { report }] of reports) if (resolver.knows(report)) reports.delete(key);
  const over = [...reports].sort(([, a], [, b]) => b.report.eventTimeMs - a.report.eventTimeMs).slice(LATE_WITHHELD_MAX);
  for (const [key] of over) reports.delete(key);
  return { ...result, dropped: over.length };
}
