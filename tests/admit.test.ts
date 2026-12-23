import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { ROW_LIMITS, admitRow, admitRows } from '../src/admit.js';
import { nodeToFeature } from '../src/bitemporal.js';
import { HOT_WINDOW_DAYS, dataPaths } from '../src/config.js';
import { CUSTOM_ADAPTERS, parseAec, parseAfad, parseGeosphere, parseJmaList, parseTmd } from '../src/custom.js';
import { Resolver } from '../src/dedup.js';
import { emptyGeneration, writeGeneration } from '../src/event-map-store.js';
import { parseGeoJSON } from '../src/fdsn.js';
import { fetchRange } from '../src/history-fetch.js';
import { LogBuffer } from '../src/oplog.js';
import { type Fetcher, configMap, fetchProvider, fetchProviderWindow, fetchSweepPage, loadRegistry, priorityMap } from '../src/providers.js';
import { byIngestOrder, emptyTally, screen } from '../src/quality.js';
import { recoverReports } from '../src/recover.js';
import { reviewStatusOfRow } from '../src/review-status.js';
import type { EventNode, ProviderConfig, RawObs } from '../src/types.js';
import { flattenScalars, num, statusRank } from '../src/util.js';

// Every report passes admitRow before the Resolver sees it: the types the schemas ask for, bounded strings and a
// bounded field map, whatever the source sent.

const here = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));
const registry = loadRegistry(here('../providers/registry.json'));
const cfg = (id: string): ProviderConfig => registry.find((p) => p.id === id)!;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-07-05T12:00:00Z');
const ORIGIN = NOW - DAY;
const ORIGIN_ISO = new Date(ORIGIN).toISOString().slice(0, 19);
const INGEST = '2026-07-05T12:00:00.000Z';
const HUGE = 'x'.repeat(900_000);
const FUTURE_STAMP = Date.UTC(2099, 11, 31);

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats.default(ajv);
const compile = (name: string): ValidateFunction => ajv.compile(JSON.parse(readFileSync(here(`../schema/${name}`), 'utf8')) as object);
const vObs = compile('observation.schema.json');
const vFeat = compile('feature.schema.json');

const raw = (over: Record<string, unknown> = {}): RawObs =>
  ({
    provider: 'usgs', providerEventId: 'x', eventTimeMs: ORIGIN, providerUpdatedMs: null, status: 'reviewed',
    lat: 38.1, lon: 21.9, depth: 10, mag: 4.5, magType: 'ml', place: 'Greece', knownAliasIds: [], fields: {}, ...over,
  }) as RawObs;

const resolverOver = (map: Map<string, EventNode>): Resolver => new Resolver(map, priorityMap(registry), configMap(registry), NOW);

/** Screen, ingest, log and publish the rows as a run does, and check every line and feature against its schema. */
function publishAndValidate(rows: readonly RawObs[]): Map<string, EventNode> {
  const map = new Map<string, EventNode>();
  const resolver = resolverOver(map);
  const log = new LogBuffer(0, INGEST);
  for (const r of screen([...rows], emptyTally()).sort(byIngestOrder)) log.recordIngest(r, resolver.ingest(r, INGEST));
  for (const line of log.lines) assert.ok(vObs(JSON.parse(JSON.stringify(line))), `observation ${ajv.errorsText(vObs.errors)}`);
  for (const node of map.values()) {
    const feature = JSON.parse(JSON.stringify(nodeToFeature(node, { reviewStatus: true }))) as unknown;
    assert.ok(vFeat(feature), `feature ${ajv.errorsText(vFeat.errors)}: ${JSON.stringify(feature).slice(0, 600)}`);
  }
  return map;
}

/** Run `body` with every fetch of the process answered by `answer`. */
async function answeringFetch<T>(answer: string, body: () => Promise<T>): Promise<T> {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(answer);
  try {
    return await body();
  } finally {
    globalThis.fetch = realFetch;
  }
}

const answering = (body: string): Fetcher => async () => ({ status: 200, body, latencyMs: 1 });

const geoFeature = (id: unknown, properties: Record<string, unknown>, lon = 21.9): unknown => ({
  type: 'Feature', id, properties: { time: ORIGIN, mag: 4.5, magType: 'mb', place: 'Greece', ...properties },
  geometry: { type: 'Point', coordinates: [lon, 38.1, 10] },
});
const geoJson = (...features: unknown[]): string => JSON.stringify({ type: 'FeatureCollection', features });

