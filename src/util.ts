import { existsSync, readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { CATALOGUE_MIRRORS, CATALOGUE_MIRROR_ID_PREFIX, COMCAT_ID_PREFIX, COMCAT_NATIVE_ID_PREFIX, COMCAT_PROVIDER } from './config.js';
import { BODY_CAPS, fetchTextBounded } from './fetch-body.js';

export const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;

/** The window a report's timestamps must lie in, both ends included. History reads old events, so it is wide. */
export const TIME_MIN_MS = Date.UTC(1800, 0, 1);
export const TIME_MAX_MS = Date.UTC(2100, 0, 1);
/** False for NaN and the infinities too. */
export const inTimeWindow = (ms: number): boolean => ms >= TIME_MIN_MS && ms <= TIME_MAX_MS;

const windowed = (ms: number): number | null => (inTimeWindow(ms) ? ms : null);

/** Parse a seismic timestamp to whole epoch-ms, assuming UTC when no zone is present. Null for a value that is neither
 *  a string nor a number, does not parse, or lies outside the time window. A numeric value is epoch-ms, rounded. */
export function parseUtcMs(v: unknown): number | null {
  if (typeof v === 'number') return windowed(Math.round(v));
  if (typeof v !== 'string') return null;
  let t = v.trim();
  if (!t) return null;
  // Slash dates (SCEDC: 2026/07/04 23:14:10.1100) → ISO dashes.
  t = t.replace(/^(\d{4})\/(\d{2})\/(\d{2})/, '$1-$2-$3');
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(t)) {
    t = t.replace(' ', 'T');
    t = t.replace(/(\.\d{3})\d+/, '$1'); // trim >3 fractional digits
    if (!/([zZ]|[+-]\d{2}:?\d{2})$/.test(t)) t += 'Z';
  }
  return windowed(Date.parse(t));
}

export const isoFromMs = (ms: number): string => new Date(ms).toISOString();

/** isoFromMs for an optional stamp: null when there is none or it lies outside the time window. */
export const isoOrNull = (ms: number | null | undefined): string | null => (ms != null && inTimeWindow(ms) ? isoFromMs(ms) : null);

/**
 * The `epoch` of a one-time-step marker (knowledge/index/heal.json, correction.json); 0 when the file does not exist.
 * A marker that exists but is not JSON, not an object, or has no non-negative integer `epoch` throws an error naming
 * the file: reading it as 0 would run the one-time step again over data that already had it, so the run stops until
 * someone fixes or restores the file by hand.
 */
export function readMarkerEpoch(root: string, f: string): number {
  if (!existsSync(f)) return 0;
  let m: unknown;
  try {
    m = JSON.parse(readFileSync(f, 'utf8'));
  } catch (err) {
    throw new Error(`${relative(root, f)} is not valid JSON (${err instanceof Error ? err.message : String(err)}); fix it or restore it from git history`);
  }
  const epoch = m !== null && typeof m === 'object' && !Array.isArray(m) ? (m as { epoch?: unknown }).epoch : undefined;
  if (typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < 0) {
    throw new Error(`${relative(root, f)} has no non-negative integer "epoch" (${m === null || typeof m !== 'object' ? `body ${JSON.stringify(m)}` : `epoch ${JSON.stringify(epoch) ?? 'missing'}`}); fix it or restore it from git history`);
  }
  return epoch;
}

/** The smallest of any number of values, null for none. Math.min(...list) passes every value as an argument, which has
 *  a limit of about 100,000; this has none. */
export function minOf(values: Iterable<number>): number | null {
  let min: number | null = null;
  for (const v of values) if (min == null || v < min) min = v;
  return min;
}

/** The largest of any number of values, null for none (minOf). */
export function maxOf(values: Iterable<number>): number | null {
  let max: number | null = null;
  for (const v of values) if (max == null || v > max) max = v;
  return max;
}

/** A plain JSON object: not null, not an array. */
export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A source value as text: the string itself, null for any other type. */
export const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** A source's id as text: a string, or a number written out; '' (no id) for anything else. */
export const idText = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');

