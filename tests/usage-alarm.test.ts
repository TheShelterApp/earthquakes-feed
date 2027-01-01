import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ACTION_ORDER,
  CLASS_A_ACTIONS,
  CLASS_B_ACTIONS,
  buildRequests,
  evaluate,
  main,
  periods,
} from '../scripts/usage-alarm.mjs';
import { BREAKER_URL } from '../scripts/lib/cf-usage.mjs';

// Guard G11 of the server-content plan (2026-11-27): scripts/usage-alarm.mjs, usage-alarm.yml. Nothing here touches the network.

const fixture = (name: string): string => fileURLToPath(new URL(`./fixtures/usage-alarm/${name}`, import.meta.url));
const HEALTHY = JSON.parse(readFileSync(fixture('healthy.json'), 'utf8')) as Record<string, any>;
/** Day 16 of a 30-day month at noon: 15.5 days elapsed. */
const NOW = Date.parse('2026-11-16T12:00:00Z');
const answers = (patch: (a: Record<string, any>) => void): Record<string, any> => {
  const a = structuredClone(HEALTHY);
  patch(a);
  return a;
};
const setOp = (a: Record<string, any>, name: string, n: number): void => {
  const rows = a.r2.data.viewer.accounts[0].r2OperationsAdaptiveGroups as any[];
  rows.find((r) => r.dimensions.actionType === name).sum.requests = n;
};
const wAt = (a: Record<string, any>, n: number): void => {
  a.workers.data.viewer.accounts[0].workersInvocationsAdaptive[0].sum.requests = n;
};

test('usage alarm: the healthy fixture passes and prints shares only', () => {
  const r = evaluate(HEALTHY, NOW);
  assert.equal(r.exitCode, 0);
  assert.deepEqual(r.failures, []);
  assert.deepEqual(r.unavailable, []);
  assert.equal(r.lines.length, 13);
  for (const l of r.lines) assert.match(l, /\d+(\.\d+)? %/);
  assert.doesNotMatch(r.lines.join('\n'), /\d{4,}/, 'no absolute count');
});

test('usage alarm: Class B over 60 % of the month fails', () => {
  const r = evaluate(answers((a) => { setOp(a, 'GetObject', 6_000_000); }), NOW);
  assert.equal(r.exitCode, 1);
  assert.ok(r.failures.some((f) => f.startsWith('R2 Class B is at')));
});

test('usage alarm: Class B projection over 80 % fails below the 60 % line', () => {
  // 4.2 M of 10 M = 42 %, 15.5 of 30 days: the projection is 81.3 %.
  const r = evaluate(answers((a) => { setOp(a, 'GetObject', 3_000_000); setOp(a, 'HeadObject', 1_200_000); }), NOW);
  assert.equal(r.exitCode, 1);
  assert.equal(r.failures.length, 1);
  assert.match(r.failures[0]!, /projects to/);
  // 4.0 M projects to 77.4 %: green.
  assert.equal(evaluate(answers((a) => { setOp(a, 'GetObject', 3_000_000); setOp(a, 'HeadObject', 1_000_000); }), NOW).exitCode, 0);
});

test('usage alarm: the projection is not judged on day 1', () => {
  const r = evaluate(answers((a) => { setOp(a, 'GetObject', 3_000_000); }), Date.parse('2026-11-01T06:00:00Z'));
  assert.equal(r.exitCode, 0);
  assert.ok(r.lines.some((l) => /not judged/.test(l)));
});

test('usage alarm: Class A over 60 % fails; the free operations count toward neither class', () => {
  assert.equal(evaluate(answers((a) => { setOp(a, 'PutObject', 600_001); }), NOW).exitCode, 1);
  assert.equal(evaluate(answers((a) => { setOp(a, 'DeleteObject', 9_000_000); }), NOW).exitCode, 0);
  assert.ok(CLASS_B_ACTIONS.includes('HeadObject') && CLASS_B_ACTIONS.includes('GetObject'));
  assert.ok(!CLASS_A_ACTIONS.some((x) => CLASS_B_ACTIONS.includes(x)));
});

test('usage alarm: Workers requests yesterday over 70,000 fail, 70,000 itself passes', () => {
  assert.equal(evaluate(answers((a) => { wAt(a, 60_001); }), NOW).exitCode, 1); // 60,001 + 15,000 = 75,001
  assert.equal(evaluate(answers((a) => { wAt(a, 55_000); }), NOW).exitCode, 0); // exactly 70,000
});