test('admitRow: status, magType and place are strings or nothing, depth and mag finite and in range', () => {
  for (const bad of [1, true, false, {}, [], Number.NaN, undefined]) {
    const out = admitRow(raw({ status: bad, magType: bad, place: bad, depth: bad === 1 ? 'deep' : bad, mag: bad === 1 ? '5' : bad }), NOW)!;
    assert.deepEqual([out.status, out.magType, out.place, out.depth, out.mag], [null, null, null, null, null], String(bad));
    publishAndValidate([out]);
  }
  for (const [mag, depth] of [[-5.01, -15.1], [11.01, 1_000.1], [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]]) {
    const out = admitRow(raw({ mag, depth }), NOW)!;
    assert.deepEqual([out.mag, out.depth], [null, null], `${mag} ${depth}`);
  }
  for (const [mag, depth] of [[-5, -15], [11, 1_000]]) assert.deepEqual([admitRow(raw({ mag, depth }), NOW)!.mag, admitRow(raw({ mag, depth }), NOW)!.depth], [mag, depth]);
});

test('admitRow: lengths, control characters, the id and the aliases', () => {
  const long = admitRow(raw({ status: 's'.repeat(65), magType: 'm'.repeat(33), place: 'p'.repeat(5_000) }), NOW)!;
  assert.deepEqual([long.status, long.magType, long.place!.length], [null, null, ROW_LIMITS.placeChars]);
  const atLimit = raw({ status: 's'.repeat(64), magType: 'm'.repeat(32), place: 'p'.repeat(512) });
  assert.equal(admitRow(atLimit, NOW), atLimit, 'a report within the limits comes back as the same object');
  const pair = admitRow(raw({ place: `${'p'.repeat(511)}\u{1F30D}` }), NOW)!;
  assert.equal(pair.place, 'p'.repeat(511), 'a surrogate pair is not split');
  assert.equal(admitRow(raw({ place: 'a\u0000b\r\nc' }), NOW)!.place, 'a b c');

  for (const providerEventId of ['', 'i'.repeat(129), 'a\nb', 'a\u0007', 5, {}]) assert.equal(admitRow(raw({ providerEventId }), NOW), null, String(providerEventId));
  assert.ok(admitRow(raw({ providerEventId: 'i'.repeat(128) }), NOW));

  const aliases = admitRow(raw({ knownAliasIds: ['usgs:a', 5, {}, '', 'usgs:\u0000', 'a'.repeat(193), ...Array.from({ length: 100 }, (_, i) => `usgs:${i}`)] }), NOW)!.knownAliasIds;
  assert.equal(aliases.length, ROW_LIMITS.aliases);
  assert.ok(aliases.every((a) => typeof a === 'string' && a.startsWith('usgs:')));
});

test('admitRow: an oversized field is removed and counted, the rest and the identity members stay', () => {
  let dropped = 0;
  const count = (): void => void dropped++;
  const row = raw({ provider: 'koeri', fields: { region: 'CRETE', solution: HUGE, ML: '4.5', nested: { a: 1 }, inf: Number.POSITIVE_INFINITY, ['n'.repeat(97)]: 1 } });
  const out = admitRow(row, NOW, count)!;
  assert.deepEqual(out.fields, { region: 'CRETE', ML: '4.5' });
  assert.equal(dropped, 4);
  assert.equal((row.fields['solution'] as string).length, HUGE.length, 'the report passed in is not changed');

  // A string is measured in bytes.
  assert.deepEqual(admitRow(raw({ fields: { a: 'é'.repeat(8_193), b: 'é'.repeat(8_192) } }), NOW)!.fields, { b: 'é'.repeat(8_192) });

  // Over the map's size: the largest go first, ties by name; ids and auth are kept although they are larger.
  const fields = { z: 'z'.repeat(9_000), ids: `,${'i'.repeat(10_000)},`, y: 'y'.repeat(9_000), auth: 'a'.repeat(10_000), Author: 'x', unid: 'u', source_id: 's', net: 'us' };
  const a = admitRow(raw({ fields }), NOW)!;
  assert.deepEqual(Object.keys(a.fields), ['ids', 'auth', 'Author', 'unid', 'source_id', 'net']);
  assert.ok(Buffer.byteLength(JSON.stringify(a.fields)) <= ROW_LIMITS.fieldMapBytes);
  const b = admitRow(raw({ fields }), NOW)!;
  assert.equal(JSON.stringify(a), JSON.stringify(b), 'the same report is admitted to the same bytes');
  assert.equal(admitRow(a, NOW), a, 'an admitted report is admitted unchanged');
  const tied = admitRow(raw({ fields: { b: 'x'.repeat(13_000), a: 'x'.repeat(13_000) } }), NOW)!;
  assert.deepEqual(Object.keys(tied.fields), ['b'], 'of two equal members the first name goes');

  // Over the member count: at most 64 are kept, the identity members among them.
  const many = Object.fromEntries([...Array.from({ length: 80 }, (_, i) => [`k${String(i).padStart(2, '0')}`, i] as const), ['ids', 'i'.repeat(500)], ['auth', 'EMSC']]);
  dropped = 0;
  const capped = admitRow(raw({ fields: many }), NOW, count)!;
  assert.equal(Object.keys(capped.fields).length, ROW_LIMITS.fields);
  assert.equal(dropped, 82 - ROW_LIMITS.fields);
  assert.deepEqual([capped.fields['ids'], capped.fields['auth']], ['i'.repeat(500), 'EMSC']);
});

