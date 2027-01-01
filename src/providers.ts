import { readFileSync } from 'node:fs';
import { errorLine } from './actions-log.js';
import { admissionFields, admitRows } from './admit.js';
import { BACKFILL_FETCH_TIMEOUT_MS, CLEARTEXT_PROVIDERS, FETCH_LIMIT, FETCH_TIMEOUT_MS, HOT_WINDOW_DAYS, QUERY_LOOKBACK_MS, REGISTRY_PATH } from './config.js';
import { CUSTOM_ADAPTERS, timeReading } from './custom.js';
import { type ParseStats, isNoData, parseFdsnText, parseGeoJSON } from './fdsn.js';
import { AnswerTooLargeError } from './fetch-body.js';
import type { ProviderConfig, ProviderStatus, RawObs } from './types.js';
import { type FetchResult, fetchText, isoFromMs } from './util.js';

/** The GET every FDSN query goes through (util.ts fetchText); tests pass their own. */
export type Fetcher = (url: string, timeoutMs: number) => Promise<FetchResult>;

/** The registry. A base (or fallback base) that is not https is refused, for an inactive source too, unless it is the plain
 *  http base of a CLEARTEXT_PROVIDERS source: such a source gets the narrower role of src/cleartext.ts, so it is named in
 *  config.ts first. */
export function loadRegistry(path = REGISTRY_PATH): ProviderConfig[] {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as { providers: ProviderConfig[] };
  for (const p of raw.providers) {
    for (const url of [p.base, p.fallbackBase]) {
      if (url == null) continue;
      const scheme = URL.canParse(url) ? new URL(url).protocol : '';
      if (scheme === 'https:' || (scheme === 'http:' && CLEARTEXT_PROVIDERS.has(p.id))) continue;
      throw new Error(`providers registry: ${p.id} has a base that is not an https URL (${url}); a source with no https service is listed in CLEARTEXT_PROVIDERS (src/config.ts) first`);
    }
  }
  return raw.providers;
}

export const activeProviders = (all: ProviderConfig[]): ProviderConfig[] => all.filter((p) => p.active);

export function priorityMap(all: ProviderConfig[]): Map<string, number> {
  return new Map(all.map((p) => [p.id, p.priority]));
}

export function configMap(all: ProviderConfig[]): Map<string, ProviderConfig> {
  return new Map(all.map((p) => [p.id, p]));
}

/** FDSN-safe timestamp: no fractional seconds, no trailing Z (some nodes reject both). */
const fdsnTime = (ms: number): string => isoFromMs(ms).slice(0, 19);

interface FetchParams {
  starttime?: number;
  endtime?: number;
  updatedafter?: number;
  minmag?: number;
  includedeleted?: 'only' | 'true';
  /** FDSN `offset`, 1-based: the first record of a page. */
  offset?: number;
}

function buildUrl(p: ProviderConfig, params: FetchParams, base: string = p.base): string {
  const q = new URLSearchParams({ format: p.queryFormat });
  if (!p.noLimit) q.set('limit', String(FETCH_LIMIT));
  if (params.offset != null && params.offset > 1) q.set('offset', String(params.offset));
  if (params.starttime != null) q.set('starttime', fdsnTime(params.starttime));
  if (params.endtime != null) q.set('endtime', fdsnTime(params.endtime));
  if (params.updatedafter != null) q.set('updatedafter', fdsnTime(params.updatedafter));
  if (params.minmag != null) q.set('minmagnitude', String(params.minmag));
  if (params.includedeleted != null) q.set('includedeleted', params.includedeleted);
  for (const [k, v] of Object.entries(p.params ?? {})) q.set(k, v);
  return `${base}?${q.toString()}`;
}

interface FdsnResult {
  obs: RawObs[];
  status: ProviderStatus;
  overflow: boolean;
  /** Records in the response before the parser dropped any; `overflow` is rows ≥ the limit. */
  rows: number;
}

/**
 * Fail-open FDSN fetch. `overflow` = the result likely hit the row cap (window too wide): a full page, a refusal (400,
 * 413) or an answer over the feed's own byte or record cap (src/fetch-body.ts).
 *
 * A source with a `fallbackBase` (a second host of the same catalogue, same event ids) is asked there when `base`
 * fails or answers with no rows; the fallback's answer is used only when it has rows, and status then names the host
 * in `via`. Otherwise the outcome is `base`'s own, so a node that is merely quiet looks as it did before. NOA: the
 * registered node `eida.gein.noa.gr` has answered every event query with 204 since 2026-09-24 11:47 UTC, also for
 * years it used to hold, while `eida2.gein.noa.gr` serves the same catalogue under the same ids (PF-5j-NOA).
 */