test('usage alarm: D1 rows written yesterday over 60,000 fail', () => {
  const r = evaluate(answers((a) => { a.d1.data.viewer.accounts[0].d1AnalyticsAdaptiveGroups[0].sum.rowsWritten = 60_001; }), NOW);
  assert.equal(r.exitCode, 1);
  assert.match(r.failures[0]!, /^D1 rows written/);
});

test('usage alarm: an unavailable dataset fails by name, never as zero', () => {
  const r = evaluate(JSON.parse(readFileSync(fixture('r2-unavailable.json'), 'utf8')), NOW);
  assert.equal(r.exitCode, 3);
  assert.match(r.unavailable[0]!, /^r2OperationsAdaptiveGroups:/);
  for (const [k, name] of [
    ['workers', 'workersInvocationsAdaptive'], ['d1', 'd1AnalyticsAdaptiveGroups'], ['doRequests', 'durableObjectsInvocationsAdaptiveGroups'],
    ['doRows', 'durableObjectsPeriodicGroups'], ['r2Storage', 'r2StorageAdaptiveGroups'],
  ] as const) {
    const gone = evaluate(answers((a) => { delete a[k]; }), NOW);
    assert.equal(gone.exitCode, 3);
    assert.match(gone.unavailable.join(), new RegExp(name));
    const empty = evaluate(answers((a) => { a[k].data.viewer.accounts[0][name] = []; }), NOW);
    assert.equal(empty.exitCode, 3, `${name}: empty rows are not zero`);
    // R2 storage is a `max` group, the rest are sums.
    const partial = evaluate(answers((a) => { a[k].data.viewer.accounts[0][name][0][k === 'r2Storage' ? 'max' : 'sum'] = {}; }), NOW);
    assert.equal(partial.exitCode, 3, `${name}: a row without its count`);
  }
});

/** Each resource with an 80 % line: its free limit, and how the healthy fixture is set to `n` of it. */
const rowsOf = (a: Record<string, any>, key: string, name: string): any[] => a[key].data.viewer.accounts[0][name];
const RESOURCES: ReadonlyArray<readonly [string, number, (a: Record<string, any>, n: number) => void]> = [
  ['D1 rows read', 5_000_000, (a, n) => { rowsOf(a, 'd1', 'd1AnalyticsAdaptiveGroups')[0].sum.rowsRead = n; }],
  ['Durable Object requests', 100_000, (a, n) => { rowsOf(a, 'doRequests', 'durableObjectsInvocationsAdaptiveGroups')[0].sum.requests = n; }],
  ['Durable Object rows written', 100_000, (a, n) => { rowsOf(a, 'doRows', 'durableObjectsPeriodicGroups')[0].sum.rowsWritten = n; }],
  ['KV reads', 100_000, (a, n) => { rowsOf(a, 'kv', 'kvOperationsAdaptiveGroups')[0].sum.requests = n; }],
  ['KV writes', 1_000, (a, n) => { rowsOf(a, 'kv', 'kvOperationsAdaptiveGroups')[1].sum.requests = n; }],
  ['R2 storage', 10_000_000_000, (a, n) => { rowsOf(a, 'r2Storage', 'r2StorageAdaptiveGroups')[0].max = { payloadSize: n, metadataSize: 0 }; }],
];

test('usage alarm: every other free limit is marked at 70 %, fails at 80 % and is a P1 at 95 %', () => {
  for (const [label, limit, set] of RESOURCES) {
    const at = (share: number) => {
      const r = evaluate(answers((a) => set(a, Math.round(limit * share))), NOW);
      return { r, line: r.lines.find((l) => l.startsWith(`${label},`))! };
    };
    assert.deepEqual([at(0.69).r.exitCode, /over 70 %/.test(at(0.69).line)], [0, false], label);
    assert.deepEqual([at(0.7).r.exitCode, /over 70 %/.test(at(0.7).line)], [0, true], label);
    const p2 = at(0.8).r;
    assert.equal(p2.exitCode, 1, label);
    assert.equal(p2.failures.length, 1);
    assert.match(p2.failures[0]!, new RegExp(`^${label}: 80 % of the free tier .* \\(line 80 %\\)$`));
    assert.match(at(0.95).r.failures[0]!, /; P1$/, label);
    assert.doesNotMatch(at(0.95).r.lines.concat(at(0.95).r.failures).join('\n'), /\d{4,}/, 'no absolute count');
  }
  // The older lines mark their P1 the same way.
  assert.match(evaluate(answers((a) => { wAt(a, 80_000); }), NOW).failures[0]!, /^Workers requests were at 95 % .*; P1$/);
});