test('admitRow: an id is well-formed text on one line, and aliases follow the same rule', () => {
  for (const providerEventId of ['a\ud800', '\udc00b', 'a\u2028b', 'a\u2029b', 'a\u0085b', 'a\r\nb']) {
    assert.equal(admitRow(raw({ providerEventId }), NOW), null, JSON.stringify(providerEventId));
  }
  for (const providerEventId of ['a\u{1F30D}', 'smi:local/ga2026##[x]', 'é 1']) assert.ok(admitRow(raw({ providerEventId }), NOW), providerEventId);
  const aliases = ['usgs:a\u2028b', 'usgs:a\ud800', 'usgs:ok'];
  assert.deepEqual(admitRow(raw({ knownAliasIds: aliases }), NOW)!.knownAliasIds, ['usgs:ok']);
});

test('admitRow: each run of control characters and line separators in status, magType and place is one space', () => {
  const text = 'a\u2028\r\n\u2029b';
  const out = admitRow(raw({ status: text, magType: text, place: `${text}\u2028` }), NOW)!;
  assert.deepEqual([out.status, out.magType, out.place], ['a b', 'a b', 'a b']);
});

test('fetch layer: a report whose id is not well-formed text or has a line break is not admitted and is counted', async () => {
  const body = geoJson(geoFeature('ok', {}), geoFeature('a\ud800b', {}, 30), geoFeature('a\nb', {}, 40), geoFeature('a\u2028b', {}, 50));
  const live = await fetchProvider(cfg('usgs'), NOW, answering(body));
  assert.deepEqual([live.status.ok, live.status.events_returned, live.status.rows_rejected], [true, 1, 3], live.status.error);
  assert.deepEqual(live.obs.map((o) => o.providerEventId), ['ok']);
});

test('a numeric magType and a text column nst=1.5 give a line and a feature the schemas accept', async () => {
  const geo = await fetchProvider(cfg('usgs'), NOW, answering(geoJson(geoFeature('m', { magType: 5, status: 1, place: 7 }))));
  assert.deepEqual([geo.obs[0]!.magType, geo.obs[0]!.status, geo.obs[0]!.place], [null, null, null]);
  const text = `#EventID|Time|Latitude|Longitude|Depth/km|MagType|Magnitude|EventLocationName|nst\ngfz1|${ORIGIN_ISO}|10|100|10|mb|4.5|Somewhere|1.5\n`;
  const fdsn = await fetchProvider(cfg('geofon'), NOW, answering(text));
  assert.equal(fdsn.obs[0]!.fields['nst'], '1.5');
  const nodes = [...publishAndValidate([...geo.obs, ...fdsn.obs]).values()];
  assert.equal(nodes.length, 2);
  for (const node of nodes) assert.equal((nodeToFeature(node) as { properties: { nst: unknown } }).properties.nst, null);
});

