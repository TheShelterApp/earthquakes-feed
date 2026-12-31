import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { type Archives, extractTarball, makeTarball, runArchive } from '../src/archive.js';
import { nodeToFeature } from '../src/bitemporal.js';
import { dataPaths } from '../src/config.js';
import { Resolver } from '../src/dedup.js';
import { emptyGeneration, writeGeneration } from '../src/event-map-store.js';
import type { ReleaseIo } from '../src/log-archive.js';
import { loadInventory, partitionPath } from '../src/partitions.js';
import { configMap, loadRegistry, priorityMap } from '../src/providers.js';
import { runRemergeArchives } from '../src/remerge-archives.js';
import { emptyRemediationIndex } from '../src/remediation.js';
import type { EventNode, RawObs } from '../src/types.js';

// Whole backfill runs over a small data checkout and local "Releases" (a `gh` of the test's own answers the downloads,
// a module of the test's own answers the source): after a source moved an event across midnight, one day file holds it.

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const registry = loadRegistry(join(ROOT, 'providers/registry.json'));
const usgs = registry.find((p) => p.id === 'usgs')!;
const IT = '2026-11-08T00:00:00.000Z';
const NOW = Date.now();
const hasZstd = spawnSync('zstd', ['--version']).status === 0;
const needsZstd = { skip: !hasZstd && 'zstd not installed' };

const obs = (id: string, iso: string, lat: number): RawObs => ({
  provider: 'usgs', providerEventId: id, eventTimeMs: Date.parse(iso), providerUpdatedMs: null, status: 'reviewed', lat, lon: 120, depth: 10, mag: 5, magType: 'mb',
  place: 'test', knownAliasIds: [], fields: { ids: `,${id},` },
});
function events(rows: RawObs[]): EventNode[] {
  const map = new Map<string, EventNode>();
  const r = new Resolver(map, priorityMap(registry), configMap(registry), NOW, { hotFloorMs: 0, merge: false });
  for (const row of rows) r.ingest(row, IT);
  return [...map.values()];
}
const dayText = (nodes: EventNode[]): string => nodes.map((n) => JSON.stringify(nodeToFeature(n)) + '\n').join('');
/** An event as the source answers it (GeoJSON). */
const answered = (o: RawObs) => ({
  type: 'Feature', id: o.providerEventId, geometry: { type: 'Point', coordinates: [o.lon, o.lat, o.depth] },
  properties: { time: o.eventTimeMs, updated: NOW - 86_400_000, mag: o.mag, magType: o.magType, place: o.place, status: o.status, type: 'earthquake', ids: `,${o.providerEventId},` },
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'efd-backfill-days-'));
  const data = join(root, 'data');
  const releases = join(root, 'releases');
  const put = (rel: string, text: string): void => {
    mkdirSync(dirname(join(data, rel)), { recursive: true });
    writeFileSync(join(data, rel), text);
  };
  put('knowledge/index/head.json', '{"seq":7,"ingest_time":""}\n');
  writeGeneration(data, emptyGeneration());
  writeFileSync(join(root, 'registry.json'), JSON.stringify({ providers: [usgs] }));
  // `gh release download <tag> -R <repo> -p <asset> -O <file> --clobber`
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\n[ "$1 $2" = "release download" ] || exit 1\ncp "$RELEASES/$3/$7" "$9"\n');
  chmodSync(join(bin, 'gh'), 0o755);

  const io: ReleaseIo = {
    ensureRelease: (tag) => void mkdirSync(join(releases, tag), { recursive: true }),
    assets: (tag) => readdirSync(join(releases, tag)).map((name) => ({ name, size: 0 })),
    upload: (tag, file) => copyFileSync(file, join(releases, tag, basename(file))),
    download: (tag, asset, out) => copyFileSync(join(releases, tag, asset), out),
  };
  /** Publishes `days` as the archive of `period`. */
  const archive = (period: string, days: Record<string, EventNode[]>): void => {
    const members = join(root, `m-${period}`, 'm');
    mkdirSync(members, { recursive: true });
    for (const [day, nodes] of Object.entries(days)) writeFileSync(join(members, `${day.slice(8, 10)}.ndjson`), dayText(nodes));
    const { path, asset } = makeTarball(members, readdirSync(members), `events-${period}`);
    const tag = `archive-${period}`;
    io.ensureRelease(tag, '');
    io.upload(tag, path);
    const b = readFileSync(path);
    put('knowledge/index/archives.json', JSON.stringify({ list: [{ period, tag, asset, url: '', bytes: b.length, sha256: createHash('sha256').update(b).digest('hex'), count: Object.values(days).flat().length, days: Object.keys(days).sort() }] }));
  };
  const backfill = (from: string, to: string, rows: RawObs[]) => {
    writeFileSync(join(root, 'answer.mjs'), `globalThis.fetch = async () => new Response(${JSON.stringify(JSON.stringify({ type: 'FeatureCollection', metadata: {}, features: rows.map(answered) }))});\n`);
    const clean: NodeJS.ProcessEnv = { ...process.env };
    for (const k of Object.keys(clean)) if (/^(BACKFILL_|GITHUB_|GH_|RUN_INGEST_TIME|FETCH_)/.test(k)) delete clean[k];
    const r = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--import', pathToFileURL(join(root, 'answer.mjs')).href, join(ROOT, 'src/backfill.ts')], {
      cwd: root,
      env: { ...clean, PATH: `${bin}${delimiter}${process.env.PATH}`, RELEASES: releases, DATA_DIR: data, REGISTRY_PATH: join(root, 'registry.json'), BACKFILL_PROVIDERS: 'usgs', BACKFILL_STARTTIME: from, BACKFILL_ENDTIME: to },
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(existsSync(join(root, 'backfill-blocked.txt')), false, r.stderr);
    return r.stdout;
  };
  const day = (d: string): string => join(data, partitionPath(d));
  /** The day files of the tree that hold the source's event `id`. */
  const holding = (id: string, days: string[]): string[] => days.filter((d) => existsSync(day(d)) && readFileSync(day(d), 'utf8').includes(`"native_id":"${id}"`));
  const archives = (): Archives => JSON.parse(readFileSync(dataPaths(data).archivesIndex, 'utf8')) as Archives;
  return { root, data, io, put, archive, backfill, day, holding, archives, done: () => rmSync(root, { recursive: true, force: true }) };
}

