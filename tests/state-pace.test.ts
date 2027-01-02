import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { RULES } from '../scripts/lib/findings.mjs';
import { STATE_WRITE_BURST_BYTES, STATE_WRITE_DAY_BYTES, dataPaths } from '../src/config.js';
import { emptyGeneration, main, writeGeneration } from '../src/event-map-store.js';
import { loadRegistry } from '../src/providers.js';
import { GC_MIN_AGE_DAYS } from '../src/state-gc.js';
import { paceOf } from '../src/state-pace.js';
import type { StateBudget } from '../src/state-store.js';
import { migrate, reserve, snapshot, type Sql } from '../state/src/budget.js';

// The state store's write pace (src/state-pace.ts): a scheduled aggregate run that starts at or above the day's line of
// bytes written ingests nothing.

const here = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));
const MiB = 1024 * 1024;
const DAY = 86_400_000;
const MIDNIGHT = Date.parse('2027-01-05T00:00:00Z');

/** Production's daily ceilings, as state/wrangler.toml sets them (the [vars] block before the first environment). */
const CEILINGS = (() => {
  const production = readFileSync(here('../state/wrangler.toml'), 'utf8').split(/^\[env\./m)[0]!;
  const value = (name: string): number => Number(new RegExp(`^${name} = "(\\d+)"$`, 'm').exec(production)![1]);
  return { CLASS_A_PER_DAY: value('CLASS_A_PER_DAY'), CLASS_B_PER_DAY: value('CLASS_B_PER_DAY'), BYTES_WRITTEN_PER_DAY: value('BYTES_WRITTEN_PER_DAY'), STORED_BYTES_MAX: value('STORED_BYTES_MAX') };
})();

const budgetWith = (written: number, day = '2027-01-05'): StateBudget => ({
  day,
  used: { class_a: 0, class_b: 0, bytes_written: written, requests: 0, refused: 0 },
  stored_bytes: 0,
  stored_seeded_at: null,
  gc_pass_open: false,
  ceilings: { class_a: 20_000, class_b: 200_000, bytes_written: CEILINGS.BYTES_WRITTEN_PER_DAY, stored_bytes: CEILINGS.STORED_BYTES_MAX },
});

test('paceOf: the line rises from 64 MiB at 00:00 to 256 MiB at 24:00; a run at it waits, one under it goes', () => {
  assert.deepEqual([STATE_WRITE_BURST_BYTES, STATE_WRITE_DAY_BYTES], [64 * MiB, 256 * MiB]);
  assert.equal(paceOf(budgetWith(0), MIDNIGHT).line, 64 * MiB);
  assert.equal(paceOf(budgetWith(0), MIDNIGHT + DAY / 2).line, 160 * MiB);
  const last = paceOf(budgetWith(0), MIDNIGHT + DAY - 1).line;
  assert.ok(last <= 256 * MiB && last > 256 * MiB - 3_000, String(last));
  for (const at of [MIDNIGHT, MIDNIGHT + 7 * 3_600_000 + 1234, MIDNIGHT + DAY - 1]) {
    const { line } = paceOf(budgetWith(0), at);
    assert.deepEqual(paceOf(budgetWith(line - 1), at), { hold: false, written: line - 1, line });
    assert.deepEqual(paceOf(budgetWith(line), at), { hold: true, written: line, line });
  }
});

test('paceOf: without a count of the bytes written no run waits', () => {
  for (const budget of [null, undefined, {}, { used: {} }, { used: { bytes_written: Number.NaN } }]) {
    const pace = paceOf(budget as StateBudget | null, MIDNIGHT);
    assert.deepEqual([pace.hold, pace.written], [false, null], JSON.stringify(budget));
  }
});

test('paceOf: a ledger that counts another UTC day than the runner holds no run', () => {
  const full = 500 * MiB;
  assert.equal(paceOf(budgetWith(full), MIDNIGHT).hold, true);
  // The runner just past 00:00 on the next day, or just before it on the day before, beside the ledger of the 5th.
  for (const at of [MIDNIGHT + DAY, MIDNIGHT - 1]) {
    const pace = paceOf(budgetWith(full), at);
    assert.deepEqual([pace.hold, pace.written, pace.otherDay], [false, null, '2027-01-05'], String(at));
  }
});

test('the pace and the Worker\'s ceiling: a day at the allowance, one run over, leaves the background lane open; health warns at three quarters', () => {
  // The most one run is taken to add past the line: several times the whole event map's compressed size.
  const oneRun = 64 * MiB;
  assert.ok(STATE_WRITE_DAY_BYTES + oneRun < 0.6 * CEILINGS.BYTES_WRITTEN_PER_DAY);
  const { writtenBytes, dayBytes } = RULES['feed:state-budget']!.limits as { writtenBytes: number; dayBytes: number };
  assert.deepEqual([writtenBytes, dayBytes], [(3 * STATE_WRITE_DAY_BYTES) / 4, STATE_WRITE_DAY_BYTES]);
});

test('the pace and GC\'s age fit the storage ceiling: what GC keeps at the allowance stays under the line where the feed\'s uploads are refused', () => {
  const oneRun = 64 * MiB;
  // GC takes a blob in its first run past GC_MIN_AGE_DAYS, so a day's writes stay for up to a day more. The midnights'
  // generations it keeps for longer are about 0.1 GB.
  const held = (GC_MIN_AGE_DAYS + 1) * (STATE_WRITE_DAY_BYTES + oneRun) + 100_000_000;
  assert.ok(held <= 0.95 * CEILINGS.STORED_BYTES_MAX, `${held} bytes`);
});

/** The Worker's ledger (state/src/budget.js) on node:sqlite, with production's ceilings. */
function ledger() {
  const db = new DatabaseSync(':memory:');
  const sql: Sql = { exec: (query: string, ...bindings: unknown[]) => { const rows = db.prepare(query).all(...(bindings as SQLInputValue[])); return { toArray: () => rows }; } };
  migrate(sql);
  return sql;
}

/** A day of 290 runs, each one that does not wait writing `perRun` bytes in eight PUTs. */
function day(perRun: number): { ran: number[]; total: number } {
  const sql = ledger();
  const ran: number[] = [];
  for (let i = 0; i < 290; i++) {
    const nowMs = MIDNIGHT + Math.floor((i * DAY) / 290);
    if (paceOf(snapshot(sql, { nowMs, ceilings: CEILINGS }) as StateBudget, nowMs).hold) continue;
    ran.push(nowMs);
    for (let put = 0; put < 8; put++) assert.deepEqual(reserve(sql, { nowMs, cost: { classA: 1, bytes: Math.ceil(perRun / 8) }, ceilings: CEILINGS }), { ok: true });
    assert.deepEqual(reserve(sql, { nowMs, cost: { classA: 1 }, ceilings: CEILINGS, priority: 'background' }), { ok: true }, 'GC and backup are not refused');
  }
  return { ran, total: (snapshot(sql, { nowMs: MIDNIGHT + DAY - 1, ceilings: CEILINGS }) as StateBudget).used.bytes_written };
}

test('a day of runs that each write 29 MB: the total stays within the allowance and one run, and runs go on all day', () => {
  const { ran, total } = day(29e6);
  assert.ok(total <= STATE_WRITE_DAY_BYTES + 29e6 + 8, `${total}`);
  assert.ok(total < 0.6 * CEILINGS.BYTES_WRITTEN_PER_DAY);
  assert.ok(ran.length >= 7, `${ran.length} runs`);
  assert.ok(ran.at(-1)! > MIDNIGHT + 20 * 3_600_000, 'still running late in the day');
});

test('a day of runs that each write 2.2 MB: most go, and after the burst the longest wait is about 20 minutes', () => {
  const { ran, total } = day(2.2e6);
  assert.ok(total <= STATE_WRITE_DAY_BYTES + 2.2e6 + 8, `${total}`);
  assert.ok(ran.length >= 90, `${ran.length} runs`);
  const gaps = ran.slice(1).map((t, i) => (t - ran[i]!) / 60_000);
  assert.ok(Math.max(...gaps) <= 21, `longest wait ${Math.max(...gaps)} min`);
});

test('December 2026 replayed run by run: no run would have waited', () => {
  const { days } = JSON.parse(readFileSync(here('fixtures/state-writes-2026-12.json'), 'utf8')) as { days: Record<string, [number, number][]> };
  assert.equal(Object.keys(days).length, 30);
  let most = 0;
  for (const [date, runs] of Object.entries(days)) {
    let written = 0;
    for (const [second, bytes] of runs) {
      assert.equal(paceOf(budgetWith(written, date), Date.parse(`${date}T00:00:00Z`) + second * 1_000).hold, false, `${date} at ${second} s with ${written} written`);
      written += bytes;
    }
    most = Math.max(most, written);
  }
  assert.ok(most > 190e6, `the largest day is in the replay (${most})`);
});

const jwt = (expS: number): string => `e30.${Buffer.from(JSON.stringify({ exp: expS })).toString('base64url')}.sig`;

test('hydrate --pace: over the line the step writes hold=true; under it, without a readable budget, or without --pace it writes none', async (t) => {
  // 12:00 UTC: the line is 160 MiB.
  const now = MIDNIGHT + DAY / 2;
  t.mock.timers.enable({ apis: ['Date'], now });
  const root = mkdtempSync(join(tmpdir(), 'efd-pace-'));
  const data = join(root, 'data');
  mkdirSync(dataPaths(data).indexDir, { recursive: true });
  writeFileSync(dataPaths(data).head, '{"seq":0,"ingest_time":""}\n');
  writeGeneration(data, emptyGeneration());

  let answer: () => Response = () => new Response('{}');
  let reads = 0;
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    const u = String(url);
    if (u.startsWith('https://token.invalid/')) return new Response(JSON.stringify({ value: jwt(now / 1000 + 300) }));
    assert.equal(u, 'https://state.invalid/v1/budget');
    reads++;
    return answer();
  }) as typeof fetch;
  const lines: string[] = [];
  const log = console.log;
  console.log = (l: string) => void lines.push(String(l));

  const run = async (name: string, args: string[] = ['--pace'], backend = 'worker', more: NodeJS.ProcessEnv = {}) => {
    const output = join(root, `${name}.output`);
    writeFileSync(output, '');
    lines.length = 0;
    const markers = join(root, name);
    const code = await main(['hydrate', ...args], {
      DATA_DIR: data, FEED_STATE_BACKEND: backend, FEED_STATE_URL: 'https://state.invalid', FEED_STATE_MARKER_DIR: markers, GITHUB_OUTPUT: output,
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.invalid/req', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token', ...more,
    });
    const marker = JSON.parse(readFileSync(join(markers, 'hydrate.json'), 'utf8')) as { ok: boolean; summary: string; pace?: unknown };
    assert.deepEqual([code, marker.ok], [0, true], name);
    return { output: readFileSync(output, 'utf8'), summary: marker.summary, pace: marker.pace, log: lines.join('\n') };
  };
  const counted = (written: number) => () => new Response(JSON.stringify(budgetWith(written)));
  try {
    answer = counted(100e6);
    const under = await run('under');
    assert.equal(under.output, '');
    assert.match(under.summary, /; written today 100\.0 MB, line 167\.8 MB$/);
    assert.deepEqual(under.pace, { hold: false });
    assert.doesNotMatch(under.log, /State write pace/);

    answer = counted(160 * MiB);
    const over = await run('over');
    assert.equal(over.output, 'hold=true\n');
    assert.match(over.summary, /written today 167\.8 MB, line 167\.8 MB: the run waits$/);
    assert.match(over.log, /::warning title=State write pace::written today 167\.8 MB, line 167\.8 MB: this run ingests nothing/);
    // The marker carries the wait, and since when once a status.json names the last run that ingested.
    const wait = { hold: true, written: 160 * MiB, line: 160 * MiB };
    assert.deepEqual(over.pace, wait);
    writeFileSync(dataPaths(data).status, '{"generated":"2027-01-05T09:35:12.000Z","head_seq":7}\n');
    assert.deepEqual((await run('since')).pace, { ...wait, since: '2027-01-05T09:35:12.000Z' });

    // A dispatched recovery is not held, so its marker says no wait.
    const recovery = await run('recovery', ['--pace'], 'worker', { FEED_RECOVER: 'tmd:1' });
    assert.deepEqual([recovery.output, recovery.pace], ['', { hold: false }]);
    assert.match(recovery.summary, /line 167\.8 MB: a dispatched recovery is not held$/);
    assert.deepEqual((await run('blank', ['--pace'], 'worker', { FEED_RECOVER: '  ' })).pace, { ...wait, since: '2027-01-05T09:35:12.000Z' });

    // A ledger that counts another day than the runner's holds nothing.
    answer = () => new Response(JSON.stringify(budgetWith(500 * MiB, '2027-01-04')));
    const other = await run('other-day');
    assert.deepEqual([other.output, other.pace], ['', { hold: false }]);
    assert.match(other.summary, /write pace not applied \(the store counts 2027-01-04, not the runner's UTC day\)$/);

    // A Worker that answers without the counters, and a read that fails.
    for (const [name, response] of [
      ['older', () => new Response(JSON.stringify({ day: '2027-01-05', counters: {}, ceilings: {} }))],
      ['failed', () => new Response('{"error":"unavailable"}', { status: 503 })],
    ] as const) {
      answer = response;
      const r = await run(name);
      assert.equal(r.output, '', name);
      assert.match(r.summary, /write pace not applied/, name);
      assert.deepEqual(r.pace, { hold: false }, name);
      assert.match(r.log, /::notice title=State write pace::not applied, the run goes on/, name);
    }

    // A backend that keeps no counters.
    const local = await run('fs', ['--pace'], `fs:${join(root, 'store')}`);
    assert.equal(local.output, '');
    assert.match(local.summary, /write pace not applied \(the store reports no counters\)$/);

    answer = counted(500e6);
    reads = 0;
    const plain = await run('plain', []);
    assert.deepEqual([reads, plain.output, /write pace/.test(plain.summary), plain.pace], [0, '', false, undefined]);
  } finally {
    console.log = log;
    globalThis.fetch = fetchBefore;
    rmSync(root, { recursive: true, force: true });
  }
});

test('aggregate.yml: only its first hydrate asks for the pace, and the Aggregate step takes its answer', () => {
  const aggregate = readFileSync(here('../.github/workflows/aggregate.yml'), 'utf8');
  assert.match(aggregate, /^        id: state-hydrate$/m);
  assert.match(aggregate, /^        run: npx --no-install tsx src\/event-map-store\.ts hydrate --pace$/m);
  assert.match(aggregate, /^          FEED_STATE_HOLD: \$\{\{ steps\.state-hydrate\.outputs\.hold \}\}$/m);
  // The pace check reads the recover input the Aggregate step reads.
  assert.match(aggregate, /^          FEED_RECOVER: \$\{\{ inputs\.recover \}\}\n        run: npx --no-install tsx src\/event-map-store\.ts hydrate --pace$/m);
  const others = ['../.github/actions/derive-publish/action.yml', ...readdirSync(here('../.github/workflows')).filter((f) => f !== 'aggregate.yml').map((f) => `../.github/workflows/${f}`)];
  for (const file of others) assert.doesNotMatch(readFileSync(here(file), 'utf8'), /hydrate[^\n]*--pace/, file);
});

/** Every file under `dir`, path and bytes. */
function contents(dir: string): [string, string][] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((f) => statSync(join(dir, f)).isFile())
    .sort()
    .map((f) => [relative(dir, join(dir, f)), readFileSync(join(dir, f), 'base64')]);
}

