import { FETCH_LIMIT } from './config.js';
import { byIngestOrder, screenReason } from './quality.js';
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

export interface DedupedRows {
  /** The rows to ingest, in the order given. */
  rows: RawObs[];
  /** Rows left out over all sources. */
  total: number;
  /** Rows left out per source; a source that lost none has no entry. */
  byProvider: Record<string, number>;
  /** `provider:id` of each id a row was left out for. */
  repeated: string[];
}

/** What makes two rows of an answer one report: the source and its id. */
export const idOf = (r: RawObs): string => `${r.provider}:${r.providerEventId}`;

/** The rows of `answer` that `keep` takes, and what the others were: their number per source and their ids. */
export function keeping(answer: readonly RawObs[], keep: (r: RawObs) => boolean): DedupedRows {
  const rows: RawObs[] = [];
  const byProvider: Record<string, number> = {};
  const repeated = new Set<string>();
  for (const r of answer) {
    if (keep(r)) {
      rows.push(r);
      continue;
    }
    byProvider[r.provider] = (byProvider[r.provider] ?? 0) + 1;
    repeated.add(idOf(r));
  }
  return { rows, total: answer.length - rows.length, byProvider, repeated: [...repeated] };
}

/**
 * Leaves out each row the ingest screen refuses (quality.ts screenReason) whose id the same answer also lists with a
 * place: otherwise a row without one would withdraw, in every run, what the other row stores.
 */
export function placedRowsFirst(answer: readonly RawObs[]): DedupedRows {
  const placed = new Set(answer.filter((r) => !screenReason(r)).map(idOf));
  return keeping(answer, (r) => !screenReason(r) || !placed.has(idOf(r)));
}

/**
 * One row per id in one answer of a source. An id is one report, so two rows of it in one answer would each be applied
 * over the other in every run. A row with a place goes before one the screen refuses (placedRowsFirst); among the rest
 * the row kept has the newest update stamp, and with equal stamps, or without them, it is the last in ingest order
 * (quality.ts byIngestOrder, then the answer's order).
 */
export function oneRowPerId(answer: readonly RawObs[]): DedupedRows {
  const kept = new Map<string, RawObs>();
  // The sort is stable: rows of one origin time keep the answer's order.
  for (const r of [...placedRowsFirst(answer).rows].sort(byIngestOrder)) {
    const had = kept.get(idOf(r));
    if (had?.providerUpdatedMs != null && r.providerUpdatedMs != null && had.providerUpdatedMs > r.providerUpdatedMs) continue;
    kept.set(idOf(r), r);
  }
  const keep = new Set(kept.values());
  return keeping(answer, (r) => keep.has(r));
}