test('published values keep their types from the chosen row and from a row that only fills gaps', () => {
  const wrong = { tsunami: 0.5, url: true, region: 7, code: 5 };
  const published = (rows: RawObs[]): Record<string, unknown> => {
    const [node, more] = [...publishAndValidate(rows).values()];
    assert.equal(more, undefined, 'one event');
    return (nodeToFeature(node!) as { properties: Record<string, unknown> }).properties;
  };
  const usgs = (fields: Record<string, unknown>): RawObs => raw({ providerEventId: 'u1', fields });
  const ipma = (fields: Record<string, unknown>): RawObs => raw({ provider: 'ipma', providerEventId: 'p1', fields });
  for (const rows of [[usgs(wrong)], [usgs({}), ipma(wrong)]]) {
    const properties = published(rows);
    // As none: `tsunami` is then its default 0. A number under a text key is written out (APIs.md).
    assert.deepEqual([properties['tsunami'], properties['url'], properties['region'], properties['code']], [0, null, '7', '5']);
  }
});

test('the parsers cast no source value to a string', () => {
  for (const file of ['../src/fdsn.ts', '../src/custom.ts']) assert.doesNotMatch(readFileSync(here(file), 'utf8'), /\bas\s+string\b/, file);
});

test('admitRows: totals of the rows not admitted and of the fields removed from the others', () => {
  const out = admitRows([raw({ fields: { a: HUGE, b: HUGE } }), raw({ providerEventId: 'i'.repeat(129), fields: { a: HUGE } })], NOW);
  assert.deepEqual([out.rows.length, out.rejected, out.fieldsDropped], [1, 1, 2]);
});

test('fetch layer: oversized GeoJSON and FDSN text values are bounded and counted on every path', async () => {
  const body = geoJson(geoFeature('big', { place: HUGE, extra: HUGE }), geoFeature('i'.repeat(200), {}, 30));
  const live = await fetchProvider(cfg('usgs'), NOW, answering(body));
  assert.deepEqual([live.status.ok, live.status.events_returned, live.status.rows_rejected, live.status.fields_dropped], [true, 1, 1, 2]);
  assert.equal(live.obs[0]!.place!.length, ROW_LIMITS.placeChars);
  const [node] = [...publishAndValidate(live.obs).values()];
  assert.ok(JSON.stringify(nodeToFeature(node!)).length < 8_000, 'the published feature stays small');

  const sweep = await fetchSweepPage(cfg('usgs'), { kind: 'updated', updatedAfterMs: NOW - DAY, startMs: NOW - 10 * DAY, offset: 1 }, 1000, answering(body), NOW);
  assert.deepEqual([sweep.status.rows_rejected, sweep.status.fields_dropped], [1, 2]);

  const window = await answeringFetch(body, () => fetchProviderWindow(cfg('usgs'), NOW - 3 * DAY, NOW));
  assert.deepEqual([window.obs.length, window.status.fields_dropped], [1, 2]);

  const text = `#EventID|Time|Latitude|Longitude|Depth/km|Author|Catalog|Contributor|ContributorID|MagType|Magnitude|MagAuthor|EventLocationName\ngfz1|${ORIGIN_ISO}|38.1|21.9|10|${HUGE}|c|c|1|mb|4.5|a|Greece\n`;
  const fdsn = await fetchProvider(cfg('geofon'), NOW, answering(text));
  assert.deepEqual([fdsn.status.events_returned, fdsn.status.fields_dropped], [1, 1]);
  assert.equal(fdsn.obs[0]!.fields['Author'], undefined);

  const history = await fetchRange(cfg('usgs'), NOW - 3 * DAY, NOW, {
    limit: 100, minMagnitude: null, spacingMs: 0, timeoutMs: 1000, sleep: async () => {},
    fetcher: async (url) => ({ status: 200, body: url.includes('/count') ? '{"count":2}' : body, latencyMs: 1, retryAfterMs: null }),
  });
  assert.ok(history.ok, !history.ok ? history.error : '');
  assert.deepEqual(history.rows.map((r) => [r.providerEventId, r.fields['extra'], r.place!.length]), [['big', undefined, 512]]);
});