for (const others of [true, false]) {
  test(`backfill: an archived event a revision moves across midnight is in the re-rolled month once, and the month is re-merged (${others ? 'its old day is asked too' : 'only the new day has rows'})`, needsZstd, () => {
    const s = setup();
    try {
      const old = obs('usmoved', '2024-06-11T23:59:58Z', 10);
      const eleventh = obs('useleven', '2024-06-11T12:00:00Z', 40);
      const twelfth = obs('ustwelve', '2024-06-12T12:00:00Z', -40);
      const [x, a, b] = events([old, eleventh, twelfth]) as [EventNode, EventNode, EventNode];
      s.archive('2024-06', { '2024-06-11': [a, x], '2024-06-12': [b] });
      s.backfill(others ? '2024-06-11T00:00:00Z' : '2024-06-12T00:00:00Z', '2024-06-13T00:00:00Z', [...(others ? [eleventh] : []), obs('usmoved', '2024-06-12T00:00:03Z', 10), twelfth]);
      assert.deepEqual(s.holding('usmoved', ['2024-06-11', '2024-06-12']), ['2024-06-11'], 'the day file it was read from');
      assert.equal(existsSync(s.day('2024-06-12')), false, 'nothing of the 12th changed');
      assert.equal(s.archives().list[0]!.needs_reroll, true);

      const log = console.log;
      console.log = () => {};
      let report: ReturnType<typeof runRemergeArchives>;
      try {
        const rolled = runArchive(s.data, NOW, s.io, { hotDays: 120, maxMonths: 12, dryRun: false, allowShrink: false, markerDir: s.root });
        assert.deepEqual([rolled.archived, rolled.blocked], [['2024-06'], []]);
        assert.equal(s.archives().list[0]!.count, 3, 'as many events as before');
        const out = join(s.root, 'out');
        const work = join(s.root, 'work');
        mkdirSync(work);
        report = runRemergeArchives(
          { root: s.data, out, work, io: s.io, dryRun: false, epoch: 1, ingestTime: IT, deadline: NOW + 600_000, registry, archives: s.archives(), remediation: emptyRemediationIndex(), history: null, now: () => IT, readTreeDay: () => '' },
          { max: 1 },
        );
      } finally {
        console.log = log;
      }
      assert.deepEqual(report.report.blocked, []);
      const entry = report.pending.months[0]!.entry;
      assert.equal(entry.count, 3);
      const dir = join(s.root, 'x');
      mkdirSync(dir);
      const file = join(s.root, entry.asset);
      s.io.download(entry.tag, entry.asset, file);
      extractTarball(file, dir);
      const day12 = readFileSync(join(dir, '12.ndjson'), 'utf8').trim().split('\n').map((l) => (JSON.parse(l) as { id: string }).id);
      assert.deepEqual(day12, [x.feedId, b.feedId], 'the re-merge places it by its time');
      assert.equal((JSON.parse(readFileSync(join(dir, '_archive.json'), 'utf8')) as { merge: { dropped_copies?: number } }).merge.dropped_copies, undefined);
    } finally {
      s.done();
    }
  });
}

test('backfill: an in-tree day whose only event moves to the next day is written again without it', () => {
  const s = setup();
  try {
    const [x] = events([obs('usmoved', '2024-06-11T23:59:58Z', 10)]) as [EventNode];
    s.put(partitionPath('2024-06-11'), dayText([x]));
    s.backfill('2024-06-11T00:00:00Z', '2024-06-13T00:00:00Z', [obs('usmoved', '2024-06-12T00:00:03Z', 10)]);
    assert.equal(readFileSync(s.day('2024-06-11'), 'utf8'), '');
    assert.deepEqual(s.holding('usmoved', ['2024-06-11', '2024-06-12']), ['2024-06-12']);
    assert.match(readFileSync(s.day('2024-06-12'), 'utf8'), new RegExp(`^\\{"type":"Feature","id":"${x.feedId}"[^\\n]*\\n$`));
    const inv = loadInventory(s.data);
    assert.deepEqual([inv['2024-06-11'], inv['2024-06-12']!.count], [{ count: 0, bytes: 0, min_mag: null, max_mag: null }, 1]);
  } finally {
    s.done();
  }
});

test('backfill: the tree\'s copy of an archived day keeps what an earlier run wrote until the month is re-rolled', needsZstd, () => {
  const s = setup();
  try {
    const first = obs('useleven', '2024-06-11T12:00:00Z', 40);
    const other = obs('usother', '2024-06-11T15:00:00Z', -40);
    s.archive('2024-06', { '2024-06-11': events([first, other]) });
    s.backfill('2024-06-11T00:00:00Z', '2024-06-12T00:00:00Z', [{ ...first, mag: 5.6 }]);
    s.backfill('2024-06-11T00:00:00Z', '2024-06-12T00:00:00Z', [{ ...other, mag: 4.4 }]);
    const mags = readFileSync(s.day('2024-06-11'), 'utf8').trim().split('\n').map((l) => (JSON.parse(l) as { properties: { mag: number } }).properties.mag);
    assert.deepEqual(mags, [5.6, 4.4]);
  } finally {
    s.done();
  }
});
