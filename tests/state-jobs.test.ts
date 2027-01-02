import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { emptyGeneration, serializeGeneration, type Generation } from '../src/event-map-store.js';
import {
  BACKUP_CATCHUP_DAYS,
  backupFrom,
  backupMembers,
  compressBackup,
  dayAssets,
  decompressBackup,
  main as backupMain,
  readTar,
  runBackup,
  verifyBackup,
  writeTar,
  type BackupIo,
  type ReleaseAsset,
} from '../src/state-backup.js';
import {
  GC_DAILY_DAYS,
  GC_LIST_AGE_DAYS,
  GC_LIST_TO_DELETE_MAX_MS,
  GC_MARKER_MAX_UNVERIFIED,
  GC_MIN_AGE_DAYS,
  STATE_GC_SCHEDULED,
  candidatesTsv,
  dryRunOf,
  gcMarker,
  githubGcArchive,
  main as gcMain,
  planKeep,
  runGc,
  type GcArchive,
  type GcPass,
  type GcResult,
} from '../src/state-gc.js';
import { rehearse } from '../src/state-rehearsal.js';
import {
  BACKUP_MARKER_ARTIFACT,
  BACKUP_MARKER_RETENTION_DAYS,
  GC_MAX_WINDOW_DAYS,
  githubSources,
  readBackupMarkerWithGh,
  type BackupMarkerRead,
  type GcSources,
  type MarkerGh,
} from '../src/state-sources.js';
import { FsBackend, backendFromEnv, casKey, sha256Hex, stateBackendSetting, type GcPage, type GcRequest, type StateBackend } from '../src/state-store.js';
import { straysOfGcMarker } from '../src/state-versions.js';
import { stateBackendOn } from '../scripts/feed-health.mjs';
import { GcArchiveFixture } from './fixtures/gc-archive.js';
import { FakeGitHub } from './fixtures/github-runs.js';

// The state store's daily jobs (storage phase 3): GC's keep set and paging (src/state-gc.ts), the deterministic backup
// into draft monthly Releases (src/state-backup.ts), and the staging rehearsal (src/state-rehearsal.ts) on the
// directory backend. GitHub is a stub; nothing leaves the machine.

const NOW = Date.parse('2026-12-20T00:47:00Z');
const DAY_MS = 86_400_000;
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const dayKey = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const blob = (s: string): { hex: string; bytes: Buffer } => {
  const bytes = gzipSync(s);
  return { hex: sha256Hex(bytes), bytes };
};
const genWith = (blobs: Record<string, { hex: string; bytes: Buffer }>, headSeq = 1): Generation => ({
  ...emptyGeneration(),
  head_seq: headSeq,
  days: Object.fromEntries(Object.entries(blobs).map(([d, b]) => [d, { sha256: 'e'.repeat(64), bytes: 1, nodes: 1, blob: b.hex, blob_bytes: b.bytes.length }])),
});

const found = (newest: string | null, first_missing: string | null = null): BackupMarkerRead => ({ status: 'found', marker: { newest, first_missing } });
const NONE: BackupMarkerRead = { status: 'none' };

/** A data branch as GC and the backup see it: one commit per UTC day (its generation at 00:00), and HEAD. */
function history(gens: Map<string, Generation>, head: Generation, marker: { newest: string | null; first_missing: string | null } | null) {
  const asked: string[] = [];
  const src: GcSources = {
    async commitBefore(iso) {
      asked.push(iso);
      const day = iso.slice(0, 10);
      return gens.has(day) ? createHash('sha1').update(day).digest('hex') : null;
    },
    async generationAt(ref) {
      if (ref === 'data') return serializeGeneration(head);
      for (const [day, g] of gens) if (createHash('sha1').update(day).digest('hex') === ref) return serializeGeneration(g);
      return null;
    },
    async backupMarker() {
      return marker ? { status: 'found', marker } : NONE;
    },
  };
  return { src, asked };
}

test('GC keep set: the current generation, every daily generation of the last 31 days, and every day the backup has not copied', async () => {
  const b = (n: number) => blob(`blob ${n}`);
  const gens = new Map<string, Generation>();
  for (let i = 0; i <= 60; i++) gens.set(dayKey(NOW - i * DAY_MS), genWith({ '2026-11-01': b(i) }));
  const head = genWith({ '2026-11-01': b(999), '2026-11-02': b(998) });
  const plan = await planKeep(history(gens, head, { newest: dayKey(NOW), first_missing: null }).src, NOW);
  assert.equal(plan.holdReason, null);
  assert.equal(plan.windowFrom, dayKey(NOW - GC_DAILY_DAYS * DAY_MS));
  assert.deepEqual(plan.current, [b(999).hex, b(998).hex].sort());
  assert.equal(plan.boundaries.length, GC_DAILY_DAYS + 1);
  const keep = new Set(plan.keep);
  for (let i = 0; i <= GC_DAILY_DAYS; i++) assert.ok(keep.has(b(i).hex), `day -${i}`);
  assert.ok(!keep.has(b(GC_DAILY_DAYS + 1).hex), 'older daily generations are not kept');
  // A backup that stopped 40 days ago: its days stay restorable.
  const behind = await planKeep(history(gens, head, { newest: dayKey(NOW - 41 * DAY_MS), first_missing: null }).src, NOW);
  assert.equal(behind.windowFrom, dayKey(NOW - 40 * DAY_MS));
  assert.ok(new Set(behind.keep).has(b(40).hex));
  // No marker, or a backup further behind than GC_MAX_WINDOW_DAYS: nothing is deleted.
  assert.match((await planKeep(history(gens, head, null).src, NOW)).holdReason!, /no state-backup marker/);
  // A marker that could not be read is not the same as none, and holds GC too.
  const unread = await planKeep({ ...history(gens, head, null).src, backupMarker: async () => ({ status: 'unreadable', message: 'HTTP 500' }) }, NOW);
  assert.match(unread.holdReason!, /^the state-backup marker could not be read \(HTTP 500\): nothing is deleted/);
  // A marker that names no backed-up day (written before the first generation, or with the store off): no backup is
  // known, so nothing is deleted (later failed runs write no marker, so it can stay the newest for months).
  assert.match((await planKeep(history(gens, head, { newest: null, first_missing: null }).src, NOW)).holdReason!, /names no backed-up day/);
  const far = await planKeep(history(gens, head, { newest: null, first_missing: dayKey(NOW - 200 * DAY_MS) }).src, NOW);
  assert.match(far.holdReason!, new RegExp(`more than ${GC_MAX_WINDOW_DAYS} days`));
  // A current generation that names no blob: a hold (the Worker refuses an empty `current`), GC is skipped.
  const empty = await planKeep(history(gens, genWith({}), { newest: dayKey(NOW), first_missing: null }).src, NOW);
  assert.deepEqual(empty.current, []);
  assert.match(empty.holdReason!, /^the current generation names no blob: .*GC is skipped$/);
  // No current generation yet (before the first persist): skipped, nothing else read, the run writes its marker.
  const noneAsked = history(gens, head, null);
  const none = await planKeep({ ...noneAsked.src, generationAt: async () => null }, NOW);
  assert.deepEqual([none.keep, none.current, none.boundaries], [[], [], []]);
  assert.match(none.holdReason!, /has no knowledge\/index\/generation\.json yet .*GC is skipped/);
  assert.deepEqual(noneAsked.asked, []);
  // An unreadable current generation: no keep set at all.
  const bad: GcSources = { ...history(gens, head, null).src, generationAt: async () => serializeGeneration(head).replace('"format": 1', '"format": 2') };
  await assert.rejects(planKeep(bad, NOW), /format 2/);
  assert.equal(STATE_GC_SCHEDULED, 'delete', 'the scheduled GC deletes');
  assert.deepEqual([dryRunOf('scheduled'), dryRunOf('1'), dryRunOf(''), dryRunOf('false')], [false, true, false, false]);
});

