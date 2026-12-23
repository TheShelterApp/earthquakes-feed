import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ROW_LIMITS } from '../src/admit.js';
import { type ParseStats, parseGeoJSON } from '../src/fdsn.js';
import { fetchProvider, loadRegistry } from '../src/providers.js';
import { FLATTEN_LIMITS, IDENTITY_FIELDS, flattenScalars, isRecord } from '../src/util.js';

// flattenScalars bounds what it builds from one record while it builds it (admit.ts bounds the report afterwards): the
// length of a dotted name, the depth of nesting and the number of members.

const ORIGIN = Date.parse('2026-07-04T12:00:00Z');
const NOW = ORIGIN + 3_600_000;

/** flattenScalars with the number of members it said it left out. */
function flatten(record: Record<string, unknown>): { out: ReturnType<typeof flattenScalars>; dropped: number } {
  let dropped = 0;
  return { out: flattenScalars(record, () => void dropped++), dropped };
}

const geoJson = (properties: Record<string, unknown>): string =>
  JSON.stringify({ type: 'FeatureCollection', features: [{ type: 'Feature', id: 'x', properties: { time: ORIGIN, ...properties }, geometry: { type: 'Point', coordinates: [21.9, 38.1, 10] } }] });

const members = (n: number, prefix = 'k'): Record<string, number> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${prefix}${i}`, i]));

test('a long name is left out with everything under it, without building the names below it', () => {
  const wide = JSON.parse(`{"${'n'.repeat(90_000)}":${JSON.stringify(members(50_000))},"net":"us"}`) as Record<string, unknown>;
  const started = performance.now();
  const { out, dropped } = flatten(wide);
  assert.ok(performance.now() - started < 1_000, 'returns at once');
  assert.deepEqual(out, { net: 'us' });
  assert.equal(dropped, 1, 'a nested object left out counts once');

  const stats: ParseStats = { rows: 0 };
  const [row] = parseGeoJSON(geoJson(wide), 'usgs', stats);
  assert.deepEqual(row!.fields, { time: ORIGIN, net: 'us' });
  assert.equal(stats.fieldsDropped, 1);
});

test('a dotted name may have the limit in characters, one more is left out', () => {
  assert.equal(FLATTEN_LIMITS.nameChars, ROW_LIMITS.fieldNameChars);
  const max = FLATTEN_LIMITS.nameChars;
  const { out, dropped } = flatten({ ['t'.repeat(max)]: 1, ['u'.repeat(max + 1)]: 2, ['p'.repeat(50)]: { ['c'.repeat(max - 51)]: 3, ['d'.repeat(max - 50)]: 4, ['e'.repeat(max - 50)]: [5] } });
  assert.deepEqual(Object.keys(out), ['t'.repeat(max), `${'p'.repeat(50)}.${'c'.repeat(max - 51)}`]);
  assert.equal(dropped, 3);
});

test('nesting stops at the depth limit, and what is cut is counted', () => {
  const nested = (levels: number): Record<string, unknown> => (levels === 1 ? { leaf: 1 } : { k: nested(levels - 1) });
  assert.deepEqual(flatten(nested(8)), { out: { 'k.k.k.k.k.k.k.leaf': 1 }, dropped: 0 });
  assert.deepEqual(flatten(nested(9)), { out: {}, dropped: 1 });
});

test('a number that is not finite is left out and counted; null and empty values are not counted', () => {
  const { out, dropped } = flatten(JSON.parse('{"a":1e999,"b":-1e999,"c":null,"d":"","e":0,"f":false}') as Record<string, unknown>);
  assert.deepEqual(out, { e: 0, f: false });
  assert.equal(dropped, 2);
});

test('one record gives at most 512 members, the identity members over that count, in the record’s order', () => {
  const identity = { ids: ',us1,', auth: 'EMSC', Author: 'GFZ', unid: 'u1', source_id: 's1' };
  const { out, dropped } = flatten({ first: 1, ...members(600), ...identity, last: 2 });
  assert.equal(FLATTEN_LIMITS.fields, 512);
  assert.deepEqual(Object.keys(out), ['first', ...Object.keys(members(511)), ...Object.keys(identity)]);
  assert.equal(dropped, 90, '89 numbered members and the last one');
  assert.deepEqual([...IDENTITY_FIELDS], Object.keys(identity));

  // An identity name below the top level is an ordinary member: it counts towards the limit and is left out past it.
  const below = flatten(Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`o${i}`, { ids: i }])));
  assert.equal(Object.keys(below.out).length, 512);
  assert.equal(below.dropped, 88);
  // So is one inside an object that has an identity name itself, while the top-level identity member is kept.
  const inside = flatten({ ...members(512), ids: { auth: 'x' }, auth: 'y' });
  assert.deepEqual(Object.keys(inside.out).slice(512), ['auth']);
  assert.equal(inside.dropped, 1);
  // Members of nested objects count one by one towards the limit.
  const nested = flatten({ a: members(600), auth: 'x' });
  assert.equal(Object.keys(nested.out).length, 513);
  assert.equal(nested.dropped, 88);
});

test('the live path counts what flattening left out in fields_dropped', async () => {
  const usgs = loadRegistry(fileURLToPath(new URL('../providers/registry.json', import.meta.url))).find((p) => p.id === 'usgs')!;
  const body = geoJson({ ...members(600), ['n'.repeat(200)]: 1 });
  const out = await fetchProvider(usgs, NOW, async () => ({ status: 200, body, latencyMs: 1 }));
  assert.equal(out.status.ok, true, out.status.error);
  // `time` and 600 numbered members and the long name, of which admission keeps ROW_LIMITS.fields.
  assert.equal(Object.keys(out.obs[0]!.fields).length, ROW_LIMITS.fields);
  assert.equal(out.status.fields_dropped, 602 - ROW_LIMITS.fields);
});

/** Flattening without limits on names, depth or count: what the fixtures' records must still give. */
function unlimited(record: Record<string, unknown>, prefix = '', out: Record<string, unknown> = {}): Record<string, unknown> {
  for (const [k, v] of Object.entries(record)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v == null || v === '') continue;
    if (Array.isArray(v)) out[key] = JSON.stringify(v);
    else if (typeof v === 'object') unlimited(v as Record<string, unknown>, key, out);
    else out[key] = v;
  }
  return out;
}

/** The source records of a JSON document: a GeoJSON answer's `properties`, a list's members, else the document; and the
 *  `fields` a stored line holds. */
function recordsOf(doc: unknown): Record<string, unknown>[] {
  if (Array.isArray(doc)) return doc.flatMap(recordsOf);
  if (!isRecord(doc)) return [];
  if (Array.isArray(doc['features'])) return (doc['features'] as { properties?: unknown }[]).flatMap((f) => recordsOf(f.properties));
  return isRecord(doc['fields']) ? [doc, doc['fields']] : [doc];
}

test('every fixture record flattens to the same bytes as without the limits', () => {
  const dir = fileURLToPath(new URL('./fixtures/', import.meta.url));
  let records = 0;
  for (const name of readdirSync(dir).filter((f) => /\.(nd)?json$/.test(f))) {
    const text = readFileSync(`${dir}${name}`, 'utf8');
    const docs: unknown[] = name.endsWith('.ndjson') ? text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as unknown) : [JSON.parse(text) as unknown];
    for (const record of docs.flatMap(recordsOf)) {
      const { out, dropped } = flatten(record);
      assert.equal(JSON.stringify(out), JSON.stringify(unlimited(record)), name);
      assert.equal(dropped, 0, name);
      records++;
    }
  }
  assert.ok(records > 1_000, `${records} records`);
});
