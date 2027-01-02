import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { HOT_WINDOW_DAYS, LATE_WITHHELD_MAX, LIVE_RESOLVER_OPTIONS, dataPaths } from '../src/config.js';
import { Resolver } from '../src/dedup.js';
import { emptyGeneration, writeGeneration } from '../src/event-map-store.js';
import { type WithheldReports, loadLateWithheld, retryLateWithheld, saveLateWithheld } from '../src/late-withheld.js';
import { LogBuffer } from '../src/oplog.js';
import { configMap, loadRegistry, priorityMap } from '../src/providers.js';
import { revisionSweep } from '../src/sweep.js';
import type { EventNode, RawObs } from '../src/types.js';

// A late ComCat report is withheld beside an event an https source speaks for, and looked at again in each run
// (src/late-withheld.ts) until it joins, is added or is past the hot window.

const registry = loadRegistry(fileURLToPath(new URL('../providers/registry.json', import.meta.url)));
const prio = priorityMap(registry);
const cfg = configMap(registry);
const DAY = 86_400_000;
const NOW = Date.parse('2026-12-20T12:00:00Z');
const AT = NOW - 3 * DAY;
const KM_PER_DEG = 111.195;
const iso = (ms: number): string => new Date(ms).toISOString();
const north = (km: number): number => 45 + km / KM_PER_DEG;
// 45 N, 3 E: inside RéNaSS's region.
const obs = (provider: string, id: string, over: Partial<RawObs> = {}): RawObs => ({
  provider, providerEventId: id, eventTimeMs: AT, providerUpdatedMs: null, status: 'automatic', lat: 45, lon: 3, depth: 10, mag: 4, magType: 'ML',
  place: provider, knownAliasIds: [], fields: {}, ...over,
});
const late = (over: Partial<RawObs> = {}): RawObs =>
  obs('usgs', 'us7000late', { status: 'reviewed', lat: north(40), eventTimeMs: AT + 20_000, mag: 4, providerUpdatedMs: NOW, fields: { ids: ',us7000late,' }, ...over });
const live = (map: ReadonlyMap<string, EventNode>): EventNode[] => [...map.values()].filter((n) => n.state === 'live');
const ids = (map: ReadonlyMap<string, EventNode>): string[] => live(map).map((n) => n.provenance.map((r) => `${r.provider}:${r.nativeId}`).sort().join(' ')).sort();

/** aggregate's order over one event map: the sweep, the deletes, the second look at the withheld reports. */
class Feed {
  readonly map = new Map<string, EventNode>();
  reports: WithheldReports = new Map();
  constructor(rows: RawObs[], private at = NOW) {
    const r = new Resolver(this.map, prio, cfg, NOW);
    for (const raw of rows) r.ingest(raw, iso(AT + 600_000));
  }

  run(more: { sweep?: RawObs[]; deletes?: RawObs[]; atMs?: number } = {}) {
    this.at = more.atMs ?? this.at + 300_000;
    const ingestTime = iso(this.at);
    const r = new Resolver(this.map, prio, cfg, this.at, LIVE_RESOLVER_OPTIONS);
    const log = new LogBuffer(1000, ingestTime);
    const sweep = revisionSweep(r, log, more.sweep ?? [], {}, ingestTime, undefined, this.at);
    for (const raw of more.deletes ?? []) r.tombstoneProvider(raw, ingestTime);
    const again = retryLateWithheld(r, log, this.reports, { withheld: sweep.lateWithheld.map((w) => w.report), deletes: more.deletes ?? [], watermarks: {}, ingestTime, nowMs: this.at });
    return { minted: sweep.lateMinted.length + again.lateMinted.length, lines: log.lines, dropped: again.dropped };
  }
}

test('only an event an https source speaks for withholds a late report', () => {
  for (const [label, beside, withheld] of [
    ['EMSC', [obs('emsc', 'e1')], true],
    ['RESIF in RéNaSS’s region', [obs('resif', 'f1')], true],
    ['KOERI alone', [obs('koeri', 'k1')], false],
    ['SSN alone', [obs('mexico', 'm1')], false],
    ['KOERI and EMSC’s copy of it', [obs('koeri', 'k1'), obs('emsc', 'e1', { fields: { auth: 'KOERI' } })], true],
    ['GeoNet far outside its region', [obs('geonet', 'g1')], false],
    ['EMSC without a magnitude', [obs('emsc', 'e1', { mag: null })], true],
  ] as const) {
    const feed = new Feed([...beside]);
    assert.deepEqual([feed.run({ sweep: [late()] }).minted, feed.reports.size], withheld ? [0, 1] : [1, 0], label);
  }
  const ipgp = new Feed([obs('ipgp', 'i1', { lat: 16, lon: -61.5 })]);
  assert.equal(ipgp.run({ sweep: [late({ lat: 16 + 40 / KM_PER_DEG, lon: -61.5 })] }).minted, 0, 'IPGP in the Antilles');
});

