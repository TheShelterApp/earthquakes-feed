import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { dataPaths } from '../src/config.js';
import { emptyGeneration, writeGeneration } from '../src/event-map-store.js';
import { loadRegistry } from '../src/providers.js';
import { oneRowPerId, placedRowsFirst } from '../src/row-cap.js';
import type { Observation, RawObs } from '../src/types.js';

// One answer gives one row per id (src/row-cap.ts oneRowPerId): an id listed twice is ingested once.

const here = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));
const registry = loadRegistry(here('../providers/registry.json'));
const T = Date.parse('2026-12-20T00:00:00Z');

const obs = (provider: string, id: string, over: Partial<RawObs> = {}): RawObs => ({
  provider, providerEventId: id, eventTimeMs: T, providerUpdatedMs: null, status: null, lat: 10, lon: 20, depth: 10, mag: 2, magType: 'ml',
  place: 'test', knownAliasIds: [], fields: {}, ...over,
});

test('oneRowPerId: the newest update stamp, else the last in ingest order; other rows as given', () => {
  const pick = (...rows: RawObs[]): (number | null)[] => oneRowPerId(rows).rows.map((r) => r.mag);
  assert.deepEqual(pick(obs('a', 'x', { mag: 1 }), obs('a', 'x', { mag: 2 })), [2], 'without stamps the last listed');
  assert.deepEqual(pick(obs('a', 'x', { mag: 1, eventTimeMs: T + 1 }), obs('a', 'x', { mag: 2 })), [1], 'the later origin is ingested last');
  assert.deepEqual(pick(obs('a', 'x', { mag: 1, providerUpdatedMs: 20 }), obs('a', 'x', { mag: 2, providerUpdatedMs: 10 })), [1], 'the newer stamp');
  assert.deepEqual(pick(obs('a', 'x', { mag: 1, providerUpdatedMs: 10 }), obs('a', 'x', { mag: 2, providerUpdatedMs: 10 })), [2], 'equal stamps');
  assert.deepEqual(pick(obs('a', 'x', { mag: 1, providerUpdatedMs: 20 }), obs('a', 'x', { mag: 2 })), [2], 'a stamp missing');

  const rows = [obs('a', 'y', { mag: 5, eventTimeMs: T + 9 }), obs('a', 'x', { mag: 1 }), obs('b', 'x', { mag: 3 }), obs('a', 'x', { mag: 2 }), obs('a', 'x', { mag: 4 })];
  const out = oneRowPerId(rows);
  assert.deepEqual(out.rows.map((r) => [r.provider, r.providerEventId, r.mag]), [['a', 'y', 5], ['b', 'x', 3], ['a', 'x', 4]], 'in the order given; another source\'s id is its own');
  assert.deepEqual([out.total, out.byProvider, out.repeated], [2, { a: 2 }, ['a:x']]);
  const once = oneRowPerId(rows.slice(0, 3));
  assert.deepEqual([once.rows, once.total, once.byProvider, once.repeated], [rows.slice(0, 3), 0, {}, []]);
});

test('a row without a place never displaces the listed one of its id', () => {
  const placed = obs('a', 'x', { mag: 1 });
  for (const bare of [obs('a', 'x', { lat: 0, lon: 0, mag: null }), obs('a', 'x', { lat: 91, mag: 2 })]) {
    for (const rows of [[placed, bare], [bare, placed]]) {
      assert.deepEqual(oneRowPerId(rows).rows, [placed]);
      assert.deepEqual([placedRowsFirst(rows).rows, placedRowsFirst(rows).byProvider], [[placed], { a: 1 }]);
    }
    assert.deepEqual(oneRowPerId([bare]).rows, [bare], 'alone it stays: a zeroed id withdraws its row');
  }
  const twice = [placed, obs('a', 'x', { mag: 2 })];
  assert.deepEqual(placedRowsFirst(twice).rows, twice);
});

