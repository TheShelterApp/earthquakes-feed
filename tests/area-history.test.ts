import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { generateEd25519, generateEd25519KeyMaterial } from '@theshelter/signing';
import {
  AREA_HISTORY_FILE,
  MAX_INDEX_BYTES,
  REFRESH_MS,
  RETRY_MS,
  asPointer,
  checkIndex,
  githubSource,
  isDue,
  readAreaHistory,
  refreshAreaHistory,
  type AreaHistorySource,
  type AreaHistoryState,
} from '../src/area-history.js';
import { buildManifestV2, manifestV2Bytes, sha256Hex, signManifestV2, verifyManifestV2, type AreaHistoryPointer, type ManifestV1 } from '../src/manifest-v2.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const NOW = Date.parse('2027-01-02T00:00:00Z');
const MIN = 60_000;
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
// The shape of region-tiles stats/index.json.
const index = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    schemaVersion: 1,
    countries: { ABW: 3, JPN: 41_000 },
    filePath: 'adm0/{ISO3}.json',
    files: { ABW: { sha256: '1'.repeat(64), bytes: 3619 }, JPN: { sha256: '2'.repeat(64), bytes: 7476 } },
    ...over,
  });
const pointerOf = (commit: string, text: string): AreaHistoryPointer => ({ commit, index_sha256: sha256Hex(enc(text)), index_bytes: enc(text).byteLength });

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'area-history-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function keep(root: string, state: unknown): void {
  const f = join(root, AREA_HISTORY_FILE);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, typeof state === 'string' ? state : JSON.stringify(state));
}
/** A source that counts its requests. */
function source(commit: string | Error, body: string | Error): AreaHistorySource & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    mainCommit: async () => {
      asked.push('commit');
      if (commit instanceof Error) throw commit;
      return commit;
    },
    indexAt: async (at) => {
      asked.push(`index@${at}`);
      if (body instanceof Error) throw body;
      return enc(body);
    },
  };
}
async function serve(t: TestContext, handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

test('the pointer names the commit of main and the sha256 and size of exactly the index bytes at it', async (t) => {
  const root = tempDir(t);
  const text = index({ note: 'é' }); // bytes, not characters
  const src = source(A, text);
  const r = await refreshAreaHistory(root, NOW, src);
  assert.deepEqual(r, { state: { asked_at: NOW, ok: true, pointer: pointerOf(A, text) }, asked: true });
  assert.deepEqual(src.asked, ['commit', `index@${A}`]);
  assert.deepEqual(readAreaHistory(root), r.state, 'kept in the data checkout');
});

test('a kept answer is used for 6 hours, and a new commit is read then', async (t) => {
  const root = tempDir(t);
  await refreshAreaHistory(root, NOW, source(A, index()));
  const next = index({ until: '2027-01-23' });
  const src = source(B, next);
  assert.equal((await refreshAreaHistory(root, NOW + REFRESH_MS - 1, src)).asked, false);
  assert.deepEqual(src.asked, []);
  const r = await refreshAreaHistory(root, NOW + REFRESH_MS, src);
  assert.deepEqual(r.state.pointer, pointerOf(B, next));
});

test('the requests of a day of 5-minute runs: 4 for the commit and none for an index already read; 24 while every attempt fails', async (t) => {
  const day = async (src: ReturnType<typeof source>): Promise<string[]> => {
    const root = tempDir(t);
    keep(root, { asked_at: NOW, ok: true, pointer: pointerOf(A, index()) });
    await refreshAreaHistory(root, NOW + REFRESH_MS, src); // into the steady state
    src.asked.length = 0;
    for (let i = 1; i <= 288; i++) await refreshAreaHistory(root, NOW + REFRESH_MS + i * 5 * MIN, src);
    return src.asked;
  };
  assert.deepEqual(await day(source(A, index())), Array(4).fill('commit'));
  assert.deepEqual(await day(source(new Error('HTTP 503'), index())), Array(24).fill('commit'));
  assert.equal((await day(source(B, '{}'))).length, 48);
});

test('a failed read or an unusable index keeps the last good pointer and waits an hour; without one there is none', async (t) => {
  const cases: [string, ReturnType<typeof source>, RegExp][] = [
    ['no commit', source(new Error('HTTP 403: rate limit'), index()), /rate limit/],
    ['a branch, not a commit', source('main', index()), /not a full git sha/],
    ['a short sha', source(B.slice(0, 7), index()), /not a full git sha/],
    ['no index', source(B, new Error('HTTP 404')), /404/],
    ['not JSON', source(B, '{"files":'), /JSON/],
    ['not an object', source(B, '[]'), /no files map/],
    ['no files', source(B, index({ files: undefined })), /no files map/],
    ['the older index, whose files is a path pattern', source(B, index({ files: 'adm0/{ISO3}.json' })), /no files map/],
    ['files is a list', source(B, index({ files: [] })), /no files map/],
    ['empty files', source(B, index({ files: {} })), /is empty/],
    ['an entry without a sha256', source(B, index({ files: { ABW: { bytes: 1 } } })), /malformed entry: "ABW"/],
    ['an entry without a size', source(B, index({ files: { ABW: { sha256: '1'.repeat(64), bytes: 0 } } })), /malformed entry/],
    ['an id that is no country', source(B, index({ files: { '../x': { sha256: '1'.repeat(64), bytes: 1 } } })), /malformed entry/],
    ['too large', source(B, index({ pad: 'x'.repeat(MAX_INDEX_BYTES) })), /over 262144 bytes/],
  ];
  const good = pointerOf(A, index());
  for (const [name, src, why] of cases) {
    for (const pointer of [good, null]) {
      const root = tempDir(t);
      if (pointer) keep(root, { asked_at: NOW - REFRESH_MS, ok: true, pointer });
      const r = await refreshAreaHistory(root, NOW, src);
      assert.deepEqual(r.state, { asked_at: NOW, ok: false, pointer }, name);
      assert.match(String(r.error), why, name);
      assert.deepEqual(readAreaHistory(root), r.state, name);
      assert.equal(isDue(r.state, NOW + RETRY_MS - 1), false, name);
      assert.equal(isDue(r.state, NOW + RETRY_MS), true, name);
    }
  }
});

test('a damaged kept file never reaches the manifest and is asked for again; a time in the future holds nothing back', async (t) => {
  const good = pointerOf(A, index());
  const bad: unknown[] = [null, 'x', [], { ...good, commit: 'main' }, { ...good, index_sha256: 'x' }, { ...good, index_bytes: 0 }, { ...good, index_bytes: 1.5 }, { ...good, index_bytes: MAX_INDEX_BYTES + 1 }];
  for (const p of bad) assert.equal(asPointer(p), null, JSON.stringify(p));
  assert.deepEqual(asPointer({ ...good, extra: 1 }), good, 'only the three fields');
  for (const kept of ['{', 'null', '[]', '{"asked_at":"x","ok":1}', { asked_at: NOW, ok: true, pointer: { ...good, commit: 'main' } }]) {
    const root = tempDir(t);
    keep(root, kept);
    assert.equal(readAreaHistory(root).pointer, null);
    assert.equal(isDue(readAreaHistory(root), NOW + RETRY_MS), true);
  }
  const ahead: AreaHistoryState = { asked_at: NOW + 1, ok: true, pointer: good };
  assert.equal(isDue(ahead, NOW), true);
  assert.doesNotThrow(() => checkIndex(enc(index())));
});

test('the raw read is at the commit, bounded in bytes and time, and carries no token', async (t) => {
  const seen: { url: string | undefined; auth: string | undefined }[] = [];
  let mode: 'ok' | 'large' | 'slow' | 'gone' = 'ok';
  const base = await serve(t, (req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization });
    if (mode === 'slow') return void res.write('{');
    if (mode === 'gone') return void res.writeHead(404).end('404: Not Found');
    res.end(mode === 'large' ? 'x'.repeat(MAX_INDEX_BYTES + 1) : index());
  });
  const src = githubSource(base, 2_000);
  assert.deepEqual(Buffer.from(await src.indexAt(A)).toString(), index());
  assert.deepEqual(seen, [{ url: `/TheShelterApp/region-tiles/${A}/stats/index.json`, auth: undefined }]);
  mode = 'large';
  await assert.rejects(src.indexAt(A), /body over 262144 bytes/);
  mode = 'gone';
  await assert.rejects(src.indexAt(A), /HTTP 404/);
  mode = 'slow';
  await assert.rejects(githubSource(base, 200).indexAt(A), /abort/i);
});

