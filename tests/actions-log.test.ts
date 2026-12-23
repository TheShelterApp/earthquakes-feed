import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { annotation } from '../scripts/reconcile.mjs';
import { LOG_LINE_CHARS, LOG_TEXT_CHARS, MARKER_LINE_CHARS, annotate, crashText, errorLine, logSafe, markerText } from '../src/actions-log.js';
import { nodeToFeature } from '../src/bitemporal.js';
import { recordFailure as backfillFailure, type ProviderCursor } from '../src/backfill-cursor.js';
import { breakerPlan, updateBreakers } from '../src/breaker.js';
import { dataPaths } from '../src/config.js';
import { Resolver } from '../src/dedup.js';
import { emptyGeneration, writeGeneration } from '../src/event-map-store.js';
import { newSourceCursor, recordFailure as firstSolutionsFailure } from '../src/first-solutions-cursor.js';
import { fetchRange } from '../src/history-fetch.js';
import { fetchProvider, loadRegistry } from '../src/providers.js';
import type { EventNode, RawObs } from '../src/types.js';

// src/actions-log.ts: what a run prints and what its marker files hold is one bounded line per text, and never a
// workflow command unless this repository wrote it.

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const TSX = import.meta.resolve('tsx');
const registry = loadRegistry(join(ROOT, 'providers/registry.json'));
const cfg = (id: string) => registry.find((p) => p.id === id)!;
const DAY = 86_400_000;

/** A line the runner reads as a command: `::name` after white space, or `##[` anywhere. */
const isCommand = (l: string): boolean => /^\s*::/.test(l) || l.includes('##[');
const lines = (text: string): string[] => text.split(/\r\n|[\r\n]/).filter((l) => l !== '');
/** The commands of an output, without the annotations this repository writes. */
const strayCommands = (text: string): string[] => lines(text).filter((l) => isCommand(l) && !/^::(error|warning|notice)( title=[^:]*)?::/.test(l));

const TEXTS = [
  'first\n::add-mask::true',
  'first\r::error::x',
  'a\r\n  ::stop-commands::x',
  '::error::x',
  '  ::warning title=t::x',
  'tail ##[stop-commands]x',
  '##[error]x',
  'a\u2028::error::x\u2029b\u0085c\u0000d',
];

test('logSafe: one line without a workflow command, whatever the text holds; plain text and its indentation stay', () => {
  for (const t of TEXTS) {
    const s = logSafe(t);
    assert.doesNotMatch(s, /[\p{Cc}\p{Zl}\p{Zp}]/u, JSON.stringify(t));
    assert.equal(isCommand(s), false, JSON.stringify(s));
  }
  assert.equal(logSafe('first\n  second\t\tthird\n'), 'first second third');
  assert.equal(logSafe('  sweep usgs:updated: since 2026-12-01T00:00:00Z, 3  rows'), '  sweep usgs:updated: since 2026-12-01T00:00:00Z, 3  rows');
  assert.equal(logSafe('a::b #1 [x] 50%'), 'a::b #1 [x] 50%');
  assert.equal(logSafe('x'.repeat(2_000)).length, LOG_TEXT_CHARS);
  assert.equal(logSafe('abc\u{1F30B}', 4), 'abc', 'never half of a surrogate pair');
  assert.equal(logSafe(null), 'null');
  assert.equal(errorLine(new Error('a\nb')), 'a b');
  assert.equal(errorLine('a\nb'), 'a b');
});

test('annotate: the line of scripts/reconcile.mjs annotation() for a one-line text; a longer text is one annotation', () => {
  const table: [('error' | 'warning' | 'notice'), string, string | undefined][] = [
    ['warning', '100% of a: b, c', 'P3 a:b, c 5%'],
    ['error', 'boards unreadable', undefined],
    ['notice', 'a::b — "x" [y] é', 'State persist'],
    ['warning', '', undefined],
  ];
  for (const [level, message, title] of table) assert.equal(annotate(level, message, title), annotation(level, title ?? null, message));
  for (const t of TEXTS) {
    const l = annotate('warning', t, t);
    assert.equal(lines(l).length, 1);
    assert.match(l, /^::warning title=/);
    assert.equal(l.includes('##['), false);
  }
  assert.ok(annotate('error', 'x'.repeat(100_000)).length <= LOG_LINE_CHARS + 20);
});