async function fetchFdsn(p: ProviderConfig, params: FetchParams, timeoutMs = FETCH_TIMEOUT_MS, fetcher: Fetcher = fetchText, nowMs = Date.now()): Promise<FdsnResult> {
  const first = await fetchFdsnAt(p, p.base, params, timeoutMs, fetcher, nowMs);
  if (!p.fallbackBase || first.rows > 0) return first;
  const second = await fetchFdsnAt(p, p.fallbackBase, params, timeoutMs, fetcher, nowMs);
  if (!second.status.ok || second.rows === 0) return first;
  return { ...second, status: { ...second.status, via: new URL(p.fallbackBase).host } };
}

async function fetchFdsnAt(p: ProviderConfig, base: string, params: FetchParams, timeoutMs: number, fetcher: Fetcher, nowMs: number): Promise<FdsnResult> {
  try {
    const res = await fetcher(buildUrl(p, params, base), timeoutMs);
    // 204 (or 404 when the query asks nodata=404) is an empty answer; any other 404 falls through to the error below.
    if (isNoData(p, res.status)) {
      return { obs: [], status: { ok: true, http_status: res.status, latency_ms: res.latencyMs, events_returned: 0 }, overflow: false, rows: 0 };
    }
    if (res.status >= 400) {
      return { obs: [], status: { ok: false, http_status: res.status, latency_ms: res.latencyMs, error: `HTTP ${res.status}` }, overflow: res.status === 400 || res.status === 413, rows: 0 };
    }
    const stats: ParseStats = { rows: 0 };
    const parsed = p.parse === 'geojson' ? parseGeoJSON(res.body, p.id, stats) : parseFdsnText(res.body, p.id, stats);
    const { rows: obs, rejected, fieldsDropped } = admitRows(parsed, nowMs);
    return {
      obs,
      status: { ok: true, http_status: res.status, latency_ms: res.latencyMs, events_returned: obs.length, ...admissionFields(rejected, fieldsDropped + (stats.fieldsDropped ?? 0)) },
      // EMSC's empty array elements (src/fdsn.ts) take places on the page too.
      overflow: !p.noLimit && Math.max(parsed.length, stats.rows + (stats.emptySlots ?? 0)) >= FETCH_LIMIT,
      rows: stats.rows,
    };
  } catch (err) {
    return { obs: [], status: { ok: false, error: errorLine(err) }, overflow: err instanceof AnswerTooLargeError, rows: 0 };
  }
}

export interface FetchOutcome {
  provider: string;
  obs: RawObs[];
  status: ProviderStatus;
}
export interface WindowOutcome extends FetchOutcome {
  overflow: boolean;
}

/** How far back the live path asks a time-range FDSN source for origins: QUERY_LOOKBACK_MS (2 days), or the source's
 *  own `lookbackDays`, at most HOT_WINDOW_DAYS (aggregate drops an older row before the dedup sees it). Earthquakes
 *  Canada publishes many events more than 2 days after origin: on 2026-10-01, 12 of the 57 events of its 8-day answer
 *  had reached the feed through no source at all, and each of the 12 was in its answer at most 5.3 days after origin;
 *  over the 44 days to then, 132 of its 435 events (41 of them M ≥ 2.5) had not reached the feed. */
export function liveLookbackMs(p: ProviderConfig): number {
  if (p.lookbackDays == null || !(p.lookbackDays > 0)) return QUERY_LOOKBACK_MS;
  return Math.min(p.lookbackDays, HOT_WINDOW_DAYS) * 86_400_000;
}

/** Live path: recent events only (starttime = now − lookback). Fail-open. */
export async function fetchProvider(p: ProviderConfig, nowMs: number, fetcher: Fetcher = fetchText): Promise<FetchOutcome> {
  // Delayed catalogs (e.g. ISC) contribute nothing to the 2-day live window — skip them here
  // (no wasted fetch, no false "degraded"); backfill still uses them for historical depth.
  if (p.liveActive === false) return { provider: p.id, obs: [], status: { ok: true, events_returned: 0 } };
  if (p.adapter.startsWith('custom')) {
    const adapter = CUSTOM_ADAPTERS[p.id];
    if (!adapter) return { provider: p.id, obs: [], status: { ok: false, error: `no custom adapter for '${p.id}'` } };
    const started = performance.now();
    let parseMs = 0;
    try {
      let skipped = 0;
      const answered = await timeReading(() => adapter(p, nowMs, undefined, () => skipped++), (ms) => (parseMs = Math.round(ms)));
      const { rows: obs, rejected, fieldsDropped } = admitRows(answered, nowMs);
      return { provider: p.id, obs, status: { ok: true, latency_ms: Math.round(performance.now() - started), parse_ms: parseMs, events_returned: obs.length, ...admissionFields(rejected + skipped, fieldsDropped) } };
    } catch (err) {
      return { provider: p.id, obs: [], status: { ok: false, latency_ms: Math.round(performance.now() - started), parse_ms: parseMs, error: errorLine(err) } };
    }
  }
  const r = await fetchFdsn(p, p.supportsTimeRange ? { starttime: nowMs - liveLookbackMs(p) } : {}, p.timeoutMs ?? FETCH_TIMEOUT_MS, fetcher, nowMs);
  return { provider: p.id, obs: r.obs, status: r.status };
}

