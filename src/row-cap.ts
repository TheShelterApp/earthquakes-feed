import { FETCH_LIMIT } from './config.js';
import type { ProviderConfig, RawObs } from './types.js';

/**
 * The most rows of one source's live answer a run ingests (aggregate, after the hot-window filter), so a run's work does
 * not grow with the size of one answer. Above the cap the newest origins stay. A row left out changes nothing: it is
 * counted (`row_cap` in status.json, in total and on the source's entry), withdraws no event and does not advance the
 * source's watermark; a later answer that lists it within the cap is ingested as usual.
 */
export const maxRowsOf = (cfg: ProviderConfig | undefined): number => cfg?.maxRows ?? FETCH_LIMIT;

export interface CappedRows {
  /** The rows to ingest, in the order given. */
  rows: RawObs[];
  /** Rows left out over all sources. */
  total: number;
  /** Rows left out per source; a source within its cap has no entry. */
  byProvider: Record<string, number>;
}

export function capRows(rows: readonly RawObs[], cfg: ReadonlyMap<string, ProviderConfig>): CappedRows {
  const bySource = new Map<string, RawObs[]>();
  for (const r of rows) {
    const list = bySource.get(r.provider);
    if (list) list.push(r);
    else bySource.set(r.provider, [r]);
  }
  const out = new Set<RawObs>();
  const byProvider: Record<string, number> = {};
  for (const [provider, list] of bySource) {
    const max = maxRowsOf(cfg.get(provider));
    if (list.length <= max) continue;
    // Newest origin first, then the id, so the same answer in another order keeps the same rows.
    list.sort((a, b) => b.eventTimeMs - a.eventTimeMs || (a.providerEventId < b.providerEventId ? -1 : a.providerEventId > b.providerEventId ? 1 : 0));
    for (const r of list.slice(max)) out.add(r);
    byProvider[provider] = list.length - max;
  }
  return { rows: out.size ? rows.filter((r) => !out.has(r)) : [...rows], total: out.size, byProvider };
}