test('a plain http row and a marked row do not make an event one that withholds a late report', () => {
  const late1 = (lat: number, lon: number): RawObs => late({ lat: lat + 40 / KM_PER_DEG, lon });
  // KOERI inside its own region; GeoNet far outside its own.
  const turkey = { lat: 39.3, lon: 29 };
  for (const [label, beside, withheld] of [
    ['KOERI alone', [obs('koeri', 'k1', turkey)], false],
    ['KOERI and GeoNet', [obs('koeri', 'k1', turkey), obs('geonet', 'g1', turkey)], false],
    ['AFAD and KOERI', [obs('koeri', 'k1', turkey), obs('afad', 'a1', turkey)], true],
  ] as const) {
    assert.equal(new Feed([...beside]).run({ sweep: [late1(39.3, 29)] }).minted, withheld ? 0 : 1, label);
  }
  for (const stray of [false, true]) {
    const feed = new Feed([obs('geonet', 'g1'), obs('emsc', 'e1')]);
    const [event] = live(feed.map);
    assert.equal(event!.provenance.length, 2);
    if (stray) event!.provenance.find((r) => r.provider === 'emsc')!.stray = true;
    assert.equal(feed.run({ sweep: [late()] }).minted, stray ? 1 : 0, `EMSC’s row marked: ${stray}`);
  }
});

test('without the source trust rules every event beside it withholds a late report', () => {
  const rules = { ...LIVE_RESOLVER_OPTIONS.rules, sourceTrust: false };
  for (const [label, beside, report] of [
    ['KOERI alone', obs('koeri', 'k1'), late()],
    ['GeoNet far outside its region', obs('geonet', 'g1'), late()],
    ['EMSC without a magnitude, M7.1', obs('emsc', 'e1', { mag: null }), late({ mag: 7.1 })],
  ] as const) {
    const outcome = (options: typeof LIVE_RESOLVER_OPTIONS): string => {
      const { map } = new Feed([beside]);
      return new Resolver(map, prio, cfg, NOW, options).reviseOrMintInHotWindow(report, iso(NOW)).kind;
    };
    assert.equal(outcome({ ...LIVE_RESOLVER_OPTIONS, rules }), 'withheld', label);
    assert.equal(outcome(LIVE_RESOLVER_OPTIONS), 'minted', label);
  }
});

test('an event without a magnitude withholds no report of M5.5 or more', () => {
  for (const [mag, minted] of [[5.4, 0], [5.5, 1], [7.1, 1], [null, 0]] as const) {
    assert.equal(new Feed([obs('emsc', 'e1', { mag: null })]).run({ sweep: [late({ mag })] }).minted, minted, `M${mag}`);
  }
});

test('a withheld report is added in the run its neighbour leaves the feed, once', () => {
  const feed = new Feed([obs('emsc', 'e1')]);
  feed.run({ sweep: [late()] });
  for (let i = 0; i < 2; i++) assert.deepEqual([feed.run().lines.length, feed.reports.size], [0, 1], 'nothing changes while it stands');
  const { minted, lines } = feed.run({ deletes: [obs('emsc', 'e1')] });
  assert.deepEqual([minted, feed.reports.size, ids(feed.map)], [1, 0, ['usgs:us7000late']]);
  assert.match(lines.at(-1)!.reason!, /updatedafter sweep/);
  assert.deepEqual([feed.run().lines.length, live(feed.map).length], [0, 1]);
});

test('a withheld report the source deletes is not added, in the same run or a later one', () => {
  for (const sameRun of [true, false]) {
    for (const named of [late(), obs('usgs', 'us7000pref', { knownAliasIds: ['usgs:us7000pref', 'usgs:us7000late'] })]) {
      const feed = new Feed([obs('emsc', 'e1')]);
      const end = { deletes: [named, obs('emsc', 'e1')] };
      const first = feed.run({ sweep: [late()], ...(sameRun ? end : {}) });
      const minted = first.minted + (sameRun ? 0 : feed.run(end).minted) + feed.run().minted;
      assert.deepEqual([minted, feed.reports.size, live(feed.map).length], [0, 0, 0]);
    }
  }
});