test('markerText: one line per block; crashText: every line of an error with its stack is plain text', () => {
  assert.equal(markerText(['a\n::error::x', 'b']), 'a ::error::x\nb\n');
  assert.equal(markerText([]), '');
  for (const l of lines(markerText([...TEXTS, 'y'.repeat(10_000)]))) assert.ok(!isCommand(l) && l.length <= MARKER_LINE_CHARS, l);
  const err = new Error('a\n::add-mask::true\nb ##[group]x', { cause: new Error('c\n  ::error::y') });
  const text = crashText('run failed:', err);
  assert.match(text, /^run failed: Error: a\n/);
  assert.match(text, /\n {4}at /);
  assert.deepEqual(lines(text).filter(isCommand), []);
});

test('no file of src writes a workflow command by hand; the programs that ask sources print through logLine', () => {
  const code = (f: string): string => readFileSync(join(ROOT, 'src', f), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\/?\*)/.test(l)).join('\n');
  const files = readdirSync(join(ROOT, 'src')).filter((f) => f.endsWith('.ts') && f !== 'actions-log.ts');
  assert.ok(files.length > 50);
  for (const f of files) {
    assert.doesNotMatch(code(f), /[`'"]\s*::/, `${f}: a string that starts with "::" (use annotate)`);
    assert.doesNotMatch(code(f), /##\[/, f);
    // logLine turns an annotation into plain text: a callback that gets annotations is not logLine.
    if (/(?<!\.)\blog\(annotate\(/.test(code(f))) assert.doesNotMatch(code(f), /log: logLine\b/, f);
  }
  for (const f of ['aggregate.ts', 'backfill.ts', 'first-solutions-collect.ts', 'history.ts', 'remediate.ts', 'remerge-archives.ts']) {
    assert.doesNotMatch(code(f), /console\.log\(\s*(`|[a-z])(?!nnotate\()/, `${f}: a plain line printed without logLine`);
  }
  // The markers a workflow step prints are written through markerText.
  for (const f of files) for (const m of code(f).matchAll(/blocked\.txt'\)?, (\w+)/g)) assert.equal(m[1], 'markerText', f);
});

// --- Where the text enters the state ---------------------------------------------------------------------------------

test('a source\'s error is one bounded line in its status, in the breaker state and in the cursors', async () => {
  const long = `${'x'.repeat(5_000)}`;
  for (const id of ['geofon', 'kagsr']) {
    const p = cfg(id);
    const original = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error(`no route\n::error::x ${long}`);
    };
    try {
      const { status } = await fetchProvider({ ...p, timeoutMs: 1_000 }, Date.now(), async () => {
        throw new Error(`no route\n::error::x ${long}`);
      });
      assert.equal(status.ok, false);
      assert.equal(lines(status.error!).length, 1, id);
      assert.ok(status.error!.length <= LOG_TEXT_CHARS, id);
    } finally {
      globalThis.fetch = original;
    }
  }
  const tracked = cfg('kagsr');
  const status = { ok: false, error: 'fetch failed\n::error::x' };
  const { index } = updateBreakers({}, [{ provider: 'kagsr', obs: [], status }], { skipped: {}, probing: [] }, [tracked], Date.now(), 1);
  assert.equal(index['kagsr']!.lastError, 'fetch failed ::error::x');
  // An entry stored earlier is cleaned where it is read.
  const open = { failures: 9, lastError: 'fetch failed\n::error::x', openSinceMs: 1, opens: 1, skipRuns: 1, nextProbeMs: Date.now() + DAY };
  assert.match(breakerPlan({ kagsr: open }, [tracked], Date.now()).skipped['kagsr']!.error!, /\(last: fetch failed ::error::x\)$/);

  const walk: ProviderCursor = { filledBackTo: '2026-01-01', windowDays: 4, lastCount: 0, failures: 0, done: false } as ProviderCursor;
  backfillFailure(walk, `a\n::error::x ##[group] ${long}`, '2026-12-01T00:00:00.000Z');
  assert.equal(lines(walk.lastError!).length, 1);
  assert.ok(!isCommand(walk.lastError!) && walk.lastError!.length <= 300);
  const fs = newSourceCursor();
  firstSolutionsFailure(fs, 'a\n::error::x ##[group]', '2026-12-01T00:00:00.000Z');
  assert.ok(lines(fs.lastError!).length === 1 && !isCommand(fs.lastError!));
});

test('history: an answer that cannot be read fails the range with one line', async () => {
  const r = await fetchRange(cfg('usgs'), Date.UTC(2020, 0, 1), Date.UTC(2020, 1, 1), {
    limit: 100,
    minMagnitude: null,
    spacingMs: 0,
    timeoutMs: 1_000,
    fetcher: async (url) => ({ status: 200, body: url.includes('/count') ? '{"count":1}' : 'x\n::error::y', latencyMs: 1, retryAfterMs: null }),
    sleep: async () => {},
  });
  assert.ok(!r.ok);
  assert.match(r.error, /unreadable answer/);
  assert.equal(lines(r.error).length, 1, JSON.stringify(r.error));
});

// --- Whole runs, on a data checkout of their own and with every request answered here -------------------------------

const obs = (provider: string, id: string, eventTimeMs: number, over: Partial<RawObs> = {}): RawObs => ({
  provider, providerEventId: id, eventTimeMs, providerUpdatedMs: null, status: 'reviewed', lat: 10, lon: 20, depth: 10, mag: 5, magType: 'mb',
  place: 'test', knownAliasIds: [], fields: {}, ...over,
});

function dirOf(prefix: string): { root: string; data: string; put: (rel: string, text: string) => void } {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const data = join(root, 'data');
  mkdirSync(dataPaths(data).indexDir, { recursive: true });
  writeFileSync(dataPaths(data).head, '{"seq":0,"ingest_time":""}\n');
  writeFileSync(dataPaths(data).watermarks, '{}\n');
  writeGeneration(data, emptyGeneration());
  const put = (rel: string, text: string): void => {
    mkdirSync(dirname(join(data, rel)), { recursive: true });
    writeFileSync(join(data, rel), text);
  };
  return { root, data, put };
}

/** Run a program of src in `root` (its marker files land there); `answer` is the source of a module that sets fetch. */
function run(root: string, script: string, answer: string, env: Record<string, string>): { status: number | null; stdout: string; stderr: string } {
  writeFileSync(join(root, 'answer.mjs'), answer);
  const clean: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(clean)) if (/^(FEED_|BACKFILL_|REMEDIATION_|FIRST_SOLUTIONS_|GITHUB_|RUN_INGEST_TIME|FETCH_)/.test(k)) delete clean[k];
  return spawnSync(process.execPath, ['--import', TSX, '--import', pathToFileURL(join(root, 'answer.mjs')).href, join(ROOT, 'src', script)], {
    cwd: root,
    env: { ...clean, REGISTRY_PATH: join(root, 'registry.json'), STATS_CONFIG: join(ROOT, 'providers/stats.json'), HISTORY_CONFIG: join(ROOT, 'providers/history.json'), ...env },
    encoding: 'utf8',
    maxBuffer: 1 << 26,
  });
}
const NO_FETCH = "globalThis.fetch = async () => { throw new Error('no request expected'); };\n";