test('usage alarm: R2 Class A fails when it projects to 100 % of the month', () => {
  // 15.5 of 30 days: 520,000 projects to 100.6 %, 500,000 to 96.8 %.
  const r = evaluate(answers((a) => { setOp(a, 'PutObject', 520_000); }), NOW);
  assert.equal(r.exitCode, 1);
  assert.match(r.failures.join(), /^R2 Class A projects to 100\.6 %/);
  assert.equal(evaluate(answers((a) => { setOp(a, 'PutObject', 500_000); }), NOW).exitCode, 0);
});

test('usage alarm: the feed-state Workers alone fail at 10,000 requests yesterday, P1 at 25,000', () => {
  const at = (n: number) => evaluate(answers((a) => {
    rowsOf(a, 'workers', 'workersInvocationsAdaptive').push({ sum: { requests: n }, dimensions: { scriptName: 'earthquakes-feed-state' } });
  }), NOW).failures;
  assert.deepEqual(at(9_999), []);
  assert.deepEqual(at(10_000), ["Feed-state Workers' requests were at 10 % of the daily free tier yesterday (line 10 %)"]);
  assert.match(at(24_999).join(), /^Feed-state[^;]*$/);
  assert.match(at(25_000).join(), /^Feed-state.*; P1$/);
});

test('usage alarm: the quota breaker\'s status fails the run while it holds something', () => {
  const status = { v: 1, stage: 0, r2: 'open', r2Writes: 'ok', openedByHand: false, drill: false };
  const judged = (patch: object) => evaluate(answers((a) => { a.breaker = { ...status, ...patch }; }), NOW);
  assert.equal(judged({}).exitCode, 0);
  assert.ok(judged({}).lines.includes('Quota breaker: holding nothing'));
  assert.equal(judged({ stage: 2 }).exitCode, 1);
  assert.match(judged({ stage: 2 }).failures[0]!, /stage 2.*; P1$/);
  assert.match(judged({ stage: 1 }).failures[0]!, /stage 1/);
  assert.equal(judged({ stage: 1, drill: true }).exitCode, 0, 'a drill is noted only');
  assert.equal(judged({ r2: 'closed' }).exitCode, 1);
  assert.equal(judged({ r2Writes: 'high' }).exitCode, 1);
  const broken = judged({ v: 2 });
  assert.deepEqual([broken.exitCode, broken.unavailable], [3, ['status/quota-breaker.json: no readable status']]);
});

test('usage alarm: the status file is read from the data host; not yet written is quiet, unreadable is by name', async () => {
  const run = async (status: number) => {
    const lines: string[] = [];
    const fetchImpl = async (url: string, init: any) => {
      if (url === BREAKER_URL) return { ok: false, status, json: async () => ({}) };
      const q = (JSON.parse(init.body) as { query: string }).query;
      const key = Object.keys(HEALTHY).find((k) => {
        const name = Object.keys(HEALTHY[k].data.viewer.accounts[0])[0]!;
        return q.includes(`${name}(`);
      })!;
      return { ok: true, status: 200, json: async () => HEALTHY[key] };
    };
    const code = await main({ argv: [], env: { CF_ANALYTICS_TOKEN: 't', CF_ACCOUNT_ID: 'a' }, fetchImpl, now: () => NOW, log: (l) => lines.push(l) });
    return { code, out: lines.join('\n') };
  };
  assert.equal((await run(404)).code, 0);
  const down = await run(500);
  assert.equal(down.code, 3);
  assert.match(down.out, /UNAVAILABLE: status\/quota-breaker\.json/);
});

test('usage alarm: a failure outranks an unavailable dataset in the exit code', () => {
  const r = evaluate(answers((a) => { delete a.d1; wAt(a, 90_000); }), NOW);
  assert.equal(r.exitCode, 1);
  assert.equal(r.unavailable.length, 1);
});

