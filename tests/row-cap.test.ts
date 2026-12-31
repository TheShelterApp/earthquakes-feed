import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { FETCH_LIMIT, LIVE_RESOLVER_OPTIONS, MAX_PROVIDER_ROWS_PER_EVENT, dataPaths } from '../src/config.js';
import { Resolver } from '../src/dedup.js';
import { emptyGeneration, writeGeneration } from '../src/event-map-store.js';
import { runFeedSideSteps } from '../src/heal.js';
import { LogBuffer } from '../src/oplog.js';
import { configMap, loadRegistry, priorityMap } from '../src/providers.js';
import { capRows } from '../src/row-cap.js';
import type { EventNode, Observation, ProviderConfig, RawObs } from '../src/types.js';

// A run ingests at most a source's row cap from one live answer (src/row-cap.ts): the newest origins, the rest counted.

const here = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));
const registry = loadRegistry(here('../providers/registry.json'));
const T = Date.parse('2026-12-20T00:00:00Z');

const obs = (provider: string, id: string, eventTimeMs: number, over: Partial<RawObs> = {}): RawObs => ({
  provider, providerEventId: id, eventTimeMs, providerUpdatedMs: null, status: null, lat: 10, lon: 20, depth: 10, mag: 2, magType: 'ml',
  place: 'test', knownAliasIds: [], fields: {}, ...over,
});

test('capRows keeps the newest rows of a source over its cap, in the order given, and every row of the others', () => {
  const cfg = new Map([['a', { id: 'a', maxRows: 3 } as ProviderConfig]]);
  const a = [5, 1, 4, 2, 3].map((n) => obs('a', `a${n}`, T + n));
  const b = [1, 2, 3, 4].map((n) => obs('b', `b${n}`, T + n));
  const out = capRows([a[0]!, b[0]!, ...a.slice(1), ...b.slice(1)], cfg);
  assert.deepEqual(out.rows.map((r) => r.providerEventId), ['a5', 'b1', 'a4', 'a3', 'b2', 'b3', 'b4']);
  assert.deepEqual([out.total, out.byProvider], [2, { a: 2 }]);

  const within = capRows(b, new Map());
  assert.deepEqual([within.rows, within.total, within.byProvider], [b, 0, {}], 'no entry: the default cap');
});

test('capRows: rows of one origin time are chosen by id, whatever order the answer lists them in', () => {
  const cfg = new Map([['a', { id: 'a', maxRows: 2 } as ProviderConfig]]);
  const rows = ['c', 'a', 'b'].map((id) => obs('a', id, T));
  const ids = (list: RawObs[]): string[] => capRows(list, cfg).rows.map((r) => r.providerEventId).sort();
  assert.deepEqual(ids(rows), ['a', 'b']);
  assert.deepEqual(ids([...rows].reverse()), ['a', 'b']);
});

test('registry: maxRows, where a source has it, is a whole number of rows', () => {
  for (const p of registry) if (p.maxRows !== undefined) assert.ok(Number.isInteger(p.maxRows) && p.maxRows > 0, p.id);
});

