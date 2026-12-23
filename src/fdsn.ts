import { AnswerTooLargeError, MAX_ANSWER_ROWS } from './fetch-body.js';
import type { Extra, RawObs } from './types.js';
import { flattenScalars, idText, isRecord, knownAliasIdsOf, num, parseUtcMs, str } from './util.js';

/**
 * An FDSN answer that means "no events match" (FEED-3). The FDSN web-service spec answers 204 by default and 404 only
 * when the query asks for it with `nodata=404`; any other 404 means the query path itself is gone (a moved or retired
 * service) and is an error, never a quiet source. Before 2026-10-04 a 404 counted as an empty success everywhere.
 */
export function isNoData(p: { params?: Record<string, string> }, status: number): boolean {
  return status === 204 || (status === 404 && p.params?.['nodata'] === '404');
}

/** How many records a response held before the parser dropped any (a sweep pages on it). */
export interface ParseStats {
  rows: number;
  /** EMSC only: empty elements of the answer's `features` array (see repairEmptyArrayElements), never rows. */
  emptySlots?: number;
  /** GeoJSON only: members flattenScalars left out of the reports' `fields` (status.json `fields_dropped`). */
  fieldsDropped?: number;
}

/**
 * EMSC's `format=json` answer can hold empty array elements (`},,{`): an event its count service counts (and
 * `metadata.count` lists) but its serializer writes as nothing, in `format=text` as well, so no format answers it.
 * Measured 2026-10-13 for 2017-12: count 3803, 3793 features in json and 3793 rows in text with the same ids, and ten
 * empty elements on 2017-12-11 and 2017-12-22 (unids missing from the per-day sequence). Removes the empty elements of
 * the top-level `features` array only (outside strings), the one place EMSC writes them, and returns how many it
 * removed; an answer without them comes back unchanged. An empty element anywhere else (a `[lon,,depth]` would read the
 * depth as the latitude) is left, so the answer still fails to parse: the live and sweep paths have no count check to
 * catch a shifted value (R24-FOLLOWUPS (3)). The caller decides whether the removed ones are acceptable (deep history:
 * only where the count service confirms them).
 */
export function repairEmptyArrayElements(body: string): { text: string; removed: number } {
  const drop = new Set<number>();
  const stack: ('[' | '{')[] = [];
  let inString = false;
  let escaped = false;
  /** Where the string being read (or the last one read) opened, and its raw text once closed. */
  let stringStart = -1;
  let lastString = '';
  /** The key of the top-level object's member being read (set at its `:`). */
  let rootKey: string | null = null;
  /** True while the innermost open container is the top-level `features` array, the only one repaired. */
  let inFeatures = false;
  /** In that array, true right after `[` or `,` (an element is due): a comma or `]` there is an empty element. */
  let expectElement = false;
  /** The last comma kept in that array: the one a trailing empty element (`,]`) hangs on. */
  let keptComma = -1;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') {
        inString = false;
        lastString = body.slice(stringStart + 1, i);
      }
      continue;
    }
    if (c === ' ' || c === '\n' || c === '\r' || c === '\t') continue;
    if (inFeatures && expectElement && c === ',') {
      drop.add(i);
      continue;
    }
    if (inFeatures && expectElement && c === ']' && keptComma >= 0) drop.add(keptComma);
    expectElement = false;
    if (c === '"') {
      inString = true;
      stringStart = i;
    } else if (c === ':' && stack.length === 1 && stack[0] === '{') rootKey = lastString;
    else if (c === '[') {
      stack.push('[');
      if (stack.length === 2 && stack[0] === '{' && rootKey === 'features') {
        inFeatures = true;
        expectElement = true;
        keptComma = -1;
      } else inFeatures = false;
    } else if (c === '{') {
      stack.push('{');
      inFeatures = false;
    } else if (c === ']' || c === '}') {
      stack.pop();
      // Back in the features array after one of its elements closed.
      inFeatures = stack.length === 2 && stack[1] === '[' && stack[0] === '{' && rootKey === 'features';
    } else if (c === ',' && inFeatures) {
      expectElement = true;
      keptComma = i;
    }
  }
  if (!drop.size) return { text: body, removed: 0 };
  let text = '';
  let last = 0;
  for (const i of [...drop].sort((x, y) => x - y)) {
    text += body.slice(last, i);
    last = i + 1;
  }
  return { text: text + body.slice(last), removed: drop.size };
}

const tooManyRecords = (maxRows: number): AnswerTooLargeError => new AnswerTooLargeError(`answer over ${maxRows} records`);