test('fetch layer: custom adapter rows are bounded and counted (SSN description, KOERI solution)', async () => {
  const rss = `<rss><channel><item><title>4.2, ${'E'.repeat(2_000)}</title><description>Fecha: 2026-07-04 06:00:00 (Hora de Mexico) Lat/Lon: 15/-92 ${'€'.repeat(10_000)}</description><geo:lat>15.0</geo:lat><geo:long>-92.0</geo:long></item></channel></rss>`;
  const ssn = await answeringFetch(rss, () => fetchProvider(cfg('mexico'), NOW));
  assert.deepEqual([ssn.status.ok, ssn.status.events_returned, ssn.status.fields_dropped], [true, 1, 1], ssn.status.error);
  assert.equal(ssn.obs[0]!.fields['description'], undefined);
  assert.ok(ssn.obs[0]!.place!.length <= ROW_LIMITS.placeChars);
  publishAndValidate(ssn.obs);

  const before = CUSTOM_ADAPTERS['koeri']!;
  CUSTOM_ADAPTERS['koeri'] = async () => [raw({ provider: 'koeri', fields: { region: 'CRETE', solution: HUGE } })];
  try {
    const live = await fetchProvider(cfg('koeri'), NOW);
    const window = await fetchProviderWindow(cfg('koeri'), NOW - 2 * DAY, NOW);
    for (const out of [live, window]) {
      assert.deepEqual(out.obs[0]!.fields, { region: 'CRETE' });
      assert.equal(out.status.fields_dropped, 1);
    }
  } finally {
    CUSTOM_ADAPTERS['koeri'] = before;
  }
});

test('recovered event pages are admitted like any report', async () => {
  const page = [
    '<table>',
    `<tr><td><font><b>(Region)</b></font></td><td>${'r'.repeat(2_000)}<br />x</td></tr>`,
    '<tr><td><font><b>(Origin Time)</b></font></td><td>2026-07-04 12:00:00 x UTC<br />2026-07-04 19:00:00 x TST</td></tr>',
    '<tr><td><font><b>(Magnitude)</b></font></td><td>2.2</td></tr>',
    '<tr><td><font><b>(Epicenter)</b></font></td><td>19.540°N , 98.386°E&nbsp;</td></tr>',
    '<tr><td><font>(Depth)</font></td><td> 3 Km.</td></tr>',
    '</table>',
  ].join('\n');
  const out = await recoverReports('tmd:17190', [cfg('tmd')], new Map(), NOW - HOT_WINDOW_DAYS * DAY, { fetchPage: async () => page, sleep: async () => {}, now: () => NOW });
  assert.equal(out.rows[0]!.place!.length, ROW_LIMITS.placeChars);
});

test('a status, magType or place of another type neither stops the resolver nor breaks a schema', async () => {
  const bad: unknown[] = [1, true, [], {}];
  const body = geoJson(
    ...bad.flatMap((v, i) => [
      geoFeature(`a${i}`, { status: v, magType: 5, place: {} }, i * 5),
      geoFeature(`b${i}`, { status: 'reviewed', time: ORIGIN + 0.5 }, i * 5),
    ]),
  );
  const emsc = await fetchProvider(cfg('emsc'), NOW, answering(body));
  const usgs = await fetchProvider(cfg('usgs'), NOW, answering(body));
  const rows = [...emsc.obs, ...usgs.obs];
  assert.equal(rows.length, 16);
  assert.ok(rows.every((r) => [r.status, r.magType, r.place].every((v) => v === null || typeof v === 'string') && Number.isInteger(r.eventTimeMs)));
  publishAndValidate(rows);
});

test('a stored row whose status is not a string is ranked unknown and has no review status', () => {
  for (const status of [1, true, {}, []] as unknown as string[]) {
    assert.equal(statusRank(status), 0);
    assert.equal(reviewStatusOfRow({ provider: 'usgs', status, fields: {} }), null);
  }
  const map = new Map<string, EventNode>();
  const resolver = resolverOver(map);
  const node = resolver.ingest(raw(), INGEST).node;
  node.provenance[0]!.status = 1 as unknown as string;
  node.status = 1 as unknown as string;
  const joined = resolver.ingest(raw({ provider: 'emsc', providerEventId: 'e1', status: 'reviewed' }), INGEST).node;
  assert.equal(joined.feedId, node.feedId);
  nodeToFeature(joined, { reviewStatus: true });
});

test('one IGN feature with a numeric loc loses only its own place', async () => {
  const item = (evid: string, loc: unknown, lon: number): unknown => ({ geometry: { coordinates: [lon, 38.1] }, properties: { evid, loc, fecha: ORIGIN_ISO, mag: '2.1' } });
  const js = `var dias30 = ${JSON.stringify({ features: [item('es1', 7, -3), item('es2', ' SW ADRA ', -5)] })};`;
  const out = await answeringFetch(js, () => fetchProvider(cfg('ign'), NOW));
  assert.equal(out.status.ok, true, out.status.error);
  assert.deepEqual(out.obs.map((o) => [o.providerEventId, o.place]), [['es1', null], ['es2', 'SW ADRA']]);
});

