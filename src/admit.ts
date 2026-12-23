/**
 * The one typed boundary between the parsers and the Resolver: every report that leaves the fetch layer (providers.ts,
 * history-fetch.ts, recover.ts) passes admitRow. An admitted report has the types schema/observation.schema.json asks
 * for, bounded strings, usable times and a bounded field map, whatever its source sent and whichever parser read it.
 *
 * A report without a usable id or origin time is not admitted (`rows_rejected`). Any other value that is over its limit
 * is removed or cut, and the report is kept; a removed member of `fields` is counted (`fields_dropped`). The result
 * depends only on the report and on `nowMs` (the update stamp), so an unchanged report is admitted to the same bytes
 * every run.
 */
import { clip } from './scan.js';
import type { Extra, ProviderStatus, RawObs } from './types.js';
import { FLATTEN_LIMITS, IDENTITY_FIELDS, inTimeWindow, isRecord } from './util.js';
import { WATERMARK_SKEW_MS } from './watermark.js';

/** What one admitted report may hold. Lengths are in characters, sizes (`*Bytes`) in UTF-8 bytes. */
export const ROW_LIMITS = {
  /** `providerEventId`: a longer one, an empty one or one that is not printable text (UNPRINTABLE) drops the report. */
  idChars: 128,
  /** `status` and `magType`: a longer one is read as none. */
  statusChars: 64,
  magTypeChars: 32,
  /** `place`: cut here. */
  placeChars: 512,
  /** `knownAliasIds`: at most this many, each at most `aliasChars`. */
  aliases: 64,
  aliasChars: 192,
  /** `fields`: members, the length of a name, one string value, and the whole map written as JSON. */
  fields: 64,
  fieldNameChars: FLATTEN_LIMITS.nameChars,
  fieldBytes: 16 * 1024,
  fieldMapBytes: 24 * 1024,
} as const;

/** The magnitudes and depths (km) a report may give; outside them the value is read as none, never moved to the limit. */
export const MAG_RANGE: readonly [number, number] = [-5, 11];
export const DEPTH_KM_RANGE: readonly [number, number] = [-15, 1_000];

/** Control characters, line and paragraph separators. */
const BREAK = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const BREAKS = /[\p{Cc}\p{Zl}\p{Zp}]+/gu;
/** What no id may hold: the BREAK characters, and a surrogate without its pair (text that is not well-formed). */
const UNPRINTABLE = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u;

/** A string value on one line (each run of control characters and line separators becomes a space); null for any other
 *  type. */
function lineOf(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  return BREAK.test(v) ? v.replace(BREAKS, ' ').trim() || null : v;
}

function labelOf(v: unknown, maxChars: number): string | null {
  const s = lineOf(v);
  return s != null && s.length <= maxChars ? s : null;
}

function placeOf(v: unknown): string | null {
  const s = lineOf(v);
  return s != null ? clip(s, ROW_LIMITS.placeChars) : null;
}

const numberWithin = (v: unknown, [min, max]: readonly [number, number]): number | null =>
  typeof v === 'number' && v >= min && v <= max ? v : null;

/** The update stamp a report or a stored row may be read with at `nowMs`: null when there is none, when it lies outside
 *  the time window (util.ts inTimeWindow) or when it is later than `nowMs + WATERMARK_SKEW_MS`. */
export function usableStamp(ms: unknown, nowMs: number): number | null {
  return typeof ms === 'number' && inTimeWindow(ms) && ms <= nowMs + WATERMARK_SKEW_MS ? ms : null;
}

/** The newest ingest time among `floorMs` and the events given: a time a run that must not read the clock (the
 *  re-merge, the row normalization) takes from its input to judge stored update stamps at. */
export function latestIngestMs(nodes: Iterable<{ lastIngestTime: string }>, floorMs = 0): number {
  let latest = floorMs;
  for (const n of nodes) {
    const ms = Date.parse(n.lastIngestTime);
    if (ms > latest) latest = ms;
  }
  return latest;
}

function aliasesOf(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const kept = (list as unknown[])
    .filter((a): a is string => typeof a === 'string' && a !== '' && a.length <= ROW_LIMITS.aliasChars && !UNPRINTABLE.test(a))
    .slice(0, ROW_LIMITS.aliases);
  return kept.length === list.length ? (list as string[]) : kept;
}

const isFieldValue = (v: unknown): v is Extra[string] =>
  v === null ||
  typeof v === 'boolean' ||
  (typeof v === 'number' && Number.isFinite(v)) ||
  (typeof v === 'string' && Buffer.byteLength(v) <= ROW_LIMITS.fieldBytes);

interface Member {
  name: string;
  value: Extra[string];
  /** The member as JSON, `"name":value`. */
  bytes: number;
  identity: boolean;
}

/**
 * `fields` within its limits. A member with a name or a string value over its limit, or a value that is not a scalar,
 * is removed first. While the map then still holds too many members or too many bytes, the largest member goes (ties by
 * name), the identity members (IDENTITY_FIELDS) only when nothing else is left. A map within the limits is returned as
 * it is; otherwise the members kept are in their original order.
 */