/** Tolerant parser for USGS-GeoJSON and EMSC seismicportal `format=json` (a GeoJSON superset). An answer of more than
 *  `maxRows` features is refused whole (AnswerTooLargeError). */
export function parseGeoJSON(body: string, provider: string, stats?: ParseStats, maxRows: number = MAX_ANSWER_ROWS): RawObs[] {
  let json: { features?: unknown[] };
  try {
    json = JSON.parse(body) as { features?: unknown[] };
  } catch (e) {
    // EMSC's empty array elements (repairEmptyArrayElements): read the rest and say how many were empty.
    const fixed = provider === 'emsc' ? repairEmptyArrayElements(body) : { text: body, removed: 0 };
    if (!fixed.removed) throw e;
    json = JSON.parse(fixed.text) as { features?: unknown[] };
    if (stats) stats.emptySlots = fixed.removed;
  }
  const features = Array.isArray(json.features) ? json.features : [];
  if (features.length > maxRows) throw tooManyRecords(maxRows);
  if (stats) stats.rows = features.length;
  const out: RawObs[] = [];
  const countDropped = (): void => {
    if (stats) stats.fieldsDropped = (stats.fieldsDropped ?? 0) + 1;
  };
  for (const f of features) {
    if (!isRecord(f)) continue;
    const feat = f as { id?: unknown; properties?: Record<string, unknown>; geometry?: { coordinates?: unknown[] } };
    const p = feat.properties ?? {};
    const coords = Array.isArray(feat.geometry?.coordinates) ? feat.geometry!.coordinates! : [];
    const lon = num(coords[0]) ?? num(p['lon']) ?? num(p['longitude']);
    const lat = num(coords[1]) ?? num(p['lat']) ?? num(p['latitude']);
    if (lat == null || lon == null) continue;
    const eventTimeMs = parseUtcMs(p['time'] ?? p['origintime']);
    if (eventTimeMs == null) continue;
    const providerEventId = idText(feat.id ?? p['unid'] ?? p['source_id'] ?? p['eventid']).trim();
    if (!providerEventId) continue;
    // USGS lists every contributing catalog id in `ids` — same-provider aliases (see knownAliasIdsOf).
    const knownAliasIds = knownAliasIdsOf(provider, providerEventId, p);
    out.push({
      provider,
      providerEventId,
      eventTimeMs,
      providerUpdatedMs: parseUtcMs(p['updated'] ?? p['lastupdate']),
      status: str(p['status']),
      lat,
      lon,
      depth: num(p['depth']) ?? num(coords[2]),
      mag: num(p['mag']) ?? num(p['magnitude']),
      magType: str(p['magType']) ?? str(p['magtype']),
      place: str(p['place']) ?? str(p['flynn_region']) ?? str(p['region']),
      knownAliasIds,
      // Capture the provider's ENTIRE property vocabulary, not a fixed allowlist.
      fields: flattenScalars(p, countDropped),
    });
  }
  return out;
}

/**
 * The columns of an FDSN "text" bulletin the parser reads, found by the name the response's `#` header line gives
 * them (case and spaces ignored), with the position a standard header has them at:
 * #EventID|Time|Latitude|Longitude|Depth/km|Author|Catalog|Contributor|ContributorID|MagType|Magnitude|MagAuthor|EventLocationName|EventType
 * Headers differ between nodes: SCEDC names two columns ET / GT and spells Longitude "Longtitude", RéNaSS and RESIF
 * say MagnitudeType / MagnitudeAuthor, INGV says Depth/Km, IPGP and SCEDC send no EventType, and Earthquakes Canada
 * (NRCan) sends eight columns: #EventID|Time|Latitude|Longitude|Depth/km|MagType|Magnitude|EventLocationName.
 * Until 2026-10-01 the parser read every column at its standard position, so NRCan's magnitude, magnitude type and
 * place (its columns 6, 5 and 7) were read from columns 10, 9 and 12, which NRCan does not have: every NRCan row was
 * stored without them (PF-5h). Every other node's header has these columns at the standard positions, so reading them
 * by name changes nothing there.
 */
const FDSN_TEXT_COLUMNS = {
  id: { names: ['eventid'], standard: 0 },
  time: { names: ['time'], standard: 1 },
  lat: { names: ['latitude'], standard: 2 },
  lon: { names: ['longitude', 'longtitude'], standard: 3 },
  depth: { names: ['depth/km', 'depth'], standard: 4 },
  magType: { names: ['magtype', 'magnitudetype'], standard: 9 },
  mag: { names: ['magnitude'], standard: 10 },
  place: { names: ['eventlocationname'], standard: 12 },
} as const;
export type FdsnTextColumn = keyof typeof FDSN_TEXT_COLUMNS;

