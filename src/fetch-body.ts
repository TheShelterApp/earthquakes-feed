/**
 * Every request to a source goes through here (the pinned-certificate path of src/custom.ts reads its own stream under
 * the same caps): the answer is read with a count of its decoded bytes, one deadline covers connect to last byte, and
 * redirects are followed by hand. The zip bundles a source serves are unpacked here too, under limits of their own.
 */

import { unzipSync } from 'fflate';

const MiB = 1024 * 1024;

/**
 * The most one answer may hold, decoded (fetch inflates a compressed body as it reads, so the count is of what the run
 * would hold), by the kind of source. The largest real answers, measured 2026-11-16: PHIVOLCS's page 1.9 MB, AEC's file
 * 0.76 MB, IMO's 30-day backfill window 0.6 MB, IGP's year file 0.58 MB; a full week of USGS or EMSC is 1.6 MB.
 */
export const BODY_CAPS = {
  /** FDSN live and sweep queries, the custom adapters' JSON and XML. */
  live: 16 * MiB,
  /** Deep history windows and statistics counts: a page of 20,000 GeoJSON features is about 24 MB. */
  history: 64 * MiB,
  /** The earliest-solutions collector: a whole UTC day with every origin, and one event with every version. One ComCat
   *  event with every superseded product is far larger than an ordinary answer: measured 2026-12-22, ci38457511
   *  (Ridgecrest M7.1) 14,577,793 bytes, the next largest found 5.5 to 6.9 MB; GEOFON's all-origins day 2023-02-06,
   *  0.78 MB. */
  firstSolutionsDay: 32 * MiB,
  firstSolutionsEvent: 32 * MiB,
  /** Any request that starts over plain http, whatever cap it asked for. */
  cleartext: MiB,
  /** RSS feeds and HTML or script pages. */
  page: 4 * MiB,
  phivolcs: 8 * MiB,
  /** One zip bundle as downloaded (CWA: about 60 kB). */
  zip: 4 * MiB,
} as const;

/** The most records one FDSN live or sweep answer may hold (a request asks for FETCH_LIMIT, 5,000). */
export const MAX_ANSWER_ROWS = 20_000;
/** Deep history's, above its largest page (providers/history.json `pageLimits`, 20,000). */
export const HISTORY_MAX_ANSWER_ROWS = 50_000;

/** An answer over its byte or record cap. The host did answer, so the message never reads as no answer (breaker.ts
 *  isNoAnswer). A walk that asks by time window treats it as a full page and asks for less. */
export class AnswerTooLargeError extends Error {
  override name = 'AnswerTooLargeError';
}

export const bodyTooLarge = (maxBytes: number): AnswerTooLargeError =>
  new AnswerTooLargeError(`body over ${maxBytes} bytes: the host answered, the read was stopped`);

export const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
/** An error answer's body is kept up to here and the rest is not read: its status is what matters. */
export const ERROR_BODY_BYTES = 64 * 1024;

/** The body, read with a running byte count. Past `maxBytes` the read is cancelled, and either what arrived up to there
 *  is returned (`truncate`) or the answer is refused. */
async function readCapped(res: Response, maxBytes: number, truncate: boolean): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (n + value.byteLength > maxBytes) {
      await reader.cancel().catch(() => undefined);
      if (!truncate) throw bodyTooLarge(maxBytes);
      parts.push(value.subarray(0, maxBytes - n));
      n = maxBytes;
      break;
    }
    n += value.byteLength;
    parts.push(value);
  }
  return Buffer.concat(parts, n);
}

/** Where a redirect leads. A request that is on https stays on https; one that started over http may move up to https. */
function redirectTarget(location: string, from: URL, status: number): URL {
  const to = new URL(location, from);
  if (to.protocol === 'https:' || (to.protocol === 'http:' && from.protocol === 'http:')) return to;
  throw new Error(`redirect (HTTP ${status}) to a non-https URL refused`);
}

export interface BoundedRequest {
  /** The whole request, every redirect hop and the body included. */
  timeoutMs: number;
  /** Decoded bytes of a 2xx body (BODY_CAPS). */
  maxBytes: number;
  headers?: Record<string, string>;
}

export interface BoundedResponse {
  status: number;
  headers: Headers;
  bytes: Uint8Array;
  latencyMs: number;
}