function fieldsOf(fields: unknown, onDropped: () => void): Extra {
  if (!isRecord(fields)) return {};
  const members: Member[] = [];
  let dropped = 0;
  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (name.length > ROW_LIMITS.fieldNameChars || !isFieldValue(value)) {
      dropped++;
      continue;
    }
    const bytes = Buffer.byteLength(JSON.stringify(name)) + 1 + Buffer.byteLength(JSON.stringify(value));
    members.push({ name, value, bytes, identity: IDENTITY_FIELDS.has(name) });
  }
  let count = members.length;
  // `{`, `}` and the commas between members.
  let size = members.reduce((n, m) => n + m.bytes, 0) + Math.max(0, count - 1) + 2;
  const over = (): boolean => count > ROW_LIMITS.fields || size > ROW_LIMITS.fieldMapBytes;
  const removed = new Set<string>();
  if (over()) {
    const order = [...members].sort(
      (a, b) => Number(a.identity) - Number(b.identity) || b.bytes - a.bytes || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    );
    for (const m of order) {
      if (!over()) break;
      removed.add(m.name);
      count--;
      size -= m.bytes + (count > 0 ? 1 : 0);
      dropped++;
    }
  }
  if (!dropped) return fields as Extra;
  for (let i = 0; i < dropped; i++) onDropped();
  return Object.fromEntries(members.filter((m) => !removed.has(m.name)).map((m) => [m.name, m.value]));
}

/**
 * The report as the feed may hold it, or null when it cannot be used: the id must be a string of 1 to
 * ROW_LIMITS.idChars characters of well-formed text without control characters or line separators (UNPRINTABLE), and
 * the origin time a whole number of epoch-ms inside the time window (util.ts inTimeWindow). The report passed in is not
 * changed; one that needs no change comes back as the same object. `onFieldDropped` is told of each member removed from
 * `fields`. `nowMs` is the current time, not the end of the window a query asked for. Position is judged later, by the
 * ingest screens (quality.ts).
 */
export function admitRow(raw: RawObs, nowMs: number, onFieldDropped: () => void = () => {}): RawObs | null {
  const id: unknown = raw.providerEventId;
  if (typeof id !== 'string' || !id || id.length > ROW_LIMITS.idChars || UNPRINTABLE.test(id)) return null;
  if (!Number.isInteger(raw.eventTimeMs) || !inTimeWindow(raw.eventTimeMs)) return null;
  const updated = raw.providerUpdatedMs;
  const stamp = usableStamp(updated, nowMs);
  const checked = {
    providerUpdatedMs: updated === undefined ? updated : stamp == null ? null : Math.round(stamp),
    status: labelOf(raw.status, ROW_LIMITS.statusChars),
    magType: labelOf(raw.magType, ROW_LIMITS.magTypeChars),
    place: placeOf(raw.place),
    depth: numberWithin(raw.depth, DEPTH_KM_RANGE),
    mag: numberWithin(raw.mag, MAG_RANGE),
    knownAliasIds: aliasesOf(raw.knownAliasIds),
    fields: fieldsOf(raw.fields, onFieldDropped),
  };
  const same = (Object.keys(checked) as (keyof typeof checked)[]).every((k) => Object.is(checked[k], raw[k]));
  return same ? raw : { ...raw, ...checked };
}

/** admitRow over one answer: the reports admitted, in order, how many were not, and how many `fields` members the
 *  admitted ones lost. */
export function admitRows(raws: readonly RawObs[], nowMs: number): { rows: RawObs[]; rejected: number; fieldsDropped: number } {
  const rows: RawObs[] = [];
  let fieldsDropped = 0;
  const count = (): void => {
    fieldsDropped++;
  };
  for (const raw of raws) {
    const ok = admitRow(raw, nowMs, count);
    if (ok) rows.push(ok);
  }
  return { rows, rejected: raws.length - rows.length, fieldsDropped };
}

/** A fetch status's `rows_rejected` and `fields_dropped` members, each absent when it is zero. */
export const admissionFields = (rejected: number, fieldsDropped = 0): { rows_rejected?: number; fields_dropped?: number } => ({
  ...(rejected > 0 ? { rows_rejected: rejected } : {}),
  ...(fieldsDropped > 0 ? { fields_dropped: fieldsDropped } : {}),
});

/** status.json `rows_rejected` and `fields_dropped`: one of the two counts across a run's fetches (live and sweeps),
 *  with the count per source. */
export function admissionTotals(
  fetches: readonly { provider: string; status: ProviderStatus }[],
  count: 'rows_rejected' | 'fields_dropped',
): { total: number; byProvider: Record<string, number> } {
  let total = 0;
  const byProvider: Record<string, number> = {};
  for (const { provider, status } of fetches) {
    const n = status[count] ?? 0;
    if (!n) continue;
    total += n;
    byProvider[provider] = (byProvider[provider] ?? 0) + n;
  }
  return { total, byProvider };
}