test('usage alarm: KV is the one dataset an empty day leaves at zero', () => {
  const r = evaluate(answers((a) => { rowsOf(a, 'kv', 'kvOperationsAdaptiveGroups').length = 0; }), NOW);
  assert.equal(r.exitCode, 0);
  assert.ok(r.lines.some((l) => l.startsWith('KV writes, yesterday: 0 %')));
  const refused = evaluate(answers((a) => { delete a.kv; }), NOW);
  assert.match(refused.unavailable.join(), /^kvOperationsAdaptiveGroups:/);
});

test('usage alarm: the requests cover the month to now, yesterday, and carry the account in a variable only', () => {
  const p = periods(NOW);
  assert.equal(new Date(p.monthStart).toISOString(), '2026-11-01T00:00:00.000Z');
  const q = buildRequests('ACCOUNT123', NOW);
  assert.equal(q.r2.variables.start, '2026-11-01T00:00:00.000Z');
  assert.equal(q.workers.variables.start, '2026-11-15T00:00:00.000Z');
  assert.equal(q.workers.variables.end, '2026-11-16T00:00:00.000Z');
  assert.equal(q.d1.variables.day, '2026-11-15');
  for (const r of Object.values(q)) assert.doesNotMatch(r.query, /ACCOUNT123/);
});

test('usage alarm: main --file prints shares and the action order on a failure, never counts or ids', async () => {
  const lines: string[] = [];
  const code = await main({ argv: ['--file', fixture('healthy.json'), '--now', '2026-11-16T12:00:00Z'], env: {}, log: (l) => lines.push(l) });
  assert.equal(code, 0);
  assert.doesNotMatch(lines.join('\n'), /Action order/);
  const bad: string[] = [];
  const code2 = await main({ argv: ['--file', fixture('r2-unavailable.json'), '--now', '2026-11-16T12:00:00Z'], env: {}, log: (l) => bad.push(l) });
  assert.equal(code2, 3);
  assert.match(bad.join('\n'), /UNAVAILABLE: r2OperationsAdaptiveGroups/);
  assert.equal(ACTION_ORDER.length, 3);
  assert.match(ACTION_ORDER[0]!, /learn/);
  assert.match(ACTION_ORDER[1]!, /quiz_compare/);
});

test('usage alarm: main over the network path sends the token only as a header, and echoes no API text', async () => {
  const seen: { auth: string; body: string }[] = [];
  const lines: string[] = [];
  const fetchImpl = async (_u: string, init: any) => {
    seen.push({ auth: init.headers.authorization, body: init.body });
    return { ok: false, status: 403, json: async () => ({ errors: [{ message: 'token SECRETTOKEN account ACCOUNT123' }] }) };
  };
  const code = await main({ argv: [], env: { CF_ANALYTICS_TOKEN: 'SECRETTOKEN', CF_ACCOUNT_ID: 'ACCOUNT123' }, fetchImpl, now: () => NOW, log: (l) => lines.push(l) });
  assert.equal(code, 3);
  assert.equal(seen.length, 8, 'seven datasets and the breaker status');
  assert.deepEqual(seen.map((s) => s.auth), [...Array<string>(7).fill('Bearer SECRETTOKEN'), undefined], 'no token to the status file\'s host');
  assert.doesNotMatch(lines.join('\n'), /SECRETTOKEN|ACCOUNT123/);
  const missing: string[] = [];
  assert.equal(await main({ argv: [], env: {}, log: (l) => missing.push(l) }), 3);
  assert.match(missing[0]!, /CF_ANALYTICS_TOKEN is not set/);
});

test('usage alarm workflow: only CF_ANALYTICS_TOKEN, read-only, two daily crons, pinned actions', () => {
  const yml = readFileSync(fileURLToPath(new URL('../.github/workflows/usage-alarm.yml', import.meta.url)), 'utf8');
  assert.deepEqual([...new Set([...yml.matchAll(/secrets\.(\w+)/g)].map((m) => m[1]))], ['CF_ANALYTICS_TOKEN']);
  assert.deepEqual([...yml.matchAll(/^\s+- cron: '(.+)'/gm)].map((m) => m[1]).length, 2);
  assert.doesNotMatch(yml, /(: write|environment:)/);
  assert.match(yml, /workflow_dispatch:/);
  assert.match(yml, /^permissions:\n {2}contents: read\n/m);
});
