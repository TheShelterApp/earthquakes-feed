import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { admissionTotals, admitRow, admitRows } from '../src/admit.js';
import { nodeToFeature } from '../src/bitemporal.js';
import { HOT_WINDOW_DAYS, dataPaths } from '../src/config.js';
import { CUSTOM_ADAPTERS, parseAec } from '../src/custom.js';
import { Resolver } from '../src/dedup.js';
import { emptyGeneration, writeGeneration } from '../src/event-map-store.js';
import { fetchRange } from '../src/history-fetch.js';
import { LogBuffer, correctionLine, mergeLine, observeLine } from '../src/oplog.js';
import { type Fetcher, configMap, fetchProvider, fetchProviderWindow, fetchSweepPage, loadRegistry, priorityMap } from '../src/providers.js';
import { recoverReports } from '../src/recover.js';
import { revisionSweep } from '../src/sweep.js';
import type { EventNode, ProviderConfig, RawObs } from '../src/types.js';
import { TIME_MAX_MS, TIME_MIN_MS, parseUtcMs } from '../src/util.js';
import { WATERMARK_SKEW_MS } from '../src/watermark.js';

// Report times are checked: an origin time outside the limits leaves out its row, an update stamp outside them is read
// as none, and the other rows of the answer are ingested as usual.

const here = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));
const registry = loadRegistry(here('../providers/registry.json'));
const cfg = (id: string): ProviderConfig => registry.find((p) => p.id === id)!;
const DAY = 86_400_000;
const NOW = Date.parse('2026-07-05T12:00:00Z');
const INGEST = '2026-07-05T12:00:00.000Z';

/** `updated` values as JSON text (1e999 reads as Infinity), each of which must be read as no stamp. */
const BAD_UPDATED = ['1e16', '-1e16', '1e999', 'true', '{}', '"3000-01-01T00:00:00Z"'];

const feature = (id: string, time: string, updated: string, lon = 21.9): string =>
  `{"type":"Feature","id":"${id}","properties":{"time":${time},"updated":${updated},"mag":4.5,"magType":"mb","place":"Greece"},` +
  `"geometry":{"type":"Point","coordinates":[${lon},38.1,10]}}`;
const collection = (features: string[]): string => `{"type":"FeatureCollection","features":[${features.join(',')}]}`;
const answering = (body: string): Fetcher => async () => ({ status: 200, body, latencyMs: 1 });

/** One row per bad `updated`, an hour and 5 degrees apart so each is its own event, plus two rows with a bad `time`. */
const badAnswer = (originMs: number, updates: string[] = BAD_UPDATED): string =>
  collection([
    ...updates.map((u, i) => feature(`u${i}`, String(originMs - i * 3_600_000), u, i * 5)),
    feature('t-range', '1e16', String(originMs)),
    feature('t-fraction', `${originMs - DAY}.5`, String(originMs - DAY), -60),
  ]);

const resolverOver = (map: Map<string, EventNode>, nowMs = NOW): Resolver => new Resolver(map, priorityMap(registry), configMap(registry), nowMs);

const raw = (over: Partial<RawObs>): RawObs => ({
  provider: 'usgs', providerEventId: 'x', eventTimeMs: NOW - DAY, providerUpdatedMs: null, status: 'reviewed',
  lat: 38.1, lon: 21.9, depth: 10, mag: 4.5, magType: 'ml', place: 'Greece', knownAliasIds: [], fields: {}, ...over,
});

/** Ingest, log and publish every row, as a run does. */
function publish(rows: readonly RawObs[]): void {
  const map = new Map<string, EventNode>();
  const resolver = resolverOver(map);
  const log = new LogBuffer(0, INGEST);
  for (const r of rows) log.recordIngest(r, resolver.ingest(r, INGEST));
  for (const node of map.values()) nodeToFeature(node);
}

