import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { emptyGeneration, gzipDay, parseGeneration, serializeGeneration, type Generation } from '../src/event-map-store.js';
import { backupMembers, compressBackup, decompressBackup, githubBackupIo, readTar, verifyBackup, writeTar, type GhRunner, type ReleaseAsset } from '../src/state-backup.js';
import { GENERATION_PATH, readMarkerWithGh, type MarkerRead } from '../src/state-sources.js';
import { FsBackend, StateStoreError, casKey, sha256Hex, type StateBackend, type StateBudget } from '../src/state-store.js';
import {
  HISTORY_PAGE_SIZES,
  VERSIONS_FIRST_DAY,
  VERSIONS_MARKER,
  VERSIONS_MAX_DAYS_PER_RUN,
  VERSIONS_RUN_BUDGET_MS,
  blobOfMember,
  budgetStop,
  compressVersions,
  generationsOf,
  githubVersionsIo,
  listedManifests,
  membersAt,
  nextAssetName,
  packPart,
  parseHistoryPage,
  parseInstant,
  parseVersionsManifest,
  parseVersionsMarker,
  periodEnd,
  planParts,
  readVersions,
  restoreBlob,
  runVersions,
  straysOfGcMarker,
  verifyPart,
  versionsOf,
  versionsSummary,
  versionsTag,
  writeVersionsMarker,
  type RunVersionsOptions,
  type VersionsIo,
  type VersionsManifest,
  type VersionsMarker,
} from '../src/state-versions.js';
import { FakeGitHub } from './fixtures/github-runs.js';

// The versions of the state between the midnights (src/state-versions.ts): what a day's versions are, their archive, the
// run over GitHub and a store in memory, the marker, and the restore of any minute. Nothing leaves the machine.

const DAY_MS = 86_400_000;
const dirs: string[] = [];
const tmp = (name: string): string => {
  const d = mkdtempSync(join(tmpdir(), `state-versions-${name}-`));
  dirs.push(d);
  return d;
};
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const sha1 = (s: string): string => createHash('sha1').update(s).digest('hex');
/** An event day's NDJSON and its blob. */
const version = (s: string): { text: string; gz: Buffer; blob: string } => {
  const text = `${Array.from({ length: 20 }, (_, i) => JSON.stringify({ feedId: `efd_${i}`, place: s })).join('\n')}\n`;
  const gz = gzipDay(text);
  return { text, gz, blob: sha256Hex(gz) };
};

/** A data branch, a store and GitHub's Releases in memory. */
class World {
  readonly store: FsBackend;
  readonly work = tmp('work');
  readonly commits: { oid: string; at: string; text: string | null }[] = [];
  readonly releases = new Map<string, { draft: boolean; assets: Map<string, { bytes: Buffer; state: string; digest: string | null }> }>();
  readonly historyCalls: number[] = [];
  readonly uploads: string[] = [];
  readonly markers: VersionsMarker[] = [];
  /** What a run's upload of this name leaves (an upload GitHub did not finish, other bytes). */
  broken: ((name: string, bytes: Buffer) => { bytes: Buffer; state: string; digest: string | null } | null) | null = null;
  refusePublish = false;
  private head: Generation = emptyGeneration();
  readonly blobs = new Map<string, Buffer>();

  constructor() {
    this.store = new FsBackend(tmp('store'));
  }

  /** A feed run that commits at `at` with these event days changed (null: a commit that leaves the generation alone). */
  async commit(at: string, days: Record<string, string> | null, over: Partial<Generation> = {}): Promise<string> {
    const oid = sha1(`${this.commits.length} ${at}`);
    if (!days) {
      this.commits.push({ oid, at, text: null });
      return oid;
    }
    const next = { ...this.head.days };
    for (const [d, s] of Object.entries(days)) {
      const v = version(s);
      await this.store.put(v.blob, v.gz);
      this.blobs.set(v.blob, v.gz);
      next[d] = { sha256: sha256Hex(v.text), bytes: v.text.length, nodes: 20, blob: v.blob, blob_bytes: v.gz.length };
    }
    const prev = this.commits.findLast((c) => c.text != null)?.text ?? null;
    this.head = { ...emptyGeneration(), head_seq: this.commits.length + 1, parent: prev == null ? null : sha256Hex(prev), days: next, ...over };
    this.commits.push({ oid, at, text: serializeGeneration(this.head) });
    return oid;
  }

  textAt(oid: string): string | null {
    const i = this.commits.findIndex((c) => c.oid === oid);
    return i < 0 ? null : (this.commits.slice(0, i + 1).findLast((c) => c.text != null)?.text ?? null);
  }

  /** state-D.tar.zst of a day, as state-backup.ts leaves it. */
  daily(day: string): void {
    const c = this.commits.findLast((x) => x.at < `${day}T00:00:00Z`)!;
    const text = this.textAt(c.oid)!;
    const members = backupMembers(c.oid, text, new Map(), this.blobs);
    const zst = compressBackup(writeTar(members));
    this.asset(`state-${day.slice(0, 7)}`, `state-${day}.tar.zst`, zst);
  }

  asset(tag: string, name: string, bytes: Buffer): void {
    if (!this.releases.has(tag)) this.releases.set(tag, { draft: true, assets: new Map() });
    this.releases.get(tag)!.assets.set(name, { bytes, state: 'uploaded', digest: `sha256:${sha256Hex(bytes)}` });
  }

  readonly io: VersionsIo = {
    commitBefore: async (iso) => this.commits.findLast((c) => Date.parse(c.at) < Date.parse(iso))?.oid ?? null,
    commitTime: async (oid) => this.commits.find((c) => c.oid === oid)!.at,
    fileAt: async (oid, path) => {
      const t = path === GENERATION_PATH ? this.textAt(oid) : path.endsWith('/head.json') ? '{"seq":1}\n' : null;
      return t == null ? null : Buffer.from(t);
    },
    history: async (to, cursor, first) => {
      this.historyCalls.push(first);
      const upTo = this.commits.slice(0, this.commits.findIndex((c) => c.oid === to) + 1).filter((c) => c.text != null).reverse();
      const from = cursor ? Number(cursor) : 0;
      return { commits: upTo.slice(from, from + first).map((c) => ({ oid: c.oid, at: c.at, text: c.text! })), next: from + first < upTo.length ? String(from + first) : null };
    },
    assets: (tag) => {
      const r = this.releases.get(tag);
      return r ? [...r.assets].map(([name, a]): ReleaseAsset => ({ name, size: a.bytes.length, state: a.state, digest: a.digest })) : null;
    },
    createDraft: (tag) => {
      assert.ok(!this.releases.has(tag));
      this.releases.set(tag, { draft: true, assets: new Map() });
    },
    upload: (tag, file) => {
      const r = this.releases.get(tag)!;
      const name = basename(file);
      assert.ok(!r.assets.has(name), 'never --clobber');
      const bytes = readFileSync(file);
      this.uploads.push(name);
      r.assets.set(name, this.broken?.(name, bytes) ?? { bytes, state: 'uploaded', digest: `sha256:${sha256Hex(bytes)}` });
    },
    download: (tag, name) => {
      const a = this.releases.get(tag)?.assets.get(name);
      if (!a) throw new Error(`HTTP 404: ${tag}/${name}`);
      return a.bytes;
    },
    isDraft: (tag) => this.releases.get(tag)?.draft ?? null,
    publish: (tag) => {
      if (this.refusePublish) throw new Error('HTTP 422: tag creation is restricted');
      this.releases.get(tag)!.draft = false;
    },
  };

  manifest(day: string, name = `versions-${day}.manifest.json`): VersionsManifest {
    return parseVersionsManifest(this.io.download(versionsTag(day), name).toString('utf8'));
  }