test('GC keep set: a midnight without a generation holds GC, one whose generation cannot be parsed or read stops the run', async () => {
  const b = (n: number) => blob(`blob ${n}`);
  const gens = new Map<string, Generation>();
  for (let i = 0; i <= GC_DAILY_DAYS; i++) gens.set(dayKey(NOW - i * DAY_MS), genWith({ '2026-11-01': b(i) }));
  const head = genWith({ '2026-11-01': b(0) });
  const marker = { newest: dayKey(NOW), first_missing: null };
  const { src } = history(gens, head, marker);
  assert.equal((await planKeep(src, NOW)).holdReason, null);
  // GitHub names no commit before that midnight.
  const day = dayKey(NOW - 7 * DAY_MS);
  const without = new Map([...gens].filter(([d]) => d !== day));
  const gap = await planKeep(history(without, head, marker).src, NOW);
  assert.equal(gap.holdReason, `1 of ${GC_DAILY_DAYS + 1} UTC midnight(s) from ${dayKey(NOW - GC_DAILY_DAYS * DAY_MS)} have no knowledge/index/generation.json (the first: ${day}): nothing is deleted until every midnight has one`);
  // It names the commit, and the commit shows no generation.
  const commit = (await src.commitBefore(`${day}T00:00:00Z`))!;
  const at = (answer: () => string | null): GcSources => ({ ...src, generationAt: async (ref) => (ref === commit ? answer() : src.generationAt(ref)) });
  assert.match((await planKeep(at(() => null), NOW)).holdReason!, /^1 of 32 UTC midnight\(s\) .* nothing is deleted/);
  // A generation cut short, or one that cannot be read: no keep set.
  const text = serializeGeneration(gens.get(day)!);
  await assert.rejects(planKeep(at(() => text.slice(0, -20)), NOW), /generation\.json: not JSON/);
  await assert.rejects(planKeep(at(() => { throw new Error('HTTP 502'); }), NOW), /HTTP 502/);
  // The reader over GitHub: a 404 is an absence, any other refusal throws.
  const answering = (status: number): GcSources => githubSources('unused', 'o/r', async () => new Response('{}', { status }));
  assert.deepEqual([await answering(404).commitBefore(`${day}T00:00:00Z`), await answering(404).generationAt(commit)], [null, null]);
  await assert.rejects(answering(403).commitBefore(`${day}T00:00:00Z`), /HTTP 403/);
  await assert.rejects(answering(403).generationAt(commit), /HTTP 403/);
});

/** A store with blobs of chosen ages (days), its GC calls recorded, and the copies beside it; `over` changes an answer. */
async function gcStore(ages: Record<string, number>) {
  const dir = mkdtempSync(join(tmpdir(), 'state-gc-'));
  dirs.push(dir);
  const fs = new FsBackend(dir, () => NOW);
  const calls: GcRequest[] = [];
  const file = (name: string): string => join(dir, ...casKey(blob(name).hex).split('/'));
  for (const [name, days] of Object.entries(ages)) {
    await fs.put(blob(name).hex, blob(name).bytes);
    const t = (NOW - days * DAY_MS) / 1000;
    utimesSync(file(name), t, t);
  }
  const w = {
    dir,
    fs,
    calls,
    archive: new GcArchiveFixture(),
    over: null as ((p: GcPage, r: GcRequest) => GcPage) | null,
    now: (): number => NOW,
    has: (name: string): boolean => existsSync(file(name)),
    left: (): string[] => Object.keys(ages).filter((n) => existsSync(file(n))),
    deleted: (): number => Object.keys(ages).filter((n) => !existsSync(file(n))).length,
    async run(keep: string[], opts: { dryRun?: boolean; holdReason?: string | null; current?: string[] } = {}): Promise<GcResult> {
      const hex = (names: string[]): string[] => names.map((n) => blob(n).hex).sort();
      const be: StateBackend = { label: 'store', put: (h, b) => fs.put(h, b), batchGet: (s) => fs.batchGet(s), budget: () => fs.budget(), gc: async (r) => (calls.push(r), w.over ? w.over(await fs.gc(r), r) : fs.gc(r)) };
      return runGc(be, { keep: hex(keep), current: hex(opts.current ?? keep), holdReason: opts.holdReason ?? null }, w.archive, { dryRun: opts.dryRun ?? false, now: () => w.now() });
    },
  };
  return w;
}
const hexes = (...names: string[]): string[] => names.map((n) => blob(n).hex);