test('parseUtcMs: whole epoch-ms inside 1800..2100, null for anything else', () => {
  for (const v of [1e16, -1e16, Number.POSITIVE_INFINITY, Number.NaN, true, {}, [], null, undefined, '', '3000-01-01T00:00:00Z', '1700-01-01T00:00:00Z', TIME_MIN_MS - 1, TIME_MAX_MS + 1]) {
    assert.equal(parseUtcMs(v), null, String(v));
  }
  assert.equal(parseUtcMs(1783168682140.5), 1783168682141);
  assert.equal(parseUtcMs(TIME_MIN_MS), TIME_MIN_MS);
  assert.equal(parseUtcMs(TIME_MAX_MS), TIME_MAX_MS);
  assert.equal(parseUtcMs('2099-12-31T00:00:00Z'), Date.parse('2099-12-31T00:00:00Z'));
});

test('admitRow: an unusable origin time drops the row, an unusable update stamp is removed from it', () => {
  for (const t of [1e16, -1e16, 1783168682140.5, Number.NaN, Number.POSITIVE_INFINITY, TIME_MAX_MS + 1]) {
    assert.equal(admitRow(raw({ eventTimeMs: t }), NOW), null, String(t));
  }
  for (const u of [1e16, -1e16, Number.POSITIVE_INFINITY, Number.NaN, NOW + DAY, NOW + WATERMARK_SKEW_MS + 1]) {
    const row = raw({ providerUpdatedMs: u });
    const out = admitRow(row, NOW)!;
    assert.equal(out.providerUpdatedMs, null, String(u));
    assert.equal(row.providerUpdatedMs, u, 'the report passed in is not changed');
    publish([out]);
  }
  for (const u of [null, NOW, NOW + WATERMARK_SKEW_MS]) {
    const row = raw({ providerUpdatedMs: u });
    assert.equal(admitRow(row, NOW), row);
  }
  const { rows, rejected } = admitRows([raw({ providerEventId: 'a' }), raw({ providerEventId: 'b', eventTimeMs: 1e16 })], NOW);
  assert.deepEqual([rows.map((r) => r.providerEventId), rejected], [['a'], 1]);
});

test('live fetch: bad stamps in an answer are dropped or removed, and every row left can be logged and published', async () => {
  const origin = NOW - DAY;
  const out = await fetchProvider(cfg('usgs'), NOW, answering(badAnswer(origin, [...BAD_UPDATED, String(NOW + DAY)])));
  assert.equal(out.status.ok, true, out.status.error);
  assert.deepEqual(out.obs.map((o) => o.providerEventId), ['u0', 'u1', 'u2', 'u3', 'u4', 'u5', 'u6', 't-fraction']);
  assert.deepEqual(out.obs.map((o) => o.providerUpdatedMs), [null, null, null, null, null, null, null, origin - DAY]);
  assert.ok(out.obs.every((o) => Number.isInteger(o.eventTimeMs)));
  publish(out.obs);
});

test('sweep pages: the same for a deleted and an updated answer, through the tombstone and the revision paths', async () => {
  const origin = NOW - DAY;
  const known = BAD_UPDATED.map((_, i) => raw({ providerEventId: `u${i}`, eventTimeMs: origin - i * 3_600_000, lon: i * 5 }));
  for (const kind of ['deleted', 'updated'] as const) {
    const map = new Map<string, EventNode>();
    const resolver = resolverOver(map);
    for (const r of known) resolver.ingest(r, INGEST);
    const page = await fetchSweepPage(cfg('usgs'), { kind, updatedAfterMs: NOW - DAY, startMs: NOW - 10 * DAY, offset: 1 }, 1000, answering(badAnswer(origin)), NOW);
    assert.equal(page.status.ok, true, page.status.error);
    assert.ok(!page.obs.some((o) => o.providerEventId === 't-range'));
    assert.ok(page.obs.filter((o) => o.providerEventId.startsWith('u')).every((o) => o.providerUpdatedMs === null));
    const log = new LogBuffer(0, INGEST);
    if (kind === 'deleted') {
      for (const r of page.obs) {
        const res = resolver.tombstoneProvider(r, INGEST);
        if (res?.changed) log.record(r, res, 'tombstone');
      }
      assert.equal(log.lines.length, BAD_UPDATED.length);
    } else {
      revisionSweep(resolver, log, page.obs, {}, INGEST);
    }
    assert.ok(log.lines.filter((l) => l.provider_event_id.startsWith('u')).every((l) => l.provider_updated === null));
    for (const node of map.values()) nodeToFeature(node);
  }
});