type Status = { duplicate_ids: number; cleartext_held: number; stale_dropped: number; new_observations: number; providers: Record<string, { duplicate_ids?: number }> };

/** A data directory and an aggregate run over it whose sources answer `answers` (host substring to body). */
function world(sources: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'efd-repeated-'));
  const data = join(root, 'data');
  mkdirSync(dataPaths(data).indexDir, { recursive: true });
  writeFileSync(dataPaths(data).head, '{"seq":0,"ingest_time":""}\n');
  writeFileSync(dataPaths(data).watermarks, '{}\n');
  writeGeneration(data, emptyGeneration());
  writeFileSync(join(root, 'registry.json'), JSON.stringify({ providers: registry.filter((p) => sources.includes(p.id)) }));
  const files = (dir: string): [string, string][] =>
    readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => statSync(join(dir, f)).isFile()).sort().map((f) => [f, readFileSync(join(dir, f), 'utf8')]);
  return {
    async run(answers: Record<string, string>) {
      // The sweeps get an empty answer. Nothing leaves the machine.
      writeFileSync(
        join(root, 'answer.mjs'),
        `const answers = ${JSON.stringify(answers)};
globalThis.fetch = async (url) => {
  const u = String(url);
  if (/updatedafter|includedeleted/.test(u)) return new Response(JSON.stringify({ type: 'FeatureCollection', metadata: { count: 0 }, features: [] }));
  const host = Object.keys(answers).find((h) => u.includes(h));
  if (!host) throw new Error('unexpected request ' + u);
  return new Response(answers[host]);
};
`,
      );
      const env: NodeJS.ProcessEnv = { ...process.env, DATA_DIR: data, REGISTRY_PATH: join(root, 'registry.json') };
      for (const k of ['FEED_RECOVER', 'FEED_STATE_HOLD', 'RUN_INGEST_TIME', 'FETCH_LIMIT']) delete env[k];
      const { stderr } = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--import', pathToFileURL(join(root, 'answer.mjs')).href, 'src/aggregate.ts'], { cwd: here('..'), env });
      return { stderr, status: JSON.parse(readFileSync(dataPaths(data).status, 'utf8')) as Status };
    },
    lines: (): Observation[] => files(dataPaths(data).observationsDir).flatMap(([, text]) => text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Observation)),
    days: () => files(dataPaths(data).eventMapDir),
    remove: () => rmSync(root, { recursive: true, force: true }),
  };
}

const utc = (ms: number): string => new Date(ms).toISOString().slice(0, 19);
const recent = (): number => Math.floor((Date.now() - 2 * 3_600_000) / 1000) * 1000;

/** One line of KOERI's list (parseKoeri's columns). */
function koeriRow(ms: number, lat: number, lon: number, ml: number): string {
  const at = (line: string, col: number, text: string): string => line.padEnd(col).slice(0, col) + text;
  const [date, time] = utc(ms).split('T') as [string, string];
  let line = `${date.replaceAll('-', '.')} ${time}`;
  for (const [col, text] of [[21, lat.toFixed(4)], [31, lon.toFixed(4)], [44, '7.0'], [55, '-.-'], [60, ml.toFixed(1)], [65, '-.-'], [71, 'TEST (TURKEY)'], [121, 'Quick']] as const) line = at(line, col, text);
  return line;
}

const emscAnswer = (ms: number): string =>
  JSON.stringify({ type: 'FeatureCollection', metadata: { count: 1 }, features: [{ type: 'Feature', id: 'e1', geometry: { type: 'Point', coordinates: [29, 39.3, -7] },
    properties: { unid: 'e1', time: `${utc(ms)}.0Z`, lat: 39.3, lon: 29, depth: 7, mag: 3.1, magtype: 'ml', auth: 'X', evtype: 'ke' } }] });