test('a newer version takes the place of the withheld one and is judged where it lies', () => {
  const feed = new Feed([obs('emsc', 'e1')]);
  feed.run({ sweep: [late()] });
  const since = feed.reports.get('usgs:us7000late')!.since;
  feed.run({ sweep: [late({ lat: north(45), providerUpdatedMs: NOW + 1 })] });
  assert.deepEqual([feed.reports.size, feed.reports.get('usgs:us7000late')!.report.lat, feed.reports.get('usgs:us7000late')!.since], [1, north(45), since]);
  assert.equal(feed.run({ sweep: [late({ lat: north(120), providerUpdatedMs: NOW + 2 })] }).minted, 1);
  assert.deepEqual([feed.reports.size, ids(feed.map)], [0, ['emsc:e1', 'usgs:us7000late']]);
  const joins = new Feed([obs('emsc', 'e1')]);
  joins.run({ sweep: [late()] });
  assert.equal(joins.run({ sweep: [late({ lat: north(5), eventTimeMs: AT, providerUpdatedMs: NOW + 2 })] }).minted, 0);
  assert.deepEqual([joins.reports.size, ids(joins.map)], [0, ['emsc:e1 usgs:us7000late']]);
});

test('a withheld report past the hot window is dropped', () => {
  const feed = new Feed([obs('emsc', 'e1')]);
  feed.run({ sweep: [late()] });
  assert.deepEqual([feed.run({ atMs: AT + HOT_WINDOW_DAYS * DAY }).minted, feed.reports.size], [0, 0]);
});

test('at most LATE_WITHHELD_MAX reports are kept, the newest origins', () => {
  const feed = new Feed([obs('emsc', 'e1')]);
  const many = Array.from({ length: LATE_WITHHELD_MAX + 5 }, (_, i) => late({ providerEventId: `us7000n${i}`, eventTimeMs: AT + 20_000 + i, fields: {} }));
  assert.deepEqual([feed.run({ sweep: many }).dropped, feed.reports.size], [5, LATE_WITHHELD_MAX]);
  assert.equal(feed.reports.has('usgs:us7000n4'), false);
  assert.equal(feed.reports.has('usgs:us7000n5'), true);
});