test('custom adapters: a parser that reads time on its own has its rows checked, and the drops are counted', async () => {
  const event = (name: string, epoch: number): unknown => ({ event: { event_name: name, event_time_epoch: String(epoch), lat: 61, lng: -150, version: 1 } });
  const answer = [event('aka-good', (NOW - DAY) / 1000), event('aka-far', 1e14), event('aka-late', TIME_MAX_MS / 1000 + 86_400)];
  const before = CUSTOM_ADAPTERS['aec']!;
  CUSTOM_ADAPTERS['aec'] = async (c) => parseAec(answer, c.id);
  try {
    const live = await fetchProvider(cfg('aec'), NOW);
    assert.deepEqual(live.obs.map((o) => o.providerEventId), ['aka-good']);
    assert.deepEqual([live.status.rows_rejected, live.status.events_returned], [2, 1]);
    publish(live.obs);

    const window = await fetchProviderWindow(cfg('aec'), NOW - 2 * DAY, NOW);
    assert.deepEqual(window.obs.map((o) => o.providerEventId), ['aka-good']);
    assert.equal(window.status.rows_rejected, 2);
  } finally {
    CUSTOM_ADAPTERS['aec'] = before;
  }
});

test('custom adapters: a window in the past keeps an update stamp made since', async () => {
  const updated = Date.now() - 3_600_000;
  const before = CUSTOM_ADAPTERS['aec']!;
  CUSTOM_ADAPTERS['aec'] = async () => [raw({ provider: 'aec', eventTimeMs: NOW - DAY, providerUpdatedMs: updated })];
  try {
    const window = await fetchProviderWindow(cfg('aec'), NOW - 2 * DAY, NOW);
    assert.equal(window.obs[0]!.providerUpdatedMs, updated);
  } finally {
    CUSTOM_ADAPTERS['aec'] = before;
  }
});

test('backfill window and deep history fetch: bad update stamps are removed there too', async () => {
  const origin = NOW - DAY;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(badAnswer(origin, [...BAD_UPDATED, '"2090-01-01T00:00:00Z"']));
  try {
    const window = await fetchProviderWindow(cfg('usgs'), NOW - 3 * DAY, NOW);
    assert.deepEqual(window.obs.map((o) => o.providerUpdatedMs), [null, null, null, null, null, null, null, origin - DAY]);
  } finally {
    globalThis.fetch = realFetch;
  }

  const body = collection([feature('h1', String(origin), '"2090-01-01T00:00:00Z"')]);
  const history = await fetchRange(cfg('usgs'), NOW - 3 * DAY, NOW, {
    limit: 100, minMagnitude: null, spacingMs: 0, timeoutMs: 1000, sleep: async () => {},
    fetcher: async (url) => ({ status: 200, body: url.includes('/count') ? '{"count":1}' : body, latencyMs: 1, retryAfterMs: null }),
  });
  assert.ok(history.ok, !history.ok ? history.error : '');
  assert.deepEqual(history.rows.map((r) => r.providerUpdatedMs), [null]);
});

test('recovered event pages: a page with a time outside the window holds no event', async () => {
  const page = [
    '<table>',
    '<tr><td><font><b>(Region)</b></font></td><td>Pai<br />x</td></tr>',
    '<tr><td><font><b>(Origin Time)</b></font></td><td>3000-01-01 00:00:00 x UTC<br />3000-01-01 07:00:00 x TST</td></tr>',
    '<tr><td><font><b>(Magnitude)</b></font></td><td>2.2</td></tr>',
    '<tr><td><font><b>(Epicenter)</b></font></td><td>19.540°N , 98.386°E&nbsp;</td></tr>',
    '<tr><td><font>(Depth)</font></td><td> 3 Km.</td></tr>',
    '</table>',
  ].join('\n');
  const out = await recoverReports('tmd:17190', [cfg('tmd')], new Map(), NOW - HOT_WINDOW_DAYS * DAY, {
    fetchPage: async () => page,
    sleep: async () => {},
  });
  assert.deepEqual([out.rows, out.empty], [[], ['17190']]);
});

