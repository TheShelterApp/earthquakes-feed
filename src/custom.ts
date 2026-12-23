import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { dirname, resolve } from 'node:path';
import { type TLSSocket, rootCertificates } from 'node:tls';
import { gunzipSync, inflateSync } from 'node:zlib';
import { strFromU8 } from 'fflate';
import { QUERY_LOOKBACK_MS, REGISTRY_PATH } from './config.js';
import { AnswerTooLargeError, BODY_CAPS, bodyTooLarge, fetchBounded, unzipBounded } from './fetch-body.js';
import { between, blocks, clip, firstBlock, stripTags, tagBlocks } from './scan.js';
import type { ProviderConfig, RawObs } from './types.js';
import { flattenScalars, idText, isRecord, knownAliasIdsOf, num, parseUtcMs, str } from './util.js';

const BROWSER_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

interface GetOpts {
  timeoutMs?: number;
  retries?: number;
  ua?: string;
  /** PEM intermediates to trust beside Node's root store, for THIS request only: for a host that serves its leaf
   *  certificate without the intermediate (TMD, PHIVOLCS; providers/tls/README.md). Verification stays on. */
  ca?: readonly string[];
  /** The whole call, every attempt and backoff included (default 45 s): no attempt starts or runs past it. */
  deadlineMs?: number;
  /** The most the body may hold once decoded (default BODY_CAPS.live): past it the request is aborted. */
  maxBytes?: number;
}

/** Certificate-chain errors of a pinned fetch: the pins no longer complete the host's chain. */
const CHAIN_ERRORS: ReadonlySet<string> = new Set(['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_GET_ISSUER_CERT']);
/** The other certificate errors a pinned fetch can meet: the chain is complete but a certificate in it does not verify
 *  (expired, not yet valid, for another name, self-signed, revoked). */
const CERT_ERRORS: ReadonlySet<string> = new Set([
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'ERROR_IN_CERT_NOT_BEFORE_FIELD', 'ERROR_IN_CERT_NOT_AFTER_FIELD',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'HOSTNAME_MISMATCH', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'CERT_SIGNATURE_FAILURE', 'CERT_REVOKED', 'CERT_UNTRUSTED', 'CERT_REJECTED', 'INVALID_CA', 'INVALID_PURPOSE',
  'PATH_LENGTH_EXCEEDED', 'CERT_CHAIN_TOO_LONG', 'UNABLE_TO_DECRYPT_CERT_SIGNATURE', 'UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY',
]);
/** Every certificate error of a pinned fetch names this file in its message: status.json carries only the message, and
 *  the aggregate tells a pinned source's certificate failure (`tls_errors`, kept by src/activity.ts) by it. */
export const TLS_README = 'providers/tls/README.md';
export const PIN_HINT = `the pinned intermediate no longer completes this host's chain: pin the one its leaf names, ${TLS_README}`;
export const CERT_HINT = `the pinned host's certificate does not verify (expired, not yet valid or for another name): ${TLS_README}`;
/** A pinned fetch's error message that is a certificate failure (the chain, or the leaf itself). */
export const isPinnedCertError = (message: string | null | undefined): boolean => typeof message === 'string' && message.includes(TLS_README);

/** Default bound on one getText call, all attempts included (FEED-SEC-1). */
export const GET_DEADLINE_MS = 45_000;

/** The leaf certificate each pinned host presented in this process, by host name: status.json shows its expiry (FEED-SEC-1;
 *  TMD's leaf expires 2026-10-09 01:59 UTC). Read from every pinned response whose chain verified. */
export interface PinnedLeaf {
  notAfterMs: number;
  issuer: string | null;
  subject: string | null;
}
const pinnedLeaves = new Map<string, PinnedLeaf>();
export const pinnedLeaf = (host: string): PinnedLeaf | undefined => pinnedLeaves.get(host);

/** The registry entry's pinned intermediates (`tlsIntermediates`, paths relative to providers/), read once. */
const caCache = new Map<string, string[]>();
export function pinnedCa(cfg: Pick<ProviderConfig, 'id' | 'tlsIntermediates'>, registryPath: string = REGISTRY_PATH): string[] {
  const files = cfg.tlsIntermediates ?? [];
  const key = `${registryPath}|${files.join('|')}`;
  let pems = caCache.get(key);
  if (!pems) {
    pems = files.map((f) => readFileSync(resolve(dirname(registryPath), f), 'utf8'));
    caCache.set(key, pems);
  }
  if (!pems.length) throw new Error(`${cfg.id}: no tlsIntermediates in the registry`);
  return pems;
}

