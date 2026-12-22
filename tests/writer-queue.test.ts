import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MAX_EVENT_PAGES,
  MAX_QUEUED,
  MAX_RUNS_JUDGED,
  OPEN_RUN_STATUSES,
  STALE_RUN_MS,
  classifyRun,
  decideGate,
  decideRetrack,
  describeForeign,
  queueOf,
  readQueue,
  run,
  workflowOf,
  type JobJson,
  type QueueEntry,
  type RunJson,
} from '../scripts/writer-queue.mjs';

// SHLTR-149: the writer gate (scripts/writer-queue.mjs) on fixture API answers: how a run of the writer group is
// classified from its jobs, the gate's decision, and the 10-dispatch loop of the acceptance (at most 2 queued, the rest
// refused at once).

const NOW = Date.parse('2026-11-14T15:00:00Z');
const REPO = 'TheShelterApp/earthquakes-feed';
const iso = (minAgo: number): string => new Date(NOW - minAgo * 60_000).toISOString();
const REPO_ID = 42;
const runJson = (id: number, wf: string, status: string, minAgo = 1, over: Partial<RunJson> = {}): RunJson => ({
  id,
  path: `.github/workflows/${wf}`,
  status,
  event: 'workflow_dispatch',
  created_at: iso(minAgo),
  head_branch: 'main',
  repository: { id: REPO_ID },
  head_repository: { id: REPO_ID },
  ...over,
});
/** The same as a pull request's run from a fork, on a branch called main there. */
const forkRun = (id: number, wf: string, status: string, minAgo = 1): RunJson => runJson(id, wf, status, minAgo, { event: 'pull_request', head_repository: { id: 7 } });
const job = (name: string, status: string, conclusion: string | null = null): JobJson => ({ name, status, conclusion });

test('classifyRun: the writing job decides; before it is listed the run is about to enter; a failed gate or skipped jobs is a refusal', () => {
  const c = (wf: string, jobs: JobJson[], status = 'in_progress', minAgo = 1) => classifyRun(runJson(1, wf, status, minAgo), jobs, NOW);
  assert.equal(c('aggregate.yml', [job('aggregate', 'in_progress')]), 'holding');
  // A job held by its concurrency group is `pending`; any other unfinished state of the writing job is a wait too.
  for (const s of ['pending', 'queued', 'waiting', 'requested']) assert.equal(c('aggregate.yml', [job('aggregate', s)], 'pending'), 'waiting', s);
  assert.equal(c('backfill.yml', [job('gate', 'completed', 'success'), job('backfill', 'pending')]), 'waiting');
  assert.equal(c('backfill.yml', [job('gate', 'completed', 'success'), job('backfill', 'in_progress')]), 'holding');
  assert.equal(c('backfill.yml', [job('gate', 'completed', 'success'), job('backfill', 'completed', 'success')]), 'done');
  // GitHub lists a job only once its `needs` are met: the gate deciding, or just done.
  assert.equal(c('backfill.yml', [job('gate', 'in_progress')]), 'approaching');
  assert.equal(c('backfill.yml', [job('gate', 'completed', 'success')]), 'approaching');
  assert.equal(c('backfill.yml', []), 'approaching');
  assert.equal(c('archive.yml', [job('gate', 'completed', 'failure')]), 'refused');
  assert.equal(c('backfill.yml', [job('gate', 'completed', 'success'), job('backfill', 'completed', 'skipped')]), 'done');
  assert.equal(c('backfill.yml', [job('gate', 'completed', 'success'), { name: 'other', status: 'completed', conclusion: 'skipped' }]), 'refused');
  // backfill's dry run: its gate and writing job are skipped, so it never counts as queued.
  assert.equal(c('backfill.yml', [job('plan', 'in_progress'), job('gate', 'completed', 'skipped'), job('backfill', 'completed', 'skipped')]), 'done');
  assert.equal(c('backfill.yml', [job('plan', 'in_progress'), job('gate', 'completed', 'skipped')]), 'refused');
  assert.equal(c('derive.yml', [], 'completed'), 'done');
  // Ghosts: GitHub lists a few runs `queued` for weeks with no job (backfill 37655510824 of 2026-10-07).
  assert.equal(c('backfill.yml', [], 'queued', STALE_RUN_MS / 60_000 + 1), 'stale');
  assert.equal(c('history.yml', []), null);
  assert.equal(workflowOf({ path: '.github/workflows/derive.yml@refs/heads/main' }), 'derive.yml');
  assert.equal(workflowOf({ path: '.github/workflows/walk-fallback.yml' }), null);
});

