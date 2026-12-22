import type { Extra } from './types.js';
import { num } from './util.js';

/**
 * Canonical auxiliary field vocabulary: one normalized key <- many source spellings,
 * grounded in the live field audit of every provider. The CORE solution fields
 * (lat/lon/depth/mag/magType/time/status) are deliberately NOT here — they stay coherent
 * from the single chosen provider and are never cross-filled, because mixing one solution's
 * depth with another's magnitude is unphysical. Everything else is fill-only merged.
 */
/** What a key's value must be to be published: a whole number or a number within [min, max] (a string that reads as
 *  one counts), or text of at most `chars` characters (a number is written out), an https link for `https`. */
type Kind = { is: 'integer' | 'number'; min: number; max: number } | { is: 'text' | 'https'; chars: number };

interface Spec {
  key: string;
  aliases: string[];
  kind: Kind;
}

/** Characters one text value may have; the comma lists of ids, sources and product types may be longer. */
const TEXT: Kind = { is: 'text', chars: 512 };
const LIST: Kind = { is: 'text', chars: 2_048 };
const LINK: Kind = { is: 'https', chars: 512 };

/** The numeric keys' types and ranges, shared with the statistics tables (stats-table.ts). */
export const NUMBER_KINDS = {
  tz: { is: 'number', min: -1_440, max: 1_440 },
  felt: { is: 'integer', min: 0, max: 10_000_000 },
  cdi: { is: 'number', min: 0, max: 12 },
  mmi: { is: 'number', min: 0, max: 12 },
  tsunami: { is: 'integer', min: 0, max: 1 },
  sig: { is: 'integer', min: 0, max: 10_000 },
  nst: { is: 'integer', min: 0, max: 10_000 },
  dmin: { is: 'number', min: 0, max: 40_000 },
  rms: { is: 'number', min: 0, max: 1_000 },
  gap: { is: 'number', min: 0, max: 360 },
} as const satisfies Record<string, Kind>;

const CANON: Spec[] = [
  // USGS-standard superset (kept USGS-compatible; always surfaced at top level).
  { key: 'tz', aliases: ['tz'], kind: NUMBER_KINDS.tz },
  { key: 'url', aliases: ['url'], kind: LINK },
  { key: 'detail', aliases: ['detail'], kind: LINK },
  { key: 'felt', aliases: ['felt'], kind: NUMBER_KINDS.felt },
  { key: 'cdi', aliases: ['cdi'], kind: NUMBER_KINDS.cdi },
  { key: 'mmi', aliases: ['mmi'], kind: NUMBER_KINDS.mmi },
  { key: 'alert', aliases: ['alert'], kind: TEXT },
  { key: 'tsunami', aliases: ['tsunami'], kind: NUMBER_KINDS.tsunami },
  { key: 'sig', aliases: ['sig'], kind: NUMBER_KINDS.sig },
  { key: 'nst', aliases: ['nst'], kind: NUMBER_KINDS.nst },
  { key: 'dmin', aliases: ['dmin'], kind: NUMBER_KINDS.dmin },
  { key: 'rms', aliases: ['rms'], kind: NUMBER_KINDS.rms },
  { key: 'gap', aliases: ['gap'], kind: NUMBER_KINDS.gap },
  { key: 'type', aliases: ['type', 'EventType', 'event_type', 'evtype'], kind: TEXT },
  { key: 'title', aliases: ['title'], kind: TEXT },
  { key: 'code', aliases: ['code'], kind: TEXT },
  { key: 'ids', aliases: ['ids'], kind: LIST },
  { key: 'sources', aliases: ['sources'], kind: LIST },
  { key: 'types', aliases: ['types'], kind: LIST },
  // Cross-source attribution + geo-admin (surfaced only when a source actually provides it).
  { key: 'author', aliases: ['Author', 'auth', 'agency'], kind: TEXT },
  { key: 'magAuthor', aliases: ['MagAuthor', 'MagnitudeAuthor'], kind: TEXT },
  { key: 'catalog', aliases: ['Catalog', 'source_catalog'], kind: TEXT },
  { key: 'contributor', aliases: ['Contributor'], kind: TEXT },
  { key: 'contributorId', aliases: ['ContributorID'], kind: TEXT },
  { key: 'country', aliases: ['country'], kind: TEXT },
  { key: 'province', aliases: ['province'], kind: TEXT },
  { key: 'district', aliases: ['district'], kind: TEXT },
  { key: 'neighborhood', aliases: ['neighborhood'], kind: TEXT },
  { key: 'region', aliases: ['region'], kind: TEXT },
];

/** USGS-standard nullable keys always emitted at top level (null when absent) for parser parity. */
export const NULLABLE_STD_KEYS = ['tz', 'url', 'detail', 'felt', 'cdi', 'mmi', 'alert', 'sig', 'nst', 'dmin', 'rms', 'gap', 'title', 'code', 'ids', 'sources', 'types'] as const;
/** Extra canonical keys surfaced at top level only when a source provides them. */
export const EXTRA_CANON_KEYS = ['author', 'magAuthor', 'catalog', 'contributor', 'contributorId', 'country', 'province', 'district', 'neighborhood', 'region'] as const;
const QUALITY_KEYS = ['nst', 'gap', 'dmin', 'rms'] as const;

/** A numeric value of `kind`, or null: out of range is read as none, never moved to the limit. */
export function numberOf(v: unknown, kind: { is: 'integer' | 'number'; min: number; max: number }): number | null {
  if (typeof v === 'string' && !v.trim()) return null;
  const n = num(v);
  if (n == null || n < kind.min || n > kind.max) return null;
  return kind.is === 'integer' && !Number.isInteger(n) ? null : n;
}

function textOf(v: unknown, kind: { is: 'text' | 'https'; chars: number }): string | null {
  const s = typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : null;
  if (s == null || s === '' || s.length > kind.chars) return null;
  return kind.is === 'https' && !(/^https:\/\/[^\s\p{Cc}]+$/iu.test(s) && URL.canParse(s)) ? null : s;
}

/** The record's first usable value for the key, over its spellings. */
function pick(fields: Extra | null | undefined, spec: Spec): number | string | null {
  if (!fields) return null;
  const { kind } = spec;
  for (const a of spec.aliases) {
    const v = 'min' in kind ? numberOf(fields[a], kind) : textOf(fields[a], kind);
    if (v != null) return v;
  }
  return null;
}

/**
 * Fill-only merge across provider records in preference order (chosen first): the first
 * value of the key's type and range (Kind) wins; a present value is never overwritten by a later
 * record. Guarantees no field is empty if ANY contributing provider reported it, while the
 * chosen provider's own values take precedence.
 */
export function mergeCanonical(orderedFields: Extra[]): Extra {
  const out: Extra = {};
  for (const s of CANON) {
    for (const f of orderedFields) {
      const v = pick(f, s);
      if (v != null) {
        out[s.key] = v;
        break;
      }
    }
  }
  return out;
}

/** How many quality metrics (nst/gap/dmin/rms) a record carries — a richness signal.
 *  Tolerant of a missing field-map (never crash dedup on a malformed row). */
export function qualityCount(fields: Extra | null | undefined): number {
  if (!fields) return 0;
  let n = 0;
  for (const k of QUALITY_KEYS) if (fields[k] != null) n++;
  return n;
}