test('aggregate run: event ids, places and errors of a source, and an error stored earlier, are each printed as plain text of one line', () => {
  const { root, data, put } = dirOf('efd-log-aggregate-');
  try {
    writeFileSync(join(root, 'registry.json'), JSON.stringify({ providers: [cfg('usgs'), cfg('kagsr')] }));
    const later = Date.now() + DAY;
    put('knowledge/index/provider_breakers.json', JSON.stringify({ kagsr: { failures: 9, lastError: 'fetch failed\n::error::stored', openSinceMs: Date.now() - DAY, opens: 1, skipRuns: 9, nextProbeMs: later } }));
    // The live answer is empty, the revision sweep lists one event published late, the delete sweep is no JSON.
    const answer = `const now = Date.now();
const late = { type: 'Feature', id: 'us##[stop-commands]x', geometry: { type: 'Point', coordinates: [20, 10, 10] },
  properties: { time: now - 4 * 86400000, updated: now - 60000, mag: 5, magType: 'mb', place: 'near ##[group]y\\n::add-mask::true', status: 'reviewed', type: 'earthquake' } };
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes('includedeleted')) return new Response('z\\n::error::no');
  return new Response(JSON.stringify({ type: 'FeatureCollection', metadata: {}, features: u.includes('updatedafter') ? [late] : [] }));
};
`;
    const r = run(root, 'aggregate.ts', answer, { DATA_DIR: data });
    assert.equal(r.status, 0, r.stderr);
    const out = lines(r.stdout);
    assert.equal(out.filter((l) => /^ {2}breaker skipped kagsr: .*fetch failed ::error::stored/.test(l)).length, 1, r.stdout);
    assert.equal(out.filter((l) => /^ {2}late mint .*stop-commands\]x .*near .*add-mask::true$/.test(l)).length, 1, r.stdout);
    assert.equal(out.filter((l) => /^ {2}sweep .*UNFINISHED \(.*\), cursor stays/.test(l)).length, 1, r.stdout);
    assert.deepEqual(strayCommands(r.stdout + '\n' + r.stderr), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('remediate run: the ids of the late-ComCat lines, stored ones included, are plain text of one line, and the output `changed` is still true', () => {
  const { root, data, put } = dirOf('efd-log-remediate-');
  try {
    writeFileSync(join(root, 'registry.json'), JSON.stringify({ providers: [cfg('usgs')] }));
    const day = new Date(Date.now() - 20 * DAY).toISOString().slice(0, 10);
    const at = Date.parse(`${day}T06:00:00Z`);
    const stored = new Map<string, EventNode>();
    new Resolver(stored, new Map([['usgs', 1]]), new Map([['usgs', cfg('usgs')]]), Date.now(), { hotFloorMs: 0, merge: false }).ingest(obs('usgs', 'usgone\n::add-mask::true', at), new Date(at).toISOString());
    put(`events/${day.replaceAll('-', '/')}.ndjson`, [...stored.values()].map((n) => JSON.stringify(nodeToFeature(n))).join('\n') + '\n');
    put(`events/${new Date(at + DAY).toISOString().slice(0, 10).replaceAll('-', '/')}.ndjson`, ''); // the day after, its context
    put('knowledge/index/backfill.json', '{"providers":{}}\n');
    const git = (...args: string[]): void => void execFileSync('git', ['-C', data, '-c', 'user.name=t', '-c', 'user.email=t@example.org', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-q', '-m', 'data');
    const answer = `const row = { type: 'Feature', id: 'usnew##[stop-commands]x', geometry: { type: 'Point', coordinates: [60, 40, 10] },
  properties: { time: ${at + 3_600_000}, updated: ${at + 7_200_000}, mag: 5.5, magType: 'mb', place: 'x', status: 'reviewed', type: 'earthquake' } };
globalThis.fetch = async () => new Response(JSON.stringify({ type: 'FeatureCollection', metadata: {}, features: [row] }));
`;
    const output = join(root, 'output.txt');
    const r = run(root, 'remediate.ts', answer, { DATA_DIR: data, REMEDIATION_OUT: join(root, 'out'), REMEDIATION_DRY_RUN: '1', REMEDIATION_LATE_USGS: 'plan', REMEDIATION_LATE_USGS_RANGE: `${day}..${day}`, GITHUB_OUTPUT: output });
    assert.equal(r.status, 0, r.stderr);
    const late = lines(r.stdout).filter((l) => l.includes('would get a late_usgs edition'));
    assert.equal(late.length, 1, r.stdout);
    assert.match(late[0]!, /1 added \(usnew.*stop-commands\]x\).*1 gone upstream \(kept\) \(usgone ::add-mask::true\)/);
    assert.deepEqual(strayCommands(r.stdout + '\n' + r.stderr), []);
    assert.match(readFileSync(output, 'utf8'), /^changed=true$/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('first-solutions run: a parser message with a line break is one line in the log, in summary.json and in the cursor', () => {
  const { root, data, put } = dirOf('efd-log-first-');
  try {
    writeFileSync(join(root, 'registry.json'), JSON.stringify({ providers: registry }));
    const day = new Date(Date.now() - 40 * DAY).toISOString().slice(0, 10);
    const stored = new Map<string, EventNode>();
    new Resolver(stored, new Map([['geonet', 1]]), new Map([['geonet', cfg('geonet')]]), Date.now(), { hotFloorMs: 0, merge: false }).ingest(obs('geonet', '2026p1', Date.parse(`${day}T06:00:00Z`)), new Date().toISOString());
    put(`events/${day.replaceAll('-', '/')}.ndjson`, [...stored.values()].map((n) => JSON.stringify(nodeToFeature(n))).join('\n') + '\n');
    const out = join(root, 'out');
    const r = run(root, 'first-solutions-collect.ts', "globalThis.fetch = async () => new Response('z\\n::error::n');\n", {
      DATA_DIR: data, FIRST_SOLUTIONS_OUT: out, FIRST_SOLUTIONS_SOURCES: 'geonet', FIRST_SOLUTIONS_DAYS: day,
    });
    assert.equal(r.status, 0, r.stderr);
    const printed = lines(r.stdout).filter((l) => /^first-solutions geonet: .*, stopped: .*unreadable answer/.test(l));
    assert.equal(printed.length, 1, r.stdout);
    assert.deepEqual(strayCommands(r.stdout + '\n' + r.stderr), []);
    const summary = JSON.parse(readFileSync(join(out, 'summary.json'), 'utf8')) as { sources: Record<string, { error: string }> };
    const cursor = JSON.parse(readFileSync(join(out, 'cursor.json'), 'utf8')) as { sources: Record<string, { lastError: string }> };
    const error = summary.sources['geonet']!.error;
    assert.equal(lines(error).length, 1, JSON.stringify(error));
    assert.match(error, /::error::n/);
    assert.equal(cursor.sources['geonet']!.lastError, error);
    assert.ok(printed[0]!.includes(error));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('backfill run: a lastError stored with a line break is one line in the log and in backfill-blocked.txt', () => {
  const { root, data, put } = dirOf('efd-log-backfill-');
  try {
    writeFileSync(join(root, 'registry.json'), JSON.stringify({ providers: [cfg('usgs')] }));
    const walk = { filledBackTo: '2026-01-01', windowDays: 1, lastCount: 0, failures: 100, failingSince: '2026-11-01T00:00:00.000Z', lastError: 'bad\n::error::stored ##[group]x', done: false };
    put('knowledge/index/backfill.json', JSON.stringify({ targetStart: '2023-07-06', providers: { usgs: walk } }));
    const r = run(root, 'backfill.ts', NO_FETCH, { DATA_DIR: data, BACKFILL_PROVIDERS: 'none' });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existsSync(join(root, 'backfill-blocked.txt')), r.stdout + r.stderr);
    const marker = readFileSync(join(root, 'backfill-blocked.txt'), 'utf8');
    assert.equal(lines(marker).length, 1, marker);
    assert.match(marker, /last error: bad ::error::stored /);
    assert.equal(isCommand(marker), false);
    assert.equal(lines(r.stderr).filter((l) => l.startsWith('::error::backfill: usgs has failed 100')).length, 1, r.stderr);
    assert.deepEqual(strayCommands(r.stdout + '\n' + r.stderr), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