/** One page of a sweep query (src/sweep-cursor.ts runs the paging and owns the cursor). */
export interface SweepPageQuery {
  /** `updated`: the revision sweep (H2), events UPDATED after `updatedAfterMs` whatever their
   *  origin, which catches reviewed solutions and late publications outside the live lookback.
   *  `deleted`: the delete sweep, events DELETED upstream after it (`includedeleted=only`). */
  kind: 'updated' | 'deleted';
  updatedAfterMs: number;
  /** Origin floor, the same on every page of one sweep, so the paged set does not shift. */
  startMs: number;
  /** 1-based first record. */
  offset: number;
}

export interface SweepPage extends FetchOutcome {
  /** Records in the response before parsing dropped any (a full page has FETCH_LIMIT). */
  rows: number;
  /** The page held FETCH_LIMIT records (EMSC's empty array elements included), so the query has more. */
  full: boolean;
}

export async function fetchSweepPage(p: ProviderConfig, q: SweepPageQuery, timeoutMs: number, fetcher: Fetcher = fetchText, nowMs = Date.now()): Promise<SweepPage> {
  const r = await fetchFdsn(
    p,
    { updatedafter: q.updatedAfterMs, starttime: q.startMs, offset: q.offset, ...(q.kind === 'deleted' ? { includedeleted: 'only' as const } : {}) },
    timeoutMs,
    fetcher,
    nowMs,
  );
  // `overflow` counts EMSC's empty array elements too (src/fdsn.ts): they take places on the page, so a page they fill
  // to FETCH_LIMIT is full although fewer records parse (round 25; `rows` alone ended the sweep there, a page early).
  return { provider: p.id, obs: r.obs, status: r.status, rows: r.rows, full: r.status.ok && r.overflow };
}

/** The row count of a custom adapter's window answer that reads as an overflow: AFAD's query (`limit=500`, custom.ts
 *  afadQueryUrl) with a margin. */
export const CUSTOM_WINDOW_CAP = 490;

/** Backfill path: a bounded [startMs, endMs] window; rows outside are dropped (providers
 *  ignore params). `overflow` drives the caller's window-halving. */
export async function fetchProviderWindow(p: ProviderConfig, startMs: number, endMs: number, minmag?: number): Promise<WindowOutcome> {
  const inWindow = (o: RawObs): boolean => o.eventTimeMs >= startMs - 60_000 && o.eventTimeMs <= endMs + 60_000;
  if (p.adapter.startsWith('custom')) {
    const adapter = CUSTOM_ADAPTERS[p.id];
    if (!adapter) return { provider: p.id, obs: [], status: { ok: false, error: `no custom adapter for '${p.id}'` }, overflow: false };
    const started = performance.now();
    let parseMs = 0;
    try {
      // The adapter takes the window's end as its clock; admission takes the current time.
      let skipped = 0;
      const answered = await timeReading(() => adapter(p, endMs, { startMs, endMs }, () => skipped++), (ms) => (parseMs = Math.round(ms)));
      const { rows: raw, rejected, fieldsDropped } = admitRows(answered, Date.now());
      const obs = raw.filter(inWindow);
      // AFAD's query caps an answer at 500 rows; a window that held ~490 of them is too wide. Counted on the window's
      // rows: an adapter that returns a whole file or list (most do) holds rows outside it, which say nothing about
      // whether the window fits (FEED-PROV-L6; the count was of every row, so a long file read as an overflow).
      return { provider: p.id, obs, status: { ok: true, latency_ms: Math.round(performance.now() - started), parse_ms: parseMs, events_returned: raw.length, ...admissionFields(rejected + skipped, fieldsDropped) }, overflow: obs.length >= CUSTOM_WINDOW_CAP };
    } catch (err) {
      return { provider: p.id, obs: [], status: { ok: false, latency_ms: Math.round(performance.now() - started), parse_ms: parseMs, error: errorLine(err) }, overflow: err instanceof AnswerTooLargeError };
    }
  }
  const r = await fetchFdsn(p, { starttime: startMs, endtime: endMs, minmag }, p.timeoutMs ?? BACKFILL_FETCH_TIMEOUT_MS);
  return { provider: p.id, obs: r.obs.filter(inWindow), status: r.status, overflow: r.overflow };
}