  run(nowIso: string, previous: MarkerRead<VersionsMarker> = { status: 'none' }, over: Partial<RunVersionsOptions> & { backend?: StateBackend } = {}): Promise<VersionsMarker> {
    const { backend, ...rest } = over;
    return runVersions(this.io, backend ?? this.store, { now: () => Date.parse(nowIso), workDir: this.work, previous, firstDay: '2026-12-01', onMarker: (m) => this.markers.push(m), ...rest });
  }
}
/** A marker as the next run reads it: through JSON, from its artifact. */
const carried = (m: VersionsMarker): MarkerRead<VersionsMarker> => ({ status: 'found', marker: parseVersionsMarker(JSON.parse(JSON.stringify(m)) as object), runId: 7 });
/** A restored state's commit and event days, once every blob is the one the feed wrote, byte for byte. */
const stateOf = (w: World, members: Map<string, Buffer>): { commit: string; days: string[] } => {
  const { generation, commit } = verifyBackup(members);
  for (const e of Object.values(generation.days)) assert.ok(members.get(casKey(e.blob))!.equals(w.blobs.get(e.blob)!));
  return { commit, days: Object.keys(generation.days) };
};
const dayOf = (from: string, n: number): string => new Date(Date.parse(`${from}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

test('versions of a day: every blob a generation newly names, once, with the commit and time that named it', async () => {
  const w = new World();
  await w.commit('2026-12-01T10:00:00Z', { '2026-11-30': 'a0', '2026-12-01': 'b0' });
  const base = w.commits.at(-1)!;
  const c1 = await w.commit('2026-12-02T10:00:00Z', { '2026-12-01': 'b1' });
  const c2 = await w.commit('2026-12-02T10:05:00Z', { '2026-12-01': 'b2', '2026-12-02': 'c1' });
  await w.commit('2026-12-02T10:10:00Z', { '2026-12-01': 'b1' });
  const c4 = await w.commit('2026-12-02T10:15:00Z', { '2026-11-30': 'a1' }, { parent: 'f'.repeat(64) });
  const day = w.commits.slice(1).map((c) => ({ oid: c.oid, at: c.at, text: c.text! }));
  const { rows, chainBreaks } = versionsOf(day, base.text);
  assert.deepEqual(
    rows.map((r) => [r.event_day, r.blob, r.commit, r.at, r.head_seq]),
    [
      ['2026-12-01', version('b1').blob, c1, '2026-12-02T10:00:00Z', 2],
      ['2026-12-01', version('b2').blob, c2, '2026-12-02T10:05:00Z', 3],
      ['2026-12-02', version('c1').blob, c2, '2026-12-02T10:05:00Z', 3],
      ['2026-11-30', version('a1').blob, c4, '2026-12-02T10:15:00Z', 5],
    ],
    'b1, named again later in the day, is one version; a0 and b0 are the day before\'s',
  );
  assert.deepEqual([rows[0]!.sha256, rows[0]!.bytes, rows[0]!.nodes, rows[0]!.blob_bytes], [sha256Hex(version('b1').text), version('b1').text.length, 20, version('b1').gz.length]);
  // A parent that is not the predecessor is recorded and stops nothing.
  assert.deepEqual(chainBreaks, [{ commit: c4, parent: 'f'.repeat(64), predecessor: sha256Hex(w.commits.at(-2)!.text!) }]);
  // The first day has no predecessor: everything its first generation names is new.
  assert.deepEqual(versionsOf([{ oid: base.oid, at: base.at, text: base.text! }], null).rows.map((r) => r.event_day), ['2026-11-30', '2026-12-01']);
});

test('the generation history: read back to the commit the previous day ended at, whose document is checked; a failed page is asked again smaller', async () => {
  const w = new World();
  for (let i = 0; i < 120; i++) await w.commit(new Date(Date.parse('2026-12-01T00:00:00Z') + i * 300_000).toISOString(), i % 10 === 9 ? null : { '2026-12-01': `v${i}` });
  const at = (i: number): { commit: string; sha256: string } => ({ commit: w.commits[i]!.oid, sha256: sha256Hex(w.commits[i]!.text!) });
  const to = w.commits.at(-1)!.oid;
  const r = await generationsOf(w.io.history, to, at(20));
  assert.equal(r.baselineText, w.commits[20]!.text);
  assert.deepEqual([r.commits.length, r.commits[0]!.oid, r.commits.at(-1)!.oid], [89, w.commits[21]!.oid, w.commits[118]!.oid], 'oldest first, without the commits that left the generation alone');
  assert.deepEqual(w.historyCalls, [50, 50]);
  const whole = await generationsOf(w.io.history, to, null);
  assert.deepEqual([whole.commits.length, whole.baselineText], [108, null]);
  assert.deepEqual((await generationsOf(w.io.history, to, at(118))).commits, [], 'nothing new since');
  await assert.rejects(generationsOf(w.io.history, to, { ...at(20), sha256: '0'.repeat(64) }), /is not the one the previous day's manifest recorded/);
  await assert.rejects(generationsOf(w.io.history, to, { commit: 'e'.repeat(40), sha256: '0'.repeat(64) }), /does not hold e{40}.*rewritten/);
  await assert.rejects(generationsOf(w.io.history, to, at(20), { max: 60 }), /more than 60 generation commits/);
  // A page GitHub does not answer: a smaller one, kept for the rest of the walk; the smallest twice, then it fails.
  const asked: number[] = [];
  let fail = 2;
  const flaky: VersionsIo['history'] = async (t, a, first) => {
    asked.push(first);
    if (fail-- > 0) throw new Error('GraphQL: HTTP 502');
    return w.io.history(t, a, first);
  };
  const waits: number[] = [];
  const sleep = async (ms: number): Promise<void> => void waits.push(ms);
  assert.equal((await generationsOf(flaky, to, at(80), { sleep })).commits.length, r.commits.filter((c) => c.at > w.commits[80]!.at).length);
  assert.deepEqual([asked.slice(0, 3), new Set(asked.slice(2)), waits], [[50, 25, 10], new Set([10]), [3_000, 6_000]]);
  fail = 99;
  asked.length = 0;
  await assert.rejects(generationsOf(flaky, to, null, { sleep }), /HTTP 502/);
  assert.deepEqual(asked, [...HISTORY_PAGE_SIZES]);
});

test('GitHub\'s history answer: whole documents that are the git object they name, no error beside the data', () => {
  const text = serializeGeneration(emptyGeneration());
  const node = { oid: 'a'.repeat(40), committedDate: '2026-12-01T00:00:10Z', file: { object: { oid: sha1(`blob ${text.length}\0${text}`), byteSize: text.length, isTruncated: false, text } } };
  const body = (nodes: unknown[], hasNextPage = false, extra: object = {}): unknown => ({ data: { repository: { object: { history: { pageInfo: { hasNextPage, endCursor: hasNextPage ? 'x 49' : null }, nodes } } } }, ...extra });
  assert.deepEqual(parseHistoryPage(body([node], true)), { commits: [{ oid: 'a'.repeat(40), at: '2026-12-01T00:00:10Z', text }], next: 'x 49' });
  assert.equal(parseHistoryPage(body([])).next, null);
  assert.throws(() => parseHistoryPage(body([node], false, { errors: [{ message: 'Something went wrong' }] })), /GraphQL: Something went wrong/);
  assert.throws(() => parseHistoryPage({ data: { repository: { object: null } } }), /no commit history/);
  assert.throws(() => parseHistoryPage(body([{ ...node, file: null }])), /has no whole/);
  assert.throws(() => parseHistoryPage(body([{ ...node, file: { object: { ...node.file.object, isTruncated: true } } }])), /has no whole/);
  assert.throws(() => parseHistoryPage(body([{ ...node, file: { object: { ...node.file.object, text: `${text} ` } } }])), /is not the git object/);
});

test('versions day boundaries: a day starts at the commit the previous manifest ended at, so a commit pushed late is in the next day', async () => {
  const w = new World();
  await w.commit('2026-12-01T12:00:00Z', { '2026-12-01': 'a' });
  const end = await w.commit('2026-12-01T23:50:00Z', { '2026-12-01': 'b' });
  const first = await w.run('2026-12-02T00:31:00Z');
  assert.deepEqual([first.sealed, first.through, first.pending_days, first.failed], [['2026-12-01'], '2026-12-01', 0, null]);
  const m1 = w.manifest('2026-12-01');
  assert.deepEqual([m1.prev, m1.from_commit, m1.to_commit, m1.to_generation], [null, null, end, { commit: end, sha256: sha256Hex(w.commits[1]!.text!) }]);
  // Committed at 23:59:30, pushed after the day was sealed; then a day's own commits.
  const late = await w.commit('2026-12-01T23:59:30Z', { '2026-12-01': 'late' });
  await w.commit('2026-12-02T09:00:00Z', { '2026-12-02': 'c' });
  const last = await w.commit('2026-12-02T23:58:00Z', null);
  const second = await w.run('2026-12-03T00:31:00Z', carried(first));
  assert.deepEqual([second.sealed, second.through], [['2026-12-02'], '2026-12-02']);
  const m2 = w.manifest('2026-12-02');
  assert.deepEqual(m2.prev, { day: '2026-12-01', manifest_sha256: first.index['2026-12-01']!.sha256 });
  assert.deepEqual([m2.from_commit, m2.to_commit, m2.commits], [end, last, 2]);
  assert.deepEqual(m2.blobs.map((r) => [r.commit === late, r.blob]), [[true, version('late').blob], [false, version('c').blob]]);
  // Its state is restored by its own time, though its version is with the day after.
  for (const which of [{ commit: late }, { at: parseInstant('2026-12-01T23:59:30Z') }]) assert.deepEqual(stateOf(w, await membersAt(w.io, which)), { commit: late, days: ['2026-12-01'] });
  // A day on which the feed wrote nothing is sealed with no version, and the day after goes on from it.
  const third = await w.run('2026-12-04T00:31:00Z', carried(second));
  assert.deepEqual([third.sealed, w.manifest('2026-12-03').parts, w.manifest('2026-12-03').blobs, w.manifest('2026-12-03').to_commit], [['2026-12-03'], [], [], last]);
  // Between them every blob the branch ever named is in exactly one manifest.
  const all = ['2026-12-01', '2026-12-02', '2026-12-03'].flatMap((d) => w.manifest(d).blobs.map((r) => r.blob)).sort();
  assert.deepEqual(all, [...w.blobs.keys()].sort());
});

test('versions archive: days grouped by event day in one long-window zstd; every member gzips back to its address; one that does not is stored as its gzip bytes', async () => {
  const w = new World();
  await w.commit('2026-12-01T10:00:00Z', { '2026-12-01': 'x0', '2026-11-30': 'y0' });
  await w.commit('2026-12-01T10:05:00Z', { '2026-12-01': 'x1', '2026-11-30': 'y1' });
  const { rows } = versionsOf(w.commits.map((c) => ({ oid: c.oid, at: c.at, text: c.text! })), null);
  // Another gzip of the same NDJSON: its bytes are not gzipDay's, so only they can give its address back.
  const other = version('z');
  const foreign = gzipSync(other.text, { level: 1 });
  rows.push({ blob: sha256Hex(foreign), blob_bytes: foreign.length, sha256: sha256Hex(other.text), bytes: other.text.length, nodes: 20, event_day: '2026-12-01', commit: null, at: null, head_seq: null });
  const noGzip = Buffer.from('not gzip at all');
  rows.push({ blob: sha256Hex(noGzip), blob_bytes: noGzip.length, sha256: 'a'.repeat(64), bytes: 9, nodes: 1, event_day: '2026-12-01', commit: null, at: null, head_seq: null });
  const blobs = new Map([...w.blobs, [sha256Hex(foreign), foreign], [sha256Hex(noGzip), noGzip]]);
  const zst = packPart(1, rows, (r) => rows.indexOf(r), blobs);
  verifyPart(zst, rows);
  const members = readTar(decompressBackup(zst));
  assert.deepEqual(
    [...members.keys()],
    [casKey(sha256Hex(foreign)), casKey(sha256Hex(noGzip))].sort().concat(`v/2026-11-30/00000-${version('y0').blob}`, `v/2026-11-30/00002-${version('y1').blob}`, `v/2026-12-01/00001-${version('x0').blob}`, `v/2026-12-01/00003-${version('x1').blob}`),
  );
  assert.deepEqual(rows.map((r) => r.stored), ['ndjson', 'ndjson', 'ndjson', 'ndjson', 'gzip', 'gzip']);
  assert.equal(members.get(rows[0]!.member!)!.toString(), version('y0').text);
  for (const r of rows) assert.ok(blobOfMember(r, members.get(r.member!)!, 'v0').equals(blobs.get(r.blob)!), r.member);
  assert.ok(packPart(1, rows, (r) => rows.indexOf(r), blobs).equals(zst), 'the same versions give the same bytes');
  // A version is matched against one further back than level 19's own window (8 MiB) reaches.
  const far = randomBytes(9 << 20);
  assert.ok(compressVersions(Buffer.concat([far, far])).length < far.length * 1.01);
  // Verification works from the archive: a changed row, a row without its member, a member without a row.
  assert.throws(() => verifyPart(zst, rows.map((r, i) => (i === 0 ? { ...r, sha256: 'b'.repeat(64) } : r))), /does not match its sha256/);
  assert.throws(() => verifyPart(zst, rows.slice(1)), /holds 6 member\(s\), expected 5/);
  assert.throws(() => verifyPart(zst, rows.map((r, i) => (i === 0 ? { ...r, member: 'v/x' } : r))), /v\/x is not in the archive/);
  // An address another zlib cannot give back: the NDJSON is still checked, and the message names the Node to use.
  assert.throws(() => blobOfMember({ ...rows[0]!, blob: 'c'.repeat(64) }, members.get(rows[0]!.member!)!, 'v22.1.2'), /is intact .* use Node v22\.1\.2/);
  // Parts: in event-day order, each at most the limit; a larger member is alone.
  const size = (r: { bytes: number | null }): number => r.bytes!;
  const one = rows[0]!.bytes!;
  assert.deepEqual(planParts(rows.slice(0, 4), size, one * 2).map((p) => p.map((r) => r.event_day)), [['2026-11-30', '2026-11-30'], ['2026-12-01', '2026-12-01']]);
  assert.deepEqual(planParts(rows.slice(0, 4), size, 1).map((p) => p.length), [1, 1, 1, 1]);
  assert.deepEqual(planParts([], size), []);
});

test('versions archive: a day over the part limit is several parts, each restored from its own asset', async () => {
  const w = new World();
  for (let i = 0; i < 5; i++) await w.commit(`2026-12-01T10:0${i}:00Z`, { '2026-12-01': `n${i}` });
  const m = await w.run('2026-12-02T00:31:00Z', undefined, { partMax: version('n0').text.length * 2 });
  assert.equal(m.failed, null);
  assert.deepEqual(w.uploads, ['versions-2026-12-01.p1.tar.zst', 'versions-2026-12-01.p2.tar.zst', 'versions-2026-12-01.p3.tar.zst', 'versions-2026-12-01.manifest.json']);
  const man = w.manifest('2026-12-01');
  assert.deepEqual([man.parts.map((p) => p.members), man.blobs.map((r) => r.part)], [[2, 2, 1], [1, 1, 2, 2, 3]]);
  const r = restoreBlob(w.io, version('n4').blob, Date.parse('2026-12-02T00:31:00Z'));
  assert.ok(r.bytes.equals(version('n4').gz));
  assert.match(r.where, /^state-versions-2026-12-a\/versions-2026-12-01\.p3\.tar\.zst, member v\/2026-12-01\/00004-/);
});

test('versions asset names: never replaced; an incomplete or unvouched upload is followed by .g2; the manifest goes last', async () => {
  const a = (name: string): ReleaseAsset => ({ name, size: 1, state: 'uploaded', digest: null });
  assert.equal(nextAssetName([], 'versions-2026-12-01.p1', '.tar.zst'), 'versions-2026-12-01.p1.tar.zst');
  assert.equal(nextAssetName([a('versions-2026-12-01.p1.tar.zst'), a('versions-2026-12-01.p10.tar.zst')], 'versions-2026-12-01.p1', '.tar.zst'), 'versions-2026-12-01.p1.g2.tar.zst');
  assert.equal(nextAssetName([a('versions-2026-12-01.manifest.json'), a('versions-2026-12-01.manifest.g4.json')], 'versions-2026-12-01.manifest', '.json'), 'versions-2026-12-01.manifest.g5.json');
  const w = new World();
  await w.commit('2026-12-01T10:00:00Z', { '2026-12-01': 'a' });
  // GitHub holds the archive as an unfinished upload: no manifest, no seal.
  w.broken = (name, bytes) => (name.endsWith('.tar.zst') ? { bytes, state: 'starter', digest: null } : null);
  const cut = await w.run('2026-12-02T00:31:00Z');
  assert.deepEqual([cut.ok, cut.sealed, cut.through, cut.index, w.uploads], [false, [], null, {}, ['versions-2026-12-01.p1.tar.zst']]);
  assert.match(cut.failed!, /^2026-12-01: the uploaded versions-2026-12-01\.p1\.tar\.zst reads back as starter/);
  // The manifest's digest is not the local one: it is in the Release, but the index does not name it.
  w.broken = (name, bytes) => (name.endsWith('.json') ? { bytes, state: 'uploaded', digest: `sha256:${'0'.repeat(64)}` } : null);
  const other = await w.run('2026-12-02T06:31:00Z', carried(cut));
  assert.match(other.failed!, /versions-2026-12-01\.manifest\.json reads back as uploaded/);
  w.broken = null;
  const done = await w.run('2026-12-02T09:00:00Z', carried(other));
  assert.deepEqual([done.ok, done.sealed], [true, ['2026-12-01']]);
  assert.deepEqual(w.uploads, [
    'versions-2026-12-01.p1.tar.zst',
    'versions-2026-12-01.p1.g2.tar.zst',
    'versions-2026-12-01.manifest.json',
    'versions-2026-12-01.p1.g3.tar.zst',
    'versions-2026-12-01.manifest.g2.json',
  ]);
  assert.equal(done.index['2026-12-01']!.name, 'versions-2026-12-01.manifest.g2.json');
  assert.deepEqual(w.manifest('2026-12-01', 'versions-2026-12-01.manifest.g2.json').parts.map((p) => p.name), ['versions-2026-12-01.p1.g3.tar.zst']);
  assert.deepEqual(listedManifests(w.io, versionsTag('2026-12-01')).map((x) => x.name), ['versions-2026-12-01.manifest.g2.json', 'versions-2026-12-01.manifest.json'], 'a restore by hand starts at the latest build');
});

const budget = (over: Partial<StateBudget['used']> = {}): StateBudget => ({
  day: '2026-12-20',
  used: { class_a: 400, class_b: 14_000, bytes_written: 100_000_000, requests: 2_400, refused: 0, ...over },
  stored_bytes: 6_000_000_000,
  stored_seeded_at: null,
  gc_pass_open: false,
  ceilings: { class_a: 20_000, class_b: 200_000, bytes_written: 1 << 30, stored_bytes: 6 * (1 << 30) },
});

test('versions run: oldest day first, at most 12 days, stops at 40 % of a ceiling or 7,000 requests or after 30 minutes, the marker rewritten after every day', async () => {
  assert.equal(budgetStop(null), null);
  assert.equal(budgetStop(budget()), null, 'the stored bytes are no daily ceiling');
  assert.match(budgetStop(budget({ class_b: 80_000 }))!, /40 % of today's class_b/);
  assert.match(budgetStop(budget({ class_a: 8_000 }))!, /class_a/);
  assert.match(budgetStop(budget({ requests: 7_000 }))!, /7000 requests/);
  const w = new World();
  for (let i = 0; i < 15; i++) await w.commit(`${dayOf('2026-12-01', i)}T10:00:00Z`, { [dayOf('2026-12-01', i)]: `d${i}` });
  const one = await w.run('2026-12-16T00:31:00Z');
  assert.deepEqual([one.sealed.length, one.sealed[0], one.through, one.pending_days, one.ok], [VERSIONS_MAX_DAYS_PER_RUN, '2026-12-01', '2026-12-12', 3, true]);
  // The marker of a run that is cut short names what it sealed, and is not ok.
  assert.deepEqual(w.markers.map((m) => [m.through, m.pending_days, m.ok]), [[null, 15, false], ...Array.from({ length: 12 }, (_, i) => [dayOf('2026-12-01', i), 14 - i, false]), ['2026-12-12', 3, true]]);
  for (const m of w.markers) assert.doesNotThrow(() => parseVersionsMarker(m));
  // The store's counters are read before each day.
  const used = [30_000, 85_000];
  const metered: StateBackend = { label: 'metered', put: (h, b) => w.store.put(h, b), batchGet: (s) => w.store.batchGet(s), gc: (r) => w.store.gc(r), budget: async () => budget({ class_b: used.shift()! }) };
  const two = await w.run('2026-12-16T06:31:00Z', carried(one), { backend: metered });
  assert.deepEqual([two.sealed, two.pending_days, two.ok], [['2026-12-13'], 2, true]);
  // No new day after the run's time is over.
  let t = Date.parse('2026-12-17T00:31:00Z');
  const slow: StateBackend = { ...metered, budget: async () => ((t += VERSIONS_RUN_BUDGET_MS), null) };
  const three = await w.run('', carried(two), { backend: slow, now: () => t });
  assert.deepEqual([three.sealed, three.pending_days], [['2026-12-14'], 2]);
  // A run with nothing to do writes the index again: its artifact is kept for 90 days only.
  const four = await w.run('2026-12-17T00:31:00Z', carried(three));
  const idle = await w.run('2026-12-17T06:31:00Z', carried(four));
  assert.deepEqual([idle.sealed, idle.ok, Object.keys(idle.index).length, idle.pending_days], [[], true, 16, 0]);
  assert.equal(new Set(w.uploads).size, 2 * 16 - 1, 'every day once (the 16th has no version, so no archive)');
  // Without a marker the first day of the branch's generations is the start.
  assert.equal(VERSIONS_FIRST_DAY, '2026-11-16');
});

test('versions run: a missing blob is recorded and the day sealed; a failed read seals nothing', async () => {
  const w = new World();
  await w.commit('2026-12-01T10:00:00Z', { '2026-12-01': 'a', '2026-11-30': 'b' });
  await w.commit('2026-12-01T10:05:00Z', { '2026-12-01': 'gone' });
  await w.commit('2026-12-01T10:10:00Z', { '2026-12-01': 'c' });
  await w.commit('2026-12-02T10:10:00Z', { '2026-12-02': 'd' });
  const gone = version('gone').blob;
  rmSync(join(w.store.dir, ...casKey(gone).split('/')));
  const asked: string[][] = [];
  const counted: StateBackend = { label: 'counted', put: (h, b) => w.store.put(h, b), batchGet: (s) => (asked.push([...s]), w.store.batchGet(s)), gc: (r) => w.store.gc(r), budget: async () => null };
  const m = await w.run('2026-12-03T00:31:00Z', undefined, { backend: counted });
  assert.deepEqual([m.ok, m.sealed, m.missing, m.missing_blobs], [true, ['2026-12-01', '2026-12-02'], { '2026-12-01': 1 }, 1]);
  const man = w.manifest('2026-12-01');
  assert.deepEqual(man.blobs.filter((r) => r.missing).map((r) => [r.blob, r.event_day, r.part]), [[gone, '2026-12-01', undefined]]);
  assert.equal(man.parts[0]!.members, 3);
  assert.deepEqual(asked.map((s) => s.length), [4, 1, 1, 1, 1, 1], 'only the batch that misses one is asked again, one by one');
  // It is reported for a week of days, and stays in the marker and the manifest.
  const later = await w.run('2026-12-10T00:31:00Z', carried(m));
  assert.deepEqual([later.through, later.missing_blobs, later.missing], ['2026-12-09', 0, { '2026-12-01': 1 }]);
  assert.throws(() => restoreBlob(w.io, gone, Date.parse('2026-12-10T00:31:00Z')), /was gone from the store when 2026-12-01 was copied/);
  // Any other failure stops the run at that day: nothing of it is uploaded, and no later day is tried.
  for (const kind of ['transport', 'budget', 'integrity'] as const) {
    const x = new World();
    await x.commit('2026-12-01T10:00:00Z', { '2026-12-01': 'a' });
    await x.commit('2026-12-02T10:00:00Z', { '2026-12-02': 'b' });
    await x.commit('2026-12-03T10:00:00Z', { '2026-12-03': 'c' });
    const failing: StateBackend = { ...counted, batchGet: async (s) => (s.includes(version('b').blob) ? Promise.reject(new StateStoreError('no', kind)) : x.store.batchGet(s)) };
    const r = await x.run('2026-12-04T00:31:00Z', undefined, { backend: failing });
    assert.deepEqual([r.ok, r.sealed, r.pending_days, r.failed, Object.keys(r.index)], [false, ['2026-12-01'], 2, '2026-12-02: no', ['2026-12-01']], kind);
    assert.ok(!x.uploads.some((n) => n.includes('2026-12-02')));
    assert.deepEqual((await x.run('2026-12-04T06:31:00Z', carried(r))).sealed, ['2026-12-02', '2026-12-03'], 'the next run begins with it');
  }
  await assert.rejects(readVersions({ ...counted, batchGet: async () => Promise.reject(new StateStoreError('x', 'auth')) }, new Map([[gone, null]])), /x/);
});

test('versions run: an archive that does not give a version its address back is not uploaded', async () => {
  const w = new World();
  await w.commit('2026-12-01T10:00:00Z', { '2026-12-01': 'a' });
  await w.commit('2026-12-02T10:00:00Z', { '2026-12-01': 'b', '2026-12-02': 'c' });
  // The store answers c's bytes for b.
  const [b, c] = [version('b'), version('c')];
  const swapped: StateBackend = {
    label: 'swapped',
    put: (h, bytes) => w.store.put(h, bytes),
    batchGet: async (s) => new Map([...(await w.store.batchGet(s))].map(([h, bytes]) => [h, h === b.blob ? c.gz : bytes])),
    gc: (r) => w.store.gc(r),
    budget: async () => null,
  };
  const m = await w.run('2026-12-03T00:31:00Z', undefined, { backend: swapped });
  assert.deepEqual([m.ok, m.sealed, m.through, Object.keys(m.index)], [false, ['2026-12-01'], '2026-12-01', ['2026-12-01']]);
  assert.equal(m.failed, `2026-12-02: versions: member ${casKey(b.blob)} is not blob ${b.blob}`);
  assert.deepEqual(w.uploads, ['versions-2026-12-01.p1.tar.zst', 'versions-2026-12-01.manifest.json'], 'nothing of the day');
});

test('versions run over GitHub: the list of all Releases is read once, and again only for a Release that is not in it yet', async () => {
  const w = new World();
  for (let i = 0; i < 12; i++) await w.commit(`${dayOf('2026-12-01', i)}T10:00:00Z`, { [dayOf('2026-12-01', i)]: `d${i}` });
  w.daily('2026-12-09');
  let calls: string[] = [];
  // gh as githubBackupIo calls it, over the Releases in memory (the id of a Release is its place in the list).
  const gh: GhRunner = (args) => {
    const [cmd, sub, tag] = args as [string, string, string];
    if (cmd === 'release') {
      calls.push(sub);
      if (sub === 'create') w.io.createDraft(tag);
      else if (sub === 'upload') w.io.upload(tag, args[3]!);
      else if (sub === 'edit') w.io.publish(tag);
      else assert.fail(args.join(' '));
      return '';
    }
    const path = args.find((a) => a.startsWith('repos/'))!;
    const tags = [...w.releases.keys()];
    if (path === 'repos/o/r/releases?per_page=100') {
      calls.push('list');
      return tags.map((t, i) => `${t}\t${i}\n`).join('');
    }
    const [, id, assets] = /^repos\/o\/r\/releases\/(\d+)(\/assets\?per_page=100)?$/.exec(path) ?? assert.fail(path);
    calls.push(assets ? 'assets' : 'get');
    const held = tags[Number(id)]!;
    if (!assets) return `${w.io.isDraft(held)}\n`;
    return w.io.assets(held)!.map((a) => `${a.name}\t${a.size}\t${a.state}\t${a.digest ?? ''}\n`).join('');
  };
  const run = async (now: string, previous?: MarkerRead<VersionsMarker>): Promise<{ m: VersionsMarker; count: (what: string) => number }> => {
    calls = [];
    // One process, one githubBackupIo.
    const { assets, createDraft, upload, isDraft, publish } = githubBackupIo('t', 'o/r', gh);
    const m = await runVersions({ ...w.io, assets, createDraft, upload, isDraft, publish }, w.store, { now: () => Date.parse(now), workDir: w.work, previous: previous ?? { status: 'none' }, firstDay: '2026-12-01' });
    assert.deepEqual([m.ok, m.failed], [true, null]);
    const made = calls;
    return { m, count: (what) => made.filter((c) => c === what).length };
  };
  // Three days into a Release that is not there yet: looked for, and found once it is created.
  const first = await run('2026-12-04T00:31:00Z');
  assert.deepEqual([first.m.sealed.length, first.count('create'), first.count('list')], [3, 1, 2]);
  // Six more days, and the restore check on the daily copies: one list for all of it, the assets before and after every upload.
  const second = await run('2026-12-10T00:31:00Z', carried(first.m));
  assert.deepEqual([second.m.sealed.length, second.m.restore_check!.day, second.count('upload'), second.count('assets'), second.count('list')], [6, '2026-12-09', 12, 2 * 12 + 1, 1]);
  // Over the end of a period: the next Release is looked for and created, and the finished one published.
  const third = await run('2026-12-13T00:31:00Z', carried(second.m));
  assert.deepEqual([third.m.sealed.length, third.count('create'), third.m.published, third.count('list')], [3, 1, ['state-versions-2026-12-a'], 3]);
});

test('versions marker: only a scheduled or dispatched state-backup.yml run on main counts; unreadable is never none', async () => {
  const w = new World();
  await w.commit('2026-12-01T10:00:00Z', { '2026-12-01': 'a' });
  const good = await w.run('2026-12-02T00:31:00Z');
  const now = Date.parse('2026-12-02T12:00:00Z');
  const gh = new FakeGitHub();
  gh.artifact('state-versions', gh.run(400, 'state-backup.yml', now - 11 * 3_600_000, { event: 'schedule' }));
  gh.artifact('state-versions', gh.run(300, 'state-backup.yml', now - 4 * 3_600_000, { event: 'pull_request' }));
  gh.artifact('state-versions', gh.run(200, 'state-backup.yml', now - 3 * 3_600_000, { head_branch: 'feature' }));
  gh.artifact('state-versions', gh.run(150, 'validate.yml', now - 2 * 3_600_000));
  const downloads: number[] = [];
  const read = (texts: Record<number, string>): Promise<MarkerRead<VersionsMarker>> =>
    readMarkerWithGh(VERSIONS_MARKER, parseVersionsMarker, 'o/r', { json: gh.get, download: (id) => (downloads.push(id), texts[id] ?? assert.fail('not this one')) }, now);
  const found = await read({ 400: JSON.stringify(good) });
  assert.ok(found.status === 'found');
  assert.deepEqual([found.runId, found.marker.index, found.marker.through, downloads], [400, good.index, '2026-12-01', [400]]);
  // Nothing but others' artifacts is none: the copying starts at the first day, under the next free names.
  gh.artifacts.shift();
  assert.deepEqual(await read({}), { status: 'none' });
  const again = await w.run('2026-12-02T06:31:00Z');
  assert.equal(again.index['2026-12-01']!.name, 'versions-2026-12-01.manifest.g2.json', 'a manifest the index does not name does not count');
  // A document that is no marker, or a search that failed: unreadable, and the run copies nothing.
  const bad = async (change: (m: VersionsMarker) => void): Promise<string> => {
    const m = structuredClone(good);
    change(m);
    gh.artifacts.length = 0;
    gh.artifact('state-versions', gh.run(500, 'state-backup.yml', now));
    const r = await read({ 500: JSON.stringify(m) });
    return r.status === 'unreadable' ? r.message : r.status;
  };
  assert.match(await bad((m) => delete (m as Partial<VersionsMarker>).index), /run 500: it has no index/);
  assert.match(await bad((m) => (m.through = '2026-12-02')), /index ends at 2026-12-01, through is 2026-12-02/);
  assert.match(await bad((m) => (m.index['2026-12-03'] = { ...m.index['2026-12-01']! })), /its index has no 2026-12-02/);
  assert.match(await bad((m) => (m.index['2026-12-01']!.sha256 = 'x')), /index entry 2026-12-01 is not readable/);
  assert.match(await bad((m) => (m.index['2026-12-01']!.tag = 'state-2026-12')), /index entry 2026-12-01/);
  assert.match(await bad((m) => (m.index['2026-12-01']!.name = '../x.json')), /index entry 2026-12-01/);
  assert.match(await bad((m) => (m.first_day = 'soon')), /first_day is not a day/);
  gh.fail = /\/actions\/artifacts\?/;
  const failed = await read({});
  assert.equal(failed.status, 'unreadable');
  const before = [w.uploads.length, w.markers.length];
  await assert.rejects(w.run('2026-12-03T00:31:00Z', failed), /marker could not be read .*nothing is copied/);
  assert.deepEqual([w.uploads.length, w.markers.length], before, 'and it leaves no marker that would hide the newest');
  // The manifest the next day goes on from is the one the index names, byte for byte.
  w.asset(versionsTag('2026-12-01'), good.index['2026-12-01']!.name, Buffer.from('{}'));
  const swapped = await w.run('2026-12-03T00:31:00Z', carried(good));
  assert.match(swapped.failed!, /is not the manifest the index names/);
  assert.deepEqual(swapped.sealed, []);
});

test('period Releases: published once over and complete', async () => {
  assert.deepEqual(['2026-12-01', '2026-12-10', '2026-12-11', '2026-12-20', '2026-12-21', '2026-12-31'].map((d) => versionsTag(d).slice(-9)), ['2026-12-a', '2026-12-a', '2026-12-b', '2026-12-b', '2026-12-c', '2026-12-c']);
  assert.deepEqual(['state-versions-2026-12-a', 'state-versions-2026-12-b', 'state-versions-2026-12-c', 'state-versions-2027-02-c', 'state-versions-2028-02-c'].map(periodEnd), ['2026-12-10', '2026-12-20', '2026-12-31', '2027-02-28', '2028-02-29']);
  const w = new World();
  for (let i = 0; i < 13; i++) await w.commit(`${dayOf('2026-12-01', i)}T10:00:00Z`, { [dayOf('2026-12-01', i)]: `d${i}` });
  const nine = await w.run('2026-12-10T00:31:00Z');
  assert.deepEqual([nine.through, nine.published, w.io.isDraft('state-versions-2026-12-a')], ['2026-12-09', [], true]);
  w.refusePublish = true;
  const refused = await w.run('2026-12-11T00:31:00Z', carried(nine));
  assert.deepEqual([refused.ok, refused.through, refused.published, refused.publish_failed.map((f) => f.tag)], [true, '2026-12-10', [], ['state-versions-2026-12-a']], 'best effort: the copies stand');
  w.refusePublish = false;
  const next = await w.run('2026-12-11T06:31:00Z', carried(refused));
  assert.deepEqual([next.published, w.io.isDraft('state-versions-2026-12-a')], [['state-versions-2026-12-a'], false]);
  const b = await w.run('2026-12-14T00:31:00Z', carried(next));
  assert.deepEqual([b.published, w.io.isDraft('state-versions-2026-12-b')], [['state-versions-2026-12-a'], true]);
});

test('strays: the blobs GC names without a copy are archived once the days are caught up', async () => {
  const w = new World();
  for (let i = 0; i < 14; i++) await w.commit(`${dayOf('2026-12-01', i)}T10:00:00Z`, { [dayOf('2026-12-01', i)]: `d${i}` });
  const stray = version('never named');
  const gone = version('gone already');
  const foreign = Buffer.from('not gzip');
  await w.store.put(stray.blob, stray.gz);
  await w.store.put(sha256Hex(foreign), foreign);
  const named = [stray.blob, gone.blob, sha256Hex(foreign), version('d3').blob];
  let asked = 0;
  const strays = async (): Promise<MarkerRead<string[]>> => (asked++, { status: 'found', marker: named, runId: 77 });
  const behind = await w.run('2026-12-15T00:31:00Z', undefined, { strays });
  assert.deepEqual([behind.pending_days, asked, behind.strays], [2, 0, null], 'the days come first');
  const m = await w.run('2026-12-15T06:31:00Z', carried(behind), { strays });
  assert.deepEqual([m.ok, m.pending_days, m.strays], [true, 0, { gc_run: 77, named: 4, archived: 2, missing: 1, left: 0 }]);
  const man = w.manifest('2026-12-15', 'strays-2026-12-15.manifest.json');
  assert.deepEqual([man.kind, man.day, m.index['strays-2026-12-15']!.tag], ['state-versions-strays', '2026-12-15', 'state-versions-2026-12-b']);
  const row = man.blobs.find((r) => r.blob === stray.blob)!;
  assert.deepEqual([row.commit, row.event_day, row.source, row.sha256, row.nodes, row.stored], [null, null, { gc_run: 77 }, sha256Hex(stray.text), 20, 'ndjson']);
  assert.equal(man.blobs.find((r) => r.blob === sha256Hex(foreign))!.stored, 'gzip');
  assert.ok(!man.blobs.some((r) => r.blob === version('d3').blob), 'a blob a day\'s manifest holds is no stray');
  assert.ok(restoreBlob(w.io, stray.blob, Date.parse('2026-12-15T07:00:00Z')).bytes.equals(stray.gz));
  // Archived once: the next date finds it in the strays' manifest, and what is gone makes no archive of its own.
  const uploads = w.uploads.length;
  const next = await w.run('2026-12-16T00:31:00Z', carried(m), { strays });
  assert.deepEqual([next.strays!.archived, next.strays!.missing, next.index['strays-2026-12-16']], [0, 1, undefined]);
  assert.deepEqual(w.uploads.slice(uploads), ['versions-2026-12-15.manifest.json']);
  // No GC marker, or one that cannot be read: the days are copied all the same.
  for (const read of [{ status: 'none' }, { status: 'unreadable', message: 'HTTP 500' }] as const) assert.equal((await w.run('2026-12-16T06:31:00Z', carried(next), { strays: async () => read })).ok, true);
  assert.deepEqual(straysOfGcMarker({ ok: true }), [], 'a GC that does not name them');
  assert.deepEqual(straysOfGcMarker({ unverified_shas: [stray.blob, stray.blob] }), [stray.blob]);
  assert.throws(() => straysOfGcMarker({ unverified_shas: ['x'] }), /not a list of sha256/);
});

test('restore --at: the state of a minute, every blob byte for byte; the run checks it on the day it sealed', async () => {
  const w = new World();
  // 2026-11-30 never changes again: only the daily backups and the first day's versions hold it.
  await w.commit('2026-12-01T09:00:00Z', { '2026-11-30': 'old', '2026-12-01': 'a0' });
  for (let i = 1; i < 6; i++) await w.commit(`2026-12-01T10:0${i}:00Z`, { '2026-12-01': `a${i}` });
  for (let i = 0; i < 6; i++) await w.commit(`2026-12-02T10:0${i}:00Z`, { '2026-12-01': `b${i}`, '2026-12-02': `c${i}` });
  w.daily('2026-12-02');
  const m = await w.run('2026-12-03T00:31:00Z');
  const middle = w.commits[6 + 3]!;
  assert.deepEqual(m.restore_check, { day: '2026-12-02', commit: middle.oid, ok: true, blobs: 3, missing: 0 });
  const lines: string[] = [];
  const at = await membersAt(w.io, { at: parseInstant('2026-12-02T10:03Z') }, (l) => lines.push(l));
  assert.deepEqual(stateOf(w, at), { commit: middle.oid, days: ['2026-11-30', '2026-12-01', '2026-12-02'] });
  assert.equal(at.get('head.json')!.toString(), '{"seq":1}\n', 'with the commit\'s cursors, as a daily backup has them');
  assert.match(lines.join('\n'), /1 of 3 blob\(s\) from state-2026-12\/state-2026-12-02\.tar\.zst\n2 blob\(s\) from the versions of 2026-12-02/);
  // Every commit of both days, with the daily backup and without it.
  for (const daily of [true, false]) {
    if (!daily) w.releases.delete('state-2026-12');
    for (const c of w.commits) assert.equal(stateOf(w, await membersAt(w.io, { commit: c.oid })).commit, c.oid);
  }
  // A time between two commits is the earlier one's state; before the first there is none; today is not copied yet.
  assert.equal(stateOf(w, await membersAt(w.io, { at: parseInstant('2026-12-02T10:02:59Z') })).commit, w.commits[6 + 2]!.oid);
  await assert.rejects(membersAt(w.io, { at: '2026-12-01T08:59:59Z' }), /no data commit with a knowledge\/index\/generation\.json at or before/);
  const today = await w.commit('2026-12-03T00:05:00Z', { '2026-12-03': 'today' });
  await assert.rejects(membersAt(w.io, { commit: today }), /1 of 4 blob\(s\) could not be read from any Release \(a day's versions are copied once it is over\)/);
  for (const bad of [null, '2026-12-02', '2026-12-02T10:03', '2026-13-02T10:03Z', 'now']) assert.throws(() => parseInstant(bad), /not a UTC time/);
});

test('versions run: a restore check that fails is in the marker, fails the run, and is repeated by the next one', async () => {
  const w = new World();
  await w.commit('2026-12-01T10:00:00Z', { '2026-12-01': 'a' });
  // The archive reads back as other bytes than were uploaded (its digest still the right one).
  const part = (name: string): boolean => name.endsWith('.tar.zst');
  w.broken = (name, bytes) => (part(name) ? { bytes: Buffer.concat([bytes.subarray(1), bytes.subarray(0, 1)]), state: 'uploaded', digest: `sha256:${sha256Hex(bytes)}` } : null);
  const m = await w.run('2026-12-02T00:31:00Z');
  assert.deepEqual([m.ok, m.sealed, m.restore_check!.ok], [false, ['2026-12-01'], false]);
  assert.match(m.restore_check!.error!, /is not the archive its manifest names/);
  assert.match(m.failed!, /^restore check of 2026-12-01: /);
  const asset = w.releases.get(versionsTag('2026-12-01'))!.assets.get('versions-2026-12-01.p1.tar.zst')!;
  asset.bytes = Buffer.concat([asset.bytes.subarray(-1), asset.bytes.subarray(0, -1)]);
  const again = await w.run('2026-12-02T06:31:00Z', carried(m));
  assert.deepEqual([again.ok, again.sealed, again.restore_check], [true, [], { day: '2026-12-01', commit: w.commits[0]!.oid, ok: true, blobs: 1, missing: 0 }]);
});

/** A Release asset's bytes turned by one, its digest left as it was: the next turn back repairs it. */
const turn = (w: World, day: string, back = false): void => {
  const a = w.releases.get(versionsTag(day))!.assets.get(`versions-${day}.p1.tar.zst`)!;
  a.bytes = back ? Buffer.concat([a.bytes.subarray(-1), a.bytes.subarray(0, -1)]) : Buffer.concat([a.bytes.subarray(1), a.bytes.subarray(0, 1)]);
};

test('versions run: a day whose restore check failed is checked again until it passes, one such day a run, and newer days that pass clear nothing', async () => {
  const w = new World();
  let checks: string[] = [];
  const log = (l: string): void => {
    const day = /state of [0-9a-f]+ \((\d{4}-\d{2}-\d{2})\) (restored|could not be restored)/.exec(l);
    if (day) checks.push(`${day[1]} ${day[2] === 'restored' ? 'ok' : 'failed'}`);
  };
  const run = async (now: string, previous?: VersionsMarker): Promise<VersionsMarker> => {
    checks = [];
    return w.run(now, previous ? carried(previous) : undefined, { log });
  };
  const state = (m: VersionsMarker): unknown => [m.ok, m.restore_check!.day, m.restore_check!.ok, m.restore_failed.map((f) => f.day)];
  // Each day rewrites the one event day, so its own archive alone holds its state.
  await w.commit('2026-12-01T10:00:00Z', { '2026-12-01': 'a' });
  const first = await run('2026-12-02T00:31:00Z');
  assert.deepEqual([first.restore_check!.ok, first.restore_failed], [true, []]);
  turn(w, '2026-12-01');
  await w.commit('2026-12-02T10:00:00Z', { '2026-12-01': 'b' });
  await w.commit('2026-12-03T10:00:00Z', { '2026-12-01': 'c' });
  // A marker on record with a failed day 1.
  const failedFirst: VersionsMarker = { ...first, restore_check: { ...first.restore_check!, ok: false, error: 'no' } };
  // A marker from before restore_failed names its failed day in restore_check alone.
  const { restore_failed: _, ...older } = failedFirst;
  assert.deepEqual(parseVersionsMarker(JSON.parse(JSON.stringify(older)) as object).restore_failed.map((f) => f.day), ['2026-12-01']);
  // Day 2 is sealed and its archive then turns unreadable too: both days stay.
  const upload = w.io.upload;
  w.io.upload = (tag, file) => {
    upload(tag, file);
    if (basename(file) === 'versions-2026-12-02.manifest.json') turn(w, '2026-12-02');
  };
  const two = await run('2026-12-03T00:31:00Z', older as VersionsMarker);
  assert.deepEqual(checks, ['2026-12-02 failed', '2026-12-01 failed']);
  assert.deepEqual(state(two), [false, '2026-12-01', false, ['2026-12-01', '2026-12-02']]);
  // Day 3 passes: neither of the two is forgotten, and one of them is checked beside it.
  const three = await run('2026-12-04T00:31:00Z', two);
  assert.deepEqual(checks, ['2026-12-03 ok', '2026-12-01 failed']);
  assert.deepEqual(state(three), [false, '2026-12-02', false, ['2026-12-02', '2026-12-01']]);
  assert.match(three.failed!, /^restore check of 2026-12-02: /);
  turn(w, '2026-12-02', true);
  const four = await run('2026-12-04T06:31:00Z', three);
  assert.deepEqual(checks, ['2026-12-02 ok'], 'no new day: the one earlier day');
  assert.deepEqual(state(four), [false, '2026-12-01', false, ['2026-12-01']]);
  turn(w, '2026-12-01', true);
  const five = await run('2026-12-04T09:00:00Z', four);
  assert.deepEqual(state(five), [true, '2026-12-01', true, []]);
  assert.equal(five.failed, null);
});

test('restore: a daily backup that cannot be read is passed over for the versions, and a member is taken only when it gives its address', async () => {
  const w = new World();
  await w.commit('2026-12-01T09:00:00Z', { '2026-11-30': 'old', '2026-12-01': 'a' });
  const end = await w.commit('2026-12-02T10:00:00Z', { '2026-12-02': 'b' });
  w.daily('2026-12-02');
  await w.run('2026-12-03T00:31:00Z');
  const restored = async (): Promise<string> => {
    const lines: string[] = [];
    assert.equal(stateOf(w, await membersAt(w.io, { commit: end }, (l) => lines.push(l))).commit, end);
    return lines.join('\n');
  };
  assert.match(await restored(), /^data commit .*\n2 of 3 blob\(s\) from state-2026-12\/state-2026-12-02\.tar\.zst\n/);
  // A member whose bytes are another blob's is not taken for the blob its name says.
  const held = { [casKey(version('old').blob)]: version('a').gz, [casKey(version('a').blob)]: version('a').gz };
  w.asset('state-2026-12', 'state-2026-12-02.tar.zst', compressBackup(writeTar(new Map(Object.entries(held)))));
  assert.match(await restored(), /\n1 of 3 blob\(s\) from state-2026-12\/.*\n1 blob\(s\) from the versions of 2026-12-02\n1 blob\(s\) from the versions of 2026-12-01/);
  // An archive that does not unpack, and one GitHub does not give: all of it from the versions.
  w.asset('state-2026-12', 'state-2026-12-02.tar.zst', Buffer.from('not an archive'));
  assert.match(await restored(), /\nstate-2026-12\/state-2026-12-02\.tar\.zst could not be read: .*\n1 blob\(s\) from the versions of 2026-12-02\n2 blob\(s\) from the versions of 2026-12-01/);
  const download = w.io.download;
  w.io.download = (tag, name) => {
    if (tag === 'state-2026-12') throw new Error('HTTP 502');
    return download(tag, name);
  };
  assert.match(await restored(), /could not be read: HTTP 502/);
  // With no versions either, the failure says why the backup gave nothing.
  w.releases.delete(versionsTag('2026-12-01'));
  await assert.rejects(membersAt(w.io, { commit: end }), /3 of 3 blob\(s\) could not be read from any Release.*; state-2026-12\/state-2026-12-02\.tar\.zst could not be read: HTTP 502/);
});

test('versions marker file: written under another name and renamed, never written over in place', async () => {
  const w = new World();
  await w.commit('2026-12-01T10:00:00Z', { '2026-12-01': 'a' });
  const m = await w.run('2026-12-02T00:31:00Z');
  const dir = join(tmp('marker'), 'out');
  const file = join(dir, VERSIONS_MARKER.file);
  writeVersionsMarker(dir, { ...m, through: null });
  // A second name for the file as it is: a write in place would change it too.
  const before = join(dir, 'before');
  linkSync(file, before);
  writeVersionsMarker(dir, m);
  assert.equal((JSON.parse(readFileSync(file, 'utf8')) as VersionsMarker).through, '2026-12-01');
  assert.equal((JSON.parse(readFileSync(before, 'utf8')) as VersionsMarker).through, null);
  assert.deepEqual(readdirSync(dir).sort(), ['before', VERSIONS_MARKER.file]);
});

test('versions download: a retried gh release download starts without the file the failed attempt left', () => {
  const dir = tmp('gh');
  // gh as it behaves: the first attempt is cut with half the file written, and none writes over a file.
  writeFileSync(
    join(dir, 'gh'),
    `#!/bin/sh
for a; do out="$a"; done
if [ -e "$out" ]; then echo "$out already exists (use --clobber to overwrite file)" >&2; exit 1; fi
if [ ! -e "${dir}/tried" ]; then : > "${dir}/tried"; printf half > "$out"; echo "read tcp: connection reset by peer" >&2; exit 1; fi
printf whole > "$out"
`,
  );
  chmodSync(join(dir, 'gh'), 0o755);
  const path = process.env.PATH;
  const error = console.error;
  // The stand-in only: no other gh is on this path.
  process.env.PATH = `${dir}:/usr/bin:/bin`;
  console.error = () => {};
  try {
    assert.equal(githubVersionsIo('t', 'o/r').download('state-2026-12', 'x.tar.zst').toString(), 'whole');
  } finally {
    process.env.PATH = path;
    console.error = error;
  }
});

test('versions marker and summary: what failed is one bounded line, with no workflow command and no markdown of its own', async () => {
  const text = `gh failed\n::error::x ##[group]y @someone <img> [z](https://example.com)\r\n${'long '.repeat(400)}`;
  const oneLine = (s: string, max: number): void => {
    assert.ok(s.length <= max, `${s.length}`);
    assert.doesNotMatch(s, /[\r\n]|##\[/);
  };
  const w = new World();
  for (let i = 0; i < 10; i++) await w.commit(`${dayOf('2026-12-01', i)}T10:00:00Z`, { [dayOf('2026-12-01', i)]: `d${i}` });
  const download = w.io.download;
  w.io.download = (tag, name) => {
    if (name.endsWith('.tar.zst')) throw new Error(text);
    return download(tag, name);
  };
  w.io.publish = () => {
    throw new Error(text);
  };
  const m = await w.run('2026-12-11T00:31:00Z');
  oneLine(m.restore_check!.error!, 500);
  oneLine(m.failed!, 500);
  assert.equal(m.publish_failed.length, 1);
  oneLine(m.publish_failed[0]!.error, 300);
  w.io.commitBefore = async () => {
    throw new Error(text);
  };
  const stopped = await w.run('2026-12-12T00:31:00Z', carried(m));
  assert.match(stopped.failed!, /^2026-12-11: gh failed /);
  oneLine(stopped.failed!, 500);
  const summary = versionsSummary({ ...stopped, failed: text }, 0.25);
  oneLine(summary.line, 8_000);
  assert.match(summary.line, /^state versions: sealed 0 day\(s\); through 2026-12-10, 1 day\(s\) pending; FAILED gh failed .*; peak memory 0\.3 GB$/);
  const [heading, blank, body, end] = summary.markdown.split('\n');
  assert.deepEqual([heading, blank, end, summary.markdown.split('\n').length], ['### State versions', '', '', 4]);
  assert.match(body!, /@\u200bsomeone &lt;img&gt; &#91;z&#93;\(https:\u200b\/\/example\.com\)/);
});

test('a manifest that a restore could not rely on is refused', async () => {
  const w = new World();
  await w.commit('2026-12-01T10:00:00Z', { '2026-12-01': 'a' });
  await w.run('2026-12-02T00:31:00Z');
  const good = w.manifest('2026-12-01');
  assert.deepEqual([good.format, good.kind, good.repo, good.built.node, good.built.zstd_level, good.built.window_log], [1, 'state-versions', 'TheShelterApp/earthquakes-feed', process.version, 19, 27]);
  const refused = (change: (m: VersionsManifest) => void, why: RegExp): void => {
    const m = structuredClone(good);
    change(m);
    assert.throws(() => parseVersionsManifest(JSON.stringify(m)), why);
  };
  refused((m) => ((m as { format: number }).format = 2), /format/);
  refused((m) => (m.parts[0]!.sha256 = 'x'), /parts/);
  refused((m) => (m.blobs[0]!.part = 2), /the row of/);
  refused((m) => (m.blobs[0]!.sha256 = null), /the row of/);
  refused((m) => (m.to_commit = 'main'), /to_commit/);
  refused((m) => (m.to_generation = undefined), /to_generation/);
});

test('scripts/state-restore.ts: one of an archive, --at, --commit or --blob, each checked before anything is read', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const run = (...args: string[]): { status: number | null; err: string } => {
    const r = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/state-restore.ts', ...args], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME } });
    return { status: r.status, err: r.stderr };
  };
  for (const args of [[], ['--out', 'x'], ['--blob', 'abc'], ['--commit', 'main'], ['--at', '2026-12-02T10:03Z', '--commit', 'a'.repeat(40)]]) {
    const r = run(...args);
    assert.deepEqual([r.status, /^usage: state-restore\.ts/.test(r.err)], [3, true], args.join(' '));
  }
  assert.match(run('--at', 'yesterday').err, /not a UTC time like 2026-11-20T14:35Z/);
});

test('zstd reads a versions archive with its default window', (t) => {
  if (spawnSync('zstd', ['--version']).status !== 0) return t.skip('no zstd on this machine');
  const rows = versionsOf([{ oid: 'a'.repeat(40), at: '', text: serializeGeneration({ ...emptyGeneration(), days: { '2026-12-01': { sha256: sha256Hex(version('a').text), bytes: version('a').text.length, nodes: 20, blob: version('a').blob, blob_bytes: version('a').gz.length } } }) }], null).rows;
  const f = join(tmp('zstd'), 'x.tar.zst');
  writeFileSync(f, packPart(1, rows, () => 0, new Map([[version('a').blob, version('a').gz]])));
  assert.match(execFileSync('zstd', ['-dc', f]).toString('latin1'), /v\/2026-12-01\/00000-/);
  assert.equal(parseGeneration(serializeGeneration(emptyGeneration())).head_seq, 0);
});

test('workflows: state-backup.yml copies the versions in a second step with its own limit and marker, whatever became of the first', () => {
  const yml = readFileSync(fileURLToPath(new URL('../.github/workflows/state-backup.yml', import.meta.url)), 'utf8');
  const step = yml.slice(yml.indexOf('- name: Copy the versions between the midnights'));
  assert.match(step, /^- name: .*\n {8}if: \$\{\{ !cancelled\(\) \}\}\n {8}timeout-minutes: 45\n/);
  assert.ok(Number(/timeout-minutes: (\d+)/.exec(yml)![1]) >= 75, 'the job has room for both');
  assert.ok(yml.indexOf('name: state-backup\n          path:') < yml.indexOf('- name: Copy the versions'), 'the daily backup\'s marker is uploaded before the versions are copied');
  assert.match(step, new RegExp(`if: always\\(\\)\\n {8}with:\\n {10}name: ${VERSIONS_MARKER.artifact}\\n {10}path: state-versions-out/${VERSIONS_MARKER.file}\\n {10}if-no-files-found: ignore\\n {10}retention-days: ${VERSIONS_MARKER.retentionDays}\\n`));
  assert.match(step, /STATE_VERSIONS_MARKER_DIR: state-versions-out\n/);
});