/** Where each column the parser reads sits in a row, from the header's column names. A header that does not name the
 *  four columns every row needs (EventID, Time, Latitude, Longitude), or no header at all (LMU writes its header
 *  line without the `#`), leaves the standard positions; otherwise a column the header does not name is absent. */
export function fdsnTextColumns(header: readonly string[]): Record<FdsnTextColumn, number | null> {
  const names = header.map((h) => h.replace(/\s+/g, '').toLowerCase());
  const keys = Object.keys(FDSN_TEXT_COLUMNS) as FdsnTextColumn[];
  const named = (k: FdsnTextColumn): number | null => {
    for (const n of FDSN_TEXT_COLUMNS[k].names) {
      const i = names.indexOf(n);
      if (i >= 0) return i;
    }
    return null;
  };
  const byName = (['id', 'time', 'lat', 'lon'] as const).every((k) => named(k) != null);
  return Object.fromEntries(keys.map((k) => [k, byName ? named(k) : FDSN_TEXT_COLUMNS[k].standard])) as Record<FdsnTextColumn, number | null>;
}

/** A place cell that is a template's placeholder, not a place (parseFdsnText). */
export const PLACEHOLDER_PLACE = /#{2,}/;

/** Sources whose place is written in English and French, "<English>/<French>" (Earthquakes Canada:
 *  "16 km SSE of Duncan, BC/16 km SSE de Duncan, BC"). The feed's `place` is the English half, as the JMA adapter
 *  takes `en_anm`; `fields.EventLocationName` keeps the original. */
const BILINGUAL_PLACE_PROVIDERS: ReadonlySet<string> = new Set(['nrcan']);

/** The English half of an "<English>/<French>" place. A place name with a slash of its own is in both halves
 *  ("19 km ESE of Harrop/Procter, BC, felt/19 km ESE de Harrop/Procter, BC, ressenti"), so the halves meet at the
 *  middle slash; a place with no slash or an even number of them is kept whole. */
export function englishHalf(place: string): string {
  const slashes: number[] = [];
  for (let i = 0; i < place.length; i++) if (place[i] === '/') slashes.push(i);
  if (slashes.length % 2 === 0) return place;
  return place.slice(0, slashes[(slashes.length - 1) / 2]).trim() || place;
}

/** The ISC Bulletin's provider id. */
export const ISC_PROVIDER = 'isc';
/** Magnitude authors whose moment magnitude the feed does not take from an ISC row (APIs.md, *ISC*). ISC's
 *  preliminary bulletin (the months its analysts have not reviewed: every ISC row from 2025-02 on, none of 2024-05)
 *  gives as an event's magnitude whichever contributed one it prefers, and that is often Geoscience Australia's
 *  (`AUST`) automatic Mw, which runs high, most of all in a large quake's aftershock sequence: ISC 644158618
 *  (2025-09-18 19:08:09.91, DSN's hypocentre east of the Kuril Islands) is "Mw 8.22 AUST" where NEIC's mb is 5.2-5.8
 *  and no M8 occurred (the Kamchatka mainshock, Mw 7.86 GCMT, was 18:58:14), and 643915176 (2025-08-22 05:18:56.64,
 *  Drake Passage) is "Mw 7.02 AUST" for an mb 5.1 aftershock. Over the archives of 2025-08 and 2025-09, ISC's AUST Mw
 *  of M4.5+ against ComCat's magnitude of the same quake (±10 s, 50 km; 73 of 90 matched): median +0.14, p90 +0.83,
 *  19 rows +0.5 or more, 6 +1.0 or more; every other author's preferred magnitude there has p90 within +0.4 (NEIC mb,
 *  NEIC Mw, GCMT Mw, NIED, IPGP, GFZ). The row keeps AUST's value in `fields` (`Magnitude`, `MagType`, `MagAuthor`). */
export const ISC_UNTRUSTED_MW_AUTHORS: ReadonlySet<string> = new Set(['AUST']);

/** Whether an ISC row's magnitude (by its own `fields`) is one the feed does not take (ISC_UNTRUSTED_MW_AUTHORS): a
 *  moment magnitude (`Mw`, `Mww`, `Mwp`, …) by one of those authors. AUST's other magnitudes (ML of Australian quakes)
 *  stay. */
export function iscUntrustedMagnitude(provider: string, fields: Extra): boolean {
  if (provider !== ISC_PROVIDER) return false;
  const author = String(fields['MagAuthor'] ?? '').trim().toUpperCase();
  const type = String(fields['MagType'] ?? '').trim();
  return ISC_UNTRUSTED_MW_AUTHORS.has(author) && /^mw/i.test(type);
}