test('queueOf: unfinished writer runs, oldest first, each once; finished runs and other workflows left out', () => {
  const q = queueOf(
    [
      { run: runJson(30, 'backfill.yml', 'in_progress'), jobs: [job('gate', 'in_progress')] },
      { run: runJson(10, 'aggregate.yml', 'in_progress'), jobs: [job('aggregate', 'in_progress')] },
      { run: runJson(20, 'aggregate.yml', 'pending'), jobs: [job('aggregate', 'pending')] },
      { run: runJson(20, 'aggregate.yml', 'pending'), jobs: [job('aggregate', 'pending')] },
      { run: runJson(25, 'history.yml', 'in_progress'), jobs: [] },
      { run: runJson(5, 'derive.yml', 'completed'), jobs: [] },
    ],
    NOW,
  );
  assert.deepEqual(q.map((e) => [e.id, e.workflow, e.state]), [
    [10, 'aggregate.yml', 'holding'],
    [20, 'aggregate.yml', 'waiting'],
    [30, 'backfill.yml', 'approaching'],
  ]);
});

const entry = (id: number, workflow: string, state: QueueEntry['state']): QueueEntry => ({ id, workflow, event: 'workflow_dispatch', created: null, state });

test('decideGate: admitted while fewer than 2 runs created before it are queued; the holder, later runs and refused runs do not count', () => {
  const holder = entry(1, 'aggregate.yml', 'holding');
  assert.equal(decideGate({ queue: [holder, entry(9, 'backfill.yml', 'approaching')], selfId: 9, workflow: 'backfill.yml' }).admit, true);
  const one = decideGate({ queue: [holder, entry(2, 'aggregate.yml', 'waiting'), entry(9, 'backfill.yml', 'approaching')], selfId: 9, workflow: 'backfill.yml' });
  assert.deepEqual([one.admit, one.level, one.ahead.map((e) => e.id)], [true, 'notice', [2]]);
  const later = [holder, entry(2, 'backfill.yml', 'waiting'), entry(10, 'backfill.yml', 'approaching'), entry(11, 'backfill.yml', 'approaching')];
  assert.equal(decideGate({ queue: later, selfId: 9, workflow: 'backfill.yml' }).admit, true, 'runs created after it are theirs to decide');
  const refusedAhead = [holder, entry(2, 'backfill.yml', 'refused'), entry(3, 'backfill.yml', 'refused'), entry(4, 'derive.yml', 'stale')];
  assert.equal(decideGate({ queue: refusedAhead, selfId: 9, workflow: 'backfill.yml' }).admit, true);
  // At the bound: aggregate waiting counts like any writer.
  const full = [holder, entry(2, 'aggregate.yml', 'waiting'), entry(3, 'backfill.yml', 'approaching')];
  const no = decideGate({ queue: full, selfId: 9, workflow: 'backfill.yml' });
  assert.deepEqual([no.admit, no.level], [false, 'error']);
  assert.match(no.message, /^backfill\.yml: not joining the earthquakes-feed-writer group: 2 writer run\(s\) queued ahead \(aggregate #2 waiting, backfill #3 approaching\); holding the group: aggregate #1 holding, at the bound of 2; .*force=true/);
  const walk = decideGate({ queue: full, selfId: 9, workflow: 'backfill.yml', retried: true });
  assert.deepEqual([walk.admit, walk.level], [false, 'warning']);
  assert.match(walk.message, /the next scheduled run does its work$/);
  const forced = decideGate({ queue: full, selfId: 9, workflow: 'derive.yml', force: true });
  assert.deepEqual([forced.admit, forced.level], [true, 'warning']);
  assert.equal(MAX_QUEUED, 2);
});

test('decideGate: 10 backfill dispatches in a loop: 2 join, 8 are refused, whether the gates decide one after another or all at once', () => {
  const holder = entry(1, 'aggregate.yml', 'holding');
  const ids = Array.from({ length: 10 }, (_, i) => 100 + i);
  // One after another: each gate sees the earlier runs as decided (admitted: approaching or waiting; refused).
  const states = new Map<number, QueueEntry['state']>();
  for (const id of ids) {
    const queue = [holder, ...ids.filter((x) => x < id).map((x) => entry(x, 'backfill.yml', states.get(x)!)), entry(id, 'backfill.yml', 'approaching')];
    states.set(id, decideGate({ queue, selfId: id, workflow: 'backfill.yml' }).admit ? 'waiting' : 'refused');
  }
  assert.deepEqual(ids.filter((id) => states.get(id) === 'waiting'), [100, 101]);
  // All at once: every gate sees every other run still deciding (approaching): an undecided gate counts as queued, so
  // the same two join.
  const all = [holder, ...ids.map((id) => entry(id, 'backfill.yml', 'approaching'))];
  assert.deepEqual(ids.filter((id) => decideGate({ queue: all, selfId: id, workflow: 'backfill.yml' }).admit), [100, 101]);
});

/** A fake GitHub API: unfinished runs by status and event (newest first, in pages), jobs by run id; every call is recorded.
 *  `count`: the total_count of a runs listing, from the number of its runs. */
function fakeApi(runs: RunJson[], jobs: Record<number, JobJson[]>, { failJobsOf = null as number | null, status = 200, aggregateState = 'active' as string | null, runsBody = null as unknown, count = (n: number): number | undefined => n } = {}) {
  const calls: string[] = [];
  const fetchImpl = async (url: string, init?: { headers?: Record<string, string> }): Promise<Response> => {
    calls.push(url);
    assert.equal(init?.headers?.['authorization'], 'Bearer t');
    const u = new URL(url);
    assert.equal(u.host, 'api.github.com');
    if (status !== 200) return new Response('{}', { status });
    if (u.pathname === '/repos/TheShelterApp/earthquakes-feed/actions/workflows/aggregate.yml') {
      return aggregateState === null ? new Response('{}', { status: 404 }) : Response.json({ id: 1, path: '.github/workflows/aggregate.yml', state: aggregateState });
    }
    const m = /^\/repos\/TheShelterApp\/earthquakes-feed\/actions\/runs\/(\d+)\/jobs$/.exec(u.pathname);
    if (m) {
      if (Number(m[1]) === failJobsOf) return new Response('{}', { status: 502 });
      return Response.json({ total_count: (jobs[Number(m[1])] ?? []).length, jobs: jobs[Number(m[1])] ?? [] });
    }
    assert.equal(u.pathname, '/repos/TheShelterApp/earthquakes-feed/actions/runs');
    if (runsBody !== null) return Response.json(runsBody);
    const q = u.searchParams;
    const per = Number(q.get('per_page'));
    const from = (Number(q.get('page') ?? 1) - 1) * per;
    const all = runs.filter((r) => r.status === q.get('status') && (!q.has('event') || r.event === q.get('event'))).sort((a, b) => b.id - a.id);
    return Response.json({ total_count: count(all.length), workflow_runs: all.slice(from, from + per) });
  };
  return { fetchImpl, calls };
}

const fixtureRuns = (): { runs: RunJson[]; jobs: Record<number, JobJson[]> } => ({
  runs: [
    runJson(500, 'aggregate.yml', 'in_progress', 2),
    runJson(501, 'aggregate.yml', 'in_progress', 1),
    runJson(502, 'backfill.yml', 'in_progress', 1),
    runJson(503, 'backfill.yml', 'in_progress', 0.5),
    runJson(504, 'first-solutions.yml', 'in_progress', 20),
    // A ghost like backfill run 37655510824 (queued since 2026-10-07, no job).
    runJson(499, 'backfill.yml', 'queued', 60 * 24 * 38),
  ],
  jobs: {
    500: [job('aggregate', 'in_progress')],
    501: [job('aggregate', 'pending')],
    502: [job('gate', 'completed', 'success'), job('backfill', 'pending')],
    503: [job('gate', 'in_progress')],
  },
});

test('readQueue: one listing per open status, then the jobs of each writer run that is not a ghost', async () => {
  const { runs, jobs } = fixtureRuns();
  const api = fakeApi(runs, jobs);
  const { queue: q, truncated, foreign } = await readQueue({ repo: REPO, token: 't', nowMs: NOW, fetchImpl: api.fetchImpl, sleep: async () => {} });
  assert.deepEqual([truncated, foreign], [false, []]);
  assert.deepEqual(q.map((e) => [e.id, e.state]), [[499, 'stale'], [500, 'holding'], [501, 'waiting'], [502, 'waiting'], [503, 'approaching']]);
  assert.equal(api.calls.filter((c) => c.includes('/jobs')).length, 4, 'no jobs read for the ghost or for other workflows');
  assert.equal(api.calls.filter((c) => !c.includes('/jobs')).length, OPEN_RUN_STATUSES.length);
});

const readFrom = (api: ReturnType<typeof fakeApi>) => readQueue({ repo: REPO, token: 't', nowMs: NOW, fetchImpl: api.fetchImpl, sleep: async () => {} });
/** The CLI on a fake API: its exit code, its lines and what it wrote to $GITHUB_OUTPUT. */
async function cli(cmd: string, api: ReturnType<typeof fakeApi>, env: Record<string, string> = {}) {
  const lines: string[] = [];
  let out = '';
  const code = await run({
    argv: [cmd],
    env: { GH_TOKEN: 't', GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: '900', WRITER_WORKFLOW: 'backfill.yml', GITHUB_OUTPUT: '/out', ...env },
    nowMs: NOW,
    fetchImpl: api.fetchImpl,
    sleep: async () => {},
    log: (l) => lines.push(l),
    appendOutput: (_f, t) => (out += t),
  });
  return { code, lines, out };
}

test('readQueue: only scheduled and dispatched runs of this repository are writers, on any branch; the others are named, not counted', async () => {
  const forks = ['aggregate.yml', 'backfill.yml', 'archive.yml', 'derive.yml', 'state-gc.yml'].map((wf, i) => forkRun(10 + i, wf, 'queued'));
  const api = fakeApi(forks, {});
  const read = await readFrom(api);
  assert.deepEqual([read.queue, read.truncated], [[], false]);
  assert.deepEqual(read.foreign.map((r) => [r.id, r.workflow, r.event]).sort(), forks.map((r) => [r.id, workflowOf(r), 'pull_request']));
  assert.equal(api.calls.filter((c) => c.includes('/jobs')).length, 0);
  // The gate joins, and its log names what it did not count.
  const gate = await cli('gate', api);
  assert.deepEqual([gate.code, gate.out], [0, 'admit=true\n']);
  assert.ok(gate.lines.some((l) => /^writer queue: 5 open run\(s\) not counted, neither scheduled nor dispatched in this repository: .*backfill #11 \(pull_request\)/.test(l)), gate.lines.join('\n'));
  // A dispatch from a branch and a scheduled run take the group; a pull request's run from a branch of this repository,
  // and a run without a head repository, do not count.
  const own = await readFrom(fakeApi([
    runJson(20, 'backfill.yml', 'queued', 1, { head_branch: 'feature' }),
    runJson(21, 'archive.yml', 'queued', 1, { event: 'schedule' }),
    runJson(22, 'derive.yml', 'queued', 1, { event: 'pull_request', head_branch: 'feature' }),
    runJson(23, 'derive.yml', 'queued', 1, { head_repository: null }),
  ], {}));
  assert.deepEqual(own.queue.map((e) => [e.id, e.state]), [[20, 'approaching'], [21, 'approaching']]);
  assert.deepEqual(own.foreign.map((r) => r.id).sort(), [22, 23]);
  assert.equal(describeForeign([]), null);
  assert.match(describeForeign(Array.from({ length: 12 }, (_, i) => ({ id: i, workflow: 'derive.yml', event: null })))!, /derive #9 \(no event\), 2 more$/);
});

test('readQueue: a status with more runs than one page is read again by event, so runs of other events hide no writer', async () => {
  const runs = [runJson(1, 'aggregate.yml', 'queued', 5, { event: 'schedule' }), runJson(2, 'backfill.yml', 'queued', 4), ...Array.from({ length: 250 }, (_, i) => forkRun(100 + i, 'validate.yml', 'queued'))];
  const api = fakeApi(runs, {});
  const read = await readFrom(api);
  assert.deepEqual([read.queue.map((e) => e.id), read.truncated], [[1, 2], false]);
  assert.equal(api.calls.filter((c) => !c.includes('/jobs')).length, OPEN_RUN_STATUSES.length + 2, 'one more listing per event, for that status only');
  // Both ahead of the gate's own run: refused as at any other time.
  assert.deepEqual((await cli('gate', api)).out, 'admit=false\n');
});

test('readQueue: past its limits the answer is truncated: the gate and the re-track check refuse, force joins', async () => {
  // 250 open writer runs of this repository, all listed; the jobs of the oldest ones only.
  const many = Array.from({ length: 250 }, (_, i) => runJson(1000 + i, 'backfill.yml', 'queued'));
  const api = fakeApi(many, {});
  const read = await readFrom(api);
  assert.equal(read.truncated, true);
  assert.deepEqual(read.queue.map((e) => e.id), many.slice(0, MAX_RUNS_JUDGED).map((r) => r.id));
  assert.equal(api.calls.filter((c) => c.includes('/jobs')).length, MAX_RUNS_JUDGED);
  assert.deepEqual((await cli('gate', api, { GITHUB_RUN_ID: '1249' })).out, 'admit=false\n');
  // Nothing read is ahead of run 900: what was left out may be, so it refuses all the same.
  const first = await cli('gate', api);
  assert.deepEqual([first.code, first.out], [1, 'admit=false\n']);
  assert.ok(first.lines.some((l) => /^::error::backfill\.yml: not joining .* 0 writer run\(s\) queued ahead .*; more open runs than were read; every aggregate run/.test(l)), first.lines.join('\n'));
  assert.deepEqual((await cli('gate', api, { RETRIED: 'true' })).code, 0, 'a refused scheduled run stays a warning');
  const forced = await cli('gate', api, { FORCE: 'true' });
  assert.deepEqual([forced.code, forced.out], [0, 'admit=true\n']);
  assert.ok(forced.lines.some((l) => l.startsWith('::warning::backfill.yml: force=true, joining')));
  // More dispatched runs than the pages read, none of them a writer: still not known to be all.
  const paged = fakeApi(Array.from({ length: MAX_EVENT_PAGES * 100 + 1 }, (_, i) => runJson(1000 + i, 'history.yml', 'queued')), {}, { aggregateState: 'disabled_manually' });
  assert.deepEqual(await readFrom(paged), { queue: [], truncated: true, foreign: [] });
  assert.equal(paged.calls.filter((c) => c.includes('event=workflow_dispatch')).length, MAX_EVENT_PAGES);
  const retrack = await cli('retrack-check', paged);
  assert.equal(retrack.code, 1);
  assert.ok(retrack.lines.some((l) => /^::error::retrack refused .*more open runs than were read/.test(l)), retrack.lines.join('\n'));
});

test('readQueue: a count above the runs listed is not taken as more runs while the pages read cover it', async () => {
  const over = (runs: RunJson[], by = 1) => fakeApi(runs, { 1: [job('aggregate', 'in_progress')] }, { count: (n) => (n === 0 ? 0 : n + by), aggregateState: 'disabled_manually' });
  const listings = (api: ReturnType<typeof fakeApi>) => api.calls.filter((c) => c.includes('/actions/runs?')).length;
  // On the first page: one run listed, two counted. Nothing more is read, and a scheduled gate joins.
  const first = over([runJson(1, 'aggregate.yml', 'in_progress')]);
  const read = await readFrom(first);
  assert.deepEqual([read.queue.map((e) => [e.id, e.state]), read.truncated], [[[1, 'holding']], false]);
  assert.equal(listings(first), OPEN_RUN_STATUSES.length);
  const gate = await cli('gate', first, { RETRIED: 'true' });
  assert.deepEqual([gate.code, gate.out], [0, 'admit=true\n']);
  assert.equal((await cli('retrack-check', over([]))).code, 0);
  // On an event's pages: 100 listed and 101 counted, so a second page is read, and it is empty.
  const others = (n: number, event: string) => Array.from({ length: n }, (_, i) => runJson(1000 + i, 'history.yml', 'queued', 1, { event }));
  const event = over([runJson(1, 'aggregate.yml', 'in_progress'), ...others(100, 'schedule')]);
  assert.deepEqual([(await readFrom(event)).truncated, listings(event)], [false, OPEN_RUN_STATUSES.length + 3]);
  assert.deepEqual((await cli('gate', event)).out, 'admit=true\n');
  // A short second page with the count one above it.
  assert.equal((await readFrom(over(others(150, 'workflow_dispatch')))).truncated, false);
  // A short first page whose count names a second one is still read again by event.
  const short = over([runJson(1, 'aggregate.yml', 'queued'), ...others(98, 'schedule')], 70);
  assert.deepEqual([(await readFrom(short)).queue.map((e) => e.id), listings(short) > OPEN_RUN_STATUSES.length], [[1], true]);
  // An empty page before the last one that the count names: not known to be all.
  assert.equal((await readFrom(over(others(100, 'schedule'), 150))).truncated, true);
});

test('readQueue: a listing without a count has more while its pages are full', async () => {
  const at = (n: number) => fakeApi(Array.from({ length: n }, (_, i) => runJson(1000 + i, 'history.yml', 'queued')), {}, { count: () => undefined });
  const listed = async (n: number) => {
    const api = at(n);
    return [(await readFrom(api)).truncated, api.calls.length - OPEN_RUN_STATUSES.length];
  };
  assert.deepEqual(await listed(99), [false, 0]);
  assert.deepEqual(await listed(150), [false, 3], 'one scheduled page, two dispatched');
  assert.deepEqual(await listed(MAX_EVENT_PAGES * 100), [true, 1 + MAX_EVENT_PAGES]);
});

test('readQueue: an answer without a runs list is a failed read, not an empty queue', async () => {
  const api = fakeApi([], {}, { runsBody: { message: 'Server Error' } });
  await assert.rejects(readFrom(api), /\/actions\/runs\?status=queued&per_page=100: no runs list in the answer$/);
  const gate = await cli('gate', api);
  assert.deepEqual([gate.code, gate.out], [1, 'admit=false\n']);
});

test('run gate: refused at the bound (exit 1, admit=false, an ::error:: naming the queue); a walk tick is a warning; force joins', async () => {
  const { runs, jobs } = fixtureRuns();
  const env = (over: Record<string, string> = {}) => ({ GH_TOKEN: 't', GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: '503', WRITER_WORKFLOW: 'backfill.yml', GITHUB_OUTPUT: '/out', ...over });
  const go = async (e: Record<string, string>, api = fakeApi(runs, jobs)) => {
    const lines: string[] = [];
    let out = '';
    const code = await run({ argv: ['gate'], env: e, nowMs: NOW, fetchImpl: api.fetchImpl, sleep: async () => {}, log: (l) => lines.push(l), appendOutput: (_f, t) => (out += t) });
    return { code, lines, out };
  };
  // 503 sees 501 (aggregate waiting) and 502 (backfill waiting) ahead.
  const refused = await go(env());
  assert.deepEqual([refused.code, refused.out], [1, 'admit=false\n']);
  assert.ok(refused.lines.some((l) => /^::error::backfill\.yml: not joining .*aggregate #501 waiting, backfill #502 waiting.*force=true/.test(l)), refused.lines.join('\n'));
  const walk = await go(env({ RETRIED: 'true' }));
  assert.deepEqual([walk.code, walk.out], [0, 'admit=false\n']);
  assert.ok(walk.lines.some((l) => l.startsWith('::warning::backfill.yml: not joining')));
  const forced = await go(env({ FORCE: 'true' }));
  assert.deepEqual([forced.code, forced.out], [0, 'admit=true\n']);
  // 502's own gate, earlier: only 501 was ahead.
  const early = await go(env({ GITHUB_RUN_ID: '502' }));
  assert.deepEqual([early.code, early.out], [0, 'admit=true\n']);
  // The queue cannot be read: fail closed, unless forced.
  const broken = await go(env(), fakeApi(runs, jobs, { failJobsOf: 501 }));
  assert.deepEqual([broken.code, broken.out], [1, 'admit=false\n']);
  assert.ok(broken.lines.some((l) => /^::error::writer-queue: could not read the writer queue \(GET .*jobs.*HTTP 502\); not joining/.test(l)), broken.lines.join('\n'));
  const brokenForced = await go(env({ FORCE: 'true' }), fakeApi(runs, jobs, { status: 403 }));
  assert.deepEqual([brokenForced.code, brokenForced.out], [0, 'admit=true\n']);
  // Misconfigured: aggregate is never gated; no token.
  assert.equal((await go(env({ WRITER_WORKFLOW: 'aggregate.yml' }))).code, 3);
  assert.equal((await go(env({ GH_TOKEN: '' }))).code, 3);
});

test('retrack-check: the rollback re-track runs only with aggregate.yml disabled and no aggregate run in the writer queue; fails closed', async () => {
  const entry = (id: number, workflow: string, state: QueueEntry['state']): QueueEntry => ({ id, workflow, event: 'workflow_dispatch', created: iso(1), state });
  const self = entry(900, 'derive.yml', 'holding');
  assert.deepEqual(decideRetrack({ workflowState: 'disabled_manually', queue: [self] }), { ok: true, problems: [] });
  // Other writers, an aggregate ghost and a refused run do not block: none of them makes the transition.
  assert.equal(decideRetrack({ workflowState: 'disabled_manually', queue: [self, entry(901, 'backfill.yml', 'waiting'), entry(1, 'aggregate.yml', 'stale'), entry(902, 'archive.yml', 'refused')] }).ok, true);
  const active = decideRetrack({ workflowState: 'active', queue: [self] });
  assert.deepEqual([active.ok, active.problems.length], [false, 1]);
  assert.match(active.problems[0]!, /aggregate\.yml is `active`, not disabled_manually: gh workflow disable aggregate\.yml first/);
  for (const state of ['holding', 'waiting', 'approaching'] as const) {
    const d = decideRetrack({ workflowState: 'disabled_manually', queue: [self, entry(903, 'aggregate.yml', state)] });
    assert.equal(d.ok, false, state);
    assert.match(d.problems[0]!, new RegExp(`aggregate run\\(s\\) still in the writer queue \\(aggregate #903 ${state}\\)`));
  }
  assert.equal(decideRetrack({ workflowState: null, queue: [] }).ok, false);

  // The CLI, on the fake API (derive.yml's step: GH_TOKEN and GITHUB_REPOSITORY only).
  const go = async (api: ReturnType<typeof fakeApi>) => {
    const lines: string[] = [];
    const code = await run({ argv: ['retrack-check'], env: { GH_TOKEN: 't', GITHUB_REPOSITORY: REPO }, nowMs: NOW, fetchImpl: api.fetchImpl, sleep: async () => {}, log: (l) => lines.push(l) });
    return { code, lines };
  };
  const quiet = { runs: [runJson(900, 'derive.yml', 'in_progress', 1), runJson(901, 'backfill.yml', 'in_progress', 0.5)], jobs: { 900: [job('gate', 'completed', 'success'), job('derive', 'in_progress')], 901: [job('gate', 'completed', 'success'), job('backfill', 'pending')] } };
  const ok = await go(fakeApi(quiet.runs, quiet.jobs, { aggregateState: 'disabled_manually' }));
  assert.equal(ok.code, 0, ok.lines.join('\n'));
  assert.ok(ok.lines.some((l) => l.startsWith('retrack: aggregate.yml is disabled')));
  const enabled = await go(fakeApi(quiet.runs, quiet.jobs));
  assert.equal(enabled.code, 1);
  assert.ok(enabled.lines.some((l) => /^::error::retrack refused .*aggregate\.yml is `active`/.test(l)), enabled.lines.join('\n'));
  const { runs, jobs } = fixtureRuns();
  const queued = await go(fakeApi(runs, jobs, { aggregateState: 'disabled_manually' }));
  assert.equal(queued.code, 1);
  assert.ok(queued.lines.some((l) => /^::error::retrack refused .*aggregate #500 holding, aggregate #501 waiting/.test(l)), queued.lines.join('\n'));
  // Unreadable (the workflow or the queue): refused.
  assert.equal((await go(fakeApi(quiet.runs, quiet.jobs, { aggregateState: null }))).code, 1);
  assert.equal((await go(fakeApi(quiet.runs, quiet.jobs, { aggregateState: 'disabled_manually', status: 502 }))).code, 1);
});