test('source helpers: only numbers and numeric strings are numbers, nesting and non-finite numbers are bounded', () => {
  for (const v of [true, false, [], ['5'], {}, { toString: 1 }]) assert.equal(num(v), null, JSON.stringify(v));
  assert.deepEqual([num('5'), num(5), num('')], [5, 5, null]);
  let deep: Record<string, unknown> = { leaf: 1 };
  for (let i = 0; i < 20_000; i++) deep = { k: deep, at: i };
  const flat = flattenScalars({ ...deep, inf: Number.POSITIVE_INFINITY });
  assert.ok(Object.keys(flat).every((k) => k.split('.').length <= 8));
  assert.equal(flat['inf'], undefined);
});

/** A small seeded generator (mulberry32), so a failure repeats. */
function prng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ODD_VALUES: unknown[] = [
  null, true, false, 0, -1, 0.5, 400, 9.2e18, 1e300, '', ' ', '7', '-1', 'reviewed', 'manual', 'a\u0000b', 'http://example.org/x',
  'x'.repeat(100), 'y'.repeat(40_000), [], [1, 'a'], {}, { toString: 1 }, { name: 5 }, { a: { b: { c: 'd' } } },
];

/** `good` with about a third of its members replaced by a value of another type, and a few of `extra` added. */
function scramble(rand: () => number, good: Record<string, unknown>, extra: readonly string[] = []): Record<string, unknown> {
  const pick = (): unknown => ODD_VALUES[Math.floor(rand() * ODD_VALUES.length)];
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(good)) out[k] = rand() < 0.3 ? pick() : v;
  for (const k of extra) if (rand() < 0.3) out[k] = pick();
  return out;
}

const CANON_NAMES = ['url', 'detail', 'felt', 'cdi', 'mmi', 'alert', 'tsunami', 'sig', 'nst', 'dmin', 'rms', 'gap', 'tz', 'type', 'title', 'code', 'ids', 'sources', 'types', 'auth', 'agency', 'country', 'region'];

test('random types through parseGeoJSON and the exported parsers: nothing throws and every admitted row validates', () => {
  const rand = prng(28);
  const iso = ORIGIN_ISO;
  const rows = (n: number, make: (i: number) => unknown): unknown[] => [null, 7, 'row', ...Array.from({ length: n }, (_, i) => make(i))];
  let admitted = 0;
  for (let round = 0; round < 25; round++) {
    const parsed: RawObs[] = [
      ...parseGeoJSON(
        geoJson(...rows(12, (i) => geoFeature(rand() < 0.2 ? {} : `g${i}`, scramble(rand, { time: ORIGIN, updated: NOW - HOUR, status: 'reviewed', mag: 4.5, magType: 'ml', place: 'Greece', depth: 10 }, CANON_NAMES), i))),
        'usgs',
      ),
      ...parseAfad(rows(8, (i) => scramble(rand, { eventID: `a${i}`, date: iso, latitude: '38', longitude: String(i * 2), depth: '7', magnitude: '2.1', type: 'ML', location: 'Turkey', lastUpdateDate: iso }, CANON_NAMES)), 'afad'),
      ...parseTmd({ events: rows(8, (i) => scramble(rand, { eventID: `t${i}`, otime: iso, lat: 19, lon: 98 + i, depth: 3, mag: 2.2, region: 'Pai' }, CANON_NAMES)) }, 'tmd'),
      ...parseJmaList(rows(8, (i) => scramble(rand, { eid: `j${i}`, ctt: '20260704120000', cod: `+36.0+${130 + i}.0-10000/`, at: `${iso}+00:00`, rdt: `${iso}+00:00`, mag: '4.0', en_anm: 'Kanto', anm: 'x' }, CANON_NAMES)), 'jma'),
      ...parseGeosphere(rows(8, (i) => scramble(rand, { author: 'GeoSphere Austria', event_id: `s${i}`, datetime_utc: iso, lat: 47, lon: i * 3, depth: 5, reference_magnitude: [2.5, 'ML'], region: 'Tirol', is_verified: true }, CANON_NAMES)), 'geosphere'),
      ...parseAec(rows(8, (i) => ({ event: scramble(rand, { event_name: `aka${i}`, event_time_epoch: String(ORIGIN / 1000), lat: 61, lng: -150 + i, depth_km: 10, magnitude: 2, magnitude_type: 'ml', place_km: 'Alaska', version: 2 }, CANON_NAMES) })), 'aec'),
    ];
    const out = admitRows(parsed, NOW).rows;
    admitted += out.length;
    publishAndValidate(out);
  }
  assert.ok(admitted > 500, `${admitted} rows admitted`);
});