/** A source value as a finite number: a number, or a string that reads as one. Null for any other type. */
export function num(v: unknown): number | null {
  if ((typeof v !== 'number' && typeof v !== 'string') || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** What flattenScalars takes from one record: levels of nesting, the characters of one dotted name, and members (the
 *  identity members of the record's top level are kept over that count). */
export const FLATTEN_LIMITS = { depth: 8, nameChars: 96, fields: 512 } as const;

/** The members of a field map that identity rules read (knownAliasIdsOf, copyOfProvider) or that name a report: they
 *  are the last to be removed when a map is over its limits (here and in admit.ts). */
export const IDENTITY_FIELDS: ReadonlySet<string> = new Set(['ids', 'auth', 'Author', 'unid', 'source_id']);

/**
 * Flatten a source record into a scalar field-map, capturing its WHOLE vocabulary: nested
 * objects become dotted keys (`nearestLocality.distance`), arrays are JSON-serialized and
 * null/empty values are dropped. No allowlist — every field a provider emits is kept verbatim
 * under its original name, within FLATTEN_LIMITS (admit.ts bounds what one report may hold).
 *
 * Left out, each counted through `onDropped` (a nested object that is left out counts once): a
 * member whose dotted name is over the limit, an object nested deeper than the limit, a member
 * past the count, and a number that is not finite. The name's length is checked before the name
 * is built. The members kept are in the record's own order.
 */
export function flattenScalars(obj: Record<string, unknown>, onDropped: () => void = () => {}): Record<string, number | string | boolean | null> {
  const out: Record<string, number | string | boolean | null> = {};
  let counted = 0;
  const walk = (record: Record<string, unknown>, prefix: string, depth: number): void => {
    for (const [k, v] of Object.entries(record)) {
      if (v == null || v === '') continue;
      const identity = !prefix && IDENTITY_FIELDS.has(k);
      const nameChars = (prefix ? prefix.length + 1 : 0) + k.length;
      if (nameChars > FLATTEN_LIMITS.nameChars || (!identity && counted >= FLATTEN_LIMITS.fields)) {
        onDropped();
        continue;
      }
      const key = prefix ? `${prefix}.${k}` : k;
      let value: number | string | boolean;
      if (Array.isArray(v)) value = JSON.stringify(v);
      else if (typeof v === 'object') {
        if (depth < FLATTEN_LIMITS.depth) walk(v as Record<string, unknown>, key, depth + 1);
        else onDropped();
        continue;
      } else if (typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) value = v;
      else {
        onDropped();
        continue;
      }
      if (!identity && !Object.hasOwn(out, key)) counted++;
      out[key] = value;
    }
  };
  walk(obj, '', 1);
  return out;
}

/** Deterministic stringify with recursively sorted keys (for hashing / golden output). */
export function canonicalJson(value: unknown): string {
  const seen = new WeakSet<object>();
  const walk = (v: unknown): unknown => {
    if (v === null || typeof v !== 'object') return v;
    if (seen.has(v as object)) throw new Error('circular');
    seen.add(v as object);
    if (Array.isArray(v)) return v.map(walk);
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      out[k] = walk((v as Record<string, unknown>)[k]);
    }
    return out;
  };
  return JSON.stringify(walk(value));
}

export interface FetchResult {
  status: number;
  body: string;
  latencyMs: number;
}

/** One GET of a source (src/fetch-body.ts): the answer's status and text, at most `maxBytes` of it. */
export async function fetchText(url: string, timeoutMs: number, maxBytes: number = BODY_CAPS.live): Promise<FetchResult> {
  const { status, body, latencyMs } = await fetchTextBounded(url, {
    timeoutMs,
    maxBytes,
    headers: {
      'user-agent': 'earthquakes-feed/0.1 (+https://earthquakes-feed.theshelter.app)',
      accept: 'application/json, text/plain, */*',
    },
  });
  return { status, body, latencyMs };
}

/** The ComCat event id a COMCAT_ID_PROVIDERS native id names (AEC `aka2026…` → itself, NCEDC `75438707` →
 *  `nc75438707`, SCEDC `41341119` → `ci41341119`), or null for any other provider and for an id that is not of that
 *  provider's network (config COMCAT_NATIVE_ID_PREFIX). */
export function comcatIdOf(provider: string, nativeId: string): string | null {
  const prefix = COMCAT_ID_PREFIX.get(provider);
  return prefix == null || !nativeId || !nativeId.startsWith(COMCAT_NATIVE_ID_PREFIX.get(provider) ?? '') ? null : `${prefix}${nativeId}`;
}

/** The inverse of comcatIdOf: the native id `provider` would give the ComCat event `comcatId`, or null when the
 *  ComCat id is not of that provider's catalog (`nc75438707` → NCEDC `75438707`; `aka2026…` → AEC's own). */
export function nativeIdOfComcat(provider: string, comcatId: string): string | null {
  const prefix = COMCAT_ID_PREFIX.get(provider);
  if (prefix == null || !comcatId.startsWith(prefix) || comcatId.length === prefix.length) return null;
  const nativeId = comcatId.slice(prefix.length);
  return nativeId.startsWith(COMCAT_NATIVE_ID_PREFIX.get(provider) ?? '') ? nativeId : null;
}

/** The catalogue a source's ids belong to (config CATALOGUE_MIRRORS): the mirrored source for a mirror (`renass` for
 *  `resif`), the source itself otherwise. */
export function catalogueOf(provider: string): string {
  return CATALOGUE_MIRRORS.get(provider) ?? provider;
}

/** The other sources serving `provider`'s catalogue (`renass` for `resif` and `resif` for `renass`, `auspass` for
 *  `ga`); empty for a source without a mirror. */
export function mirrorsOf(provider: string): string[] {
  const own = catalogueOf(provider);
  const out = own === provider ? [] : [own];
  for (const [mirror, of] of CATALOGUE_MIRRORS) if (of === own && mirror !== provider) out.push(mirror);
  return out;
}

/** A source's event id in its catalogue's own form (config CATALOGUE_MIRROR_ID_PREFIX): GA's `ga2026tgusvy` for AusPass's
 *  `smi:local/ga2026tgusvy`; the id itself for every other source, and for a mirror's id without the prefix. */
export function catalogueIdOf(provider: string, nativeId: string): string {
  const prefix = CATALOGUE_MIRROR_ID_PREFIX.get(provider);
  return prefix && nativeId.length > prefix.length && nativeId.startsWith(prefix) ? nativeId.slice(prefix.length) : nativeId;
}

/** The alias keys of the same report at the other sources of its catalogue (`renass:<id>` for `resif` and `<id>`;
 *  `ga:<id>` for `auspass` and `smi:local/<id>`, `auspass:smi:local/<id>` for `ga` and `<id>`). */
export function mirrorKeys(provider: string, nativeId: string): string[] {
  if (!nativeId) return [];
  const id = catalogueIdOf(provider, nativeId);
  return mirrorsOf(provider).map((p) => `${p}:${CATALOGUE_MIRROR_ID_PREFIX.get(p) ?? ''}${id}`);
}

/** Whether two rows are one event of one catalogue: the same catalogue (catalogueOf) and the same id in the catalogue's
 *  own form (catalogueIdOf), so AusPass's `smi:local/<id>` and GA's `<id>` are one event, and RESIF's and RéNaSS's
 *  `<id>`. */
export function sameCatalogueEvent(providerA: string, idA: string, providerB: string, idB: string): boolean {
  return catalogueOf(providerA) === catalogueOf(providerB) && catalogueIdOf(providerA, idA) === catalogueIdOf(providerB, idB);
}

/** Same-provider alias ids carried in a report's own vocabulary: USGS lists every contributing
 *  catalog id in `ids` (",us7000abc,ci12345,"). Registering them as `provider:id` aliases
 *  survives USGS preferred-id churn and gives the dense-cell guard real id-level linkage
 *  (design §8.3/§8.4). The same parse serves the adapters and the node-to-node merge pass.
 *  A COMCAT_ID_PROVIDERS report also names the ComCat row of its own id (comcatIdOf: `usgs:aka2026…` for AEC,
 *  PF-5b; `usgs:nc75438707` for NCEDC 75438707 and `usgs:ci41341119` for SCEDC 41341119, PF-5d). A catalogue mirror's
 *  twin (config CATALOGUE_MIRRORS) is not named here: these ids are stored with every raw row (deep-history raw assets),
 *  so the Resolver derives the twin from the provider and the id instead (mirrorKeys). */
export function knownAliasIdsOf(provider: string, providerEventId: string, fields: Record<string, unknown> | null | undefined): string[] {
  const out: string[] = [];
  const comcatId = comcatIdOf(provider, providerEventId);
  if (comcatId) out.push(`${COMCAT_PROVIDER}:${comcatId}`);
  const ids = fields?.['ids'];
  if (typeof ids !== 'string') return out;
  for (const t of ids.split(',')) {
    const id = t.trim();
    if (id && id !== providerEventId) out.push(`${provider}:${id}`);
  }
  return out;
}

/** reviewed > provisional > automatic > unknown. A stored row's value that is not a string is unknown. */
export function statusRank(status: string | null): number {
  if (typeof status !== 'string' || !status) return 0;
  const s = status.toLowerCase();
  if (s.includes('review')) return 3;
  if (s.includes('provisional') || s.includes('preliminary')) return 2;
  if (s.includes('automatic') || s.includes('auto')) return 1;
  return 0;
}