/** NRCan's 8-column FDSN text answer. */
const nrcanAnswer = (ms: number, mags: number[]): string =>
  ['#EventID|Time|Latitude|Longitude|Depth/km|MagType|Magnitude|EventLocationName', ...mags.map((m) => `20261201.0001001|${utc(ms)}.000Z|49.5|-123.5|10|MwN|${m}|test, BC/test, CB`)].join('\n') + '\n';

for (const { name, sources, id, answers } of [
  {
    name: 'KOERI lists two quakes of one second, which share an id',
    sources: ['emsc', 'koeri'],
    id: 'koeri',
    answers: (ms: number, which: number[]) => ({
      'seismicportal.eu': emscAnswer(ms),
      'koeri.boun.edu.tr': `<pre>\n${which.map((i) => [koeriRow(ms, 39.3, 29, 3.0), koeriRow(ms, 39.32, 29.03, 2.6)][i]).join('\n')}\n</pre>`,
    }),
  },
  {
    name: 'NRCan lists one id twice, M4.97 and M4.95',
    sources: ['nrcan'],
    id: 'nrcan',
    answers: (ms: number, which: number[]) => ({ 'nrcan.gc.ca': nrcanAnswer(ms, which.map((i) => [4.97, 4.95][i]!)) }),
  },
]) {
  test(`aggregate run: ${name}: one row is ingested, and the same answer again writes nothing`, async () => {
    const w = world(sources);
    try {
      const at = recent();
      const first = await w.run(answers(at, [0, 1]));
      assert.deepEqual([first.status.duplicate_ids, first.status.providers[id]!.duplicate_ids, first.status.stale_dropped], [1, 1, 0]);
      assert.match(first.stderr, new RegExp(`::warning title=Repeated ids::.*1 rows.*\\{"${id}":1\\} \\(${id}:`));
      assert.equal(w.lines().filter((l) => l.provider === id).length, 1);
      const [lines, days] = [w.lines(), w.days()];
      const second = await w.run(answers(at, [0, 1]));
      assert.deepEqual([second.status.duplicate_ids, second.status.new_observations], [1, 0]);
      assert.deepEqual(w.lines(), lines);
      assert.deepEqual(w.days(), days);
    } finally {
      w.remove();
    }
  });

  test(`aggregate run: ${name}: a stored row that is the last listed is not rewritten`, async () => {
    const w = world(sources);
    try {
      const at = recent();
      // Each row on its own, in the order listed: what applying both in one run ends with.
      await w.run(answers(at, [0]));
      await w.run(answers(at, [1]));
      const [lines, days] = [w.lines(), w.days()];
      const run = await w.run(answers(at, [0, 1]));
      assert.equal(run.status.new_observations, 0);
      assert.deepEqual(w.lines(), lines);
      assert.deepEqual(w.days(), days);
    } finally {
      w.remove();
    }
  });
}

test('aggregate run: an id listed once located and once without a location is not withdrawn and restored each run; a row dated in the future does not displace the listed one', async () => {
  const w = world(['usgs']);
  try {
    const at = recent();
    const feature = (id: string, time: number, coordinates: number[], mag: number | null) => ({ type: 'Feature', id, geometry: { type: 'Point', coordinates },
      properties: { time, updated: at, mag, magType: 'ml', place: 'x', status: 'automatic', type: 'earthquake' } });
    const features = [
      feature('us1', at, [0, 0, 0], null),
      feature('us1', at, [20, 10, 10], 2),
      feature('us2', at - 60_000, [40, 30, 10], 3),
      feature('us2', at + 30 * 86_400_000, [40, 30, 10], 3),
      feature('us3', at - 120_000, [60, 40, 10], 4),
      feature('us3', at - 120_000, [0, 0, 0], null),
    ];
    const answers = { 'usgs.gov': JSON.stringify({ type: 'FeatureCollection', metadata: { count: features.length }, features }) };
    await w.run(answers);
    assert.deepEqual(w.lines().map((l) => [l.op, l.provider_event_id]).sort(), [['observe', 'us1'], ['observe', 'us2'], ['observe', 'us3']]);
    const [lines, days] = [w.lines(), w.days()];
    await w.run(answers);
    assert.deepEqual(w.lines(), lines);
    assert.deepEqual(w.days(), days);
  } finally {
    w.remove();
  }
});