test('random types through the adapters that read their own answer: the source stays ok and every row validates', async () => {
  const rand = prng(57);
  const iso = ORIGIN_ISO;
  const many = (make: (i: number) => Record<string, unknown>): Record<string, unknown>[] => Array.from({ length: 10 }, (_, i) => make(i));
  const point = (p: Record<string, unknown>, i: number): unknown => ({ geometry: { coordinates: [i * 3, 38] }, properties: p });
  const escaped = (o: unknown): string => JSON.stringify(o).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
  const answers: Record<string, () => string> = {
    cenc: () => JSON.stringify(many((i) => scramble(rand, { id: `c${i}`, time: iso, latitude: 30, longitude: 100 + i, depth: 10, magnitude: 4, location: 'x' }, CANON_NAMES))),
    kagsr: () => JSON.stringify({ features: many((i) => scramble(rand, { eventId: `k${i}`, time: iso, latitude: 53, longitude: 158 + i, depth: 40, magnitude: 4, magnitudeType: 'ML', nearestLocality: { name: 'x' } }, CANON_NAMES)).map((p, i) => point(p, i)) }),
    ncs: () => many((i) => scramble(rand, { event_id: `n${i}`, origin_time: `${iso.replace('T', ' ')} IST`, lat_long: `28, ${70 + i}`, magnitude_depth: 'M: 3.1, D: 10km', event_type: 'Reviewed', event_name: 'M: 3.1 - Delhi' }, CANON_NAMES))
      .map((o) => `<div data-json="${escaped(o)}"></div>`).join(''),
    ipma: () => JSON.stringify({ data: many((i) => scramble(rand, { sismoId: `p${i}`, time: iso, dataUpdate: iso, lat: '38', lon: String(-i * 3), depth: 5, magnitud: '2.0', magType: 'ML', obsRegion: 'Azores' }, CANON_NAMES)) }),
    igp: () => JSON.stringify(many((i) => scramble(rand, { codigo: `i${i}`, fecha_utc: `${iso.slice(0, 10)}T00:00:00.000Z`, hora_utc: `1970-01-01T${iso.slice(11)}.000Z`, latitud: '-12', longitud: String(-77 + i), profundidad: 30, magnitud: '4.0', tipomagnitud: 'ML', referencia: 'Lima', updatedAt: iso }, CANON_NAMES))),
    ign: () => `var dias30 = ${JSON.stringify({ features: many((i) => scramble(rand, { evid: `e${i}`, fecha: iso, depth: 5, mag: '2.1', magtype: 'mbLg', loc: 'ADRA' }, CANON_NAMES)).map((p, i) => point(p, i)) })};`,
    imo: () => JSON.stringify({ features: many((i) => scramble(rand, { event_id: `m${i}`, time: iso, updated_time: iso, evaluation_mode: 'manual', depth: 5, magnitude: 1.1, magnitude_type: 'Mlw', region: 'x' }, CANON_NAMES)).map((p, i) => point(p, i)) }),
    bmkg: () => JSON.stringify({ Infogempa: { gempa: many((i) => scramble(rand, { DateTime: new Date(ORIGIN + i * HOUR).toISOString(), Coordinates: `-6,${106 + i}`, Kedalaman: '10 km', Magnitude: '5.0', Wilayah: 'Java' }, CANON_NAMES)) } }),
  };
  for (const [id, answer] of Object.entries(answers)) {
    let admitted = 0;
    for (let round = 0; round < 20; round++) {
      const out = await answeringFetch(answer(), () => fetchProvider(cfg(id), NOW));
      assert.equal(out.status.ok, true, `${id} round ${round}: ${out.status.error}`);
      admitted += out.obs.length;
      publishAndValidate(out.obs);
    }
    assert.ok(admitted > 30, `${id}: ${admitted} rows admitted`);
  }
});