test('a stored update stamp outside the window is published and logged as none', () => {
  const map = new Map<string, EventNode>();
  const resolver = resolverOver(map);
  const result = resolver.ingest(raw({ providerUpdatedMs: NOW }), INGEST);
  const node = result.node;
  node.provenance[0]!.providerUpdatedMs = 1e16;

  const published = nodeToFeature(node) as { properties: { updated: number; feed: { provenance: { provider_updated: string | null }[] } } };
  assert.equal(published.properties.updated, node.eventTimeMs);
  assert.equal(published.properties.feed.provenance[0]!.provider_updated, null);
  assert.equal(correctionLine(node, 2, INGEST, 'test').provider_updated, null);
  assert.equal(mergeLine({ loser: node, survivor: node, reason: 'test' }, 3, INGEST).provider_updated, null);
  assert.equal(observeLine(raw({ providerUpdatedMs: -1e16 }), result, 4, INGEST).provider_updated, null);
});

test('rows_rejected: totalled per source over the fetches of a run', () => {
  assert.deepEqual(
    admissionTotals(
      [
        { provider: 'aec', status: { ok: true, rows_rejected: 2 } },
        { provider: 'usgs', status: { ok: true, fields_dropped: 4 } },
        { provider: 'aec', status: { ok: true, rows_rejected: 1 } },
      ],
      'rows_rejected',
    ),
    { total: 3, byProvider: { aec: 3 } },
  );
});

test('aggregate run: numeric stamps outside the limits are read as none, and it writes the log, the event map and status.json', async () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-time-'));
  try {
    const data = join(root, 'data');
    mkdirSync(dataPaths(data).indexDir, { recursive: true });
    writeFileSync(dataPaths(data).head, '{"seq":0,"ingest_time":""}\n');
    writeFileSync(dataPaths(data).watermarks, '{}\n');
    writeGeneration(data, emptyGeneration());
    writeFileSync(join(root, 'registry.json'), JSON.stringify({ providers: [cfg('usgs')] }));
    // Every request of the run (live, both sweeps) gets this answer; nothing leaves the machine. The numeric forms only:
    // parsers read a time as a string or a number.
    const numbers = ['1e16', '-1e16', '1e999'];
    const body = badAnswer(Date.now() - DAY, numbers);
    writeFileSync(join(root, 'answer.mjs'), `globalThis.fetch = async () => new Response(${JSON.stringify(body)});\n`);

    const env: NodeJS.ProcessEnv = { ...process.env, DATA_DIR: data, REGISTRY_PATH: join(root, 'registry.json') };
    delete env['FEED_RECOVER'];
    delete env['RUN_INGEST_TIME'];
    await promisify(execFile)(process.execPath, ['--import', 'tsx', '--import', pathToFileURL(join(root, 'answer.mjs')).href, 'src/aggregate.ts'], { cwd: here('..'), env });

    const status = JSON.parse(readFileSync(dataPaths(data).status, 'utf8')) as { head_seq: number; rows_rejected: number };
    assert.equal(status.rows_rejected, 0, 'these rows are left out by the parser already');
    // Every usable row mints an event on the live path and is withdrawn by the delete sweep that gets the same answer.
    const usable = numbers.length + 1;
    assert.equal(status.head_seq, 2 * usable);
    const logged = readdirSync(dataPaths(data).observationsDir, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.ndjson'))
      .flatMap((f) => readFileSync(join(dataPaths(data).observationsDir, f), 'utf8').split('\n').filter(Boolean));
    const ops = logged.map((l) => (JSON.parse(l) as { op: string }).op).sort();
    assert.deepEqual(ops, [...Array<string>(usable).fill('observe'), ...Array<string>(usable).fill('tombstone')]);
    assert.ok(readdirSync(dataPaths(data).indexDir, { recursive: true, encoding: 'utf8' }).some((f) => f.startsWith('event_map')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