/** The most columns of a text row that are read (a real bulletin has 8 to 14). */
const MAX_COLUMNS = 64;

/**
 * FDSN "text" bulletin: one `|`-separated row per event under a `#` header line that names the columns
 * (FDSN_TEXT_COLUMNS). Every column is also kept verbatim in `fields` under its header name. An ISC row whose
 * magnitude is one the feed does not take (iscUntrustedMagnitude) is read without a magnitude and magnitude type.
 * An answer of more than `maxRows` rows is refused whole (AnswerTooLargeError).
 */
export function parseFdsnText(body: string, provider: string, stats?: ParseStats, maxRows: number = MAX_ANSWER_ROWS): RawObs[] {
  let header: string | undefined;
  const rows: string[] = [];
  // Line by line, not split('\n'): the rows are counted before anything is built from them.
  for (let from = 0; from <= body.length; ) {
    let to = body.indexOf('\n', from);
    if (to < 0) to = body.length;
    const line = body.slice(from, to);
    from = to + 1;
    if (header === undefined && line.startsWith('#')) header = line;
    const row = line.trim();
    if (!row || row.startsWith('#')) continue;
    if (rows.push(row) > maxRows) throw tooManyRecords(maxRows);
  }
  if (stats) stats.rows = rows.length;
  // Header names the columns (they vary: SCEDC adds ET/GT + a "Longtitude" typo; RESIF
  // uses MagnitudeType/MagnitudeAuthor; NRCan sends 8) — capture every column verbatim by its real name.
  const cols = header ? header.replace(/^#/, '').split('|', MAX_COLUMNS).map((s) => s.trim()) : [];
  const at = fdsnTextColumns(cols);
  const bilingual = BILINGUAL_PLACE_PROVIDERS.has(provider);
  const out: RawObs[] = [];
  for (const row of rows) {
    const c = row.split('|', MAX_COLUMNS);
    if (c.length < 5) continue;
    // The cell as sent (num / parseUtcMs read it as before; strings are trimmed).
    const cell = (k: FdsnTextColumn): string | undefined => {
      const i = at[k];
      return i == null ? undefined : c[i];
    };
    const eventTimeMs = parseUtcMs(cell('time'));
    const lat = num(cell('lat'));
    const lon = num(cell('lon'));
    const providerEventId = (cell('id') ?? '').trim();
    if (eventTimeMs == null || lat == null || lon == null || !providerEventId) continue;
    const fields: Extra = {};
    for (let i = 0; i < c.length; i++) {
      const name = cols[i] ?? `col${i}`;
      const val = (c[i] ?? '').trim();
      if (val) fields[name] = val;
    }
    // A place made of `#` placeholders is no place (round 26, FIND-3 (b)): SCEDC fills a distant quake's place from a
    // template it never filled ("###.# km ( ###.# mi) ESE (az= 121.8) from Fortuna Foothills, AZ"). `fields` keeps the original.
    const sent = (cell('place') ?? '').trim();
    const place = sent && !PLACEHOLDER_PLACE.test(sent) ? sent : null;
    const untrusted = iscUntrustedMagnitude(provider, fields);
    out.push({
      provider,
      providerEventId,
      eventTimeMs,
      providerUpdatedMs: null,
      status: null,
      lat,
      lon,
      depth: num(cell('depth')),
      mag: untrusted ? null : num(cell('mag')),
      magType: untrusted ? null : (cell('magType') ?? '').trim() || null,
      place: place != null && bilingual ? englishHalf(place) : place,
      // NCEDC / SCEDC ids name ComCat's `nc…` / `ci…` event (config COMCAT_ID_PREFIX, PF-5d).
      knownAliasIds: knownAliasIdsOf(provider, providerEventId, fields),
      fields,
    });
  }
  return out;
}

/** A stored FDSN text row read again from its own `fields` (every non-empty column under its header name, in header
 *  order), as parseFdsnText reads it from a response: the one-time correction re-reads NRCan's rows this way
 *  (src/correction.ts, PF-5h). Null when the fields do not make a row. */
export function rereadFdsnTextRow(fields: Extra, provider: string): RawObs | null {
  const names = Object.keys(fields);
  if (!names.length) return null;
  const header = `#${names.join('|')}`;
  const row = names.map((n) => String(fields[n] ?? '')).join('|');
  return parseFdsnText(`${header}\n${row}`, provider)[0] ?? null;
}