test('a gh that does not answer is stopped at the deadline', async (t) => {
  const bin = tempDir(t);
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexec sleep 30\n');
  chmodSync(join(bin, 'gh'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${path ?? ''}`;
  t.after(() => (process.env.PATH = path));
  const started = performance.now();
  await assert.rejects(githubSource(undefined, 300).mainCommit());
  assert.ok(performance.now() - started < 15_000);
});

// ---- The manifest ----

const COMMIT = '9c1e0d3b5e5f4b0c8f6d1c1d0a2b3c4d5e6f7a8b';
const v1: ManifestV1 = {
  schema_version: 1,
  generated: 1_757_066_520_000,
  generated_iso: '2025-09-05T10:02:00.000Z',
  head_seq: 1,
  event_count: 0,
  freshness: { expected_interval_seconds: 300, stale_after_seconds: 1800 },
  data_repo: 'TheShelterApp/earthquakes-feed',
  jsdelivr_base: 'https://cdn.jsdelivr.net/gh/TheShelterApp/earthquakes-feed@data',
  data_commit: null,
  summaries: {},
  partitions: [],
  archives: [],
};
const build = (areaHistory?: AreaHistoryPointer | null) => buildManifestV2({ v1, dataCommit: COMMIT, read: () => new Uint8Array(0), ...(areaHistory === undefined ? {} : { areaHistory }) });

test('area_history is signed with the manifest and valid under its schema; without a pointer the field is left out', async () => {
  const p = pointerOf(A, index());
  const m = build(p);
  assert.deepEqual(m.area_history, p);
  const { signer, verifier } = await generateEd25519('feed-test', 'feed');
  assert.deepEqual((await verifyManifestV2(await signManifestV2(m, signer), verifier)).area_history, p);

  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  const schema = JSON.parse(readFileSync('schema/manifest-v2.schema.json', 'utf8')) as { properties: { area_history: { properties: { index_bytes: { maximum: number } } } } };
  const validate = ajv.compile(schema);
  assert.equal(validate(m), true, ajv.errorsText(validate.errors));
  for (const bad of [{ commit: 'main' }, { commit: A.slice(1) }, { index_sha256: 'x' }, { index_bytes: 0 }, { index_bytes: '1' }]) {
    assert.equal(validate({ ...m, area_history: { ...p, ...bad } }), false, JSON.stringify(bad));
  }
  assert.equal(validate({ ...m, area_history: null }), false, 'absent, never null');
  assert.equal(schema.properties.area_history.properties.index_bytes.maximum, MAX_INDEX_BYTES);

  for (const none of [build(), build(null)]) {
    assert.ok(!('area_history' in none));
    assert.equal(validate(none), true, ajv.errorsText(validate.errors));
  }
  const { area_history: _pointer, ...rest } = m;
  assert.deepEqual(build(), rest, 'every other field is what it was');
  assert.ok(manifestV2Bytes(m).byteLength - manifestV2Bytes(build()).byteLength < 250, 'under 250 bytes of payload');
});

/** Runs a script of src/ with the fixtures' environment, this process serving its requests meanwhile. */
async function runScript(script: string, env: NodeJS.ProcessEnv): Promise<{ status: number | null; log: string }> {
  const child = spawn(process.execPath, ['--import', 'tsx', script], { cwd: new URL('..', import.meta.url), env: { ...process.env, ...env } });
  let log = '';
  child.stdout.on('data', (d: Buffer) => (log += d.toString()));
  child.stderr.on('data', (d: Buffer) => (log += d.toString()));
  const status = await new Promise<number | null>((ok) => child.on('close', ok));
  return { status, log };
}

test('the steps: the pointer is asked for through gh, kept in the data checkout and signed; a failure leaves the run green and the pointer as it was', async (t) => {
  const root = tempDir(t);
  const data = join(root, 'data');
  const pub = join(root, 'public');
  const bin = join(root, 'bin');
  for (const d of [data, bin, join(pub, 'v1')]) mkdirSync(d, { recursive: true });
  writeFileSync(join(pub, 'v1', 'manifest.json'), JSON.stringify(v1));
  // A `gh` that records its arguments and answers what GH_ANSWER says, or fails without it.
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${join(root, 'gh.log')}"\n[ -n "$GH_ANSWER" ] || { echo 'gh: HTTP 503' >&2; exit 1; }\nprintf %s "$GH_ANSWER"\n`);
  chmodSync(join(bin, 'gh'), 0o755);
  let raw = 0;
  const base = await serve(t, (_req, res) => {
    raw++;
    res.end(index());
  });
  const ask = (answer: string) => runScript('src/area-history.ts', { PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`, DATA_DIR: data, GH_ANSWER: answer, AREA_HISTORY_RAW_BASE: base });
  const material = await generateEd25519KeyMaterial('feed-test');
  const signed = async (): Promise<Record<string, unknown>> => {
    const r = await runScript('src/sign-manifest.ts', { FEED_SIGNING_KEY: material.privateKeyPkcs8Base64, FEED_SIGNING_KID: 'feed-test', DATA_COMMIT: COMMIT, DATA_DIR: data, PUBLIC_DIR: pub, GITHUB_OUTPUT: '', TILES_POINTER: '', R2_PUBLIC_BASE: '' });
    assert.equal(r.status, 0, r.log);
    const env = JSON.parse(readFileSync(join(pub, 'v2', 'manifest.json'), 'utf8')) as { payload: string };
    return JSON.parse(Buffer.from(env.payload, 'base64').toString('utf8')) as Record<string, unknown>;
  };

  // Nothing kept and no answer: green, a warning, no field.
  let r = await ask('');
  assert.equal(r.status, 0, r.log);
  assert.match(r.log, /::warning::area-history: .*the kept pointer stays: none/);
  assert.ok(!('area_history' in (await signed())));

  // An answer: kept and signed.
  rmSync(join(data, AREA_HISTORY_FILE));
  r = await ask(A);
  assert.equal(r.status, 0, r.log);
  assert.doesNotMatch(r.log, /::warning::/);
  assert.match(readFileSync(join(root, 'gh.log'), 'utf8'), /^api -H Accept: application\/vnd\.github\.sha repos\/TheShelterApp\/region-tiles\/commits\/heads\/main$/m);
  assert.deepEqual((await signed())['area_history'], pointerOf(A, index()));
  assert.equal(raw, 1);

  // The next run asks nothing.
  const calls = readFileSync(join(root, 'gh.log'), 'utf8');
  r = await ask(B);
  assert.equal(r.status, 0, r.log);
  assert.equal(readFileSync(join(root, 'gh.log'), 'utf8'), calls);
  assert.equal(raw, 1);

  // 6 hours later the host is down: green, and the same pointer is signed.
  keep(data, { ...readAreaHistory(data), asked_at: Date.now() - REFRESH_MS });
  r = await ask('');
  assert.equal(r.status, 0, r.log);
  assert.match(r.log, /::warning::area-history: .*the kept pointer stays: aaaaaaaa/);
  assert.deepEqual((await signed())['area_history'], pointerOf(A, index()));

  // A kept pointer that is no longer well formed: the manifest is signed without it.
  keep(data, { asked_at: Date.now(), ok: true, pointer: { ...pointerOf(A, index()), commit: 'main' } });
  assert.ok(!('area_history' in (await signed())));
  assert.ok(existsSync(join(pub, 'v2', 'manifest.json')));
});

test('workflow: the pointer is asked for before the derive commit, without the signing key, and never fails the job', () => {
  const action = readFileSync('.github/actions/derive-publish/action.yml', 'utf8');
  const at = (name: string): number => {
    const i = action.indexOf(`- name: ${name}`);
    assert.ok(i > 0, name);
    return i;
  };
  const step = action.slice(at('Area history pointer'), at('Commit & push derived views'));
  assert.ok(at('Derive views') < at('Area history pointer'), 'after the reset and the derive');
  assert.match(step, /\n {8}GH_TOKEN: \$\{\{ github\.token \}\}\n {6}run: \|\n {8}npx --no-install tsx src\/area-history\.ts \|\| echo '::warning::[^'\n]*'\n/);
  assert.doesNotMatch(step, /FEED_SIGNING|inputs\./);
});