test('GC paging: the current generation goes out 40 blobs a call, a dry run deletes nothing, then only the old blobs with a copy go', async () => {
  const current = Array.from({ length: 46 }, (_, i) => `current ${i}`);
  const w = await gcStore({ ...Object.fromEntries(current.map((c) => [c, 40])), o1: 40, o2: 40, o3: 40, y1: 0, y2: 0 });
  w.archive.copy('2026-12-05', hexes('o1', 'o2', 'o3', 'y1'));
  const dry = await w.run(current, { dryRun: true });
  const counts = (p: GcPass | null) => [p!.deleted, p!.wouldDelete, p!.listed, p!.kept, p!.young, p!.capped, p!.foreign, p!.pages];
  assert.deepEqual([dry.dryRun, dry.hold, dry.skipped, counts(dry.listing), counts(dry.deleting)], [true, null, null, [0, 3, 51, 46, 2, 0, 0, 1], [0, 3, 51, 46, 2, 0, 0, 1]]);
  assert.equal(dry.deleting!.bytesWouldDelete, ['o1', 'o2', 'o3'].reduce((n, x) => n + blob(x).bytes.length, 0));
  const shape = (c: GcRequest): unknown[] => [c.current.length, c.dryRun, c.cursor, c.minAgeDays, c.maxDeletes, c.list];
  const list = [[40, true, null, 14, 1_000, true], [6, true, null, 14, 1_000, true]];
  assert.deepEqual(w.calls.map(shape), [...list, [40, true, null, 15, 600, true], [6, true, null, 15, 600, true]]);
  assert.equal(w.deleted(), 0);
  w.calls.length = 0;
  const real = await w.run(current);
  assert.deepEqual([real.dryRun, real.deleting!.deleted, real.deleting!.bytesDeleted], [false, 3, dry.deleting!.bytesWouldDelete]);
  assert.deepEqual(w.calls.map(shape), [...list, [40, true, null, 15, 600, true], [6, false, null, 15, 600, true]], 'the verification chunk never deletes');
  assert.deepEqual(w.left(), [...current, 'y1', 'y2'], 'a young blob stays, copied or not');
  // An empty current generation (before the first persist), or a keep set over the store's limit: no call at all.
  w.calls.length = 0;
  const empty = await w.run([]);
  assert.deepEqual([empty.skipped, empty.dryRun, empty.listing, w.calls.length], ['the current generation names no blob: nothing to check the keep set against', true, null, 0]);
  const huge = await w.run(Array.from({ length: 10_001 }, (_, i) => String(i)), { current: ['current 0'] });
  assert.match(huge.skipped!, /10001 blobs, over the store's 10000/);
  assert.match(huge.hold!, /GC is skipped$/);
  assert.equal(w.calls.length, 0);
});

test('GC deletes only blobs a verified manifest names: listed at 14 days, deleted at 15; a blob no manifest names survives and is named in the marker', async () => {
  const w = await gcStore({ live: 90, 'kept midnight': 90, copied: 16, 'copied long ago': 100, 'copied, 14.5 days': 14.5, 'copied, 13 days': 13, 'never named': 16, 'never named, 14.5 days': 14.5, 'missing when its day was copied': 30 });
  w.archive.copy('2026-12-04', hexes('live', 'copied', 'copied, 14.5 days', 'copied, 13 days'), hexes('missing when its day was copied'));
  w.archive.copy('2026-09-11', hexes('copied long ago', 'kept midnight'));
  const r = await w.run(['live', 'kept midnight'], { current: ['live'] });
  assert.deepEqual([r.hold, r.candidates, r.verified, r.unverified, r.deleting!.deleted], [null, 6, 3, 3, 2]);
  assert.deepEqual(w.left(), ['live', 'kept midnight', 'copied, 14.5 days', 'copied, 13 days', 'never named', 'never named, 14.5 days', 'missing when its day was copied']);
  const unverified = hexes('never named', 'never named, 14.5 days', 'missing when its day was copied').sort();
  assert.deepEqual(w.calls.at(-1)!.keep, [...hexes('live', 'kept midnight'), ...unverified].sort(), 'what has no verified copy is in the deleting pass\'s keep set');
  const plan = { keep: [], current: [], windowFrom: '2026-11-19', boundaries: [], holdReason: null };
  const m = gcMarker(r, plan, { nowMs: NOW, runId: '5' });
  assert.deepEqual([m.hold, m.dry_run, m.candidates, m.verified, m.unverified, m.unverified_shas, m.deleted, m.versions_through], [null, false, 6, 3, 3, unverified, 2, null]);
  assert.deepEqual(straysOfGcMarker(JSON.parse(JSON.stringify(m)) as object), unverified, 'what the next copy run archives');
  const tsv = candidatesTsv(r.named).trimEnd().split('\n').map((l) => l.split('\t'));
  assert.equal(tsv.length, 7);
  assert.deepEqual(tsv.find((l) => l[0] === blob('copied').hex), [blob('copied').hex, 'verified', 'state-versions-2026-12-a/strays-2026-12-04.p1.tar.zst']);
  assert.deepEqual(tsv.find((l) => l[0] === blob('never named').hex), [blob('never named').hex, 'unverified', '']);
  // The marker names at most GC_MARKER_MAX_UNVERIFIED, and counts them all.
  const many = { ...r, unverified: 2_500, named: Array.from({ length: 2_500 }, (_, i) => ({ blob: sha256Hex(String(i)), copy: null })) };
  const capped = gcMarker(many, plan, { nowMs: NOW, runId: '5' });
  assert.deepEqual([capped.unverified, (capped.unverified_shas as string[]).length], [2_500, GC_MARKER_MAX_UNVERIFIED]);
  // A copy older than the manifests are searched is not seen, so its blob stays.
  const far = await gcStore({ live: 1, old: 200 });
  far.archive.copy(dayKey(NOW - 121 * DAY_MS), hexes('old'));
  assert.deepEqual([(await far.run(['live'])).unverified, far.deleted()], [1, 0]);
  // The ages leave a day between what is listed and what goes, and the run has less than that for both passes.
  assert.ok(GC_MIN_AGE_DAYS - GC_LIST_AGE_DAYS === 1 && GC_LIST_TO_DELETE_MAX_MS < DAY_MS);
});

test('GC: the manifests are read newest first, until every candidate is found', async () => {
  const w = await gcStore({ live: 1, a: 20, b: 30 });
  w.archive.copy('2026-11-20', hexes('b'));
  w.archive.copy('2026-11-30', hexes('a', 'b'));
  w.archive.copy('2026-12-19', hexes('live'));
  assert.equal((await w.run(['live'])).verified, 2);
  assert.deepEqual(w.archive.downloads, ['strays-2026-12-19.manifest.json', 'strays-2026-11-30.manifest.json']);
  // No candidate: nothing is read of the copies, and there is no deleting pass.
  w.calls.length = 0;
  const none = await w.run(['live']);
  assert.deepEqual([none.candidates, none.verified, none.deleting, w.archive.downloads.length, w.calls.length], [0, 0, null, 2, 1]);
});

test('GC holds: no marker, an unreadable one, a failed restore check, a manifest or archive that is not the one on record, a store that names nothing, a capped listing, a keep list over 10,000, a hold of the keep set', async () => {
  type Store = Awaited<ReturnType<typeof gcStore>>;
  const sameSize = (b: Buffer): Buffer => Buffer.from(b.map((x, i) => (i === b.length - 1 ? x ^ 1 : x)));
  const doubts: [string, (w: Store) => void, RegExp][] = [
    ['no marker', (w) => (w.archive.markerRead = { status: 'none' }), /^there is no state-versions marker: nothing is deleted/],
    ['an unreadable marker', (w) => (w.archive.markerRead = { status: 'unreadable', message: 'HTTP 500' }), /^the state-versions marker could not be read \(HTTP 500\): nothing is deleted/],
    ['a failed restore check', (w) => (w.archive.restoreCheck = { day: '2026-12-18', commit: 'a'.repeat(40), ok: false, blobs: 0, missing: 0, error: 'lost' }), /^the state of 2026-12-18 could not be put together from the copies \(lost\)/],
    ['other manifest bytes behind the right digest', (w) => (w.archive.asset('2026-12-01', 'manifest').bytes = sameSize(w.archive.asset('2026-12-01', 'manifest').bytes)), /is not the manifest the index names .*: nothing is deleted$/],
    ['another manifest digest', (w) => (w.archive.asset('2026-12-01', 'manifest').digest = `sha256:${'0'.repeat(64)}`), /strays-2026-12-01\.manifest\.json is uploaded, .*on record as/],
    ['a manifest that is gone', (w) => void w.archive.releases.get('state-versions-2026-12-a')!.assets.delete('strays-2026-12-01.manifest.json'), /the published Release state-versions-2026-12-a has no strays-2026-12-01\.manifest\.json/],
    ['a manifest that cannot be downloaded', (w) => (w.archive.download = () => { throw new Error('HTTP 502'); }), /could not be verified: HTTP 502/],
    ['assets that cannot be listed', (w) => (w.archive.publishedAssets = async () => { throw new Error('HTTP 503'); }), /could not be verified: HTTP 503/],
    ['another archive digest', (w) => (w.archive.asset('2026-12-01', 'archive').digest = `sha256:${'0'.repeat(64)}`), /strays-2026-12-01\.p1\.tar\.zst is uploaded/],
    ['an archive without a digest', (w) => (w.archive.asset('2026-12-01', 'archive').digest = null), /p1\.tar\.zst is uploaded, \d+ bytes, null/],
    ['an archive of another size', (w) => (w.archive.asset('2026-12-01', 'archive').size = 1), /p1\.tar\.zst is uploaded, 1 bytes/],
    ['an unfinished archive', (w) => (w.archive.asset('2026-12-01', 'archive').state = 'starter'), /p1\.tar\.zst is starter/],
    ['an archive that is gone', (w) => void w.archive.releases.get('state-versions-2026-12-a')!.assets.delete('strays-2026-12-01.p1.tar.zst'), /has no strays-2026-12-01\.p1\.tar\.zst/],
    ['a store that names nothing', (w) => (w.over = (p) => ({ ...p, shas: null })), /^the store does not name what it would delete \(2 blob\(s\); .*until the Worker is deployed$/],
    ['a capped listing', (w) => (w.over = (p) => ({ ...p, capped: 1 })), /^the listing left out 1 blob\(s\) over its cap/],
  ];
  for (const [what, change, why] of doubts) {
    const w = await gcStore({ live: 1, a: 20, b: 20 });
    w.archive.copy('2026-12-01', hexes('a', 'b'));
    change(w);
    const r = await w.run(['live']);
    assert.match(r.hold ?? 'none', why, what);
    assert.deepEqual([r.dryRun, r.deleting, w.deleted(), w.calls.every((c) => c.dryRun)], [true, null, 0, true], what);
    assert.deepEqual([r.candidates, r.verified, r.unverified], [2, null, null], what);
    // Nothing is known of their copies, so the marker names no stray.
    assert.deepEqual(gcMarker(r, { keep: [], current: [], windowFrom: '', boundaries: [], holdReason: null }, { nowMs: NOW, runId: '1' }).unverified_shas, [], what);
  }
  // The keep set's own hold: the copies are looked up all the same, and nothing goes.
  const held = await gcStore({ live: 1, a: 20, b: 20 });
  held.archive.copy('2026-12-01', hexes('a'));
  const h = await held.run(['live'], { holdReason: 'the backup is behind' });
  assert.deepEqual([h.hold, h.dryRun, h.verified, h.unverified, h.deleting, held.deleted()], ['the backup is behind', true, 1, 1, null, 0]);
  // The kept blobs and those without a copy are more than a call takes; they are named, so that they get a copy.
  const full = await gcStore({ live: 1, a: 20, b: 20 });
  full.archive.copy('2026-12-01', hexes('a'));
  const keep = ['live', ...Array.from({ length: 9_999 }, (_, i) => `elsewhere ${i}`)];
  const f = await full.run(keep, { current: ['live'] });
  assert.match(f.hold!, /^1 blob\(s\) without a verified copy and the keep set's 10000 are over the store's 10000 a call/);
  assert.deepEqual([f.dryRun, f.deleting, f.unverified, full.deleted()], [true, null, 1, 0]);
  // Without a doubt the same store loses both.
  const fine = await gcStore({ live: 1, a: 20, b: 20 });
  fine.archive.copy('2026-12-01', hexes('a', 'b'));
  assert.deepEqual([(await fine.run(['live'])).hold, fine.deleted()], [null, 2]);
});

test('GC: what only a draft Release holds is kept until the Release is published', async () => {
  const w = await gcStore({ live: 1, a: 20, b: 20 });
  w.archive.copy('2026-12-01', hexes('a'));
  w.archive.copy('2026-12-19', hexes('b'));
  w.archive.releases.get('state-versions-2026-12-b')!.draft = true;
  const r = await w.run(['live']);
  assert.deepEqual([r.hold, r.verified, r.unverified, w.left()], [null, 1, 1, ['live', 'b']]);
  assert.ok(!w.archive.downloads.includes('strays-2026-12-19.manifest.json'));
  w.archive.releases.get('state-versions-2026-12-b')!.draft = false;
  await w.run(['live']);
  assert.deepEqual(w.left(), ['live']);
});

test('GC: a deleted blob outside the verified set fails the run; the names missing in the deleting pass, or 6 h since the listing, end it', async () => {
  const stores = async (): Promise<Awaited<ReturnType<typeof gcStore>>> => {
    const w = await gcStore({ live: 1, a: 20, b: 20 });
    w.archive.copy('2026-12-01', hexes('a'));
    return w;
  };
  // A store that does not go by the keep set.
  const w = await stores();
  const other = blob('b').hex;
  w.over = (p, r) => (r.minAgeDays === GC_MIN_AGE_DAYS ? { ...p, shas: [...p.shas!, other] } : p);
  await assert.rejects(w.run(['live']), new RegExp(`the store DELETED 1 blob\\(s\\) without a verified copy: ${other}`));
  const dry = await stores();
  dry.over = w.over;
  await assert.rejects(dry.run(['live'], { dryRun: true }), /the store selected 1 blob\(s\) without a verified copy/);
  const mute = await stores();
  mute.over = (p, r) => (r.dryRun ? p : { ...p, shas: null });
  await assert.rejects(mute.run(['live']), /no longer names what it deleted \(1 blob/);
  // The copies took too long to look up: no page is deleted.
  const late = await stores();
  let t = NOW;
  late.now = () => t;
  const assets = late.archive.publishedAssets.bind(late.archive);
  late.archive.publishedAssets = async (tag) => ((t += GC_LIST_TO_DELETE_MAX_MS + 1), assets(tag));
  const r = await late.run(['live']);
  assert.match(r.hold!, /^more than 6 h since the listing: nothing more is deleted this run$/);
  assert.deepEqual([r.deleting!.pages, late.deleted()], [0, 0]);
});

test('GC\'s view of the Releases over GitHub: only a published Release has assets, all pages of them; a failed read throws', async () => {
  const asked: string[] = [];
  const view = (answers: Record<string, { status?: number; body: unknown }>) =>
    githubGcArchive('unused', 'o/r', async (url) => {
      const path = String(url).replace('https://api.github.com/repos/o/r/releases/', '');
      asked.push(path);
      const a = answers[path] ?? { status: 404, body: {} };
      return new Response(JSON.stringify(a.body), { status: a.status ?? 200 });
    });
  const asset = (i: number) => ({ name: `a${i}`, size: 5, state: 'uploaded', digest: `sha256:${'a'.repeat(64)}`, url: 'x' });
  const pages = {
    'tags/t': { body: { id: 7, draft: false } },
    '7/assets?per_page=100&page=1': { body: Array.from({ length: 100 }, (_, i) => asset(i)) },
    '7/assets?per_page=100&page=2': { body: [{ ...asset(100), digest: null }] },
  };
  const all = (await view(pages).publishedAssets('t'))!;
  assert.deepEqual([all.length, all[0], all[100]!.digest], [101, { name: 'a0', size: 5, state: 'uploaded', digest: `sha256:${'a'.repeat(64)}` }, null]);
  assert.equal(await view({}).publishedAssets('t'), null, 'GitHub shows a reader no draft');
  for (const draft of [true, undefined]) assert.equal(await view({ 'tags/t': { body: { id: 7, draft } } }).publishedAssets('t'), null);
  await assert.rejects(view({ 'tags/t': { status: 403, body: {} } }).publishedAssets('t'), /HTTP 403/);
  await assert.rejects(view({ 'tags/t': pages['tags/t'] }).publishedAssets('t'), /could not be listed/);
});

test('the scheduled GC run deletes the old copied blobs nothing names; a hold, a store without names or an unreadable generation deletes nothing; a second run the same day finds nothing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'state-gc-run-'));
  dirs.push(root);
  const now = Date.now();
  const ago = (days: number): string => dayKey(now - days * DAY_MS);
  const named = (i: number) => blob(`named ${i} midnights back`);
  const gens = new Map<string, Generation>();
  for (let i = 0; i <= 60; i++) gens.set(ago(i), genWith({ '2026-11-01': named(i) }));
  const live = blob('live');
  const copied = [blob('between midnights 1'), blob('between midnights 2')];
  const stray = blob('stray');
  const young = blob('young');
  const head = genWith({ '2026-11-01': live });
  const dir = join(root, 'store');
  const fs = new FsBackend(dir);
  const file = (x: { hex: string }): string => join(dir, ...casKey(x.hex).split('/'));
  const midnights = Array.from({ length: 61 }, (_, i) => named(i));
  const fill = async (): Promise<void> => {
    for (const x of [live, young, stray, ...copied, ...midnights]) {
      await fs.put(x.hex, x.bytes);
      if (x !== young) utimesSync(file(x), now / 1000 - 45 * 86_400, now / 1000 - 45 * 86_400);
    }
  };
  const archive = new GcArchiveFixture();
  archive.copy(ago(40), [live, young, ...copied, ...midnights].map((x) => x.hex));
  const held = (): number => midnights.filter((x) => existsSync(file(x))).length;
  const run = async (src: GcSources, mode = 'scheduled', copies: GcArchive = archive): Promise<Record<string, unknown>> => {
    const log = console.log;
    console.log = () => {};
    try {
      assert.equal(await gcMain({ GH_TOKEN: 'unused', FEED_STATE_BACKEND: `fs:${dir}`, STATE_GC_DRY_RUN: mode, STATE_GC_MARKER_DIR: root }, { sources: src, archive: copies }), 0);
    } finally {
      console.log = log;
    }
    return JSON.parse(readFileSync(join(root, 'state-gc.json'), 'utf8')) as Record<string, unknown>;
  };
  const counts = (m: Record<string, unknown>): unknown[] => [m.dry_run, m.deleted, m.candidates, m.verified, m.unverified];
  await fill();
  const fresh = history(gens, head, { newest: ago(0), first_missing: null }).src;
  const beyond = 61 - (GC_DAILY_DAYS + 1);
  // Nothing goes: a dispatch's default, no backup, a backup that cannot be read or is too far behind, a midnight without a generation, no copies.
  assert.deepEqual(counts(await run(fresh, '1')), [true, 0, beyond + 3, beyond + 2, 1]);
  const gap = new Map([...gens].filter(([d]) => d !== ago(3)));
  const bare = new GcArchiveFixture();
  bare.markerRead = { status: 'none' };
  for (const [src, hold, copies] of [
    [history(gens, head, null).src, /no state-backup marker/],
    [{ ...fresh, backupMarker: async () => ({ status: 'unreadable', message: 'HTTP 500' }) }, /state-backup marker could not be read/],
    [history(gens, head, { newest: ago(GC_MAX_WINDOW_DAYS + 5), first_missing: null }).src, /is behind since/],
    [history(gap, head, { newest: ago(0), first_missing: null }).src, /have no knowledge/],
    [fresh, /no state-versions marker/, bare],
  ] as [GcSources, RegExp, GcArchive?][]) {
    const m = await run(src, 'scheduled', copies);
    assert.deepEqual([m.dry_run, m.deleted], [true, 0], String(hold));
    assert.match(String(m.hold), hold);
  }
  // A Worker that does not know `list` yet.
  const gc = FsBackend.prototype.gc;
  FsBackend.prototype.gc = async function (r) {
    return { ...(await gc.call(this, r)), shas: null };
  };
  try {
    const m = await run(fresh);
    assert.match(String(m.hold), /does not name what it would delete/);
    assert.deepEqual(counts(m), [true, 0, beyond + 3, null, null]);
    assert.match(readFileSync(join(root, 'state-gc-candidates.tsv'), 'utf8'), /^blob\tverdict\tasset\n$/);
  } finally {
    FsBackend.prototype.gc = gc;
  }
  const unparsed: GcSources = { ...fresh, generationAt: async (ref) => (ref === 'data' ? serializeGeneration(head) : '{') };
  await assert.rejects(run(unparsed), /not JSON/);
  // A current blob the store lacks: the store refuses before anything is deleted.
  rmSync(file(live));
  await assert.rejects(run(fresh), /is missing/);
  await fill();
  assert.equal(held(), 61);
  // A backup that stopped 41 days ago: the midnights it has not copied stay with the usual 32, copied as versions or not.
  assert.deepEqual(counts(await run(history(gens, head, { newest: ago(41), first_missing: null }).src)), [false, 20 + 2, 20 + 3, 20 + 2, 1]);
  assert.equal(held(), 41);
  assert.ok(existsSync(file(named(40))) && !existsSync(file(named(41))));
  // The backup caught up: the 32 midnights, the current generation, the young blob and the stray stay.
  const last = await run(fresh);
  assert.deepEqual([...counts(last), last.hold], [false, 9, 10, 9, 1, null]);
  assert.equal(held(), GC_DAILY_DAYS + 1);
  assert.ok([live, young, stray].every((x) => existsSync(file(x))) && !copied.some((x) => existsSync(file(x))));
  assert.deepEqual(last.unverified_shas, [stray.hex]);
  assert.match(readFileSync(join(root, 'state-gc-candidates.tsv'), 'utf8'), new RegExp(`\\n${stray.hex}\tunverified\t\\n`));
  // The day's second run (the heartbeat's and the cron's).
  assert.deepEqual(counts(await run(fresh)), [false, 0, 1, 0, 1]);
});

test('backup archive: a deterministic ustar of sorted members that reads back; verify checks every blob of the generation', () => {
  const a = blob('day a');
  const g = genWith({ '2026-12-18': a }, 7);
  const commit = 'c'.repeat(40);
  const members = backupMembers(commit, serializeGeneration(g), new Map([['knowledge/index/head.json', Buffer.from('{"seq":7}\n')]]), new Map([[a.hex, a.bytes]]));
  const tar1 = writeTar(members);
  const tar2 = writeTar(new Map([...members.entries()].reverse()));
  assert.ok(tar1.equals(tar2), 'member order does not matter');
  assert.equal(tar1.length % 512, 0);
  const back = readTar(tar1);
  assert.deepEqual([...back.keys()], ['cas/sha256/' + a.hex.slice(0, 2) + '/' + a.hex, 'data_commit.txt', 'generation.json', 'head.json']);
  assert.equal(back.get('data_commit.txt')!.toString(), `${commit}\nknowledge/index/head.json\n`);
  assert.deepEqual(verifyBackup(back).commit, commit);
  const zst = compressBackup(tar1);
  assert.ok(compressBackup(tar1).equals(zst));
  assert.ok(decompressBackup(zst).equals(tar1));
  // GNU tar reads it (the runners' tar; a restore by hand).
  const dir = mkdtempSync(join(tmpdir(), 'state-tar-'));
  try {
    writeFileSync(join(dir, 'x.tar'), tar1);
    assert.match(execFileSync('tar', ['-tf', join(dir, 'x.tar')], { encoding: 'utf8' }), /generation\.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const broken = new Map(back);
  broken.delete(casKey(a.hex));
  assert.throws(() => verifyBackup(broken), /is not in the archive/);
  const bad = Buffer.from(tar1);
  bad[10] ^= 1;
  assert.throws(() => readTar(bad), /bad header checksum/);
});

test('backup asset names: the first complete one counts; an incomplete upload is never replaced, the next is .g2', () => {
  const ok: ReleaseAsset = { name: 'state-2026-12-18.tar.zst', size: 10, state: 'uploaded', digest: `sha256:${'a'.repeat(64)}` };
  assert.deepEqual(dayAssets([], '2026-12-18'), { complete: null, nextName: 'state-2026-12-18.tar.zst' });
  assert.equal(dayAssets([ok], '2026-12-18').complete, ok);
  const starter = { ...ok, state: 'starter', size: 0, digest: null };
  assert.deepEqual(dayAssets([starter], '2026-12-18'), { complete: null, nextName: 'state-2026-12-18.g2.tar.zst' });
  assert.deepEqual(dayAssets([starter, { ...starter, name: 'state-2026-12-18.g2.tar.zst' }], '2026-12-18').nextName, 'state-2026-12-18.g3.tar.zst');
  assert.equal(dayAssets([ok], '2026-12-19').complete, null);
});

/** Releases in memory, as GitHub keeps them (an upload gets its digest; drafts until published). */
function releases(src: GcSources, opts: { corrupt?: boolean } = {}) {
  const rel = new Map<string, { draft: boolean; assets: Map<string, Buffer> }>();
  const io: BackupIo = {
    commitBefore: (iso) => src.commitBefore(iso),
    async fileAt(ref, path) {
      if (path === 'knowledge/index/generation.json') {
        const t = await src.generationAt(ref);
        return t == null ? null : Buffer.from(t);
      }
      return path.endsWith('head.json') ? Buffer.from('{"seq":1}\n') : null;
    },
    assets(tag) {
      const r = rel.get(tag);
      return r
        ? [...r.assets].map(([name, b]) => ({ name, size: b.length, state: 'uploaded', digest: `sha256:${createHash('sha256').update(opts.corrupt ? Buffer.concat([b, Buffer.from('x')]) : b).digest('hex')}` }))
        : null;
    },
    createDraft(tag) {
      assert.ok(!rel.has(tag));
      rel.set(tag, { draft: true, assets: new Map() });
    },
    upload(tag, file) {
      const r = rel.get(tag)!;
      assert.ok(!r.assets.has(basename(file)), 'never --clobber');
      r.assets.set(basename(file), readFileSync(file));
    },
    isDraft: (tag) => rel.get(tag)?.draft ?? null,
    publish(tag) {
      rel.get(tag)!.draft = false;
    },
  };
  return { io, rel };
}

test('backup run: every day of the catch-up window with a generation, into its month\'s draft Release, verified; a closed complete month is published', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'state-backup-'));
  const work = mkdtempSync(join(tmpdir(), 'state-backup-work-'));
  try {
    const be = new FsBackend(dir, () => NOW);
    const gens = new Map<string, Generation>();
    // Phase 3a started on 2026-11-28: its first midnight with a generation is 11-29.
    for (let d = '2026-11-29'; d <= '2026-12-20'; d = dayKey(Date.parse(`${d}T00:00:00Z`) + DAY_MS)) {
      const x = blob(`state of ${d}`);
      await be.put(x.hex, x.bytes);
      gens.set(d, genWith({ [d]: x }));
    }
    const { src } = history(gens, gens.get('2026-12-20')!, null);
    const { io, rel } = releases(src);
    const r = await runBackup(io, be, { nowMs: NOW, workDir: work, previous: NONE });
    assert.equal(r.failed.length, 0, JSON.stringify(r.failed));
    assert.equal(r.uploaded.length, 22);
    assert.equal(r.noGeneration.length, GC_MAX_WINDOW_DAYS + 1 - 22, 'without a previous marker, every day GC may keep is looked at');
    assert.equal(r.newest, '2026-12-20');
    assert.deepEqual(r.published, ['state-2026-11'], 'November is over and complete');
    assert.equal(rel.get('state-2026-12')!.draft, true, 'December is still running');
    const asset = rel.get('state-2026-12')!.assets.get('state-2026-12-05.tar.zst')!;
    const back = verifyBackup(readTar(decompressBackup(asset)));
    assert.deepEqual(Object.keys(back.generation.days), ['2026-12-05']);
    // The next run uploads nothing again.
    const again = await runBackup(io, be, { nowMs: NOW, workDir: work, previous: found('2026-12-20') });
    assert.deepEqual([again.uploaded, again.newest, again.from], [[], '2026-12-20', dayKey(NOW - BACKUP_CATCHUP_DAYS * DAY_MS)]);
    // A blob gone from the store: that day fails, the others are unaffected.
    const fresh = releases(src);
    rmSync(join(dir, ...casKey(gens.get('2026-12-10')!.days['2026-12-10']!.blob).split('/')));
    const partial = await runBackup(fresh.io, be, { nowMs: NOW, workDir: mkdtempSync(join(tmpdir(), 'state-backup-w2-')), previous: NONE });
    assert.deepEqual(partial.failed.map((f) => f.day), ['2026-12-10']);
    assert.equal(partial.firstMissing, '2026-12-10');
    assert.equal(partial.uploaded.length, 21);
    // An upload whose digest does not read back as the local sha256 does not count.
    const corrupt = releases(src, { corrupt: true });
    const c = await runBackup(corrupt.io, be, { nowMs: NOW, workDir: mkdtempSync(join(tmpdir(), 'state-backup-w3-')), previous: NONE });
    assert.equal(c.uploaded.length, 0);
    assert.match(c.failed[0]!.error, /reads back as/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});

test('rehearsal: the whole client path (persist, shadow and authoritative hydrate, GC dry run and delete, budget) on the directory backend', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'state-rehearsal-'));
  try {
    const fs = new FsBackend(dir);
    const steps = await rehearse(fs, { nodesPerDay: 20 });
    assert.equal(steps.length, 9);
    assert.match(steps[0]!, /^persist: 3 day blob\(s\) uploaded/);
    assert.match(steps[3]!, /byte for byte/);
    assert.match(steps[4]!, /^restore: a backup archive of the generation verified and its 3 blob\(s\) PUT again/);
    assert.match(steps[5]!, /^versions: 3 version\(s\) packed from the store, verified, and PUT again/);
    assert.match(steps[6]!, /^GC dry run .*: 0 candidate\(s\), 0 with a copy, 0 without/);
    assert.match(steps[7]!, /^GC delete NOT REHEARSED: the store holds 0 blob\(s\) older than 15 days/, 'a fresh store has no old blob');
    // Blobs an earlier rehearsal left: of the three over 15 days old, only the one it makes a copy of goes.
    const left = ['left 1', 'left 2', 'left 3', 'left, 14.5 days'].map(blob);
    for (const [i, x] of left.entries()) {
      await fs.put(x.hex, x.bytes);
      const t = Date.now() / 1000 - (i < 3 ? 20 : 14.5) * 86_400;
      utimesSync(join(dir, ...casKey(x.hex).split('/')), t, t);
    }
    const again = await rehearse(fs, { nodesPerDay: 20 });
    assert.equal(again.length, 9);
    assert.match(again[6]!, /: 4 candidate\(s\), 1 with a copy, 3 without/);
    assert.match(again[7]!, /^GC delete: of 4 old blob\(s\) the one with a verified copy is gone/);
    assert.deepEqual(left.map((x) => existsSync(join(dir, ...casKey(x.hex).split('/')))).filter(Boolean).length, 3);
    // A staging Worker from before `list`.
    const before: StateBackend = { label: 'old', put: (h, b) => fs.put(h, b), batchGet: (s) => fs.batchGet(s), budget: () => fs.budget(), gc: async (r) => ({ ...(await fs.gc(r)), shas: null }) };
    await assert.rejects(rehearse(before, { nodesPerDay: 20 }), /deploy the state Worker with the `list` option first/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('restore: scripts/state-restore.ts verifies a backup asset, unpacks it and PUTs its blobs into a store', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'state-restore-'));
  try {
    const a = blob('restored day');
    const g = genWith({ '2026-12-18': a }, 3);
    const zst = compressBackup(writeTar(backupMembers('d'.repeat(40), serializeGeneration(g), new Map(), new Map([[a.hex, a.bytes]]))));
    const asset = join(dir, 'state-2026-12-19.tar.zst');
    writeFileSync(asset, zst);
    const data = join(dir, 'data');
    mkdirSync(join(data, 'knowledge', 'index'), { recursive: true });
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/state-restore.ts', asset, '--out', join(dir, 'out'), '--put', '--data-dir', data], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { ...process.env, FEED_STATE_BACKEND: `fs:${join(dir, 'store')}` },
      encoding: 'utf8',
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /verified: data commit d{40}, generation at seq 3, 1 day\(s\)/);
    assert.ok(readFileSync(join(dir, 'store', ...casKey(a.hex).split('/'))).equals(a.bytes));
    assert.ok(existsSync(join(dir, 'out', 'generation.json')));
    assert.equal(readFileSync(join(data, 'knowledge', 'index', 'generation.json'), 'utf8'), serializeGeneration(g));
    copyFileSync(asset, join(dir, 'broken.tar.zst'));
    writeFileSync(join(dir, 'broken.tar.zst'), compressBackup(writeTar(new Map([['generation.json', Buffer.from(serializeGeneration(g))], ['data_commit.txt', Buffer.from('d'.repeat(40) + '\n')]]))));
    const bad = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/state-restore.ts', join(dir, 'broken.tar.zst')], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /is not in the archive/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the store off (the repository variable FEED_STATE_BACKEND unset): GC and the backup complete, read nothing and write an off marker', async () => {
  const out = mkdtempSync(join(tmpdir(), 'state-off-'));
  const log = console.log;
  console.log = () => {};
  try {
    // No GitHub call can happen: no fetch is reachable with this token, and gh is never run.
    assert.equal(await gcMain({ GH_TOKEN: 'unused', STATE_GC_MARKER_DIR: out, GITHUB_RUN_ID: '7' }), 0);
    const gc = JSON.parse(readFileSync(join(out, 'state-gc.json'), 'utf8')) as Record<string, unknown>;
    assert.deepEqual([gc.ok, gc.off, gc.run_id], [true, true, '7']);
    assert.equal(await backupMain({ FEED_STATE_BACKEND: '', STATE_BACKUP_MARKER_DIR: out }), 0);
    const b = JSON.parse(readFileSync(join(out, 'state-backup.json'), 'utf8')) as Record<string, unknown>;
    assert.deepEqual([b.ok, b.off, b.newest, b.first_missing], [true, true, null, null]);
  } finally {
    console.log = log;
    rmSync(out, { recursive: true, force: true });
  }
});

test('workflows: storage phase 3b has no kill switch: every production job sets FEED_STATE_BACKEND=worker itself and none reads the repository variable', () => {
  const wf = (f: string): string => readFileSync(fileURLToPath(new URL(`../.github/workflows/${f}`, import.meta.url)), 'utf8');
  const action = readFileSync(fileURLToPath(new URL('../.github/actions/derive-publish/action.yml', import.meta.url)), 'utf8');
  for (const f of readdirSync(fileURLToPath(new URL('../.github/workflows/', import.meta.url))).filter((x) => x.endsWith('.yml'))) {
    assert.doesNotMatch(wf(f), /vars\.FEED_STATE_BACKEND/, `${f}: the store holds the only copy of the event map, so no variable may switch it off`);
  }
  assert.doesNotMatch(action, /vars\.FEED_STATE_BACKEND/);
  const count = (text: string): number => (text.match(/\n {10}FEED_STATE_BACKEND: worker\n/g) ?? []).length;
  for (const [f, n] of [['aggregate.yml', 2], ['derive.yml', 1], ['first-solutions.yml', 1], ['state-gc.yml', 1], ['state-backup.yml', 2], ['health.yml', 1]] as const) {
    assert.equal(count(wf(f)), n, f);
  }
  assert.equal((action.match(/\n {8}FEED_STATE_BACKEND: worker\n/g) ?? []).length, 1, 'derive-publish: the re-hydrate');
  // A run that still meets `off` (a local run) reads it as no store; the feed's state steps then fail closed
  // (tests/event-map-store.test.ts).
  assert.equal(stateBackendSetting({ FEED_STATE_BACKEND: 'off' }), '');
  assert.equal(stateBackendSetting({ FEED_STATE_BACKEND: ' worker ' }), 'worker');
  assert.equal(backendFromEnv({ FEED_STATE_BACKEND: 'off' }), null);
  assert.equal(stateBackendOn({ FEED_STATE_BACKEND: 'off' }), false);
  assert.equal(stateBackendOn({ FEED_STATE_BACKEND: '' }), false);
  assert.equal(stateBackendOn({ FEED_STATE_BACKEND: 'worker' }), true);
});

test('backup: a stall longer than the 25-day catch-up is copied back to the previous marker\'s first uncopied day; a month that cannot be published keeps the run\'s marker', async () => {
  // Where a run starts.
  const today = dayKey(NOW);
  assert.equal(backupFrom(today, NONE), dayKey(NOW - GC_MAX_WINDOW_DAYS * DAY_MS), 'no marker says which days are copied');
  assert.equal(backupFrom(today, { status: 'unreadable', message: 'HTTP 500' }), dayKey(NOW - GC_MAX_WINDOW_DAYS * DAY_MS));
  assert.equal(backupFrom(today, found(dayKey(NOW - 3 * DAY_MS))), dayKey(NOW - BACKUP_CATCHUP_DAYS * DAY_MS));
  assert.equal(backupFrom(today, found(dayKey(NOW - 41 * DAY_MS))), dayKey(NOW - 40 * DAY_MS));
  assert.equal(backupFrom(today, found(dayKey(NOW - 41 * DAY_MS), dayKey(NOW - 50 * DAY_MS))), dayKey(NOW - 50 * DAY_MS));
  assert.equal(backupFrom(today, found(dayKey(NOW - 400 * DAY_MS))), dayKey(NOW - GC_MAX_WINDOW_DAYS * DAY_MS), 'never past GC\'s window');
  assert.equal(backupFrom(today, found(null)), dayKey(NOW - GC_MAX_WINDOW_DAYS * DAY_MS), 'no day known: as far as GC holds');
  const dir = mkdtempSync(join(tmpdir(), 'state-backup-stall-'));
  const work = mkdtempSync(join(tmpdir(), 'state-backup-stall-w-'));
  try {
    const be = new FsBackend(dir, () => NOW);
    const gens = new Map<string, Generation>();
    for (let i = 0; i <= 60; i++) {
      const d = dayKey(NOW - i * DAY_MS);
      const x = blob(`state of ${d}`);
      await be.put(x.hex, x.bytes);
      gens.set(d, genWith({ [d]: x }));
    }
    const { src } = history(gens, gens.get(today)!, null);
    const { io, rel } = releases(src);
    // The backup stalled 40 days: its last good marker's newest is 41 days ago. GC kept every day since (planKeep).
    const r = await runBackup(io, be, { nowMs: NOW, workDir: work, previous: found(dayKey(NOW - 41 * DAY_MS)) });
    assert.equal(r.failed.length, 0, JSON.stringify(r.failed));
    assert.equal(r.from, dayKey(NOW - 40 * DAY_MS));
    assert.equal(r.uploaded.length, 41, 'days 40..0 back, not only the last 25');
    assert.ok(rel.get(`state-${dayKey(NOW - 40 * DAY_MS).slice(0, 7)}`)!.assets.has(`state-${dayKey(NOW - 40 * DAY_MS)}.tar.zst`));
    // A finished month that cannot be published (a tag ruleset, say): reported, every day still counted, no throw.
    // (Phase 3a from 11-29: November is over and complete with its two days.)
    const late = new Map([...gens].filter(([d]) => d >= '2026-11-29'));
    const fresh = releases(history(late, late.get(today)!, null).src);
    const refusing = (): void => {
      throw new Error('HTTP 422: tag creation is restricted');
    };
    const p = await runBackup({ ...fresh.io, publish: refusing }, be, { nowMs: NOW, workDir: mkdtempSync(join(tmpdir(), 'state-backup-stall-w2-')), previous: found(dayKey(NOW - DAY_MS)) });
    assert.equal(p.failed.length, 0);
    assert.equal(p.newest, today);
    assert.deepEqual(p.published, []);
    assert.deepEqual(p.publishFailed.map((f) => f.tag), ['state-2026-11']);
    assert.match(p.publishFailed[0]!.error, /tag creation is restricted/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});

/** The marker reader over GitHub in memory: `texts` is the marker file of each run. */
const markerGh = (gh: FakeGitHub, texts: Record<number, string>): MarkerGh & { downloads: number[] } => {
  const downloads: number[] = [];
  return {
    json: gh.get,
    downloads,
    download: (id) => {
      downloads.push(id);
      if (texts[id] === undefined) throw new Error('HTTP 502');
      return texts[id];
    },
  };
};
const HOUR_MS = 3_600_000;
const markerText = (newest: string | null, first_missing: string | null = null): string => JSON.stringify({ ok: true, newest, first_missing });

test('GC\'s backup marker comes only from a scheduled or dispatched state-backup.yml run on this repository\'s main', async () => {
  const gh = new FakeGitHub();
  gh.artifact('state-backup', gh.run(400, 'state-backup.yml', NOW - 6 * HOUR_MS, { event: 'schedule' }));
  gh.artifact('state-backup', gh.run(300, 'state-backup.yml', NOW - 4 * HOUR_MS, { event: 'pull_request' }));
  gh.artifact('state-backup', gh.run(200, 'state-backup.yml', NOW - 3 * HOUR_MS, { head_branch: 'feature' }));
  gh.artifact('state-backup', gh.run(150, 'validate.yml', NOW - 2 * HOUR_MS));
  gh.artifact('state-backup', gh.run(500, 'state-backup.yml', NOW - HOUR_MS), { expired: true });
  gh.crowd('state-backup', 'state-backup.yml', 1, NOW - HOUR_MS);
  const io = markerGh(gh, { 400: markerText('2026-11-01') });
  assert.deepEqual(await readBackupMarkerWithGh('o/r', io, NOW), found('2026-11-01'));
  assert.deepEqual(io.downloads, [400], 'only the trusted run\'s marker is downloaded');
  // Nothing but others' artifacts: there is none, and that is settled.
  gh.artifacts.shift();
  assert.deepEqual(await readBackupMarkerWithGh('o/r', io, NOW), NONE);
  // 300 newer artifacts of other runs do not hide it.
  const crowded = new FakeGitHub();
  crowded.artifact('state-backup', crowded.run(400, 'state-backup.yml', NOW - 30 * HOUR_MS));
  crowded.crowd('state-backup', 'state-backup.yml', 300, NOW - 20 * HOUR_MS);
  assert.deepEqual(await readBackupMarkerWithGh('o/r', markerGh(crowded, { 400: markerText('2026-11-01', '2026-10-20') }), NOW), found('2026-11-01', '2026-10-20'));
});

test('a backup marker that cannot be read is unreadable, never none and never a marker without a missing day', async () => {
  const gh = new FakeGitHub();
  gh.artifact('state-backup', gh.run(400, 'state-backup.yml', NOW - 6 * HOUR_MS));
  const read = (text?: string): Promise<BackupMarkerRead> => readBackupMarkerWithGh('o/r', markerGh(gh, text === undefined ? {} : { 400: text }), NOW);
  const reason = async (p: Promise<BackupMarkerRead>): Promise<string> => {
    const r = await p;
    return r.status === 'unreadable' ? r.message : r.status;
  };
  assert.equal(await reason(read()), 'the marker of run 400: HTTP 502');
  assert.match(await reason(read('{')), /^the marker of run 400: /);
  assert.equal(await reason(read('null')), 'the marker of run 400: it is not a JSON object');
  assert.equal(await reason(read(markerText('2026-12-19', 'soon'))), 'the marker of run 400: its first_missing is not a day');
  assert.equal(await reason(read(markerText('2026-13-40'))), 'the marker of run 400: its newest is not a day');
  assert.deepEqual(await read(markerText(null)), found(null), 'a marker may name no day (the store off)');
  gh.fail = /\/actions\/runs\/400$/;
  assert.match(await reason(read(markerText('2026-12-19'))), /^the run of state-backup artifact 1: HTTP 500/);
  gh.fail = /\/actions\/artifacts\?/;
  assert.match(await reason(read(markerText('2026-12-19'))), /^listing state-backup: HTTP 500/);
});

test('backup: with the previous marker unreadable, a day missing for 40 days is still copied before a marker says that nothing is missing, and GC deletes nothing meanwhile', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'state-backup-unread-'));
  const work = mkdtempSync(join(tmpdir(), 'state-backup-unread-w-'));
  try {
    const be = new FsBackend(dir, () => NOW);
    const gens = new Map<string, Generation>();
    for (let i = 0; i <= 60; i++) {
      const d = dayKey(NOW - i * DAY_MS);
      const x = blob(`state of ${d}`);
      await be.put(x.hex, x.bytes);
      gens.set(d, genWith({ [d]: x }));
    }
    const { src } = history(gens, gens.get(dayKey(NOW))!, null);
    const { io, rel } = releases(src);
    // Every day is in its Release but the one 40 days back, which the previous marker names.
    const missing = dayKey(NOW - 40 * DAY_MS);
    await runBackup(io, be, { nowMs: NOW, workDir: work, previous: NONE });
    rel.get(`state-${missing.slice(0, 7)}`)!.assets.delete(`state-${missing}.tar.zst`);
    const gh = new FakeGitHub();
    gh.artifact('state-backup', gh.run(400, 'state-backup.yml', NOW - DAY_MS));
    gh.fail = /\/actions\/artifacts\?/;
    const previous = await readBackupMarkerWithGh('o/r', markerGh(gh, { 400: markerText(dayKey(NOW - DAY_MS), missing) }), NOW);
    assert.equal(previous.status, 'unreadable');
    const plan = await planKeep({ ...src, backupMarker: async () => previous }, NOW);
    assert.match(plan.holdReason!, /could not be read/);
    const r = await runBackup(io, be, { nowMs: NOW, workDir: work, previous });
    assert.deepEqual([r.from, r.uploaded, r.failed, r.firstMissing], [dayKey(NOW - GC_MAX_WINDOW_DAYS * DAY_MS), [missing], [], null]);
    // And when that day cannot be copied, the run names it as missing (and writes no marker: a failed day).
    rel.get(`state-${missing.slice(0, 7)}`)!.assets.delete(`state-${missing}.tar.zst`);
    rmSync(join(dir, ...casKey(gens.get(missing)!.days[missing]!.blob).split('/')));
    const stuck = await runBackup(io, be, { nowMs: NOW, workDir: work, previous });
    assert.deepEqual([stuck.failed.map((f) => f.day), stuck.firstMissing], [[missing], missing]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});

test('workflows: state-backup.yml keeps its marker as long as the search for it looks back', () => {
  const yml = readFileSync(fileURLToPath(new URL('../.github/workflows/state-backup.yml', import.meta.url)), 'utf8');
  assert.match(yml, new RegExp(`name: ${BACKUP_MARKER_ARTIFACT}\\n(?: {10}.*\\n)*? {10}retention-days: ${BACKUP_MARKER_RETENTION_DAYS}\\n`));
});