test('aggregate run: of two KOERI quakes of one second, the one an https source reports is joined, wherever it is listed', async () => {
  for (const farFirst of [false, true]) {
    const w = world(['emsc', 'koeri']);
    try {
      const at = recent();
      const rows = [koeriRow(at, 39.3, 29, 3.0), koeriRow(at, 41, 29, 5.0)];
      const answers = { 'seismicportal.eu': emscAnswer(at), 'koeri.boun.edu.tr': `<pre>\n${(farFirst ? rows.reverse() : rows).join('\n')}\n</pre>` };
      const first = await w.run(answers);
      assert.deepEqual([first.status.cleartext_held, first.status.duplicate_ids], [1, 0]);
      assert.deepEqual(w.lines().filter((l) => l.provider === 'koeri').map((l) => [l.lat, l.mag]), [[39.3, 3]]);
      const [lines, days] = [w.lines(), w.days()];
      await w.run(answers);
      await w.run(answers);
      assert.deepEqual(w.lines(), lines);
      assert.deepEqual(w.days(), days);
    } finally {
      w.remove();
    }
  }
});

test('aggregate run: a revision of a joined KOERI row is applied when a far row shares its id, wherever that is listed', async () => {
  for (const farFirst of [false, true]) {
    const w = world(['emsc', 'koeri']);
    try {
      const at = recent();
      const near = (ml: number): string => koeriRow(at, 39.3, 29, ml);
      const far = koeriRow(at, 41, 29, 5.0);
      const answers = (rows: string[]) => ({ 'seismicportal.eu': emscAnswer(at), 'koeri.boun.edu.tr': `<pre>\n${rows.join('\n')}\n</pre>` });
      const koeri = (): (number | null)[][] => w.lines().filter((l) => l.provider === 'koeri').map((l) => [l.lat, l.mag]);
      await w.run(answers([near(3.0)]));

      // The last listed of the two is tried first: a far row there is held (cleartext_held) before the revision is
      // applied; listed before the revision it is not tried (duplicate_ids).
      const counts = farFirst ? [0, 1] : [1, 0];
      const both = farFirst ? [far, near(3.4)] : [near(3.4), far];
      const first = await w.run(answers(both));
      assert.deepEqual([first.status.cleartext_held, first.status.duplicate_ids], counts);
      assert.deepEqual(koeri(), [[39.3, 3], [39.3, 3.4]]);
      const [lines, days] = [w.lines(), w.days()];
      const second = await w.run(answers(both));
      assert.deepEqual([second.status.cleartext_held, second.status.duplicate_ids, second.status.new_observations], [...counts, 0]);
      assert.deepEqual(w.lines(), lines);
      assert.deepEqual(w.days(), days);

      // After a held row the next one in the same order is tried, and one row is applied.
      const three = await w.run(answers([near(3.6), near(3.8), far]));
      assert.deepEqual([three.status.cleartext_held, three.status.duplicate_ids], [1, 1]);
      assert.deepEqual(koeri(), [[39.3, 3], [39.3, 3.4], [39.3, 3.8]]);

      // Every row of the id held: none counts as a duplicate, and nothing is written.
      const stored = w.days();
      const none = await w.run(answers([far, koeriRow(at, 42, 29, 5.0)]));
      assert.deepEqual([none.status.cleartext_held, none.status.duplicate_ids], [2, 0]);
      assert.equal(koeri().length, 3);
      assert.deepEqual(w.days(), stored);
    } finally {
      w.remove();
    }
  }
});