test('aggregate run: 20,000 rows of one source give its newest 5,000 and row_cap 15,000; another source gives every row its events have room for', async () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-row-cap-'));
  try {
    const data = join(root, 'data');
    mkdirSync(dataPaths(data).indexDir, { recursive: true });
    writeFileSync(dataPaths(data).head, '{"seq":0,"ingest_time":""}\n');
    writeFileSync(dataPaths(data).watermarks, '{}\n');
    writeGeneration(data, emptyGeneration());
    writeFileSync(join(root, 'registry.json'), JSON.stringify({ providers: registry.filter((p) => p.id === 'usgs' || p.id === 'emsc') }));
    // The newest 5,000 origins a minute apart, so that no day is over the source's day budget (size-budget.test.ts), the
    // others 8 s apart before them, spread over the globe; the oldest rows carry the newest update stamps.
    // EMSC lists 40 events and one more solution under 20 ids. The sweeps get an empty answer. Nothing leaves the machine.
    writeFileSync(
      join(root, 'answer.mjs'),
      `const now = Date.now();
const n = 20000;
const usgs = Array.from({ length: n }, (_, i) => ({ type: 'Feature', id: 'us' + String(i).padStart(5, '0'),
  geometry: { type: 'Point', coordinates: [((i * 37) % 3500) / 10 - 175, ((i * 13) % 1600) / 10 - 80, 10] },
  properties: { time: now - 3600000 - Math.min(i, 5000) * 60000 - Math.max(0, i - 5000) * 8000, updated: now - 3600000 + i, mag: 2, magType: 'ml', place: 'x', status: 'automatic', type: 'earthquake' } }));
const emsc = Array.from({ length: 60 }, (_, i) => ({ unid: 'e' + i, k: Math.min(i, 40) })).map(({ unid, k }) => ({ type: 'Feature', id: unid, geometry: { type: 'Point', coordinates: [k * 4 - 80, 85, -10] },
  properties: { unid, time: new Date(now - 47 * 3600000 + k * 600000).toISOString(), lat: 85, lon: k * 4 - 80, depth: 10, mag: 3, magtype: 'mb', auth: 'X', evtype: 'ke' } }));
const collection = (features) => new Response(JSON.stringify({ type: 'FeatureCollection', metadata: { count: features.length }, features }));
globalThis.fetch = async (url) => {
  const u = String(url);
  if (/updatedafter|includedeleted/.test(u)) return collection([]);
  return collection(u.includes('usgs.gov') ? usgs : emsc);
};
`,
    );
    const env: NodeJS.ProcessEnv = { ...process.env, DATA_DIR: data, REGISTRY_PATH: join(root, 'registry.json') };
    for (const k of ['FEED_RECOVER', 'RUN_INGEST_TIME', 'FETCH_LIMIT']) delete env[k];
    const { stderr } = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--import', pathToFileURL(join(root, 'answer.mjs')).href, 'src/aggregate.ts'], { cwd: here('..'), env, maxBuffer: 1 << 26 });
    assert.match(stderr, /::warning title=Row cap::.*15000 rows.*\{"usgs":15000\}/);

    type Status = { row_cap: number; rows_held: number; stale_dropped: number; observations_returned: number; heal_capped?: boolean; providers: Record<string, { events_returned: number; row_cap?: number }> };
    const status = JSON.parse(readFileSync(dataPaths(data).status, 'utf8')) as Status;
    assert.deepEqual([status.row_cap, status.rows_held, status.stale_dropped, status.observations_returned], [15_000, 20 - MAX_PROVIDER_ROWS_PER_EVENT, 0, 20_060]);
    assert.deepEqual([status.providers['usgs']!.events_returned, status.providers['usgs']!.row_cap], [20_000, 15_000]);
    assert.deepEqual([status.providers['emsc']!.events_returned, status.providers['emsc']!.row_cap], [60, undefined]);
    assert.equal(status.heal_capped, undefined);

    const dir = dataPaths(data).observationsDir;
    const lines = readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.ndjson'))
      .flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean))
      .map((l) => JSON.parse(l) as Observation);
    const idsOf = (p: string): string[] => lines.filter((l) => l.op === 'observe' && l.provider === p).map((l) => l.provider_event_id).sort();
    assert.deepEqual(idsOf('usgs'), Array.from({ length: FETCH_LIMIT }, (_, i) => `us${String(i).padStart(5, '0')}`), 'the newest origins');
    assert.equal(idsOf('emsc').length, 40 + MAX_PROVIDER_ROWS_PER_EVENT);
    assert.equal(new Set(lines.filter((l) => l.provider === 'emsc').map((l) => l.feed_id)).size, 41, 'a held row mints no event');
    assert.equal(lines.filter((l) => l.op === 'tombstone').length, 0, 'a row left out withdraws nothing');
    // The watermark is the newest stamp of the rows ingested, 4,999 ms after the oldest one; the rows left out carry later ones.
    const stamps = lines.filter((l) => l.provider === 'usgs').map((l) => Date.parse(l.provider_updated!));
    const mark = (JSON.parse(readFileSync(dataPaths(data).watermarks, 'utf8')) as Record<string, number>)['usgs'];
    assert.equal(mark, stamps.reduce((a, b) => Math.max(a, b)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** 2,000 EMSC rows of the Flores Sea swarm, origins 2026-08-16 to 08-21, from the published day files (data: EMSC/CSEM,
 *  https://www.emsc-csem.org, CC BY 4.0). */
function swarm(): RawObs[] {
  return readFileSync(here('fixtures/emsc-swarm-2026-08.csv'), 'utf8').split('\n').slice(1).filter(Boolean).map((l) => {
    const [id, time, lat, lon, depth, mag, magType, auth] = l.split(',') as [string, string, string, string, string, string, string, string];
    const num = (s: string): number | null => (s === '' ? null : Number(s));
    return obs('emsc', id, Date.parse(time), { lat: Number(lat), lon: Number(lon), depth: num(depth), mag: num(mag), magType: magType || null, place: 'FLORES SEA', fields: { auth, unid: id } });
  });
}

test('a real swarm of 2,000 rows keeps every row under the live limits and withdraws nothing', () => {
  const now = Date.parse('2026-08-21T12:00:00Z');
  const rows = swarm();
  assert.equal(rows.length, 2000);
  const cfg = configMap(registry);
  const map = new Map<string, EventNode>();
  const root = mkdtempSync(join(tmpdir(), 'efd-swarm-'));
  try {
    for (let run = 0; run < 2; run++) {
      const at = new Date(now + run * 300_000).toISOString();
      const capped = capRows(rows, cfg);
      assert.deepEqual([capped.rows.length, capped.total], [2000, 0]);
      const resolver = new Resolver(map, priorityMap(registry), cfg, now + run * 300_000, LIVE_RESOLVER_OPTIONS);
      const log = new LogBuffer(run * 10_000, at);
      for (const r of capped.rows) log.recordIngest(r, resolver.ingest(r, at));
      runFeedSideSteps(root, resolver, log, { healDue: false, loadDays: 10, ingestTime: at });
      assert.equal(resolver.rowsHeld.size, 0);
      assert.equal(log.lines.filter((l) => l.op === 'tombstone').length, 0);
      if (run === 1) assert.equal(log.lines.length, 0, 'the same answer again changes nothing');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const stored = [...map.values()].filter((n) => n.state === 'live').flatMap((n) => n.provenance.map((r) => r.nativeId));
  assert.deepEqual(stored.sort(), rows.map((r) => r.providerEventId).sort());
});