test('the file: kept in key order, gone when empty, and what is not a report in it is left out', () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-withheld-'));
  try {
    const path = dataPaths(root).lateWithheld;
    assert.deepEqual(loadLateWithheld(path, NOW), { reports: new Map(), unreadable: 0 });
    const a = { since: iso(NOW), report: late({ providerEventId: 'us7000a' }) };
    const b = { since: iso(NOW), report: late({ providerEventId: 'us7000b' }) };
    saveLateWithheld(path, new Map([['usgs:us7000b', b], ['usgs:us7000a', a]]));
    const text = readFileSync(path, 'utf8');
    const loaded = loadLateWithheld(path, NOW);
    assert.deepEqual([...loaded.reports], [['usgs:us7000a', a], ['usgs:us7000b', b]]);
    saveLateWithheld(path, loaded.reports);
    assert.equal(readFileSync(path, 'utf8'), text, 'the same bytes again');
    writeFileSync(path, JSON.stringify([a, null, {}, { since: iso(NOW), report: { ...a.report, lat: 'x' } }, { report: a.report }]));
    assert.deepEqual([loadLateWithheld(path, NOW).reports.size, loadLateWithheld(path, NOW).unreadable], [1, 4]);
    writeFileSync(path, '{');
    assert.deepEqual(loadLateWithheld(path, NOW), { reports: new Map(), unreadable: 1 });
    saveLateWithheld(path, new Map());
    assert.equal(existsSync(path), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('aggregate runs: a withheld report is kept in the file, and added by the run that moves its neighbour away unless the source deletes it; the status counts marked rows and refused joins', async () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-withheld-run-'));
  try {
    const paths = dataPaths(join(root, 'data'));
    mkdirSync(paths.indexDir, { recursive: true });
    writeFileSync(paths.head, '{"seq":0,"ingest_time":""}\n');
    writeFileSync(paths.watermarks, '{}\n');
    writeGeneration(join(root, 'data'), emptyGeneration());
    writeFileSync(join(root, 'registry.json'), JSON.stringify({ providers: [cfg.get('usgs'), cfg.get('emsc'), cfg.get('scedc')] }));
    const time = Date.now() - 3 * 3600_000;
    const feature = (id: string, lat: number, over: object) => ({
      type: 'Feature', id, geometry: { type: 'Point', coordinates: [3, lat, 10] }, properties: { mag: 4, place: 'test', type: 'earthquake', ...over },
    });
    const run = async (emscLat: number, sweep: unknown[], deleted: unknown[] = [], scedc = ''): Promise<Record<string, unknown>> => {
      const emsc = [feature('e1', emscLat, { time: iso(time), lastupdate: iso(time + 60_000), unid: 'e1', auth: 'INGV' })];
      writeFileSync(
        join(root, 'answer.mjs'),
        `const geo = (f) => new Response(JSON.stringify({ type: 'FeatureCollection', features: f }));
globalThis.fetch = async (u) => {
  const url = String(u);
  if (url.includes('scedc')) return url.includes('updatedafter') || !${JSON.stringify(scedc)} ? new Response(null, { status: 204 }) : new Response(${JSON.stringify(scedc)});
  if (url.includes('includedeleted')) return geo(url.includes('usgs.gov') ? ${JSON.stringify(deleted)} : []);
  if (url.includes('updatedafter')) return geo(url.includes('usgs.gov') ? ${JSON.stringify(sweep)} : []);
  return geo(url.includes('usgs.gov') ? [] : ${JSON.stringify(emsc)});
};\n`,
      );
      const env: NodeJS.ProcessEnv = { ...process.env, DATA_DIR: join(root, 'data'), REGISTRY_PATH: join(root, 'registry.json') };
      delete env['FEED_RECOVER'];
      delete env['RUN_INGEST_TIME'];
      await promisify(execFile)(process.execPath, ['--import', 'tsx', '--import', pathToFileURL(join(root, 'answer.mjs')).href, 'src/aggregate.ts'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env,
      });
      return JSON.parse(readFileSync(paths.status, 'utf8')) as Record<string, unknown>;
    };
    const of = (s: Record<string, unknown>): unknown[] => [s['late_withheld'], s['late_withheld_kept'], s['late_minted'], existsSync(paths.lateWithheld)];
    const report = feature('us9', north(40), { time: time + 20_000, updated: time + 3600_000, status: 'reviewed', net: 'us', code: '9', ids: ',us9,' });
    assert.deepEqual(of(await run(45, [report])), [1, 1, 0, true]);
    assert.deepEqual(of(await run(45, [])), [0, 1, 0, true]);
    assert.deepEqual(of(await run(48, [])), [0, 0, 1, false]);
    const second = feature('us8', north(40) + 3, { time: time + 20_000, updated: time + 3600_000, status: 'reviewed', net: 'us', code: '8', ids: ',us8,' });
    assert.deepEqual(of(await run(48, [second])), [1, 1, 0, true]);
    assert.deepEqual(of(await run(51, [], [{ ...second, properties: { ...second.properties, status: 'deleted' } }])), [0, 0, 0, false]);

    const counts = (s: Record<string, unknown>): unknown[] => [s['rows_strayed'], s['id_joins_refused']];
    const beside = feature('us7', 51, { time, updated: time + 3600_000, status: 'reviewed', net: 'us', code: '7', ids: ',us7,' });
    assert.deepEqual(counts(await run(51, [beside])), [undefined, undefined], 'left out at zero');
    assert.deepEqual(counts(await run(54, [])), [1, undefined], 'EMSC’s revision leaves ComCat’s row behind');
    const far = feature('ci123', 20, { time, updated: time + 3600_000, status: 'reviewed', net: 'ci', code: '123', ids: ',ci123,' });
    const text = `#EventID | Time | Latitude | Longitude | Depth/km | Author | Catalog | Contributor | ContributorID | MagType | Magnitude | MagAuthor | EventLocationName\n123|${iso(time)}|34|-118|10|CI|SCEDC|CI|123|ml|4|CI|test\n`;
    assert.deepEqual(counts(await run(54, [far], [], text)), [undefined, 1], 'the id names a ComCat event too far off');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