test('aggregate run: a held run asks no source and leaves the data as it was; a run with a recover input is not held', async () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-pace-run-'));
  try {
    const data = join(root, 'data');
    mkdirSync(dataPaths(data).indexDir, { recursive: true });
    writeFileSync(dataPaths(data).head, '{"seq":0,"ingest_time":""}\n');
    writeFileSync(dataPaths(data).watermarks, '{}\n');
    writeGeneration(data, emptyGeneration());
    const registry = loadRegistry(here('../providers/registry.json'));
    writeFileSync(join(root, 'registry.json'), JSON.stringify({ providers: registry.filter((p) => p.id === 'usgs') }));
    const asked = join(root, 'asked');
    writeFileSync(
      join(root, 'network.mjs'),
      `import { appendFileSync } from 'node:fs';
globalThis.fetch = async (url) => {
  appendFileSync(${JSON.stringify(asked)}, String(url) + '\\n');
  throw new Error('no request expected');
};
`,
    );
    const run = (recover?: string) => {
      const env: NodeJS.ProcessEnv = { ...process.env, DATA_DIR: data, REGISTRY_PATH: join(root, 'registry.json'), FEED_STATE_HOLD: 'true' };
      delete env['RUN_INGEST_TIME'];
      delete env['FEED_RECOVER'];
      if (recover !== undefined) env['FEED_RECOVER'] = recover;
      return promisify(execFile)(process.execPath, ['--import', 'tsx', '--import', pathToFileURL(join(root, 'network.mjs')).href, 'src/aggregate.ts'], { cwd: here('..'), env });
    };
    const before = contents(data);
    for (const recover of [undefined, '', '  ']) {
      const { stdout } = await run(recover);
      assert.match(stdout, /waiting for the state store's write pace/);
    }
    assert.equal(existsSync(asked), false, 'no request');
    assert.deepEqual(contents(data), before);

    // A recover input (here of a source this registry lacks, so nothing is read back) runs the whole cycle.
    await run('tmd:1');
    assert.equal(existsSync(asked), true);
    assert.equal(existsSync(dataPaths(data).status), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
