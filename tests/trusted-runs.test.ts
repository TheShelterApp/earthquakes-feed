import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_LISTING_PAGES, MAX_RUNS, PER_PAGE, findTrustedArtifacts, ownRepoRun, trustedArtifact, trustedRun } from '../scripts/lib/trusted-runs.mjs';
import { FORK_ID, FakeGitHub, REPO_ID } from './fixtures/github-runs.js';

// The provenance check of runs and artifacts (scripts/lib/trusted-runs.mjs). GitHub is a stub; nothing leaves the machine.

const NOW = Date.parse('2026-12-20T12:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const NAME = 'walk-blocked-history';
const FILE = 'history.yml';
const search = (gh: FakeGitHub, over: Partial<Parameters<typeof findTrustedArtifacts>[0]> = {}) =>
  findTrustedArtifacts({ get: gh.get, repo: 'o/r', name: NAME, workflows: [FILE], sinceMs: NOW - 26 * HOUR, ...over });

test('trustedRun: a scheduled or dispatched run of the named workflow file on this repository\'s main, nothing else', () => {
  const run = new FakeGitHub().run(1, FILE, NOW);
  assert.equal(trustedRun(run, [FILE]), true);
  assert.equal(trustedRun({ ...run, event: 'schedule' }, ['stats.yml', FILE]), true);
  assert.equal(trustedRun({ ...run, path: `.github/workflows/${FILE}@main` }, [FILE]), true, 'GitHub may name the ref in the path');
  assert.equal(trustedRun({ ...run, event: 'pull_request' }, [FILE]), false);
  assert.equal(trustedRun({ ...run, event: 'push' }, [FILE]), false);
  assert.equal(trustedRun({ ...run, path: '.github/workflows/validate.yml' }, [FILE]), false);
  assert.equal(trustedRun({ ...run, path: `other/.github/workflows/${FILE}` }, [FILE]), false);
  assert.equal(trustedRun({ ...run, head_branch: 'feature' }, [FILE]), false);
  assert.equal(trustedRun({ ...run, head_repository: { id: FORK_ID } }, [FILE]), false);
  assert.equal(trustedRun({ ...run, head_repository: null }, [FILE]), false);
  for (const v of [null, undefined, [], 'x', {}]) assert.equal(trustedRun(v, [FILE]), false);
  // ownRepoRun leaves the branch and the file open: a dispatch from another branch is still this repository's own.
  assert.equal(ownRepoRun({ ...run, head_branch: 'feature', path: '' }), true);
  assert.equal(ownRepoRun({ ...run, head_repository: { id: FORK_ID } }), false);
  assert.equal(ownRepoRun({ ...run, event: 'pull_request' }), false);
});

test('trustedArtifact: only an artifact whose listing entry names a run on this repository\'s main; without its run it does not count', () => {
  const wr = { id: 10, repository_id: REPO_ID, head_repository_id: REPO_ID, head_branch: 'main' };
  assert.equal(trustedArtifact({ workflow_run: wr }), true);
  assert.equal(trustedArtifact({ workflow_run: { ...wr, head_repository_id: FORK_ID } }), false);
  assert.equal(trustedArtifact({ workflow_run: { ...wr, head_branch: 'feature' } }), false);
  for (const workflow_run of [null, undefined, {}, { id: 10 }, { id: 10, head_branch: 'main' }]) assert.equal(trustedArtifact({ workflow_run }), false);
  assert.equal(trustedArtifact(null), false);
});

test('findTrustedArtifacts: the newest non-expired artifact of that name; none is a settled answer', async () => {
  const gh = new FakeGitHub();
  assert.deepEqual(await search(gh), { ok: true, complete: true, artifacts: [] });
  const old = gh.artifact(NAME, gh.run(10, FILE, NOW - 30 * HOUR));
  assert.deepEqual(await search(gh), { ok: true, complete: true, artifacts: [{ id: old.id, createdAtMs: NOW - 30 * HOUR, runId: 10 }] }, 'one older than sinceMs is returned with its age');
  const second = gh.artifact(NAME, gh.run(20, FILE, NOW - 5 * HOUR));
  const newest = gh.artifact(NAME, gh.run(30, FILE, NOW - 2 * HOUR, { event: 'schedule' }));
  gh.artifact(NAME, gh.run(40, FILE, NOW - HOUR), { expired: true });
  gh.artifact(`${NAME}-2`, gh.run(50, FILE, NOW - HOUR));
  assert.deepEqual((await search(gh)).artifacts.map((a) => a.id), [newest.id]);
  assert.deepEqual((await search(gh, { n: 2 })).artifacts.map((a) => a.id), [newest.id, second.id]);
  const all = await search(gh, { n: 5 });
  assert.deepEqual([all.complete, all.artifacts.map((a) => a.runId)], [true, [30, 20, 10]], 'fewer than n, and there are no more');
  assert.ok(gh.calls.every((c) => !c.includes('/workflows/')), 'a listing that settles it is all that is read');
});

test('findTrustedArtifacts: newer artifacts of other runs are passed over (a fork, a pull request, another branch, another workflow, no run)', async () => {
  const gh = new FakeGitHub();
  const real = gh.artifact(NAME, gh.run(1, FILE, NOW - 10 * HOUR));
  gh.artifact(NAME, gh.run(2, FILE, NOW - 5 * HOUR, { event: 'pull_request', head_repository: { id: FORK_ID } }));
  gh.artifact(NAME, gh.run(3, FILE, NOW - 4 * HOUR, { event: 'pull_request' }));
  gh.artifact(NAME, gh.run(4, FILE, NOW - 3 * HOUR, { head_branch: 'feature' }));
  gh.artifact(NAME, gh.run(5, 'validate.yml', NOW - 2 * HOUR));
  gh.artifact(NAME, gh.run(6, FILE, NOW - HOUR), { workflow_run: null });
  const r = await search(gh);
  assert.deepEqual([r.ok, r.artifacts.map((a) => a.id)], [true, [real.id]]);
  gh.artifacts.splice(gh.artifacts.indexOf(real), 1);
  assert.deepEqual(await search(gh), { ok: true, complete: true, artifacts: [] });
});

test('findTrustedArtifacts: a crowded listing is paged, then the workflow\'s own runs are searched', async () => {
  const paged = new FakeGitHub();
  const real = paged.artifact(NAME, paged.run(1, FILE, NOW - 10 * HOUR));
  paged.crowd(NAME, FILE, 3 * PER_PAGE, NOW - 9 * HOUR);
  assert.deepEqual((await search(paged)).artifacts.map((a) => a.id), [real.id]);
  assert.equal(paged.calls.length, 5, 'four pages and one run');

  const flooded = new FakeGitHub();
  const own = flooded.artifact(NAME, flooded.run(1, FILE, NOW - 25 * HOUR));
  flooded.crowd(NAME, FILE, MAX_LISTING_PAGES * PER_PAGE + 1, NOW - 24 * HOUR);
  const r = await search(flooded);
  assert.deepEqual([r.ok, r.complete, r.artifacts.map((a) => a.id)], [true, true, [own.id]]);
  assert.equal(flooded.calls.filter((c) => c.includes('/actions/artifacts?')).length, MAX_LISTING_PAGES);
  assert.ok(flooded.calls.some((c) => c.includes(`/workflows/${FILE}/runs?branch=main&event=schedule&created=%3E%3D2026-12-19T10%3A00%3A00Z`)));
  // The own artifact gone: the runs settle that there is none. No scheduled run at all is an answer, not a gap.
  flooded.artifacts.splice(flooded.artifacts.indexOf(own), 1);
  assert.deepEqual(await search(flooded), { ok: true, complete: true, artifacts: [] });
});

test('findTrustedArtifacts: in the search by runs a skipped run costs no read; past its bound the answer is not settled', async () => {
  const crowded = (): FakeGitHub => {
    const gh = new FakeGitHub();
    gh.crowd(NAME, FILE, MAX_LISTING_PAGES * PER_PAGE + 1, NOW - 24 * HOUR);
    return gh;
  };
  const perRun = (gh: FakeGitHub): number => gh.calls.filter((c) => /\/runs\/\d+\/artifacts/.test(c)).length;
  // The hourly ticks of a walk that is switched off, over the marker's 26 h.
  const skipped = crowded();
  for (let i = 0; i < 26; i++) skipped.run(100 + i, FILE, NOW - i * HOUR, { conclusion: 'skipped' });
  assert.deepEqual(await search(skipped), { ok: true, complete: true, artifacts: [] });
  assert.equal(perRun(skipped), 0);
  // 26 runs that ran and left no such artifact: within the bound, settled.
  const quiet = crowded();
  for (let i = 0; i < 26; i++) quiet.run(100 + i, FILE, NOW - i * HOUR);
  assert.deepEqual(await search(quiet), { ok: true, complete: true, artifacts: [] });
  assert.equal(perRun(quiet), 26);
  // More runs than the bound: not settled, and it says so.
  const many = crowded();
  for (let i = 0; i < MAX_RUNS + 1; i++) many.run(100 + i, FILE, NOW - i * 10 * MIN);
  const r = await search(many);
  assert.deepEqual([r.ok, r.complete, r.artifacts], [true, false, []]);
  assert.match('message' in r ? r.message : '', /^walk-blocked-history: the listing holds too many artifacts of other runs, and the newest 40 run\(s\) of history\.yml left 0 of the 1 wanted$/);
  assert.equal(perRun(many), MAX_RUNS);
});

test('findTrustedArtifacts: in the search by runs each listed run is checked again, whatever the listing\'s filters let through', async () => {
  const gh = new FakeGitHub();
  const own = gh.artifact(NAME, gh.run(1, FILE, NOW - 25 * HOUR));
  gh.crowd(NAME, FILE, MAX_LISTING_PAGES * PER_PAGE + 1, NOW - 24 * HOUR);
  // The runs listing answers every run of the crowd too, newest first, as if it had no event and branch filter.
  const newest = [...gh.runs.values()].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const get = async (path: string): Promise<unknown> => (path.includes('/workflows/') ? { total_count: 11, workflow_runs: [...newest.slice(0, 10), gh.runs.get(1)] } : gh.get(path));
  const r = await search(gh, { get });
  assert.deepEqual([r.ok, r.complete, r.artifacts.map((a) => a.id)], [true, true, [own.id]]);
});

test('findTrustedArtifacts: listingOnly reads the listing\'s pages and no runs listing; past its pages the answer is not settled', async () => {
  const gh = new FakeGitHub();
  const own = gh.artifact(NAME, gh.run(1, FILE, NOW - 23 * HOUR));
  gh.crowd(NAME, FILE, 3 * PER_PAGE, NOW - 9 * HOUR);
  assert.deepEqual((await search(gh, { listingOnly: true })).artifacts.map((a) => a.id), [own.id]);
  gh.crowd(NAME, FILE, MAX_LISTING_PAGES * PER_PAGE, NOW - 22 * HOUR, 800_000);
  const r = await search(gh, { listingOnly: true });
  assert.deepEqual([r.ok, r.complete, r.artifacts], [true, false, []]);
  assert.match('message' in r ? r.message : '', /^walk-blocked-history: the listing holds too many artifacts of other runs; what was read of it left 0 of the 1 wanted$/);
  assert.ok(gh.calls.every((c) => !c.includes('/workflows/')));
});

test('findTrustedArtifacts: a failed read, whichever it is, is no answer; so is a body without its list', async () => {
  const gh = new FakeGitHub();
  gh.artifact(NAME, gh.run(1, FILE, NOW - 25 * HOUR));
  const failed = async (fail: RegExp, over: FakeGitHub = gh): Promise<string> => {
    over.fail = fail;
    const r = await search(over);
    assert.deepEqual([r.ok, r.complete, r.artifacts], [false, false, []]);
    return 'message' in r ? r.message : '';
  };
  assert.equal(await failed(/\/actions\/artifacts\?/), 'listing walk-blocked-history: HTTP 500 after 3 attempt(s)');
  assert.equal(await failed(/\/runs\/1$/), 'the run of walk-blocked-history artifact 1: HTTP 500 after 3 attempt(s)');
  gh.crowd(NAME, FILE, MAX_LISTING_PAGES * PER_PAGE + 1, NOW - 24 * HOUR);
  assert.equal(await failed(/&page=2$/), 'listing walk-blocked-history: HTTP 500 after 3 attempt(s)');
  assert.equal(await failed(/event=schedule/), 'the schedule runs of history.yml: HTTP 500 after 3 attempt(s)');
  assert.equal(await failed(/\/runs\/1\/artifacts/), 'the walk-blocked-history artifact of run 1: HTTP 500 after 3 attempt(s)');
  const odd = await findTrustedArtifacts({ get: async () => ({ message: 'Server Error' }), repo: 'o/r', name: NAME, workflows: [FILE] });
  assert.deepEqual(odd, { ok: false, complete: false, artifacts: [], message: 'listing walk-blocked-history: no artifacts list in the answer' });
});