test('a stored update stamp later than the time a run works at is read as none: publication, choice of solution and the stale check', () => {
  const map = new Map<string, EventNode>();
  const resolver = resolverOver(map);
  // IPMA's row ranks below USGS's by priority, so only its stamp could put it first.
  const stored = raw({ provider: 'ipma', providerEventId: 'p1', providerUpdatedMs: NOW - HOUR, status: null });
  const node = resolver.ingest(stored, INGEST).node;
  node.provenance[0]!.providerUpdatedMs = FUTURE_STAMP;

  const again = admitRow({ ...stored, providerUpdatedMs: FUTURE_STAMP }, NOW)!;
  assert.equal(again.providerUpdatedMs, null);
  assert.equal(resolver.ingest(again, INGEST).changed, false, 'an unchanged re-report writes nothing');
  const published = nodeToFeature(node) as { properties: { updated: number } };
  assert.equal(published.properties.updated, node.eventTimeMs);
  assert.equal(resolver.isOlderThanStored({ ...stored, providerUpdatedMs: NOW - HOUR }), false);

  const joined = resolver.ingest(raw({ provider: 'usgs', providerEventId: 'u1', status: null }), INGEST).node;
  assert.equal(joined.feedId, node.feedId);
  assert.equal(joined.chosenProvider, 'usgs');
});

/** `body` with the wall clock of the process reading `ms`. */
function atWallClock<T>(ms: number, body: () => T): T {
  const real = Date.now;
  Date.now = () => ms;
  try {
    return body();
  } finally {
    Date.now = real;
  }
}

test('the Resolver judges stored stamps at the time it is given, whatever the wall clock reads', () => {
  const stamp = Date.parse('2027-06-01T00:00:00Z');
  const map = new Map<string, EventNode>();
  // IPMA ranks below USGS by priority: only a stored stamp that counts puts it first.
  resolverOver(map).ingest(raw({ provider: 'ipma', providerEventId: 'p1', status: null }), INGEST).node.provenance[0]!.providerUpdatedMs = stamp;
  const chosen = (wallClock: number, stampNowMs?: number): string =>
    atWallClock(wallClock, () => {
      const resolver = new Resolver(structuredClone(map), priorityMap(registry), configMap(registry), NOW, stampNowMs === undefined ? {} : { stampNowMs });
      return resolver.ingest(raw({ provider: 'usgs', providerEventId: 'u1', status: null }), INGEST).node.chosenProvider;
    });
  for (const wallClock of [NOW, stamp - DAY, stamp + DAY, Date.UTC(2098, 0, 1)]) {
    assert.equal(chosen(wallClock), 'usgs', 'without stampNowMs the time is nowMs');
    assert.equal(chosen(wallClock, stamp - 2 * HOUR), 'usgs', 'a stamp after the passed time is read as none');
    assert.equal(chosen(wallClock, stamp - HOUR), 'ipma', 'within the hour of skew it counts');
    assert.equal(chosen(wallClock, stamp + DAY), 'ipma');
  }
});

test('aggregate run: status.json counts the rows not admitted and the fields removed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-admit-'));
  try {
    const data = join(root, 'data');
    mkdirSync(dataPaths(data).indexDir, { recursive: true });
    writeFileSync(dataPaths(data).head, '{"seq":0,"ingest_time":""}\n');
    writeFileSync(dataPaths(data).watermarks, '{}\n');
    writeGeneration(data, emptyGeneration());
    writeFileSync(join(root, 'registry.json'), JSON.stringify({ providers: [cfg('usgs')] }));
    // Every request of the run (live, both sweeps) gets this answer; nothing leaves the machine.
    const time = Date.now() - DAY;
    const body = geoJson(geoFeature('ok', { time, status: 1, extra: HUGE }), geoFeature('i'.repeat(200), { time }, 30));
    writeFileSync(join(root, 'answer.mjs'), `globalThis.fetch = async () => new Response(${JSON.stringify(body)});\n`);

    const env: NodeJS.ProcessEnv = { ...process.env, DATA_DIR: data, REGISTRY_PATH: join(root, 'registry.json') };
    delete env['FEED_RECOVER'];
    delete env['RUN_INGEST_TIME'];
    await promisify(execFile)(process.execPath, ['--import', 'tsx', '--import', pathToFileURL(join(root, 'answer.mjs')).href, 'src/aggregate.ts'], { cwd: here('..'), env });

    const status = JSON.parse(readFileSync(dataPaths(data).status, 'utf8')) as { rows_rejected: number; fields_dropped: number; providers: Record<string, { rows_rejected: number; fields_dropped: number }> };
    // One of each in the live answer and in each of the two sweeps.
    assert.deepEqual([status.rows_rejected, status.fields_dropped], [3, 3]);
    assert.deepEqual([status.providers['usgs']!.rows_rejected, status.providers['usgs']!.fields_dropped], [1, 1]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