function once(url: string, timeoutMs: number, ua: string, ca: readonly string[] | undefined, maxBytes: number): Promise<string> {
  if (!ca) return getBytes(url, timeoutMs, ua, maxBytes).then((bytes) => new TextDecoder().decode(bytes));
  return new Promise<string>((resolvePromise, reject) => {
    const u = new URL(url);
    // Node's roots plus the pinned intermediates: the chain is built leaf → pinned intermediate → root and verified,
    // and the host name is checked, exactly as for any other request (FEED-SEC-1; before, verification was off).
    const req = httpsRequest(
      { hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, method: 'GET', headers: { 'user-agent': ua, accept: '*/*' }, ca: [...rootCertificates, ...ca], timeout: timeoutMs },
      (res) => {
        const cert = (res.socket as TLSSocket).getPeerCertificate?.();
        const notAfterMs = cert?.valid_to ? Date.parse(cert.valid_to) : NaN;
        if (Number.isFinite(notAfterMs)) {
          const cn = (x: unknown): string | null => (x && typeof x === 'object' && typeof (x as { CN?: unknown }).CN === 'string' ? (x as { CN: string }).CN : null);
          pinnedLeaves.set(u.hostname, { notAfterMs, issuer: cn(cert.issuer), subject: cn(cert.subject) });
        }
        // Collect raw bytes — some gov CDNs (e.g. PHIVOLCS) return content-encoding: gzip
        // regardless of Accept-Encoding, so decode by the header rather than assuming utf8.
        const chunks: Buffer[] = [];
        let received = 0;
        res.on('data', (c: Buffer) => {
          received += c.length;
          if (received > maxBytes) res.destroy(bodyTooLarge(maxBytes));
          else chunks.push(c);
        });
        res.on('error', (e) => {
          clearTimeout(deadline);
          reject(e);
        });
        res.on('end', () => {
          clearTimeout(deadline);
          const sc = res.statusCode ?? 0;
          if (sc < 200 || sc >= 300) return reject(new Error(`HTTP ${sc}`));
          try {
            let buf: Uint8Array = Buffer.concat(chunks);
            const enc = String(res.headers['content-encoding'] ?? '').toLowerCase();
            // The inflated size is bounded too: a small gzip body can decode to gigabytes.
            if (enc.includes('gzip')) buf = gunzipSync(buf, { maxOutputLength: maxBytes });
            else if (enc.includes('deflate')) buf = inflateSync(buf, { maxOutputLength: maxBytes });
            resolvePromise(strFromU8(buf));
          } catch (e) {
            if ((e as { code?: string } | null)?.code === 'ERR_BUFFER_TOO_LARGE') return reject(bodyTooLarge(maxBytes));
            reject(e instanceof Error ? e : new Error(String(e)));
          }
        });
      },
    );
    // `timeout` above fires only on an idle socket; a server that trickles bytes would hold the run. This bounds the
    // whole request, connect to last byte.
    const deadline = setTimeout(() => req.destroy(new Error(`timeout: no complete answer in ${timeoutMs} ms`)), timeoutMs);
    req.on('error', (e: Error & { code?: string }) => {
      clearTimeout(deadline);
      // The host's chain no longer matches the pins (its leaf was renewed under another intermediate): say what to do
      // in the message status.json shows. The code stays, so callers can still tell the cases apart.
      if (e.code != null && CHAIN_ERRORS.has(e.code)) e.message += ` (${PIN_HINT})`;
      else if (e.code != null && CERT_ERRORS.has(e.code)) e.message += ` (${CERT_HINT})`;
      reject(e);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end();
  });
}

/** The body of a 2xx answer (src/fetch-body.ts); any other status throws. */
async function getBytes(url: string, timeoutMs: number, ua: string, maxBytes: number): Promise<Uint8Array> {
  const res = await fetchBounded(url, { timeoutMs, maxBytes, headers: { 'user-agent': ua, accept: '*/*' } });
  if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
  return res.bytes;
}

/** `ask` with retries under one deadline: no attempt starts or runs past `deadlineMs`. An answer over its cap is not
 *  asked again. */
async function withRetries<T>(retries: number, timeoutMs: number, deadlineMs: number, ask: (timeoutMs: number) => Promise<T>): Promise<T> {
  const startedAt = Date.now();
  const left = (): number => deadlineMs - (Date.now() - startedAt);
  let lastErr: unknown = new Error('no attempt');
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (left() < 1_000) {
      lastErr = new Error(`deadline: ${deadlineMs} ms spent after ${attempt} attempt(s); last: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
      break;
    }
    try {
      return await ask(Math.min(timeoutMs, left()));
    } catch (e) {
      lastErr = e;
      if (e instanceof AnswerTooLargeError) break;
    }
    if (attempt < retries) await new Promise((r) => setTimeout(r, Math.max(0, Math.min(600 * (attempt + 1), left() - 1_000))));
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** The time one adapter's run spends in its requests: what is left of the run is the reading of the answers. */
const requestClock = new AsyncLocalStorage<{ ms: number }>();

async function asRequest<T>(request: () => Promise<T>): Promise<T> {
  const clock = requestClock.getStore();
  const started = performance.now();
  try {
    return await request();
  } finally {
    if (clock) clock.ms += performance.now() - started;
  }
}

/** `run` (one adapter), with `onRead` told the time it spent outside its requests, in milliseconds (status.json
 *  `parse_ms`). */
export async function timeReading<T>(run: () => Promise<T>, onRead: (ms: number) => void): Promise<T> {
  const clock = { ms: 0 };
  const started = performance.now();
  try {
    return await requestClock.run(clock, run);
  } finally {
    onRead(Math.max(0, performance.now() - started - clock.ms));
  }
}

export async function getText(url: string, opts: GetOpts = {}): Promise<string> {
  // National-agency endpoints commonly UA-gate non-browser clients — default to a browser UA.
  const { timeoutMs = 10_000, retries = 1, ua = BROWSER_UA, ca, deadlineMs = GET_DEADLINE_MS, maxBytes = BODY_CAPS.live } = opts;
  return asRequest(() => withRetries(retries, timeoutMs, deadlineMs, (ms) => once(url, ms, ua, ca, maxBytes)));
}

/** Fetch a binary body (for zip bundles). S3/CDN endpoints — valid TLS, no UA gating. */
async function getBinary(url: string, opts: { timeoutMs?: number; retries?: number; maxBytes?: number; deadlineMs?: number } = {}): Promise<Uint8Array> {
  const { timeoutMs = 15_000, retries = 2, maxBytes = BODY_CAPS.zip, deadlineMs = GET_DEADLINE_MS } = opts;
  return asRequest(() => withRetries(retries, timeoutMs, deadlineMs, (ms) => getBytes(url, ms, BROWSER_UA, maxBytes)));
}

/** "YYYY-MM-DD HH:MM:SS" from epoch-ms (UTC). */
const fmt = (ms: number): string => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
/** Parse a naive local timestamp and shift by its UTC offset (hours) to get true UTC ms. */
const shiftUtc = (local: unknown, offsetHours: number): number | null => {
  const ms = parseUtcMs(local as string | number | null);
  return ms == null ? null : ms - offsetHours * 3_600_000;
};
const htmlDecode = (s: string): string =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

/** What one RSS or HTML answer may hold: items or table rows, and the characters of one. */
const MAX_ITEMS = 5_000;
const MAX_ITEM_CHARS = 16 * 1024;
/** How far a field is read before a pattern takes a number or a time from it, and before one reads a text. */
const MAX_FIELD_CHARS = 128;
const MAX_TEXT_CHARS = 512;

const tooManyItems = (): AnswerTooLargeError => new AnswerTooLargeError(`answer over ${MAX_ITEMS} items`);
/** The `<item>`s of an RSS or XML list. */
const rssItems = (xml: string, onSkip?: () => void): Generator<string> =>
  blocks(xml, '<item>', '</item>', { maxItems: MAX_ITEMS, maxChars: MAX_ITEM_CHARS, onSkip });
/** The rows of a page's HTML tables, and the cells of one row. */
const tableRows = (html: string, onSkip?: () => void): Generator<string> =>
  tagBlocks(html, 'tr', { maxItems: MAX_ITEMS, maxChars: MAX_ITEM_CHARS, onSkip });
const rowCells = (row: string, ignoreCase = false): string[] => [...tagBlocks(row, 'td', { maxItems: MAX_ITEM_CHARS, maxChars: MAX_ITEM_CHARS, ignoreCase })];

export interface Window {
  startMs: number;
  endMs: number;
}
/** `onSkip` is told of each row of an answer that the adapter leaves out for being over a size limit (status.json
 *  `rows_rejected`). */
export type CustomAdapter = (cfg: ProviderConfig, nowMs: number, window?: Window, onSkip?: () => void) => Promise<RawObs[]>;

/** The error of a multi-request adapter (IPMA, IGP, BMKG, CSN, CWA) whose every request failed. It throws, so the run
 *  records the source as failed (ok: false, the error in status.json; the breaker and the health board see it at once)
 *  instead of ok with no rows, which only the silent-provider budget (12 h) noticed (FEED-PROV-L3). Some requests failing
 *  still keeps the others' rows, as before. */
export function everyRequestFailed(id: string, requests: number, last: unknown): Error {
  return new Error(`${id}: every request failed (${requests}; last: ${last instanceof Error ? last.message : String(last)})`);
}

// --- Turkey: AFAD (UTC timestamps without a zone suffix, dense down to ~M0.6) ---
/** AFAD apiv2 `event/filter` records. `date` and `lastUpdateDate` are UTC written without a zone suffix
 *  ("2026-09-30T19:19:18"), and the `start` / `end` query bounds are read in the same frame. Until 2026-10-01 this
 *  parser read them as Turkish local time (UTC+3) and stored every AFAD event 3 h early (PF-5e): all 8,057 AFAD
 *  observations logged from 2026-07-05 to 2026-09-30 sit exactly 3 h before their own `date`, EMSC's AFAD-authored copy
 *  of AFAD 730046 says 19:19:18Z where the feed stored 16:19:18Z, the quickest first sight was then 3.06 h after the
 *  stored origin (0.06 h read as UTC; median 0.52 h), and a query at 20:51 UTC on 2026-09-30 returned 19:34:46 as the
 *  newest `date`, which as Turkish time would have been more than four hours of silence from a network that lists an
 *  event every 15–25 minutes. */
export function parseAfad(list: unknown, providerId: string): RawObs[] {
  const rows = Array.isArray(list) ? list : ((list as { eventList?: unknown[] } | null)?.eventList ?? []);
  const out: RawObs[] = [];
  for (const e of rows as Record<string, unknown>[]) {
    if (!isRecord(e)) continue;
    const t = parseUtcMs(e['date'] as string | number | null);
    const lat = num(e['latitude']);
    const lon = num(e['longitude']);
    if (t == null || lat == null || lon == null) continue;
    out.push({
      provider: providerId, providerEventId: idText(e['eventID']), eventTimeMs: t,
      providerUpdatedMs: parseUtcMs(e['lastUpdateDate'] as string | number | null),
      status: null, lat, lon, depth: num(e['depth']),
      mag: num(e['magnitude']), magType: str(e['type']),
      place: str(e['location']), knownAliasIds: [], fields: flattenScalars(e),
    });
  }
  return out.filter((o) => o.providerEventId);
}

/** The AFAD query for [startMs, endMs]: the bounds are UTC, like `date` (fetchProviderWindow re-filters to the exact
 *  window afterward). Until 2026-10-01 they were padded by 4 h for a local-time reading of the API. */
export function afadQueryUrl(base: string, startMs: number, endMs: number, limit = 500): string {
  return `${base}?start=${fmt(startMs).replace(' ', '%20')}&end=${fmt(endMs).replace(' ', '%20')}&orderby=timedesc&limit=${limit}`;
}

/** AFAD's event API answers from its newest 1,000 events only (SHLTR-146, registry `retentionDays`): measured 2026-11-14,
 *  and again 2026-11-16 (a query of 2026-10-20 .. 11-16 with limit=2000 answered exactly 1,000 rows, from 2026-11-04
 *  01:50:49 on, and one of 10-20 .. 11-06 answered 209 rows, all from that instant on). */
export const AFAD_STORE_EVENTS = 1_000;

/** Where AFAD's store begins, from the answer of a query over [window start, now] with limit=AFAD_STORE_EVENTS: the
 *  oldest `date` when the answer holds AFAD_STORE_EVENTS rows (the store, or the limit, cut it: only [oldest, now] is
 *  known in full), null when it holds fewer (every event since the window start is in the store). */
export function afadStoreFloorMs(list: unknown): number | null {
  const rows = Array.isArray(list) ? list : ((list as { eventList?: unknown[] } | null)?.eventList ?? []);
  if (rows.length < AFAD_STORE_EVENTS) return null;
  let floor: number | null = null;
  for (const e of rows as Record<string, unknown>[]) {
    const t = parseUtcMs(e?.['date'] as string | number | null);
    if (t != null && (floor == null || t < floor)) floor = t;
  }
  return floor;
}

const afad: CustomAdapter = async (cfg, nowMs, window) => {
  const startMs = window ? window.startMs : nowMs - QUERY_LOOKBACK_MS;
  const endMs = window ? window.endMs : nowMs;
  if (window) {
    // FEED-DI-2: retentionDays (7) keeps backfill and remediation off the days AFAD's 1,000 events no longer reach at its
    // usual rate (about 12 days), but a swarm shortens that to a day or two (the Sindirgi sequence of 2025-08 filled
    // 500-row days). A window that starts before the store does answers only its part after it, which read as filled.
    // One query over [window start, now] finds where the store begins; a window starting before it fails (backfill:
    // counted and halved, a dispatched window a block; asked again until the retention edge passes it).
    const nowWallMs = Math.max(Date.now(), endMs);
    const floor = afadStoreFloorMs(JSON.parse(await getText(afadQueryUrl(cfg.base, startMs, nowWallMs, AFAD_STORE_EVENTS), { timeoutMs: 12_000, retries: 2 })) as unknown);
    if (floor != null && floor > startMs + 60_000) {
      const iso = (ms: number): string => new Date(ms).toISOString();
      throw new Error(`${cfg.id}: its newest ${AFAD_STORE_EVENTS} events, all it answers for, begin at ${iso(floor)}, after the window start ${iso(startMs)}: the window cannot be answered in full (FEED-DI-2)`);
    }
  }
  return parseAfad(JSON.parse(await getText(afadQueryUrl(cfg.base, startMs, endMs), { timeoutMs: 12_000, retries: 2 })) as unknown, cfg.id);
};

// --- China: CENC (Beijing time UTC+8) ---
const cenc: CustomAdapter = async (cfg) => {
  // One retry, not two (review of round 24's #101). About a quarter of runs cannot reach CENC, and a retry seconds later
  // almost never helps: in the 3,693 runs of 2026-10-01 to 10-13 the first attempt failed in 930 (each a connect timeout
  // of about 10.5 s), and the retry failed too in 906 of them (97 %). Every failed run then cost about 22 s, and a third
  // attempt added another 11 s to the aggregate's fetch phase (CENC was its slowest source in each such run). The next
  // run, 5 minutes later, succeeds as often as any other (failures do not cluster from run to run).
  const raw = JSON.parse(await getText(cfg.base, { timeoutMs: 12_000, retries: 1 })) as unknown;
  const list = Array.isArray(raw) ? raw : ((raw as { data?: unknown[] }).data ?? []);
  const out: RawObs[] = [];
  for (const e of list as Record<string, unknown>[]) {
    const t = shiftUtc(e['time'], 8);
    const lat = num(e['latitude']);
    const lon = num(e['longitude']);
    if (t == null || lat == null || lon == null) continue;
    out.push({
      provider: cfg.id, providerEventId: idText(e['id']), eventTimeMs: t, providerUpdatedMs: null,
      status: null, lat, lon, depth: num(e['depth']), mag: num(e['magnitude']), magType: null,
      place: str(e['location']), knownAliasIds: [], fields: flattenScalars(e),
    });
  }
  return out.filter((o) => o.providerEventId);
};

// --- Thailand + Myanmar: TMD (otime already UTC) ---
const tmd: CustomAdapter = async (cfg) => {
  // TMD serves its leaf without the GlobalSign intermediate: the registry pins it (providers/tls), verification on.
  return parseTmd(JSON.parse(await getText(cfg.base, { timeoutMs: 15_000, retries: 2, ca: pinnedCa(cfg) })), cfg.id);
};

/** TMD's `map-events.json` (`otime` is UTC). From 2026-08-18 every row had `eventID: ""` (and `path: "event-info-"`),
 *  and the adapter dropped every row: TMD sent nothing for 47 days while its fetch looked healthy (FEED-3). A row
 *  without an id gets one from its origin time, `t` + the UTC digits of `otime` (`t20261004055457`): TMD publishes one
 *  final solution per event (none of its 184 ids logged 2026-07-05 → 08-17 was ever revised), so the origin second
 *  names it, and the `t` keeps those ids apart from TMD's old numeric ones. The file's new path (`/feed/map-events.json`,
 *  read 2026-10-13; the old one answers 404) has numeric ids again (`"17218"`, `path: "EQ17218"`), continuing the
 *  16794..16977 of July/August, so they are kept as given. */
export function parseTmd(raw: unknown, providerId: string): RawObs[] {
  const out: RawObs[] = [];
  for (const e of ((raw as { events?: Record<string, unknown>[] }).events ?? [])) {
    if (!isRecord(e)) continue;
    const t = parseUtcMs(e['otime'] as string);
    const lat = num(e['lat']);
    const lon = num(e['lon']);
    if (t == null || lat == null || lon == null) continue;
    const given = idText(e['eventID']).trim();
    const id = given || `t${new Date(t).toISOString().slice(0, 19).replace(/\D/g, '')}`;
    out.push({
      provider: providerId, providerEventId: id, eventTimeMs: t, providerUpdatedMs: null,
      status: null, lat, lon, depth: num(e['depth']), mag: num(e['mag']), magType: null,
      place: str(e['region']), knownAliasIds: [], fields: flattenScalars(e),
    });
  }
  return out.filter((o) => o.providerEventId);
}

/** The page TMD publishes per event, the one map-events.json's `path` names (`https://eq.tmd.go.th/EQ17199`), read
 *  back into the map-events.json row it stands for, so parseTmd turns it into the report the live file would have
 *  given: `eventID`, `otime` (the page's UTC origin time), `lat`, `lon`, `depth`, `mag`, `region` (the Thai name, the
 *  first line of the page's Region cell; the second is English) and `path`. The file's `timeth` (Thai time, written
 *  out in Thai) is left out: nothing reads it. The page does not name its own id, so `id` is the one asked for. Null
 *  when the page holds no event (no UTC origin time or no epicentre), or when its UTC and Thai (UTC+7) times
 *  disagree. Used to recover events the file listed while the feed could not read it (src/recover.ts): the file keeps
 *  only its last 20 events, the pages stay. */
export function tmdEventPageRow(html: string, id: string): Record<string, unknown> | null {
  // The `<td>` that follows the label.
  const cell = (label: string): string | null => {
    const at = html.indexOf(`(${label})`);
    const open = at < 0 ? -1 : html.indexOf('<td', at);
    const inner = open < 0 ? null : between(html.slice(open), '>', '</td>');
    return inner == null ? null : clip(inner, MAX_ITEM_CHARS);
  };
  const text = (s: string): string => htmlDecode(stripTags(s, ' ')).replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  const timeCell = clip(cell('Origin Time') ?? '', MAX_TEXT_CHARS);
  const utc = timeCell.match(/(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})[^<\d]*UTC/)?.[1];
  const tst = timeCell.match(/(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})[^<\d]*TST/)?.[1];
  const t = utc ? parseUtcMs(utc) : null;
  if (t == null || (tst && parseUtcMs(tst) !== t + 7 * 3_600_000)) return null;
  const epi = clip(cell('Epicenter') ?? '', MAX_FIELD_CHARS).match(/^\s*(\d{1,3}(?:\.\d{1,20})?)\s*°\s*([NS])\s*,\s*(\d{1,3}(?:\.\d{1,20})?)\s*°\s*([EW])/);
  const lat = epi ? num(epi[1]) : null;
  const lon = epi ? num(epi[3]) : null;
  if (lat == null || lon == null) return null;
  const regionCell = cell('Region');
  const region = regionCell == null ? '' : text(regionCell.split(/<br\s*\/?>/i)[0]!);
  const row: Record<string, unknown> = {
    eventID: id,
    otime: utc,
    lat: epi![2] === 'S' ? -lat : lat,
    lon: epi![4] === 'W' ? -lon : lon,
    depth: num(clip(text(cell('Depth') ?? ''), MAX_FIELD_CHARS).match(/^(-?[\d.]+)\s*Km/i)?.[1] ?? null),
    mag: num(clip(text(cell('Magnitude') ?? ''), MAX_FIELD_CHARS).match(/^(-?[\d.]+)$/)?.[1] ?? null),
    region: region || null,
    path: `EQ${id}`,
  };
  return row;
}

// --- Russia (Kamchatka/Kurils): KAGSR — non-standard FDSN geojson (UTC), flaky ---
const kagsr: CustomAdapter = async (cfg, nowMs, window) => {
  const startMs = window ? window.startMs : nowMs - QUERY_LOOKBACK_MS;
  const endMs = window ? window.endMs : nowMs;
  const url = `${cfg.base}?format=geojson&starttime=${fmt(startMs).replace(' ', 'T')}&endtime=${fmt(endMs).replace(' ', 'T')}`;
  const body = await getText(url, { timeoutMs: 15_000, retries: 3, ua: BROWSER_UA });
  const json = JSON.parse(body) as { features?: { geometry?: { coordinates?: number[] }; properties?: Record<string, unknown> }[] };
  const out: RawObs[] = [];
  for (const f of json.features ?? []) {
    const p = f.properties ?? {};
    const coords = f.geometry?.coordinates ?? [];
    const lat = num(p['latitude']) ?? num(coords[1]);
    const lon = num(p['longitude']) ?? num(coords[0]);
    const t = parseUtcMs(p['time'] as string);
    if (t == null || lat == null || lon == null) continue;
    const loc = p['nearestLocality'] as { name?: unknown } | undefined;
    out.push({
      provider: cfg.id, providerEventId: idText(p['eventId'] ?? p['eventName']), eventTimeMs: t,
      providerUpdatedMs: null, status: null, lat, lon, depth: num(p['depth']),
      mag: num(p['magnitude']), magType: str(p['magnitudeType']),
      place: str(loc?.name), knownAliasIds: [], fields: flattenScalars(p),
    });
  }
  return out.filter((o) => o.providerEventId);
};

// --- India: NCS/RISEQ — events embedded as data-json attributes (IST UTC+5:30) ---
export function parseNcs(html: string, providerId: string, onSkip?: () => void): RawObs[] {
  const out: RawObs[] = [];
  let items = 0;
  for (const m of html.matchAll(/data-json=(?:"([^"]*)"|'([^']*)')/g)) {
    if (++items > MAX_ITEMS) throw tooManyItems();
    const raw = m[1] ?? m[2] ?? '';
    if (raw.length > MAX_ITEM_CHARS) {
      onSkip?.();
      continue;
    }
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(htmlDecode(raw)) as Record<string, unknown>;
    } catch {
      continue;
    }
    // "2026-12-23 06:55:19 IST": local time, then its zone's name.
    const local = clip(idText(obj['origin_time']), MAX_FIELD_CHARS).trimEnd();
    const t = shiftUtc(/IST$/i.test(local) ? local.slice(0, -3) : local, 5.5);
    const ll = clip(idText(obj['lat_long']), MAX_FIELD_CHARS).split(',');
    const lat = num(ll[0]);
    const lon = num(ll[1]);
    const md = clip(idText(obj['magnitude_depth']), MAX_FIELD_CHARS);
    const mag = num(md.match(/M:\s*([-\d.]+)/)?.[1] ?? null);
    const depth = num(md.match(/D:\s*([-\d.]+)/)?.[1] ?? null);
    if (t == null || lat == null || lon == null) continue;
    out.push({
      provider: providerId, providerEventId: idText(obj['event_id']), eventTimeMs: t, providerUpdatedMs: null,
      status: str(obj['event_type']), lat, lon, depth, mag, magType: null,
      place: (idText(obj['event_name']).replace(/^M:\s*[-\d.]+\s*-\s*/i, '') || null), knownAliasIds: [], fields: flattenScalars(obj),
    });
  }
  return out.filter((o) => o.providerEventId);
}

const ncs: CustomAdapter = async (cfg, _nowMs, _window, onSkip) =>
  parseNcs(await getText(cfg.base, { timeoutMs: 15_000, retries: 1, ua: BROWSER_UA, maxBytes: BODY_CAPS.page }), cfg.id, onSkip);

// --- Japan: JMA official hypocenter/intensity list (times carry +09:00 offset; `cod`
//     encodes "±lat±lon±depth(m)/" in ISO 6709) ---

/** One ISO 6709 angular component ("+36.0", "+3559.9", "+14005.7"). `degDigits` is the
 *  fixed width of the degrees field: 2 for latitude, 3 for longitude. ISO 6709 is
 *  self-describing by integer width: degDigits ⇒ decimal degrees; degDigits+2 ⇒
 *  degrees+minutes (DDMM.m); degDigits+4 ⇒ degrees+minutes+seconds. */
function iso6709(component: string, degDigits: number): number | null {
  const m = /^([+-])(\d+)(\.\d+)?$/.exec(component);
  if (!m) return num(component);
  const sign = m[1] === '-' ? -1 : 1;
  const int = m[2]!;
  const frac = m[3] ?? '';
  if (int.length <= degDigits) return sign * Number(int + frac);
  if (int.length === degDigits + 2) {
    return sign * (Number(int.slice(0, degDigits)) + Number(int.slice(degDigits) + frac) / 60);
  }
  if (int.length === degDigits + 4) {
    return (
      sign *
      (Number(int.slice(0, degDigits)) +
        Number(int.slice(degDigits, degDigits + 2)) / 60 +
        Number(int.slice(degDigits + 2) + frac) / 3600)
    );
  }
  return sign * Number(int + frac);
}

/** Parse a JMA `cod` hypocenter string. Routine bulletins give decimal degrees
 *  (`+36.0+140.1-70000/`); the VXSE61 "顕著な地震の震源要素更新" hypocenter-element update
 *  gives sexagesimal degrees+minutes (`+3559.9+14005.7-68000/` = 35°59.9′N 140°05.7′E).
 *  Both are ISO 6709 — reading either as a raw decimal put lat/lon out of range and
 *  red-lined derive's validate gate for the whole feed (2026-08-22). Depth is metres. */
export function parseJmaCod(cod: string): { lat: number; lon: number; depthKm: number | null } | null {
  const m = /([+-][\d.]+)([+-][\d.]+)([+-]\d+)?/.exec(cod ?? '');
  if (!m) return null;
  const lat = iso6709(m[1]!, 2);
  const lon = iso6709(m[2]!, 3);
  if (lat == null || lon == null) return null;
  const depthM = m[3] != null ? num(m[3]) : null;
  return { lat, lon, depthKm: depthM != null ? Math.abs(depthM) / 1000 : null };
}

/** Build JMA observations from a decoded list.json. JMA publishes several bulletins per
 *  quake under ONE `eid` — 震度速報 (intensity only, no hypocenter), 震源に関する情報,
 *  震源・震度情報, then a refined 顕著な地震の震源要素更新 for notable events — each a
 *  separate entry with its own `cod`. Emitting every bulletin made one feed flip-flop
 *  between differing solutions and churn a fresh revision every cycle (2026-08-22).
 *  Collapse to one observation per eid: the latest-issued (`ctt`, a sortable
 *  YYYYMMDDHHMMSS stamp) bulletin that actually carries a hypocenter. */
export function parseJmaList(list: unknown, providerId: string): RawObs[] {
  const best = new Map<string, Record<string, unknown>>();
  for (const e of Array.isArray(list) ? (list as Record<string, unknown>[]) : []) {
    if (!isRecord(e)) continue;
    const eid = idText(e['eid']);
    if (!eid || !parseJmaCod(idText(e['cod']))) continue; // skip 震度速報 (empty cod)
    const cur = best.get(eid);
    if (!cur || idText(e['ctt']) > idText(cur['ctt'])) best.set(eid, e);
  }
  const out: RawObs[] = [];
  for (const e of best.values()) {
    const c = parseJmaCod(idText(e['cod']))!;
    const t = parseUtcMs((e['at'] as string) ?? (e['rdt'] as string));
    if (t == null) continue;
    out.push({
      provider: providerId, providerEventId: idText(e['eid']), eventTimeMs: t,
      providerUpdatedMs: parseUtcMs(e['rdt'] as string), status: null, lat: c.lat, lon: c.lon,
      depth: c.depthKm, mag: num(e['mag']), magType: 'Mj',
      place: str(e['en_anm']) || str(e['anm']) || null, knownAliasIds: [], fields: flattenScalars(e),
    });
  }
  return out;
}

const jma: CustomAdapter = async (cfg) =>
  parseJmaList(JSON.parse(await getText(cfg.base, { timeoutMs: 12_000, retries: 2 })), cfg.id);

/** What one SSN answer may hold: its items (SSN lists its last 15), the characters of one, and of a title. */
const SSN_MAX_ITEMS = 1_000;
const SSN_MAX_ITEM_CHARS = 16 * 1024;
const SSN_MAX_TITLE_CHARS = 512;

/** An SSN item title: "4.2, 188 km al SUROESTE de  MAPASTEPEC, CHIS", or for a quick solution "Preliminar: M 4.4, 85 km
 *  al SUROESTE de MAPASTEPEC, CHIS" (FEED-5: before 2026-10-04 such a title gave no magnitude and the whole title as
 *  the place). A preliminary item is published as `automatic` and superseded by the reviewed one (preliminary.ts).
 *  Read up to SSN_MAX_TITLE_CHARS. */
export function mexicoTitle(text: string): { mag: number | null; place: string | null; preliminary: boolean } {
  const title = clip(text, SSN_MAX_TITLE_CHARS);
  const trimmed = title.trim();
  if (/^Preliminar\b/i.test(trimmed)) {
    const head = /^Preliminar\b[\s:]*(?:M\s*)?([\d.]+)\s*,/i.exec(trimmed);
    if (!head) return { mag: null, place: trimmed, preliminary: true };
    return { mag: num(head[1]), place: trimmed.slice(head[0].length).trim() || null, preliminary: true };
  }
  return { mag: num(/^([\d.]+)/.exec(title)?.[1]), place: title.replace(/^[\d.]+,\s*/, '') || null, preliminary: false };
}

// --- Mexico: SSN/UNAM (RSS; local time America/Mexico_City = UTC-6, no DST) ---
export function parseSsnRss(xml: string, providerId: string, onSkip?: () => void): RawObs[] {
  const out: RawObs[] = [];
  for (const it of blocks(xml, '<item>', '</item>', { maxItems: SSN_MAX_ITEMS, maxChars: SSN_MAX_ITEM_CHARS, onSkip })) {
    const lat = num(between(it, '<geo:lat>', '<'));
    const lon = num(between(it, '<geo:long>', '<'));
    const desc = between(it, '<description>', '</description>') ?? '';
    const local = /Fecha:\s*([\d-]+ [\d:]+)/.exec(desc)?.[1] ?? null;
    const t = local ? shiftUtc(local, -6) : null;
    if (lat == null || lon == null || t == null) continue;
    const title = clip(htmlDecode(between(it, '<title>', '<') ?? ''), SSN_MAX_TITLE_CHARS);
    const head = mexicoTitle(title);
    out.push({
      provider: providerId, providerEventId: `${local!.replace(/[ :]/g, '')}_${lat}_${lon}`, eventTimeMs: t,
      providerUpdatedMs: null, status: head.preliminary ? 'automatic' : null, lat, lon, depth: num(/Profundidad:\s*([\d.]+)/.exec(desc)?.[1]),
      mag: head.mag, magType: null, place: head.place,
      knownAliasIds: [], fields: { title, description: stripTags(desc, ' ').replace(/\s+/g, ' ').trim() },
    });
  }
  return out;
}

const mexico: CustomAdapter = async (cfg, _nowMs, _window, onSkip) =>
  parseSsnRss(await getText(cfg.base, { timeoutMs: 12_000, retries: 2, maxBytes: BODY_CAPS.page }), cfg.id, onSkip);

// --- Portugal + Azores: IPMA (UTC times; areas 3=Azores, 7=mainland; magnitud -99 = none) ---
const ipma: CustomAdapter = async (cfg) => {
  const out: RawObs[] = [];
  const areas = ['3', '7'];
  let failed = 0;
  let lastErr: unknown = null;
  for (const area of areas) {
    let list: Record<string, unknown>[] = [];
    try {
      list = (JSON.parse(await getText(`${cfg.base}${area}.json`, { timeoutMs: 12_000, retries: 1 })) as { data?: Record<string, unknown>[] }).data ?? [];
    } catch (e) {
      failed++;
      lastErr = e;
      continue;
    }
    for (const e of list) {
      const lat = num(e['lat']);
      const lon = num(e['lon']);
      const t = parseUtcMs(e['time'] as string);
      if (lat == null || lon == null || t == null) continue;
      const mag = num(e['magnitud']);
      out.push({
        provider: cfg.id, providerEventId: idText(e['sismoId'] || `${str(e['time'])}_${lat}_${lon}`), eventTimeMs: t,
        providerUpdatedMs: parseUtcMs(e['dataUpdate'] as string), status: null, lat, lon, depth: num(e['depth']),
        mag: mag != null && mag > -90 ? mag : null, magType: str(e['magType']) || null,
        place: str(e['obsRegion']) || null, knownAliasIds: [], fields: flattenScalars(e),
      });
    }
  }
  if (failed === areas.length) throw everyRequestFailed(cfg.id, failed, lastErr);
  return out.filter((o) => o.providerEventId);
};

// --- Peru: IGP (one JSON file per year; fecha_utc has the date, hora_utc the time-of-day) ---
const igp: CustomAdapter = async (cfg, nowMs, window) => {
  const endMs = window ? window.endMs : nowMs;
  // Live: the years of the live lookback, so on 1-2 January the previous year's file is read too (FEED-PROV-L2: before,
  // only the current year's, and a 31 December event IGP published or revised after midnight UTC was never fetched
  // live). aggregate keeps only the rows inside its hot window, so the older file's other rows are dropped there.
  const startMs = window ? window.startMs : nowMs - QUERY_LOOKBACK_MS;
  const out: RawObs[] = [];
  let failed = 0;
  let lastErr: unknown = null;
  const firstYear = new Date(startMs).getUTCFullYear();
  const lastYear = new Date(endMs).getUTCFullYear();
  // Every year the live lookback or the backfill window spans (each is one file).
  for (let year = firstYear; year <= lastYear; year++) {
    let list: Record<string, unknown>[] = [];
    try {
      const j = JSON.parse(await getText(`${cfg.base}${year}`, { timeoutMs: 15_000, retries: 2 }));
      list = Array.isArray(j) ? j : [];
    } catch (e) {
      failed++;
      lastErr = e;
      continue;
    }
    for (const e of list) {
      const lat = num(e['latitud']);
      const lon = num(e['longitud']);
      const dstr = idText(e['fecha_utc']).slice(0, 10);
      const tstr = idText(e['hora_utc']).slice(11, 19);
      const t = dstr ? parseUtcMs(`${dstr}T${tstr || '00:00:00'}Z`) : null;
      if (lat == null || lon == null || t == null) continue;
      // In a backfill window keep only in-range events, so overflow reflects the window, not the year.
      if (window && (t < startMs - 60_000 || t > endMs + 60_000)) continue;
      out.push({
        provider: cfg.id, providerEventId: idText(e['codigo']), eventTimeMs: t,
        providerUpdatedMs: parseUtcMs(e['updatedAt'] as string), status: null, lat, lon, depth: num(e['profundidad']),
        mag: num(e['magnitud']), magType: str(e['tipomagnitud']) || null, place: str(e['referencia']) || null,
        knownAliasIds: [], fields: flattenScalars(e),
      });
    }
  }
  if (failed === lastYear - firstYear + 1) throw everyRequestFailed(cfg.id, failed, lastErr);
  return out.filter((o) => o.providerEventId);
};

// --- Egypt: ENSN/NRIAG (RSS of a Nanometrics Athena site; times UTC) ---
// Until 2026-07-29 12:06 UTC the registry read https://ensn.nriag.sci.eg/earthquakes.json (`data.earthquakes`, ids like
// 53884). The site then moved to Athena: that URL still answers 200, with only `data.page.stations` and an empty
// `eventCriterias`, so the source looked healthy with no rows for 67 days (issue #59). The site's own feed is
// /en/events/feed.rss: the last 30 events (about a week), one <item> per event, the event's Athena id in <link>
// (/en/events/1355/summary) and its values in a table inside <description> (checked 2026-10-06).
export function parseEnsnRss(xml: string, providerId: string, onSkip?: () => void): RawObs[] {
  const out: RawObs[] = [];
  for (const it of rssItems(xml, onSkip)) {
    const link = (between(it, '<link>', '<') ?? '').trim();
    const id = /\/events\/(\d+)\b/.exec(link)?.[1] ?? '';
    const desc = between(it, '<description>', '</description>') ?? '';
    const html = desc.replace(/^\s*<!\[CDATA\[/, '').replace(/\]\]>\s*$/, '');
    const cell = (label: string): string | null => {
      const head = new RegExp(`<th>\\s*${label}:\\s*</th>\\s*<td>`).exec(html);
      const v = head ? between(html.slice(head.index), '<td>', '</td>') : null;
      return v == null ? null : htmlDecode(stripTags(v.replace(/&nbsp;/g, ' '))).trim() || null;
    };
    const title = htmlDecode((/<title>([^<]*)<\/title>/.exec(it)?.[1] ?? '').trim());
    // The table's cells; the title ("2026-10-05 21:35:29.470; 27.7223°N, 34.5987°E; 2.16 Ml; …") when one is missing.
    const parts = title.split(';').map((x) => x.trim());
    const rawTime = clip(cell('Time') ?? parts[0] ?? '', MAX_FIELD_CHARS);
    const time = /UTC$/i.test(rawTime) ? rawTime.slice(0, -3).trimEnd() : rawTime;
    const pos = clip(cell('Position') ?? parts[1] ?? '', MAX_FIELD_CHARS);
    const ll = /^\s*(\d{1,3}(?:\.\d{0,20})?)\s{0,3}°?\s{0,3}([NS])\s{0,3},\s{0,3}(\d{1,3}(?:\.\d{0,20})?)\s{0,3}°?\s{0,3}([EW])/i.exec(pos);
    const t = parseUtcMs(time);
    if (!id || !ll || t == null) continue;
    const lat = Number(ll[1]) * (ll[2]!.toUpperCase() === 'S' ? -1 : 1);
    const lon = Number(ll[3]) * (ll[4]!.toUpperCase() === 'W' ? -1 : 1);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const magText = clip(cell('Magnitude') ?? parts[2] ?? '', MAX_FIELD_CHARS);
    const mag = /^(-?[\d.]+)\s*([A-Za-z][\w]*)?/.exec(magText);
    const name = ensnOrigin(html);
    const place = cell('Place');
    const major = cell('Major Place');
    const depth = cell('Depth');
    out.push({
      provider: providerId, providerEventId: id, eventTimeMs: t, providerUpdatedMs: null, status: null, lat, lon,
      depth: num(/^(-?[\d.]+)/.exec(clip(depth ?? '', MAX_FIELD_CHARS))?.[1]), mag: num(mag?.[1]), magType: mag?.[2] ?? null,
      // As before the move: the "km from a major place" line first (the old JSON's nearestMajorPlace), else the place.
      place: major ?? place, knownAliasIds: [],
      fields: { link, title, event: name?.name ?? null, origin_id: name?.id ?? null, time, position: pos, place, major_place: major, depth, magnitude: magText || null },
    });
  }
  return out;
}

/** The first link of an ENSN table that leads to an origin (`<a href="/en/origins/2091/event">20261223-1</a>`): the
 *  origin's id and the event's name. */
function ensnOrigin(html: string): { id: string; name: string } | null {
  for (let at = html.indexOf('<a '); at >= 0; ) {
    const end = html.indexOf('>', at);
    if (end < 0) break;
    const id = /href="[^"]*\/origins\/(\d+)\/event"/.exec(clip(html.slice(at, end), MAX_TEXT_CHARS))?.[1];
    const next = html.indexOf('<', end + 1);
    if (id && next > end + 1 && html.startsWith('</a>', next)) return { id, name: html.slice(end + 1, next).trim() };
    at = html.indexOf('<a ', end + 1);
  }
  return null;
}

const egypt: CustomAdapter = async (cfg, _nowMs, _window, onSkip) =>
  parseEnsnRss(await getText(cfg.base, { timeoutMs: 12_000, retries: 2, maxBytes: BODY_CAPS.page }), cfg.id, onSkip);

// --- United Kingdom: BGS (RSS; pubDate is RFC822 in GMT/UTC) ---
export function parseBgsRss(xml: string, providerId: string, onSkip?: () => void): RawObs[] {
  const out: RawObs[] = [];
  for (const it of rssItems(xml, onSkip)) {
    const lat = num(/<geo:lat>([^<]+)</.exec(it)?.[1]);
    const lon = num(/<geo:long>([^<]+)</.exec(it)?.[1]);
    const pub = /<pubDate>([^<]+)</.exec(it)?.[1];
    const t = pub ? Date.parse(`${clip(pub, MAX_FIELD_CHARS)} GMT`) : NaN;
    if (lat == null || lon == null || !Number.isFinite(t)) continue;
    const desc = htmlDecode(between(it, '<description>', '</description>') ?? '');
    const text = clip(desc, MAX_TEXT_CHARS);
    const link = /<link>([^<]+)</.exec(it)?.[1] ?? '';
    out.push({
      provider: providerId, providerEventId: /(\d{14})/.exec(link)?.[1] ?? `${t}_${lat}_${lon}`, eventTimeMs: t,
      providerUpdatedMs: null, status: null, lat, lon, depth: num(/Depth:\s*([\d.]+)/.exec(text)?.[1]),
      mag: num(/Magnitude:\s*([\d.]+)/.exec(text)?.[1]), magType: null,
      place: (/Location:\s*([^;]+)/.exec(text)?.[1] ?? '').trim() || null, knownAliasIds: [],
      fields: { title: htmlDecode(/<title>([^<]+)</.exec(it)?.[1] ?? ''), description: desc.trim() },
    });
  }
  return out;
}

const bgs: CustomAdapter = async (cfg, _nowMs, _window, onSkip) =>
  parseBgsRss(await getText(cfg.base, { timeoutMs: 12_000, retries: 2, maxBytes: BODY_CAPS.page }), cfg.id, onSkip);

/** Extract the first balanced {...} object after a marker (for JS-wrapped JSON, e.g. IGN). */
function jsonObjectAfter(src: string, marker: string): string | null {
  const at = src.indexOf(marker);
  if (at < 0) return null;
  const start = src.indexOf('{', at);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < src.length; i++) {
    const ch = src[i]!;
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  return null;
}

// --- Spain: IGN (JS-wrapped GeoJSON; `dias30` = 30-day superset; `fecha` is UTC) ---
const ign: CustomAdapter = async (cfg) => {
  const js = await getText(cfg.base, { timeoutMs: 15_000, retries: 2, maxBytes: BODY_CAPS.page });
  // A file without a readable `dias30` is a failed fetch, not an empty list (FEED-PROV-L3: it read as ok with 0 rows).
  const objText = jsonObjectAfter(js, 'dias30');
  if (!objText) throw new Error(`${cfg.id}: no dias30 object in the answer (${js.length} bytes)`);
  let fc: { features?: { geometry?: { coordinates?: number[] }; properties?: Record<string, unknown> }[] };
  try {
    fc = JSON.parse(objText);
  } catch (e) {
    throw new Error(`${cfg.id}: dias30 does not parse: ${e instanceof Error ? e.message : String(e)}`);
  }
  const out: RawObs[] = [];
  for (const f of fc.features ?? []) {
    const p = f.properties ?? {};
    const c = f.geometry?.coordinates ?? [];
    const lat = num(c[1]);
    const lon = num(c[0]);
    const t = parseUtcMs(p['fecha'] as string);
    if (lat == null || lon == null || t == null) continue;
    out.push({
      provider: cfg.id, providerEventId: idText(p['evid']), eventTimeMs: t, providerUpdatedMs: null,
      status: null, lat, lon, depth: num(p['depth']), mag: num(p['mag']), magType: str(p['magtype']) || null,
      place: str(p['loc'])?.trim() || null, knownAliasIds: [], fields: flattenScalars(p),
    });
  }
  return out.filter((o) => o.providerEventId);
};

// --- Iceland: IMO "Quakes API" (clean GeoJSON, `time` already UTC, supports a time window) ---
const imo: CustomAdapter = async (cfg, nowMs, window) => {
  const startMs = window ? window.startMs : nowMs - QUERY_LOOKBACK_MS;
  const endMs = window ? window.endMs : nowMs;
  const start = new Date(startMs).toISOString().slice(0, 19);
  const end = new Date(endMs).toISOString().slice(0, 19);
  // Live keeps every micro-quake; backfill applies backfill.minmag (Iceland's M<1 swarm
  // seismicity is enormous — an unfiltered 3-year backfill would dwarf the whole feed).
  const sizeMin = window ? (cfg.backfill?.minmag ?? -3) : -3;
  const url = `${cfg.base}?start_time=${start}&end_time=${end}&size_min=${sizeMin}&format=json`;
  const j = JSON.parse(await getText(url, { timeoutMs: 15_000, retries: 2 })) as {
    features?: { geometry?: { coordinates?: number[] }; properties?: Record<string, unknown> }[];
  };
  const out: RawObs[] = [];
  for (const f of j.features ?? []) {
    const p = f.properties ?? {};
    const c = f.geometry?.coordinates ?? [];
    const lat = num(c[1]);
    const lon = num(c[0]);
    const t = parseUtcMs(p['time'] as string);
    if (lat == null || lon == null || t == null) continue;
    out.push({
      provider: cfg.id, providerEventId: idText(p['event_id']), eventTimeMs: t,
      providerUpdatedMs: parseUtcMs(p['updated_time'] as string),
      status: p['evaluation_mode'] === 'manual' ? 'reviewed' : 'automatic', lat, lon, depth: num(p['depth']),
      mag: num(p['magnitude']), magType: str(p['magnitude_type']) || null, place: str(p['region']) || null,
      knownAliasIds: [], fields: flattenScalars(p),
    });
  }
  return out.filter((o) => o.providerEventId);
};

// --- Indonesia: BMKG (two latest-N JSON feeds; `DateTime` is UTC; needs a desktop UA) ---
const bmkg: CustomAdapter = async (cfg) => {
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
  const out: RawObs[] = [];
  const seen = new Set<string>();
  const files = ['gempaterkini.json', 'gempadirasakan.json'];
  let failed = 0;
  let lastErr: unknown = null;
  for (const file of files) {
    let list: Record<string, unknown>[] = [];
    try {
      const j = JSON.parse(await getText(`${cfg.base}${file}`, { timeoutMs: 12_000, retries: 2, ua: UA })) as { Infogempa?: { gempa?: unknown } };
      const g = j.Infogempa?.gempa;
      list = Array.isArray(g) ? (g as Record<string, unknown>[]) : g ? [g as Record<string, unknown>] : [];
    } catch (e) {
      failed++;
      lastErr = e;
      continue;
    }
    for (const e of list) {
      const t = parseUtcMs(e['DateTime'] as string);
      const ll = idText(e['Coordinates']).split(',');
      const lat = num(ll[0]);
      const lon = num(ll[1]);
      if (t == null || lat == null || lon == null) continue;
      // No native event id → derive a stable one from the UTC origin time (second resolution).
      const id = `bmkg:${new Date(t).toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        provider: cfg.id, providerEventId: id, eventTimeMs: t, providerUpdatedMs: null, status: null,
        lat, lon, depth: num(idText(e['Kedalaman']).replace(/[^\d.]/g, '')), mag: num(e['Magnitude']),
        magType: null, place: str(e['Wilayah']) || null, knownAliasIds: [], fields: flattenScalars(e),
      });
    }
  }
  if (failed === files.length) throw everyRequestFailed(cfg.id, failed, lastErr);
  return out;
};

// --- Argentina: INPRES (bespoke <lista><item> XML; `idSismo` is 14-digit UTC YYYYMMDDHHMMSS) ---
export function parseInpres(xml: string, providerId: string, onSkip?: () => void): RawObs[] {
  const out: RawObs[] = [];
  for (const it of rssItems(xml, onSkip)) {
    const tag = (n: string): string | null => (between(it, `<${n}>`, '<') ?? '').trim() || null;
    const id = tag('idSismo') ?? '';
    const lat = num(tag('latitud'));
    const lon = num(tag('longitud'));
    const t = /^\d{14}$/.test(id)
      ? parseUtcMs(`${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}T${id.slice(8, 10)}:${id.slice(10, 12)}:${id.slice(12, 14)}Z`)
      : null;
    if (lat == null || lon == null || t == null) continue;
    out.push({
      provider: providerId, providerEventId: id, eventTimeMs: t, providerUpdatedMs: null, status: null,
      lat, lon, depth: num(tag('prof')), mag: num(tag('mg')), magType: null, place: tag('prov'), knownAliasIds: [],
      fields: flattenScalars({ idSismo: id, prof: tag('prof'), mg: tag('mg'), prov: tag('prov'), fecha: tag('fecha'), hora: tag('hora') } as Record<string, unknown>),
    });
  }
  return out.filter((o) => o.providerEventId);
}

const inpres: CustomAdapter = async (cfg, _nowMs, _window, onSkip) =>
  parseInpres(await getText(cfg.base, { timeoutMs: 12_000, retries: 2, maxBytes: BODY_CAPS.page }), cfg.id, onSkip);

// --- Australia: Geoscience Australia (RSS; times UTC; georss:point = "lat lon") ---
// Until 2026-07-30 the item's <description> was the origin time alone and <summary> held "Depth 17.6km, …"; since then
// <description> is a sentence: `A magnitude 5.0 Mw earthquake has occurred in "South of Fiji Islands" at a depth of
// 507 km at 05/10/2026 08:22:58 (UTC) at 2026-10-05T20:22:58.269Z(UTC)` (the first time is on a 12-hour clock without
// AM/PM: only the ISO time is read) and the title carries the magnitude type ("Magnitude 5.0 Mw, …"). Both shapes parse;
// with the old parser every new item lost its time, so the source returned no rows from 07-30 (issue #59).
export function parseGaRss(xml: string, providerId: string, onSkip?: () => void): RawObs[] {
  const out: RawObs[] = [];
  for (const it of rssItems(xml, onSkip)) {
    const id = (/<link>([^<]+)</.exec(it)?.[1] ?? '').split('/').pop()?.trim() ?? '';
    const pt = (/<georss:point>([^<]+)</.exec(it)?.[1] ?? '').trim().split(/\s+/);
    const lat = num(pt[0]);
    const lon = num(pt[1]);
    const desc = htmlDecode((/<description>([^<]+)</.exec(it)?.[1] ?? '').trim());
    const text = clip(desc, MAX_TEXT_CHARS);
    const iso = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/.exec(text)?.[1];
    const t = parseUtcMs(iso ?? text.replace(/\(UTC\)/i, '').trim());
    if (!id || lat == null || lon == null || t == null) continue;
    const title = htmlDecode(/<title>([^<]+)</.exec(it)?.[1] ?? '');
    const heading = clip(title, MAX_TEXT_CHARS);
    const summary = htmlDecode(between(it, '<summary>', '</summary>') ?? '').trim();
    // "Magnitude 5.0 Mw, …": the type is optional, and one run of spaces leads to it or to the comma.
    const head = /^Magnitude\s*([\d.]+)\s*(?:([A-Za-z]\w*)\s*)?,\s*/i.exec(heading);
    const quoted = /occurred in "([^"]+)"/.exec(text)?.[1];
    out.push({
      provider: providerId, providerEventId: id, eventTimeMs: t, providerUpdatedMs: null, status: null,
      lat, lon, depth: num(/depth of\s*([\d.]+)\s*km/i.exec(text)?.[1] ?? /Depth\s*([\d.]+)\s*km/i.exec(clip(summary, MAX_TEXT_CHARS))?.[1]),
      mag: num(head?.[1] ?? /Magnitude\s*([\d.]+)/i.exec(heading)?.[1]), magType: head?.[2] ?? null,
      place: (head ? title.slice(head[0].length) : title).trim() || quoted || null, knownAliasIds: [],
      fields: { title, description: desc, ...(summary ? { summary } : {}) },
    });
  }
  return out;
}

const ga: CustomAdapter = async (cfg, _nowMs, _window, onSkip) =>
  parseGaRss(await getText(cfg.base, { timeoutMs: 12_000, retries: 2, maxBytes: BODY_CAPS.page }), cfg.id, onSkip);

// --- Costa Rica: OVSICORI-UNA (Leaflet L.marker JS; "Fecha y Hora Local" is UTC-6, no DST) ---
/** What follows the opening tag of the cell after a popup's label cell (`label` matches `…:</td>`, spaces and `<td`),
 *  or null. */
function cellAfter(popup: string, label: RegExp): string | null {
  const m = label.exec(popup);
  const open = m ? popup.indexOf('>', m.index + m[0].length) : -1;
  return open < 0 ? null : popup.slice(open + 1);
}
/** The text of such a cell up to its `</td>`, '' with none. */
const toCellEnd = (rest: string | null): string => (rest == null ? '' : between(`<td>${rest}`, '<td>', '</td>') ?? '');

export function parseOvsicori(html: string, providerId: string, onSkip?: () => void): RawObs[] {
  const out: RawObs[] = [];
  // What stands before the first marker, then one part per marker.
  const markers = html.split('L.marker([', MAX_ITEMS + 2);
  if (markers.length > MAX_ITEMS + 1) throw tooManyItems();
  for (const marker of markers.slice(1)) {
    const head = /^(-?\d+(?:\.\d*)?),(-?\d+(?:\.\d*)?)\],\{icon:\s*eq(\d+)\}\)\.bindPopup\('/.exec(clip(marker, MAX_FIELD_CHARS));
    if (!head) continue;
    const end = marker.indexOf("',{minWidth", head[0].length);
    if (end < 0) continue;
    if (end - head[0].length > MAX_ITEM_CHARS) {
      onSkip?.();
      continue;
    }
    const popup = marker.slice(head[0].length, end);
    const lat = num(head[1]);
    const lon = num(head[2]); // already signed (west negative) in the marker array
    const id = head[3]!;
    const value = (label: RegExp, pattern: RegExp): string | undefined => pattern.exec(clip(cellAfter(popup, label) ?? '', MAX_FIELD_CHARS))?.[1];
    const local = value(/Fecha y Hora Local:<\/td>\s*<td/, /^([\d-]+ [\d:]+)</);
    const t = local ? shiftUtc(local, -6) : null;
    if (lat == null || lon == null || t == null) continue;
    out.push({
      provider: providerId, providerEventId: id, eventTimeMs: t, providerUpdatedMs: null,
      status: value(/Revisado:<\/td>\s*<td/i, /^\s*(y)\s*</i) ? 'reviewed' : 'automatic',
      lat, lon, depth: num(value(/Prof\.\s*\[km\]:<\/td>\s*<td/, /^([\d.]+)</)),
      mag: num(value(/Magnitud:<\/td>\s*<td/, /^([\d.]+)</)), magType: null,
      place: htmlDecode(toCellEnd(cellAfter(popup, /Ubicacion:<\/td>\s*<td/)).trim()) || null,
      knownAliasIds: [],
      fields: flattenScalars({ eqid: id, fecha_local: local, autor: toCellEnd(cellAfter(popup, /Autor:<\/td>\s*<td/)).trim() } as Record<string, unknown>),
    });
  }
  return out.filter((o) => o.providerEventId);
}

const ovsicori: CustomAdapter = async (cfg, _nowMs, _window, onSkip) =>
  parseOvsicori(await getText(cfg.base, { timeoutMs: 15_000, retries: 2, maxBytes: BODY_CAPS.page }), cfg.id, onSkip);

// --- Ecuador: IG-EPN "Últimos 50 eventos" HTML table (13 cols; cell[11] = Fecha UTC) ---
export function parseIgepn(html: string, providerId: string, onSkip?: () => void): RawObs[] {
  const out: RawObs[] = [];
  for (const row of tableRows(html, onSkip)) {
    const c = rowCells(row).map((x) => stripTags(x).trim());
    if (c.length < 13 || !/^\d+$/.test(c[0]!)) continue;
    const t = parseUtcMs(clip(c[11]!, MAX_FIELD_CHARS));
    // "0.837° S", "79.643° W": the degrees, a few signs, the hemisphere.
    const latM = /^\s*(\d{1,3}(?:\.\d{0,20})?)[^\d.NSEWO]{0,8}([NS])/i.exec(clip(c[5]!, MAX_FIELD_CHARS));
    const lonM = /^\s*(\d{1,3}(?:\.\d{0,20})?)[^\d.NSEWO]{0,8}([EWO])/i.exec(clip(c[6]!, MAX_FIELD_CHARS));
    if (t == null || !latM || !lonM) continue;
    const lat = num(latM[1])! * (latM[2]!.toUpperCase() === 'S' ? -1 : 1);
    const lon = num(lonM[1])! * (/[WO]/i.test(lonM[2]!) ? -1 : 1);
    out.push({
      provider: providerId, providerEventId: c[1]!, eventTimeMs: t, providerUpdatedMs: null,
      status: /revisad/i.test(c[10] ?? '') ? 'reviewed' : 'automatic', lat, lon, depth: num(c[7]),
      mag: num(c[2]), magType: c[3] || null, place: c[8] || null, knownAliasIds: [],
      fields: flattenScalars({ evento: c[1], tipo_magnitud: c[3], region: c[8], ciudad: c[9], estado: c[10] } as Record<string, unknown>),
    });
  }
  return out.filter((o) => o.providerEventId);
}

const igepn: CustomAdapter = async (cfg, _nowMs, _window, onSkip) =>
  parseIgepn(await getText(cfg.base, { timeoutMs: 15_000, retries: 2, maxBytes: BODY_CAPS.page }), cfg.id, onSkip);

// --- Chile: CSN per-UTC-day HTML catalog (td[1] is already UTC; id from the informe href) ---
/** The rows of one day page whose id is not yet in `seen`; their ids are added to it. */
export function parseCsnDay(html: string, providerId: string, onSkip?: () => void, seen: Set<string> = new Set()): RawObs[] {
  const out: RawObs[] = [];
  for (const row of tableRows(html, onSkip)) {
    const c = rowCells(row);
    if (c.length < 5) continue;
    const id = /\/informes\/\d{4}\/\d{2}\/(\d+)\.html/.exec(c[0]!)?.[1];
    if (!id || seen.has(id)) continue;
    const t = parseUtcMs(clip(stripTags(c[1]!).trim(), MAX_FIELD_CHARS)); // td[1] = Fecha UTC
    const ll = clip(stripTags(c[2]!.replace(/<br\s*\/?>/gi, ' '), ' ').trim(), MAX_FIELD_CHARS).split(/\s+/);
    const lat = num(ll[0]);
    const lon = num(ll[1]);
    if (t == null || lat == null || lon == null) continue;
    seen.add(id);
    const magTxt = clip(stripTags(c[4]!, ' ').replace(/\s+/g, ' ').trim(), MAX_FIELD_CHARS);
    out.push({
      provider: providerId, providerEventId: id, eventTimeMs: t, providerUpdatedMs: null, status: null,
      lat, lon, depth: num(clip(c[3]!.replace(/[^\d.]/g, ''), MAX_FIELD_CHARS)), mag: num(/^([\d.]+)/.exec(magTxt)?.[1]),
      magType: magTxt.replace(/^[\d.]+\s*/, '') || null,
      place: htmlDecode(stripTags(c[0]!.split(/<br\s*\/?>/i)[1] ?? '').trim()) || null,
      knownAliasIds: [], fields: {},
    });
  }
  return out;
}

const csn: CustomAdapter = async (cfg, nowMs, window, onSkip) => {
  const out: RawObs[] = [];
  const seen = new Set<string>();
  const DAY = 86_400_000;
  // Live: today + yesterday (catches late/revised events near UTC midnight). Backfill: every
  // UTC day the window spans (each day is one page), newest-first, capped for safety.
  const days: number[] = [];
  if (window) {
    for (let ms = Math.floor(window.endMs / DAY) * DAY; ms >= window.startMs - DAY; ms -= DAY) days.push(ms);
    if (days.length > 40) days.length = 40;
  } else {
    days.push(nowMs, nowMs - DAY);
  }
  // One day page missing (today's just after midnight UTC) leaves the others' rows; all of them failing is an error.
  let failed = 0;
  let lastErr: unknown = null;
  for (const dms of days) {
    const d = new Date(dms);
    const y = d.getUTCFullYear();
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    let html: string;
    try {
      html = await getText(`${cfg.base}${y}/${mm}/${y}${mm}${dd}.html`, { timeoutMs: 12_000, retries: 1, maxBytes: BODY_CAPS.page });
    } catch (e) {
      failed++;
      lastErr = e;
      continue;
    }
    for (const row of parseCsnDay(html, cfg.id, onSkip, seen)) out.push(row);
  }
  if (days.length && failed === days.length) throw everyRequestFailed(cfg.id, failed, lastErr);
  return out;
};

// --- Taiwan: CWA (two S3 zip bundles of per-event XML; OriginTime carries +08:00) ---
/** The trimmed text of the first element of that local name, its tags with or without a namespace prefix, or null. */
function xmlTagText(xml: string, name: string): string | null {
  const open = new RegExp(`<(?:\\w+:)?${name}>`).exec(xml);
  if (!open) return null;
  const close = new RegExp(`</(?:\\w+:)?${name}>`, 'g');
  close.lastIndex = open.index + open[0].length;
  const end = close.exec(xml);
  return end ? xml.slice(open.index + open[0].length, end.index).trim() : null;
}

/** One report file of a bundle, or null when it names no event. */
export function parseCwaXml(xml: string, providerId: string): RawObs | null {
  const tag = (n: string): string | null => xmlTagText(xml, n);
  const t = parseUtcMs(clip(tag('OriginTime') ?? '', MAX_FIELD_CHARS)); // ISO with +08:00 → parseUtcMs converts to UTC
  const lat = num(tag('EpicenterLatitude'));
  const lon = num(tag('EpicenterLongitude'));
  // Stable id = the 16-digit event id in the Web URL. <EarthquakeNo> is a constant
  // placeholder (115000) for every E-A0016 report, so it can't be the id.
  const id = /\/details\/(\d+)/.exec(tag('Web') ?? '')?.[1] ?? tag('identifier') ?? '';
  if (t == null || lat == null || lon == null || !id) return null;
  return {
    provider: providerId, providerEventId: id, eventTimeMs: t, providerUpdatedMs: null, status: 'reviewed',
    lat, lon, depth: num(tag('FocalDepth')), mag: num(tag('MagnitudeValue')), magType: 'ML',
    place: tag('Location'), knownAliasIds: [],
    fields: flattenScalars({ identifier: tag('identifier'), magnitudeType: tag('MagnitudeType'), location: tag('Location'), reportContent: tag('ReportContent'), web: tag('Web') } as Record<string, unknown>),
  };
}

const cwa: CustomAdapter = async (cfg) => {
  const out: RawObs[] = [];
  const seen = new Set<string>();
  // BOTH bundles: E-A0015 = significant/felt, E-A0016 = small-area minor (only place the
  // frequent small quakes appear). Each is ~16 per-event XML files.
  const bundles = ['E-A0015-001.zip', 'E-A0016-001.zip'];
  let failed = 0;
  let lastErr: unknown = null;
  for (const file of bundles) {
    let files: Record<string, Uint8Array>;
    try {
      files = unzipBounded(await getBinary(`${cfg.base}${file}`, { timeoutMs: 20_000, retries: 2 }), (name) => /\.xml$/i.test(name));
    } catch (e) {
      failed++;
      lastErr = e;
      continue;
    }
    for (const name of Object.keys(files)) {
      const report = parseCwaXml(strFromU8(files[name]!), cfg.id);
      if (!report || seen.has(report.providerEventId)) continue;
      seen.add(report.providerEventId);
      out.push(report);
    }
  }
  if (failed === bundles.length) throw everyRequestFailed(cfg.id, failed, lastErr);
  return out.filter((o) => o.providerEventId);
};

// --- Austria: GeoSphere Austria (ex-ZAMG). A flat JSON array of the last ~14 days
//     WORLDWIDE; we keep only GeoSphere's own solutions (author === 'GeoSphere Austria')
//     — the re-served USGS/EMSC/INGV/GFZ rows already arrive from those sources direct.
//     `datetime_utc` is naive-UTC ISO (append 'Z'); reference_magnitude is [value, type]. ---
export function parseGeosphere(list: unknown, providerId: string): RawObs[] {
  const arr = Array.isArray(list) ? (list as Record<string, unknown>[]) : [];
  const out: RawObs[] = [];
  for (const e of arr) {
    if (!isRecord(e) || e['author'] !== 'GeoSphere Austria') continue;
    const t = parseUtcMs(`${str(e['datetime_utc'])}Z`);
    const lat = num(e['lat']);
    const lon = num(e['lon']);
    if (t == null || lat == null || lon == null) continue;
    const refMag = Array.isArray(e['reference_magnitude']) ? (e['reference_magnitude'] as unknown[]) : [];
    out.push({
      provider: providerId, providerEventId: idText(e['event_id']), eventTimeMs: t,
      providerUpdatedMs: null, status: e['is_verified'] === true ? 'reviewed' : 'automatic',
      lat, lon, depth: num(e['depth']), mag: num(refMag[0]), magType: str(refMag[1]) || null,
      place: str(e['region']) || str(e['epicenter']) || null, knownAliasIds: [], fields: flattenScalars(e),
    });
  }
  return out.filter((o) => o.providerEventId);
}

const geosphere: CustomAdapter = async (cfg) =>
  parseGeosphere(JSON.parse(await getText(cfg.base, { timeoutMs: 12_000, retries: 2 })), cfg.id);

// --- Turkey: KOERI / Kandilli quick determinations (lasteq.asp = English list, times
//     already in UTC, pure ASCII). Fixed-width text inside a single <pre>. No native
//     event id — synthesise one from the UTC origin second so re-issued rows fold as a
//     revision. `-.-` marks an absent magnitude; prefer Mw > ML > MD. ---
/** What one KOERI page may hold: data rows (it lists 500), and the characters of one line. */
const KOERI_MAX_ROWS = 1_000;
const KOERI_MAX_LINE_CHARS = 512;

export function parseKoeri(html: string, providerId: string, onSkip?: () => void): RawObs[] {
  // A page without its list is a failed fetch, not an empty one.
  const pre = firstBlock(html, 'pre', { maxChars: BODY_CAPS.cleartext });
  const out: RawObs[] = [];
  let rows = 0;
  for (const l of pre.split('\n')) {
    if (!/^\d{4}\.\d{2}\.\d{2} /.test(l)) continue;
    if (++rows > KOERI_MAX_ROWS) throw new AnswerTooLargeError(`answer over ${KOERI_MAX_ROWS} rows`);
    if (l.length > KOERI_MAX_LINE_CHARS) {
      onSkip?.();
      continue;
    }
    const s = (a: number, b?: number): string => l.slice(a, b).trim();
    const lat = num(s(21, 28));
    const lon = num(s(31, 38));
    const t = parseUtcMs(`${s(0, 10).replace(/\./g, '-')}T${s(11, 19)}Z`);
    if (lat == null || lon == null || t == null) continue;
    const md = s(55, 58), ml = s(60, 63), mw = s(65, 68);
    let mag: number | null = null;
    let magType: string | null = null;
    for (const [v, ty] of [[mw, 'Mw'], [ml, 'ML'], [md, 'MD']] as const) {
      const n = num(v);
      if (n != null) { mag = n; magType = ty; break; }
    }
    const sol = s(121);
    out.push({
      provider: providerId, providerEventId: `koeri-${s(0, 10).replace(/\./g, '')}${s(11, 19).replace(/:/g, '')}`,
      eventTimeMs: t, providerUpdatedMs: null, status: /revise|reviz/i.test(sol) ? 'reviewed' : 'automatic',
      lat, lon, depth: num(s(44, 49)), mag, magType,
      place: s(71, 113) || null, knownAliasIds: [], fields: { region: s(71, 113), solution: sol, MD: md, ML: ml, Mw: mw },
    });
  }
  return out;
}

const koeri: CustomAdapter = async (cfg, _nowMs, _window, onSkip) =>
  parseKoeri(await getText(cfg.base, { timeoutMs: 12_000, retries: 2, maxBytes: BODY_CAPS.page }), cfg.id, onSkip);

// --- Philippines: PHIVOLCS. Hand-authored HTML whose data rows link to per-event
//     bulletins; the bulletin FILENAME stamps the origin time in UTC, used for both the
//     timestamp and the dedup id (trailing _B1/_B2F = a bulletin revision of the same
//     event, under the same stamp). Cells: [PST datetime] [lat°N] [lon°E] [depth km]
//     [mag] [place]. magType lives only in the sub-bulletins, so it is left null. ---
/** PHIVOLCS's bulletin stamp, `YYYY_MMDD_HHMM` or, for most bulletins since about 2026-10-29, `YYYY_MMDD_HHMMSS`; the
 *  id is the stamp as the file gives it. Until 2026-11-16 only the minute form was read, so every bulletin with seconds
 *  was skipped: the page of 2026-11-16 listed 957 events of 2026-10-31 .. 11-16, 900 of them with seconds, and the feed
 *  held 3 to 11 PHIVOLCS events a day from 2026-10-30 against about 50 to 80 before. Two events of one minute also folded
 *  into one (FEED-PROV-L1): that page held 20 such minutes, each two events with their own bulletins, 16 to 1,675 km
 *  apart. The seconds keep those apart; two rows of one stamp still fold (a revision listed twice; B1 and B3F of
 *  2026_1105_180243 share the stamp). Minute-stamped bulletins keep their minute ids, so two of them in one minute still
 *  fold: the page gives nothing finer, and a suffix by row order or place would change an event's id when a later event
 *  is listed beside it. A quake whose B1 carried a minute stamp and whose later bulletin carries a seconds stamp of the
 *  same minute (the page then lists only the later one) is read under the seconds id; the Resolver joins that row to
 *  the event holding the minute id (config REVISED_ID_WINDOWS, Resolver.revisedIdPair). */
export function parsePhivolcs(html: string, providerId: string, onSkip?: () => void): RawObs[] {
  const out: RawObs[] = [];
  const seen = new Set<string>();
  // Split on the openers, not paired with their closers: a row without `</tr>` keeps its place.
  const parts = html.split(/<tr[ >]/i, PHIVOLCS_MAX_PARTS + 1);
  if (parts.length > PHIVOLCS_MAX_PARTS) throw new AnswerTooLargeError(`answer over ${PHIVOLCS_MAX_PARTS} rows`);
  for (const part of parts) {
    // A row's cells stand at its start; what follows the last row is the rest of the page.
    const row = clip(part, MAX_ITEM_CHARS);
    const bulletin = phivolcsBulletin(row);
    if (!bulletin) continue;
    const [, yyyy, mmdd, hhmm, ss] = bulletin.stamp;
    const id = `${yyyy}_${mmdd}_${hhmm}${ss ?? ''}`; // the UTC origin stamp; folds B1/B2 revisions
    if (seen.has(id)) continue;
    const tds = rowCells(row, true).map((cell) => htmlDecode(stripTags(cell, ' ')).replace(/\s+/g, ' ').trim());
    if (tds.length < 6) {
      if (row.length < part.length) onSkip?.();
      continue;
    }
    const lat = num(tds[1]);
    const lon = num(tds[2]);
    const t = parseUtcMs(`${yyyy}-${mmdd!.slice(0, 2)}-${mmdd!.slice(2)}T${hhmm!.slice(0, 2)}:${hhmm!.slice(2)}:${ss ?? '00'}Z`);
    if (lat == null || lon == null || t == null) continue;
    seen.add(id);
    out.push({
      provider: providerId, providerEventId: id, eventTimeMs: t, providerUpdatedMs: null, status: null,
      lat, lon, depth: num(tds[3]), mag: num(tds[4]), magType: null,
      place: tds[5] || null, knownAliasIds: [],
      fields: { datetime_local: tds[0]!, place: tds[5]!, bulletin: bulletin.file.split(/[\\/]/).pop() ?? '' },
    });
  }
  return out;
}

/** The most rows PHIVOLCS's page may hold (it listed 957 events, some 2 kB of markup each, on 2026-11-16). */
const PHIVOLCS_MAX_PARTS = 20_000;
const PHIVOLCS_FOLDER = '_Earthquake_Information';

/** The first link of a row to an event's bulletin, and the stamp in its name. */
function phivolcsBulletin(row: string): { file: string; stamp: RegExpExecArray } | null {
  const hrefs = /href="/gi;
  while (hrefs.exec(row)) {
    const end = row.indexOf('"', hrefs.lastIndex);
    if (end < 0) break;
    if (end - hrefs.lastIndex > MAX_TEXT_CHARS) continue;
    const file = row.slice(hrefs.lastIndex, end);
    const at = file.search(new RegExp(PHIVOLCS_FOLDER, 'i'));
    if (at < 0 || !/\.html$/i.test(file)) continue;
    const stamp = /(\d{4})_(\d{4})_(\d{4})(\d{2})?_/.exec(file.slice(at + PHIVOLCS_FOLDER.length));
    if (stamp) return { file, stamp };
  }
  return null;
}

const phivolcs: CustomAdapter = async (cfg, _nowMs, _window, onSkip) =>
  // dost.gov.ph serves its leaf without the GlobalSign intermediate: the registry pins it (providers/tls), verification on.
  parsePhivolcs(await getText(cfg.base, { timeoutMs: 20_000, retries: 2, ca: pinnedCa(cfg), maxBytes: BODY_CAPS.phivolcs }), cfg.id, onSkip);

// --- Alaska: AEC, the Alaska Earthquake Center (UAF). The JSON behind its public map
//     (earthquake.alaska.edu → eqMap2 main-config.js): a flat array of `{event:{…}}` rows,
//     ~14 days of Alaska and Aleutian events on both sides of the antimeridian, rewritten
//     every ~43 s, no update time. Automatic SeisComP solutions arrive within minutes as
//     `version` 1 / `magnitude_author` "scmag" (type "-"); analyst ones replace them as
//     `version` 2 / "analyst". `event_name` is the ComCat id (`aka2026…`), so the `usgs`
//     row of the same event is found by id (config COMCAT_ID_PROVIDERS). Rows from a stale
//     2025 block carry a timestamp in `magnitude_type` and "region name" as their type; the
//     live path's 7-day window drops them. Forward-only (no time-range query). ---
const AEC_UA = 'earthquakes-feed/0.1 (+https://earthquakes-feed.theshelter.app)';
/** AEC's placeholder types: "-" on automatic rows, "region name" on the stale block. */
const AEC_NO_TYPE = new Set(['-', 'region name']);

export function parseAec(list: unknown, providerId: string): RawObs[] {
  if (!Array.isArray(list)) throw new Error('aec: body is not a JSON array');
  const out: RawObs[] = [];
  for (const row of list as unknown[]) {
    const e = (row as { event?: unknown } | null)?.event;
    if (!e || typeof e !== 'object') continue;
    const ev = e as Record<string, unknown>;
    const id = idText(ev['event_name']).trim();
    const epoch = num(ev['event_time_epoch']); // UTC seconds with µs ("1790792249.93303")
    const lat = num(ev['lat']);
    const lon = num(ev['lng']);
    if (!id || epoch == null || lat == null || lon == null) continue;
    const version = num(ev['version']) ?? 0;
    const magType = typeof ev['magnitude_type'] === 'string' && /^[A-Za-z]{1,4}$/.test(ev['magnitude_type']) ? ev['magnitude_type'] : null;
    const type = typeof ev['event_type'] === 'string' ? ev['event_type'].trim() : '';
    // A placeholder type is no type: canonical `type` then defaults to "earthquake". Real
    // types ("earthquake", "quarry blast", "ice quake", "landslide") pass verbatim, as the
    // usgs rows of the same events publish ComCat's.
    const fields = flattenScalars({ ...ev, event_type: AEC_NO_TYPE.has(type.toLowerCase()) ? null : ev['event_type'] });
    out.push({
      provider: providerId,
      providerEventId: id,
      eventTimeMs: Math.round(epoch * 1000),
      providerUpdatedMs: null,
      status: version >= 2 || ev['magnitude_author'] === 'analyst' ? 'reviewed' : 'automatic',
      lat,
      lon,
      depth: num(ev['depth_km']),
      mag: num(ev['magnitude']),
      magType,
      place: str(ev['place_km']) || null,
      knownAliasIds: knownAliasIdsOf(providerId, id, fields),
      fields,
    });
  }
  return out;
}

const aec: CustomAdapter = async (cfg) =>
  // S3 serves anyone: an honest user agent, not the browser one. ~620 KB; a truncated body fails
  // JSON.parse and the provider fails open for this run.
  parseAec(JSON.parse(await getText(cfg.base, { timeoutMs: 15_000, retries: 2, ua: AEC_UA })), cfg.id);

export const CUSTOM_ADAPTERS: Record<string, CustomAdapter> = { afad, cenc, tmd, kagsr, ncs, jma, mexico, ipma, igp, egypt, bgs, ign, imo, bmkg, inpres, ga, ovsicori, igepn, csn, cwa, geosphere, koeri, phivolcs, aec };
