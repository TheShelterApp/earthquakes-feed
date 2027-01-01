import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dataPaths } from '../src/config.js';
import { loadRegistry } from '../src/providers.js';
import type { RemediationIndex } from '../src/remediation.js';

// Whole runs of src/remediate.ts in dry-run mode: a data checkout of their own, a `gh` that serves one archive month,
// every request answered here, and a clock the answers move on.

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const TSX = import.meta.resolve('tsx');
const usgs = loadRegistry(join(ROOT, 'providers/registry.json')).find((p) => p.id === 'usgs')!;

/** The answers to a day's requests: the seconds each takes (the last one repeats), a failure, or the end of the run. */
interface DayAnswer {
  seconds?: number[];
  status?: number;
  stop?: boolean;
}

const ANSWERS = `let skew = 0;
const realNow = Date.now.bind(Date);
Date.now = () => realNow() + skew;
// A short sleep (the spacing between two requests) moves the clock on instead of waiting.
const realTimeout = setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  if (!(ms > 0 && ms <= 1100)) return realTimeout(fn, ms, ...args);
  skew += ms;
  return realTimeout(fn, 0, ...args);
};
const answers = JSON.parse(process.env.TEST_ANSWERS);
const asked = {};
globalThis.fetch = async (url) => {
  const day = new URL(url).searchParams.get('starttime').slice(0, 10);
  const a = answers[day] ?? {};
  const n = (asked[day] = (asked[day] ?? 0) + 1);
  if (a.stop) process.kill(process.pid, 'SIGKILL');
  const seconds = a.seconds ?? [2];
  skew += 1000 * seconds[Math.min(n, seconds.length) - 1];
  if (a.status) return new Response('', { status: a.status });
  const at = Date.parse(day + 'T02:00:00Z');
  const row = { type: 'Feature', id: 'us' + day, geometry: { type: 'Point', coordinates: [60, 40, 10] },
    properties: { time: at, updated: at + 3600000, mag: 5.5, magType: 'mb', place: 'test', status: 'reviewed', type: 'earthquake' } };
  return new Response(JSON.stringify({ type: 'FeatureCollection', metadata: {}, features: [row] }));
};
`;

const GH = `#!/bin/sh
if [ "$1 $2" = "release download" ]; then
  while [ $# -gt 0 ]; do [ "$1" = -O ] && out="$2"; shift; done
  cp "$TEST_ARCHIVE" "$out"; exit 0
fi
echo 'gh: Not Found (HTTP 404)' >&2; exit 1
`;

const DAY_MS = 86_400_000;
const daysAgo = (n: number): string => new Date(Date.now() - n * DAY_MS).toISOString().slice(0, 10);

