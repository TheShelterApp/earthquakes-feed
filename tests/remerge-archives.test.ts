import { REMERGE_RULES } from '../src/config.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { markerText } from '../src/actions-log.js';
import { type ArchiveEntry, type Archives, extractTarball, makeTarball } from '../src/archive.js';
import { nodeToFeature } from '../src/bitemporal.js';
import { Resolver } from '../src/dedup.js';
import type { ReleaseIo } from '../src/log-archive.js';
import { configMap, loadRegistry, priorityMap } from '../src/providers.js';
import { type ArchiveEditionMeta, type RemergeArchivesCtx, runRemergeArchives, selectMonths } from '../src/remerge-archives.js';
import { type EditionRef, type RemediationIndex, currentEdition, emptyRemediationIndex } from '../src/remediation.js';
import type { EventNode, RawObs } from '../src/types.js';
import { applyPending, rollback } from '../scripts/remerge-commit.mjs';

// The archive re-merge (C5, src/remerge-archives.ts + scripts/remerge-commit.mjs) on a stub of the Releases: selection,
// waits, no clobber, remediation refresh, adoption by checksum, compare-and-set, rollback.

const here = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));
const registry = loadRegistry(here('../providers/registry.json'));
const prio = priorityMap(registry);
const cfg = configMap(registry);
const IT = '2026-11-08T00:00:00.000Z';
const KM = 111.195;
const hasZstd = ((): boolean => {
  try {
    execFileSync('zstd', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

function obs(provider: string, id: string, t: number, over: Partial<RawObs> = {}): RawObs {
  return { provider, providerEventId: id, eventTimeMs: t, providerUpdatedMs: null, status: 'reviewed', lat: 10, lon: 120, depth: 10, mag: 6.1, magType: 'mww', place: 'test', knownAliasIds: [], fields: {}, ...over };
}
function split(rows: RawObs[]): EventNode[] {
  const out: EventNode[] = [];
  for (const row of rows) {
    const one = new Map<string, EventNode>();
    new Resolver(one, prio, cfg, Date.parse(IT), { hotFloorMs: 0, merge: false }).ingest(row, IT);
    for (const n of one.values()) {
      while (out.some((o) => o.feedId === n.feedId)) n.feedId = `${n.feedId}X`;
      out.push(n);
    }
  }
  return out;
}
const quake = (t: number, tag: string): RawObs[] => [
  obs('usgs', `us${tag}`, t, { fields: { ids: `,us${tag},` } }),
  obs('geofon', `gfz${tag}`, t + 2_000, { lat: 10 + 22 / KM, mag: 6.0, magType: 'mw' }),
  obs('emsc', `em${tag}`, t + 3_000, { lat: 10 - 18 / KM, mag: 5.9, magType: 'mw' }),
];

function stub() {
  const store = new Map<string, Map<string, Buffer>>();
  const uploads: string[] = [];
  const io: ReleaseIo = {
    ensureRelease(tag) {
      if (!store.has(tag)) store.set(tag, new Map());
    },
    assets(tag) {
      return [...(store.get(tag) ?? new Map<string, Buffer>()).entries()].map(([name, b]) => ({ name, size: b.length }));
    },
    upload(tag, file) {
      const name = basename(file);
      if (store.get(tag)!.has(name)) throw new Error('already exists');
      uploads.push(`${tag}/${name}`);
      store.get(tag)!.set(name, readFileSync(file));
    },
    download(tag, asset, out) {
      const b = store.get(tag)?.get(asset);
      if (!b) throw new Error('HTTP 404');
      writeFileSync(out, b);
    },
  };
  return { io, store, uploads };
}

/** Archive months 2024-05 and 2024-06 (a split M6 in each), and a remediation edition of 2024-06-12 built on June's
 *  asset. `extra` events go into the day file they name, whatever their time is. */
function world(opts: { remediationOn?: 'june' | 'other' | 'partition' | 'other-partition'; extra?: { day: string; node: EventNode }[] } = {}) {
  const s = stub();
  const archives: Archives = { list: [] };
  const memberText = new Map<string, string>();
  const months: [string, EventNode[]][] = [
    ['2024-05', split(quake(Date.parse('2024-05-20T03:00:00Z'), 'may'))],
    ['2024-06', split([...quake(Date.parse('2024-06-12T03:00:00Z'), 'jun'), obs('usgs', 'usx', Date.parse('2024-06-12T09:00:00Z'), { mag: 4.0, lat: 30 })])],
  ];
  for (const [period, nodes] of months) {
    const dir = mkdtempSync(join(tmpdir(), `arch-${period}-`));
    const m = join(dir, 'm');
    mkdirSync(m);
    const byDay = new Map<string, EventNode[]>();
    for (const n of nodes) {
      const d = new Date(n.eventTimeMs).toISOString().slice(0, 10);
      (byDay.get(d) ?? byDay.set(d, []).get(d)!).push(n);
    }
    for (const x of opts.extra ?? []) if (x.day.startsWith(period)) (byDay.get(x.day) ?? byDay.set(x.day, []).get(x.day)!).push(x.node);
    for (const [d, ns] of byDay) {
      memberText.set(d, ns.map((n) => JSON.stringify(nodeToFeature(n))).join('\n') + '\n');
      writeFileSync(join(m, `${d.slice(8, 10)}.ndjson`), memberText.get(d)!);
    }
    const { path, asset } = makeTarball(m, readdirSync(m), `events-${period}`);
    const tag = `archive-${period}`;
    s.io.ensureRelease(tag, '');
    s.store.get(tag)!.set(asset, readFileSync(path));
    archives.list.push({ period, tag, asset, url: '', bytes: readFileSync(path).length, sha256: sha(readFileSync(path)), count: nodes.length, days: [...byDay.keys()].sort(), needs_reroll: false });
  }
  const remediation: RemediationIndex = emptyRemediationIndex();
  if (opts.remediationOn) {
    const june = archives.list.find((e) => e.period === '2024-06')!;
    const bytes = gzipSync(Buffer.from(memberText.get('2024-06-12')!), { level: 9 });
    s.io.ensureRelease('remediation-2024', '');
    s.store.get('remediation-2024')!.set('events-2024-06-12.e1.ndjson.gz', bytes);
    remediation.editions.push({
      day: '2024-06-12', edition: 1, tag: 'remediation-2024', asset: 'events-2024-06-12.e1.ndjson.gz', url: '', sha256: sha(bytes), bytes: bytes.length,
      built_on: opts.remediationOn === 'partition' || opts.remediationOn === 'other-partition'
        // A late_usgs edition (SHLTR-150): built on the day's frozen partition before the month rolled.
        ? { tag: 'data', asset: 'events/2024/06/12.ndjson', sha256: opts.remediationOn === 'partition' ? sha(Buffer.from(memberText.get('2024-06-12')!)) : 'another', blob: '0'.repeat(40) }
        : { tag: june.tag, asset: june.asset, sha256: opts.remediationOn === 'june' ? june.sha256 : 'another' },
      built_from: ['raw-x'], stats: {} as EditionRef['stats'], built_at: IT,
    });
  }
  const out = mkdtempSync(join(tmpdir(), 'remerge-out-'));
  const ctx = (over: Partial<RemergeArchivesCtx> = {}): RemergeArchivesCtx => ({
    root: out, out, work: mkdtempSync(join(tmpdir(), 'remerge-work-')), io: s.io, dryRun: false, epoch: 1, ingestTime: IT, deadline: Date.now() + 600_000, registry,
    archives, remediation, history: null, now: () => IT, readTreeDay: () => '', ...over,
  });
  return { ...s, archives, remediation, ctx, out };
}
const silently = <T>(fn: () => T): T => {
  const log = console.log;
  console.log = () => {};
  try {
    return fn();
  } finally {
    console.log = log;
  }
};

test('selection: below the epoch, not waiting for a re-roll, newest first, at most N; nothing with the epoch at 0', () => {
  const e = (period: string, over: Partial<ArchiveEntry> = {}): ArchiveEntry => ({ period, tag: '', asset: '', url: '', bytes: 0, sha256: '', count: 0, days: [], ...over });
  const list = [e('2024-01'), e('2024-02', { merge_epoch: 1, merge_rules: REMERGE_RULES }), e('2024-03', { needs_reroll: true }), e('2024-04'), e('2024-05'), e('2023-12', { merge_epoch: 1 })];
  assert.deepEqual(selectMonths(list, 1, 2).map((x) => x.period), ['2024-05', '2024-04']);
  // 2023-12 was merged under the older input rules (no merge_rules = 1): merged again, a new asset.
  assert.deepEqual(selectMonths(list, 1, 9).map((x) => x.period), ['2024-05', '2024-04', '2024-01', '2023-12']);
  assert.deepEqual(selectMonths(list, 2, 9).map((x) => x.period), ['2024-05', '2024-04', '2024-02', '2024-01', '2023-12']);
  assert.deepEqual(selectMonths(list, 0, 9), []);
});

test('archive re-merge: newest first, a new asset beside the old one, the remediated day refreshed; compare-and-set applies it', { skip: !hasZstd && 'zstd not installed' }, () => {
  const w = world({ remediationOn: 'june' });
  const { pending, report, complete } = silently(() => runRemergeArchives(w.ctx(), { max: 4 }));
  assert.deepEqual([report.blocked, complete], [[], true]);
  assert.deepEqual(pending.months.map((m) => m.period), ['2024-06', '2024-05'], 'newest first; May waited for June within the run');
  const june = pending.months[0]!;
  assert.equal(june.entry.asset, 'events-2024-06.e2.tar.zst');
  assert.equal(june.entry.merge_epoch, 1);
  assert.equal(june.entry.live, 2);
  assert.equal(june.entry.superseded, 2);
  assert.ok(w.store.get('archive-2024-06')!.has('events-2024-06.tar.zst'), 'the old asset stays');
  assert.equal(june.remediation_editions.length, 1);
  const ref = june.remediation_editions[0]!;
  assert.equal(ref.asset, 'events-2024-06-12.e2.ndjson.gz');
  assert.deepEqual(ref.built_on, { tag: 'archive-2024-06', asset: june.entry.asset, sha256: june.entry.sha256 });
  assert.deepEqual(ref.stats.remerge, { epoch: 1, from_edition: 1 });
  assert.equal(ref.stats.live_after, 2, 'the quake and the unrelated M4');
  assert.equal(ref.stats.live_before, 4);
  assert.ok(w.uploads.includes('remediation-2024/events-2024-06-12.e2.ndjson.gz'));
  assert.ok(existsSync(join(w.out, 'months', '2024-06.json')));
  // The commit: compare-and-set. June applies; May's entry moved on meanwhile (a re-roll) and is dropped.
  const archives = JSON.parse(JSON.stringify(w.archives)) as Archives;
  archives.list.find((e) => e.period === '2024-05')!.sha256 = 'rerolled';
  const remediation = JSON.parse(JSON.stringify(w.remediation)) as RemediationIndex;
  const res = applyPending(archives as never, remediation as never, pending as never);
  assert.deepEqual(res.applied, ['2024-06']);
  assert.match(res.dropped.join('\n'), /2024-05: the entry moved on/);
  const applied = archives.list.find((e) => e.period === '2024-06')!;
  assert.equal(applied.asset, 'events-2024-06.e2.tar.zst');
  assert.deepEqual(applied.previous!.map((p) => [p.asset, p.edition]), [['events-2024-06.tar.zst', 1]]);
  assert.equal(currentEdition(remediation, '2024-06-12')!.edition, 2, 'the refreshed edition is the day’s current one');
  // A rollback restores the entry from previous[0] and withdraws the refreshed edition; nothing is deleted.
  const rb = rollback({ archives: archives as never, history: null, remediation: remediation as never }, 1, { at: IT, reason: 'test' });
  assert.deepEqual(rb.problems, []);
  const back = archives.list.find((e) => e.period === '2024-06')!;
  assert.equal(back.asset, 'events-2024-06.tar.zst');
  assert.equal(back.merge_epoch, undefined);
  assert.equal(back.previous![0]!.asset, 'events-2024-06.e2.tar.zst');
  assert.equal(back.previous![0]!.withdrawn_at, IT);
  assert.equal(currentEdition(remediation, '2024-06-12')!.edition, 1);
});

test('remerge-commit: an archive entry or a pending month without sha256 is dropped, never applied or thrown on', () => {
  const entry = (period: string, sha256?: string) => ({ period, tag: `archive-${period.slice(0, 4)}`, asset: `events-${period}.tar.zst`, ...(sha256 ? { sha256 } : {}), days: [] });
  const archives = { list: [entry('2024-05'), entry('2024-06', 'aaa')] };
  const pending = {
    months: [
      { period: '2024-05', base_sha256: 'bbb', entry: entry('2024-05', 'ccc'), remediation_editions: [] },
      { period: '2024-06', entry: entry('2024-06', 'ddd'), remediation_editions: [] },
    ],
    unused: [],
  };
  const res = applyPending(archives as never, { editions: [], raw: [] } as never, pending as never);
  assert.deepEqual(res.applied, []);
  assert.deepEqual(res.dropped, ['2024-05: archive entry or pending month has no sha256', '2024-06: archive entry or pending month has no sha256']);
  assert.equal(archives.list[1]!.asset, 'events-2024-06.tar.zst', 'unchanged');
});

test('archive re-merge: a lost commit is adopted by checksum on the next run (no second upload); a stale merged asset becomes unused', { skip: !hasZstd && 'zstd not installed' }, () => {
  const w = world();
  const first = silently(() => runRemergeArchives(w.ctx(), { max: 1 }));
  assert.deepEqual(first.pending.months.map((m) => m.entry.asset), ['events-2024-06.e2.tar.zst']);
  const n = w.uploads.length;
  // The commit never landed: the index is unchanged. An unrelated merged asset also sits in May's Release.
  w.store.get('archive-2024-05')!.set('events-2024-05.e2.tar.zst', Buffer.from('junk'));
  const second = silently(() => runRemergeArchives(w.ctx(), { max: 4 }));
  const june = second.report.merged.find((m) => m.period === '2024-06')!;
  assert.equal(june.adopted, true);
  assert.equal(june.asset, 'events-2024-06.e2.tar.zst');
  assert.equal(second.pending.months[0]!.entry.sha256, first.pending.months[0]!.entry.sha256);
  assert.ok(!w.uploads.slice(n).some((u) => u.startsWith('archive-2024-06/')), 'June was not uploaded again');
  assert.deepEqual(second.pending.unused.map((u) => u.asset), ['events-2024-05.e2.tar.zst']);
  assert.equal(second.pending.months[1]!.entry.asset, 'events-2024-05.e3.tar.zst', 'May takes the next free name');
});

test('archive re-merge: a remediated day built on another asset blocks the month (nothing uploaded); the deadline stops the run; a dry run uploads nothing', { skip: !hasZstd && 'zstd not installed' }, () => {
  const w = world({ remediationOn: 'other' });
  const r = silently(() => runRemergeArchives(w.ctx(), { max: 4 }));
  assert.match(r.report.blocked.join('\n'), /2024-06: remediation events-2024-06-12\.e1\.ndjson\.gz of 2024-06-12 was built on/);
  assert.deepEqual(w.uploads, []);
  assert.match(r.report.waiting.join('\n'), /2024-05: waits for 2024-06/);
  // SHLTR-151: the blocked month is the newest left, so the next run selects it first and states the block again; the
  // run looked at every month it selected, so its marker is every standing block.
  assert.equal(r.complete, true);
  const again = silently(() => runRemergeArchives(w.ctx(), { max: 4 }));
  assert.deepEqual([again.report.blocked, again.complete], [r.report.blocked, true]);
  const late = silently(() => runRemergeArchives(world().ctx({ deadline: Date.now() - 1 }), { max: 4 }));
  assert.deepEqual(late.report.budget, ['re-merging 2024-06 on']);
  assert.equal(late.complete, false, 'cut by the deadline: no "nothing blocked" marker');
  assert.equal(silently(() => runRemergeArchives(world().ctx(), { max: 4, only: new Set(['2024-05']) })).complete, false, 'a dispatch for some months says nothing of the others');
  const w2 = world();
  const dry = silently(() => runRemergeArchives(w2.ctx({ dryRun: true }), { max: 4 }));
  assert.equal(dry.pending.months.length, 2);
  assert.deepEqual(w2.uploads, []);
  assert.ok(existsSync(join(w2.out, 'releases', 'archive-2024-06', 'events-2024-06.e2.tar.zst')));
});

test('archive re-merge: a remediation edition built on an earlier asset is used when the re-roll left its day unchanged, and blocks the month when it changed it', { skip: !hasZstd && 'zstd not installed' }, () => {
  for (const changeDay of ['13', '12']) {
    const w = world({ remediationOn: 'june' });
    const june = w.archives.list.find((e) => e.period === '2024-06')!;
    // A re-roll since (a backfill fill): the old asset's members, plus a change on one day.
    const dir = mkdtempSync(join(tmpdir(), 'reroll-'));
    const m = join(dir, 'm');
    mkdirSync(m);
    const old = join(dir, june.asset);
    writeFileSync(old, w.store.get('archive-2024-06')!.get(june.asset)!);
    execFileSync('sh', ['-c', `zstd -d -q -c "$1" | tar -xf - -C "$2"`, 'sh', old, m]);
    const extra = split([obs('usgs', `usrefill${changeDay}`, Date.parse(`2024-06-${changeDay}T20:00:00Z`), { lat: -30, mag: 3 })])[0]!;
    const f = join(m, `${changeDay}.ndjson`);
    writeFileSync(f, (existsSync(f) ? readFileSync(f, 'utf8') : '') + JSON.stringify(nodeToFeature(extra)) + '\n');
    const { path, asset } = makeTarball(m, readdirSync(m), 'events-2024-06.e2');
    w.store.get('archive-2024-06')!.set(asset, readFileSync(path));
    const prev = { asset: june.asset, sha256: june.sha256, bytes: june.bytes, count: june.count, edition: 1, days: june.days };
    Object.assign(june, { asset, sha256: sha(readFileSync(path)), edition: 2, count: june.count + 1, days: [...new Set([...june.days, `2024-06-${changeDay}`])].sort(), previous: [prev] });
    const r = silently(() => runRemergeArchives(w.ctx(), { max: 1 }));
    if (changeDay === '13') {
      assert.deepEqual(r.report.blocked, []);
      assert.deepEqual(r.pending.months[0]!.entry.remediation, [{ day: '2024-06-12', edition: 1, sha256: w.remediation.editions[0]!.sha256 }]);
    } else {
      assert.match(r.report.blocked.join('\n'), /built on events-2024-06\.tar\.zst .*the re-roll changed that day/);
    }
  }
});

test('archive re-merge: a late_usgs edition built on the frozen partition is the day\'s input when the archive holds that file byte for byte, and blocks the month otherwise', { skip: !hasZstd && 'zstd not installed' }, () => {
  const w = world({ remediationOn: 'partition' });
  const r = silently(() => runRemergeArchives(w.ctx(), { max: 1 }));
  assert.deepEqual(r.report.blocked, []);
  assert.deepEqual(r.pending.months[0]!.entry.remediation, [{ day: '2024-06-12', edition: 1, sha256: w.remediation.editions[0]!.sha256 }]);
  const other = world({ remediationOn: 'other-partition' });
  const b = silently(() => runRemergeArchives(other.ctx(), { max: 1 }));
  assert.match(b.report.blocked.join('\n'), /2024-06: remediation events-2024-06-12\.e1\.ndjson\.gz of 2024-06-12 was built on events\/2024\/06\/12\.ndjson/);
  assert.deepEqual(other.uploads, []);
});

test('archive re-merge: a block that quotes an asset name is one line in the log and in the marker', { skip: !hasZstd && 'zstd not installed' }, () => {
  const w = world({ remediationOn: 'other' });
  w.remediation.editions[0]!.asset = 'events\n::error::x ##[group]y';
  const printed: string[] = [];
  const log = console.log;
  console.log = (l: unknown) => void printed.push(String(l));
  let blocked: string[];
  try {
    blocked = runRemergeArchives(w.ctx(), { max: 1 }).report.blocked;
  } finally {
    console.log = log;
  }
  assert.equal(blocked.length, 1);
  assert.match(blocked[0]!, /^remerge: 2024-06: remediation events ::error::x ##\u200b\[group\]y /);
  assert.equal(markerText(blocked), `${blocked[0]}\n`);
  const lines = printed.join('\n').split('\n');
  assert.equal(lines.filter((l) => l.includes('::error::x')).length, 1);
  for (const l of lines) assert.ok(!/^\s*::error/.test(l) && !l.includes('##['), l);
});

/** `fn` with what it prints. */
function printed<T>(fn: () => T): { result: T; lines: string[] } {
  const out: string[] = [];
  const log = console.log;
  console.log = (l: unknown) => void out.push(String(l));
  try {
    return { result: fn(), lines: out };
  } finally {
    console.log = log;
  }
}
const archiveMeta = (w: ReturnType<typeof world>, period: string, asset: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'asset-'));
  writeFileSync(join(dir, asset), w.store.get(`archive-${period}`)!.get(asset)!);
  extractTarball(join(dir, asset), dir);
  const days = new Map(readdirSync(dir).filter((f) => f.endsWith('.ndjson')).map((f) => [f.slice(0, 2), readFileSync(join(dir, f), 'utf8')]));
  return { meta: JSON.parse(readFileSync(join(dir, '_archive.json'), 'utf8')) as ArchiveEditionMeta, days };
};

test('archive re-merge: a source id a month already held live in two events is listed and warned about, the month is merged and the older month after it', { skip: !hasZstd && 'zstd not installed' }, () => {
  const twice = split([obs('emsc', 'reused', Date.parse('2024-06-03T05:00:00Z'), { mag: 4, lat: -30 }), obs('emsc', 'reused', Date.parse('2024-06-25T05:00:00Z'), { mag: 4, lat: 50 })]);
  const w = world({ extra: twice.map((node) => ({ day: new Date(node.eventTimeMs).toISOString().slice(0, 10), node })) });
  const { result, lines } = printed(() => runRemergeArchives(w.ctx(), { max: 4 }));
  assert.deepEqual([result.report.blocked, result.report.waiting, result.complete], [[], [], true]);
  assert.deepEqual(result.pending.months.map((m) => m.period), ['2024-06', '2024-05']);
  const ids = twice.map((n) => n.feedId).sort();
  const { meta } = archiveMeta(w, '2024-06', 'events-2024-06.e2.tar.zst');
  assert.deepEqual(meta.merge.repeated_keys, [{ key: 'emsc:reused', events: ids }]);
  assert.equal(result.report.merged[0]!.repeated_keys, 1);
  assert.equal(result.pending.months[0]!.entry.live, 4, 'the quake, the M4 and both events of the id');
  const warnings = lines.filter((l) => l.startsWith('::warning::'));
  assert.deepEqual(warnings, [`::warning::remerge: 2024-06 is merged with 1 source id(s) live in two events, as before the merge: emsc:reused in ${ids.join(' and ')}`]);
  assert.ok(!('repeated_keys' in archiveMeta(w, '2024-05', 'events-2024-05.e2.tar.zst').meta.merge));
});

test('archive re-merge: a source id live twice on one remediated day does not block the refreshed edition', { skip: !hasZstd && 'zstd not installed' }, () => {
  const twice = split([obs('emsc', 'reused', Date.parse('2024-06-12T01:00:00Z'), { mag: 4, lat: -30 }), obs('emsc', 'reused', Date.parse('2024-06-12T22:00:00Z'), { mag: 4, lat: 50 })]);
  const w = world({ remediationOn: 'june', extra: twice.map((node) => ({ day: '2024-06-12', node })) });
  const { report, pending } = silently(() => runRemergeArchives(w.ctx(), { max: 1 }));
  assert.deepEqual(report.blocked, []);
  assert.equal(pending.months[0]!.remediation_editions.length, 1);
});

test('archive re-merge: one event in two day files of a month keeps the higher revision, once, on the day of its time; the count is reported', { skip: !hasZstd && 'zstd not installed' }, () => {
  const at = Date.parse('2024-06-20T23:59:58Z');
  const [old] = split([obs('usgs', 'usmoved', at, { mag: 4.2, lat: 40 })]) as [EventNode];
  const moved = structuredClone(old);
  new Resolver(new Map([[moved.feedId, moved]]), prio, cfg, Date.parse(IT), { hotFloorMs: 0, merge: false }).ingest(obs('usgs', 'usmoved', at + 5_000, { mag: 4.3, lat: 40 }), IT);
  assert.ok(moved.revision > old.revision);
  for (const [first, second] of [[old, moved], [moved, old]] as const) {
    const w = world({ extra: [{ day: '2024-06-20', node: first }, { day: '2024-06-21', node: second }] });
    const { result, lines } = printed(() => runRemergeArchives(w.ctx(), { max: 4 }));
    assert.deepEqual([result.report.blocked, result.pending.months.map((m) => m.period)], [[], ['2024-06', '2024-05']]);
    const { meta, days } = archiveMeta(w, '2024-06', 'events-2024-06.e2.tar.zst');
    assert.equal(meta.merge.dropped_copies, 1);
    assert.equal(result.report.merged[0]!.dropped_copies, 1);
    assert.equal(days.has('20'), false, 'nothing else was on the 20th');
    const f = JSON.parse(days.get('21')!) as { id: string; properties: { mag: number; time: number } };
    assert.deepEqual([f.id, f.properties.mag, f.properties.time], [old.feedId, 4.3, at + 5_000]);
    assert.equal(lines.filter((l) => /^::warning::remerge: 2024-06 held 1 event\(s\) in two day files, the highest revision is kept: efd_/.test(l)).length, 1, lines.join('\n'));
  }
});

test('archive re-merge: one event in two day files of the older month does not block the newer month, whose context it is', { skip: !hasZstd && 'zstd not installed' }, () => {
  const at = Date.parse('2024-05-28T23:59:58Z');
  const [old] = split([obs('usgs', 'usmoved', at, { mag: 4.2, lat: 40 })]) as [EventNode];
  const moved = { ...structuredClone(old), revision: old.revision + 1 };
  const w = world({ extra: [{ day: '2024-05-28', node: old }, { day: '2024-05-29', node: moved }, { day: '2024-06-01', node: split([obs('usgs', 'usfirst', Date.parse('2024-06-01T10:00:00Z'), { mag: 4, lat: -40 })])[0]! }] });
  const { report, pending } = silently(() => runRemergeArchives(w.ctx(), { max: 4 }));
  assert.deepEqual([report.blocked, pending.months.map((m) => m.period)], [[], ['2024-06', '2024-05']]);
  assert.equal(archiveMeta(w, '2024-05', 'events-2024-05.e2.tar.zst').meta.merge.dropped_copies, 1);
});