/** One GET. A 2xx body over the cap throws AnswerTooLargeError; any other status is returned with at most
 *  ERROR_BODY_BYTES of its body. */
export async function fetchBounded(url: string, opts: BoundedRequest): Promise<BoundedResponse> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs);
  const started = performance.now();
  try {
    let at = new URL(url);
    const maxBytes = at.protocol === 'http:' ? Math.min(opts.maxBytes, BODY_CAPS.cleartext) : opts.maxBytes;
    for (let hops = 0; ; hops++) {
      const res = await fetch(at.href, { signal: ctrl.signal, redirect: 'manual', headers: opts.headers });
      const location = REDIRECT_STATUSES.has(res.status) ? res.headers.get('location') : null;
      if (location != null) {
        await res.body?.cancel().catch(() => undefined);
        if (hops >= MAX_REDIRECTS) throw new Error(`more than ${MAX_REDIRECTS} redirects (HTTP ${res.status})`);
        at = redirectTarget(location, at, res.status);
        continue;
      }
      const ok = res.status >= 200 && res.status < 300;
      const bytes = await readCapped(res, ok ? maxBytes : Math.min(maxBytes, ERROR_BODY_BYTES), !ok);
      return { status: res.status, headers: res.headers, bytes, latencyMs: Math.round(performance.now() - started) };
    }
  } finally {
    clearTimeout(timer);
  }
}

/** fetchBounded with the body as text, decoded as res.text() does (UTF-8, a leading BOM dropped, a bad sequence
 *  replaced). */
export async function fetchTextBounded(url: string, opts: BoundedRequest): Promise<{ status: number; headers: Headers; body: string; latencyMs: number }> {
  const { status, headers, bytes, latencyMs } = await fetchBounded(url, opts);
  return { status, headers, body: new TextDecoder().decode(bytes), latencyMs };
}

/** What a zip bundle may hold. A CWA bundle has 16 files, 0.56 MB unpacked and 57 kB packed (measured 2026-12). */
export const ZIP_LIMITS = {
  entries: 64,
  entryBytes: MiB,
  totalBytes: 8 * MiB,
  packedBytes: 2 * MiB,
} as const;

/** Unpack the entries of a zip whose names `wanted` accepts. The entry count, each declared size and the declared and
 *  packed totals are checked before an entry is allocated; past a limit the whole bundle is refused. A deflated entry
 *  that holds more than it declares is cut at the declared size.
 *  fflate checks each entry against the archive before the filter sees it, an entry nobody wants too: its compressed
 *  bytes lie inside the archive, and a deflated one declares at most 1032 times their number (the most DEFLATE can
 *  expand). A bundle that fails this is refused as invalid zip data. Every refusal's message starts with `zip: `. */
export function unzipBounded(zip: Uint8Array, wanted: (name: string) => boolean): Record<string, Uint8Array> {
  let entries = 0;
  let total = 0;
  let packed = 0;
  try {
    return unzipSync(zip, {
      // A throw, not `false`: the archive's directory says how many entries there are, and the loop must end here.
      filter: (f) => {
        if (++entries > ZIP_LIMITS.entries) throw new Error(`zip: over ${ZIP_LIMITS.entries} entries`);
        if (!wanted(f.name)) return false;
        // A stored entry is copied at its packed size, whatever size it declares.
        const size = f.compression === 0 ? Math.max(f.size, f.originalSize) : f.originalSize;
        total += size;
        packed += f.size;
        if (size > ZIP_LIMITS.entryBytes) throw new Error(`zip: an entry over ${ZIP_LIMITS.entryBytes} bytes`);
        if (total > ZIP_LIMITS.totalBytes) throw new Error(`zip: over ${ZIP_LIMITS.totalBytes} bytes unpacked`);
        if (packed > ZIP_LIMITS.packedBytes) throw new Error(`zip: over ${ZIP_LIMITS.packedBytes} bytes packed`);
        return true;
      },
    });
  } catch (e) {
    // fflate's own errors carry a numeric code, and their messages do not say that a zip is at fault.
    if (typeof (e as { code?: unknown }).code !== 'number') throw e;
    throw new Error(`zip: ${(e as Error).message}`, { cause: e });
  }
}
