/**
 * The time check on the reports that leave the fetch layer (providers.ts, history-fetch.ts, recover.ts), before the
 * Resolver sees them. It covers every parser, those that read a time without util.ts parseUtcMs too.
 */
import type { ProviderStatus, RawObs } from './types.js';
import { inTimeWindow } from './util.js';
import { WATERMARK_SKEW_MS } from './watermark.js';

/**
 * A report with its times checked, or null when it cannot be used. The origin time must be a whole number of epoch-ms
 * inside the time window (util.ts inTimeWindow). An update stamp outside the window, or later than
 * `nowMs + WATERMARK_SKEW_MS`, is not a time the feed can use: the report is kept, without it (a copy; an unchanged
 * report comes back as the same object). `nowMs` is the current time, not the end of the window a query asked for.
 */
export function guardTimes(raw: RawObs, nowMs: number): RawObs | null {
  if (!Number.isInteger(raw.eventTimeMs) || !inTimeWindow(raw.eventTimeMs)) return null;
  const updated = raw.providerUpdatedMs;
  if (updated == null || (inTimeWindow(updated) && updated <= nowMs + WATERMARK_SKEW_MS)) return raw;
  return { ...raw, providerUpdatedMs: null };
}

/** guardTimes over one answer: the reports kept, in order, and how many were dropped. */
export function guardRows(raws: readonly RawObs[], nowMs: number): { rows: RawObs[]; rejected: number } {
  const rows: RawObs[] = [];
  for (const raw of raws) {
    const ok = guardTimes(raw, nowMs);
    if (ok) rows.push(ok);
  }
  return { rows, rejected: raws.length - rows.length };
}

/** A fetch status's `rows_rejected` member: absent when the answer lost no row. */
export const rejectedField = (rejected: number): { rows_rejected?: number } => (rejected > 0 ? { rows_rejected: rejected } : {});

/** status.json `rows_rejected`: the rows dropped across a run's fetches (live and sweeps), with the count per source. */
export function rejectedRows(fetches: readonly { provider: string; status: ProviderStatus }[]): { total: number; byProvider: Record<string, number> } {
  let total = 0;
  const byProvider: Record<string, number> = {};
  for (const { provider, status } of fetches) {
    const n = status.rows_rejected ?? 0;
    if (!n) continue;
    total += n;
    byProvider[provider] = (byProvider[provider] ?? 0) + n;
  }
  return { total, byProvider };
}