/** `days` of June 2025 queued for usgs in an archived month; `late`: frozen partitions of these days, not archived. */
function world(days: string[], opts: { late?: string[]; index?: Partial<RemediationIndex> } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'efd-remediate-run-'));
  const data = join(root, 'data');
  const put = (file: string, text: string): void => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const members = join(root, 'month');
  mkdirSync(members);
  for (const d of days) put(join(members, `${d.slice(8)}.ndjson`), '');
  const archive = join(root, 'events-2025-06.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', members, '.']);
  put(join(root, 'registry.json'), JSON.stringify({ providers: [usgs] }));
  put(join(root, 'bin', 'gh'), GH);
  chmodSync(join(root, 'bin', 'gh'), 0o755);
  put(join(root, 'answers.mjs'), ANSWERS);
  put(dataPaths(data).head, '{"seq":0,"ingest_time":""}\n');
  put(dataPaths(data).backfillCursor, '{"providers":{}}\n');
  put(dataPaths(data).archivesIndex, JSON.stringify({ list: [{ period: '2025-06', tag: 'archive-2025-06', asset: 'events-2025-06.tar.gz', days, sha256: 'x' }] }) + '\n');
  const queue = days.length ? [{ range: `${days[0]}..${days.at(-1)}`, providers: ['usgs'], reason: 'seam', queued_at: '2026-11-08T00:00:00.000Z' }] : [];
  put(dataPaths(data).remediationIndex, JSON.stringify({ version: 1, raw: [], editions: [], refill_queue: queue, ...opts.index }, null, 2) + '\n');
  if (opts.late) {
    for (const d of opts.late) put(join(data, 'events', ...d.split('-').slice(0, 2), `${d.slice(8)}.ndjson`), '');
    const git = (...args: string[]): void => void execFileSync('git', ['-C', data, '-c', 'user.name=t', '-c', 'user.email=t@example.org', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-q', '-m', 'data');
  }
  const out = join(root, 'out');
  const output = join(root, 'output.txt');
  const run = (answers: Record<string, DayAnswer>, env: Record<string, string> = {}) => {
    writeFileSync(output, '');
    const clean: NodeJS.ProcessEnv = { ...process.env };
    for (const k of Object.keys(clean)) if (/^(FEED_|BACKFILL_|REMEDIATION_|GITHUB_|FETCH_)/.test(k)) delete clean[k];
    const r = spawnSync(process.execPath, ['--import', TSX, '--import', pathToFileURL(join(root, 'answers.mjs')).href, join(ROOT, 'src', 'remediate.ts')], {
      cwd: root,
      env: {
        ...clean, PATH: `${join(root, 'bin')}${delimiter}${clean.PATH}`, REGISTRY_PATH: join(root, 'registry.json'), DATA_DIR: data,
        REMEDIATION_OUT: out, REMEDIATION_DRY_RUN: '1', GITHUB_OUTPUT: output, TEST_ARCHIVE: archive, TEST_ANSWERS: JSON.stringify(answers), ...env,
      },
      encoding: 'utf8',
      maxBuffer: 1 << 26,
    });
    const read = <T>(name: string): T | null => (existsSync(join(out, name)) ? (JSON.parse(readFileSync(join(out, name), 'utf8')) as T) : null);
    return {
      status: r.status,
      signal: r.signal,
      log: r.stdout + r.stderr,
      output: readFileSync(output, 'utf8'),
      index: read<RemediationIndex>('remediation.json'),
      report: read<{ pending: number; days: { day: string; edition: string | null }[]; late_usgs: { failed: string[]; checked: { day: string }[]; not_reached: string[] } }>('report.json'),
    };
  };
  return { root, run, remove: () => rmSync(root, { recursive: true, force: true }) };
}

const DAYS = ['2025-06-01', '2025-06-02', '2025-06-03', '2025-06-04'] as const;
const [D1, D2, D3, D4] = DAYS;
const editions = (idx: RemediationIndex | null): string[] => (idx?.editions ?? []).map((e) => e.day).sort();
const failures = (idx: RemediationIndex | null): Record<string, number> => Object.fromEntries(Object.entries(idx?.attempts ?? {}).map(([d, a]) => [d, a.failures]));

test('remediate run: days whose last run failed come after the others, so a fourth day behind three that fail is done on the second run', () => {
  const w = world([...DAYS]);
  try {
    const answers = { [D1]: { status: 503 }, [D2]: { status: 503 }, [D3]: { status: 503 } };
    const first = w.run(answers, { REMEDIATION_MAX_DAYS: '3' });
    assert.equal(first.status, 0, first.log);
    assert.deepEqual(first.report!.days.map((d) => d.day), [D1, D2, D3]);
    assert.deepEqual(editions(first.index), []);
    assert.deepEqual(failures(first.index), { [D1]: 1, [D2]: 1, [D3]: 1 });
    assert.match(first.output, /^changed=true$/m, 'the failed days are stored with the index');
    const second = w.run(answers, { REMEDIATION_MAX_DAYS: '3' });
    assert.equal(second.status, 0, second.log);
    assert.deepEqual(second.report!.days.map((d) => d.day), [D4, D1, D2]);
    assert.deepEqual(editions(second.index), [D4]);
    assert.deepEqual(failures(second.index), { [D1]: 2, [D2]: 2, [D3]: 1 });
    // The one that failed longest ago first, and a day that succeeds has no entry any more.
    const third = w.run({}, { REMEDIATION_MAX_DAYS: '1' });
    assert.deepEqual(third.report!.days.map((d) => d.day), [D3]);
    assert.deepEqual(failures(third.index), { [D1]: 2, [D2]: 2 });
  } finally {
    w.remove();
  }
});

test('remediate run: a day that throws goes behind the others too', () => {
  const bad = { provider: 'usgs', day: D1, tag: 'remediation-2025', asset: `raw-usgs-${D1}.ndjson.gz`, url: '', sha256: createHash('sha256').update('other bytes').digest('hex'), bytes: 1, rows: 1, requests: 1, partial: false, fetched_at: '2026-11-08T00:00:00.000Z', reason: 'seam' as const };
  const w = world([D1, D2], { index: { raw: [bad] } });
  try {
    const first = w.run({}, { REMEDIATION_MAX_DAYS: '1' });
    assert.equal(first.status, 1, first.log);
    assert.match(first.log, /has another checksum than the index lists/);
    assert.deepEqual(failures(first.index), { [D1]: 1 });
    const second = w.run({}, { REMEDIATION_MAX_DAYS: '1' });
    assert.equal(second.status, 0, second.log);
    assert.deepEqual(editions(second.index), [D2]);
  } finally {
    w.remove();
  }
});

test('remediate run: a day\'s requests end after six minutes, and the other days are still done and indexed', () => {
  const w = world([D1, D2]);
  try {
    const r = w.run({ [D1]: { seconds: [200] } });
    assert.equal(r.status, 0, r.log);
    assert.match(r.log, /usgs:2025-06-01: .*time limit reached \(2 request\(s\)\)/);
    assert.deepEqual(editions(r.index), [D2]);
    assert.deepEqual(failures(r.index), { [D1]: 1 });
  } finally {
    w.remove();
  }
});

test('remediate run: no queue day starts after 15 minutes; the late refresh still runs, its days under the same six minutes', () => {
  const [quick, slow] = [daysAgo(20), daysAgo(19)];
  const w = world([...DAYS], { late: [daysAgo(21), quick, slow, daysAgo(18)] });
  try {
    // The queue's three days take 340 s, 340 s and 640 s (its last request starts in time and ends late): 22 minutes.
    const r = w.run(
      { [D1]: { seconds: [85] }, [D2]: { seconds: [85] }, [D3]: { seconds: [80, 80, 80, 400] }, [slow]: { seconds: [200] } },
      { REMEDIATION_LATE_USGS: 'plan', REMEDIATION_LATE_USGS_RANGE: `${quick}..${slow}` },
    );
    assert.equal(r.status, 0, r.log);
    assert.deepEqual(editions(r.index), [D1, D2, D3]);
    assert.equal(r.report!.pending, 1, 'the fourth day waits for the next run');
    assert.match(r.log, /no queue day starts after 15 minutes of the run; 1 day\(s\) left for the next run/);
    assert.deepEqual(failures(r.index), {}, 'a day that did not start has not failed');
    assert.deepEqual(r.report!.late_usgs.not_reached, []);
    assert.deepEqual(r.report!.late_usgs.checked.map((d) => d.day), [quick]);
    assert.match(r.report!.late_usgs.failed.join('\n'), new RegExp(`usgs:${slow}: .*time limit reached`));
  } finally {
    w.remove();
  }
});

test('remediate run: the requests of a day end at 30 minutes of the run, and no refresh day starts after that', () => {
  const [first, second, third] = [daysAgo(21), daysAgo(20), daysAgo(19)];
  const w = world([...DAYS], { late: [daysAgo(22), first, second, third, daysAgo(18)] });
  try {
    // The queue takes 22 minutes and the first refresh day 6.5, so the second starts with 90 s of the run left.
    const r = w.run(
      { [D1]: { seconds: [85] }, [D2]: { seconds: [85] }, [D3]: { seconds: [80, 80, 80, 400] }, [first]: { seconds: [130] }, [second]: { seconds: [50] } },
      { REMEDIATION_LATE_USGS: 'plan', REMEDIATION_LATE_USGS_RANGE: `${first}..${third}` },
    );
    assert.equal(r.status, 0, r.log);
    // Two requests are 100 s: the run's 30 minutes ended this day, long before its own six.
    assert.match(r.report!.late_usgs.failed.join('\n'), new RegExp(`usgs:${second}: .*time limit reached \\(2 request`));
    assert.deepEqual(r.report!.late_usgs.not_reached, [third]);
  } finally {
    w.remove();
  }
});

test('remediate run: a run stopped in the middle has already written the index of the days it finished', () => {
  const w = world([D1, D2]);
  try {
    const r = w.run({ [D2]: { stop: true } });
    assert.equal(r.signal, 'SIGKILL', r.log);
    assert.deepEqual(editions(r.index), [D1]);
    assert.match(r.output, /^changed=true$/m);
    assert.equal(r.report, null, 'the run never reached its end');
  } finally {
    w.remove();
  }
});

test('remediate run: stopped during the late refresh, the index holds the refresh days it finished', () => {
  const [first, second] = [daysAgo(20), daysAgo(19)];
  const w = world([], { late: [daysAgo(21), first, second, daysAgo(18)] });
  try {
    const r = w.run({ [second]: { stop: true } }, { REMEDIATION_LATE_USGS: 'on', REMEDIATION_LATE_USGS_RANGE: `${first}..${second}` });
    assert.equal(r.signal, 'SIGKILL', r.log);
    assert.deepEqual(editions(r.index), [first]);
    assert.match(r.output, /^changed=true$/m);
  } finally {
    w.remove();
  }
});
