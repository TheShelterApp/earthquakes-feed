// Which workflow runs and artifacts of this repository count: one provenance check for every job that reads another
// run's artifact. An artifact's name says nothing about who made it: the repository is public, and a pull request's run
// (a fork's included) executes the workflow files of that pull request and can upload an artifact of any name. What
// counts is an artifact of a run of a named workflow file, on this repository's `main`, started by a schedule or a
// dispatch.
//
// Used by scripts/feed-health.mjs (the walks' and the state store's markers, the repository-size samples),
// src/state-sources.ts (the markers of the state store's jobs), src/first-solutions-collect.ts (an earlier run's output),
// scripts/writer-queue.mjs (which open runs are writers), scripts/health-liveness.mjs (health.yml's runs and its own) and
// the heartbeat Worker (heartbeat/src/worker.js: when an aggregate and a health run last finished; bundled into it, so a
// change to trustedRun reaches it with its next deploy).
//
// Dependency-free (Node >= 22); the caller brings the GitHub reader. Types: trusted-runs.d.mts.

/** The events that can only come from this repository itself: a fork or a pull request can trigger neither. */
export const TRUSTED_EVENTS = Object.freeze(['schedule', 'workflow_dispatch']);
/** GitHub's largest page. */
export const PER_PAGE = 100;
/** Pages of the by-name artifacts listing read before the search goes by runs. */
export const MAX_LISTING_PAGES = 10;
/** Runs read per search, in each of its two halves. An hourly walk has about 26 runs in its marker's 26 h. */
export const MAX_RUNS = 40;

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const errMsg = (e) => (e instanceof Error ? e.message.split('\n')[0] : String(e));
const timeOf = (v) => (typeof v === 'string' ? Date.parse(v) : NaN);

/** Whether a run (GET /repos/…/actions/runs/{id}) belongs to this repository, not to a fork's head, and was started by
 *  a schedule or a dispatch. */
export function ownRepoRun(run) {
  if (!isObject(run) || !TRUSTED_EVENTS.includes(run.event)) return false;
  return isObject(run.repository) && isObject(run.head_repository) && isNum(run.repository.id) && run.head_repository.id === run.repository.id;
}

/** Whether a run is one of `workflows` (file names under .github/workflows/) on this repository's `main`, started by a
 *  schedule or a dispatch. */
export function trustedRun(run, workflows) {
  if (!ownRepoRun(run) || run.head_branch !== 'main' || typeof run.path !== 'string') return false;
  const path = run.path.replace(/@.*$/, '');
  return workflows.some((w) => path === `.github/workflows/${w}`);
}

/** What an artifacts listing itself tells about an artifact's run: on `main` of this repository. An artifact without its
 *  run does not count. This only saves reads; trustedRun on the run decides. */
export function trustedArtifact(a) {
  if (!isObject(a) || !isObject(a.workflow_run)) return false;
  const wr = a.workflow_run;
  return isNum(wr.id) && wr.head_branch === 'main' && isNum(wr.repository_id) && wr.head_repository_id === wr.repository_id;
}

/** The non-expired artifacts named `name` of a listing, newest first. Throws on a body without a list. */
function namedArtifacts(body, name) {
  const list = isObject(body) && Array.isArray(body.artifacts) ? body.artifacts : null;
  if (list === null) throw new Error('no artifacts list in the answer');
  return list
    .filter((a) => isObject(a) && a.name === name && a.expired !== true && isNum(a.id) && Number.isFinite(timeOf(a.created_at)))
    .sort((a, b) => timeOf(b.created_at) - timeOf(a.created_at));
}

const picked = (a, runId) => ({ id: a.id, createdAtMs: timeOf(a.created_at), runId });

/**
 * The newest `n` artifacts named `name` of trusted runs of `workflows` (trustedRun), newest first.
 *
 * First the by-name listing, page by page (GitHub lists the newest first), each candidate's run confirmed. When that
 * does not settle it within MAX_LISTING_PAGES pages and `maxRuns` runs, the search goes by runs: the scheduled and the
 * dispatched runs of each workflow on `main` since `sinceMs`, newest first, and the artifacts of up to `maxRuns` of them.
 *
 * `get(path)` answers GitHub's parsed JSON for an API path (`/repos/…`) and throws when it cannot. The three outcomes
 * stay apart:
 * - `ok: false`: a read failed (`message`); nothing is known.
 * - `complete: false`: the bounds ended the search before `n` were found (`message`); `artifacts` may be short, and an
 *   empty list does not mean that there is none.
 * - `complete: true`: `n` were found, or there are no more.
 *
 * `sinceMs` bounds only the search by runs (the artifact's retention, or the age from which the caller drops it): an
 * older artifact that the listing shows is still returned, with its age.
 *
 * `listingOnly` leaves the search by runs out: for an artifact that only a few of its workflow's many runs upload, the
 * newest `maxRuns` runs would not settle it. A listing that did not settle it is `complete: false` then.
 */
export async function findTrustedArtifacts({ get, repo, name, workflows, n = 1, sinceMs, maxRuns = MAX_RUNS, listingOnly = false }) {
  const found = [];
  const done = () => ({ ok: true, complete: true, artifacts: found.slice(0, n) });
  try {
    const checked = new Map();
    let settled = false;
    let read = 0;
    listing: for (let page = 1; page <= MAX_LISTING_PAGES; page++) {
      let body;
      let candidates;
      try {
        body = await get(`/repos/${repo}/actions/artifacts?name=${encodeURIComponent(name)}&per_page=${PER_PAGE}&page=${page}`);
        candidates = namedArtifacts(body, name);
      } catch (e) {
        throw new Error(`listing ${name}: ${errMsg(e)}`);
      }
      for (const a of candidates.filter(trustedArtifact)) {
        const id = a.workflow_run.id;
        if (!checked.has(id)) {
          if (checked.size >= maxRuns) break listing;
          try {
            checked.set(id, trustedRun(await get(`/repos/${repo}/actions/runs/${id}`), workflows));
          } catch (e) {
            throw new Error(`the run of ${name} artifact ${a.id}: ${errMsg(e)}`);
          }
        }
        if (checked.get(id)) found.push(picked(a, id));
        if (found.length >= n) return done();
      }
      read += body.artifacts.length;
      if (body.artifacts.length < PER_PAGE && !(isNum(body.total_count) && body.total_count > read)) {
        settled = true;
        break;
      }
      if (body.artifacts.length === 0) break;
    }
    if (settled) return done();
    if (listingOnly) {
      return { ok: true, complete: false, artifacts: found, message: `${name}: the listing holds too many artifacts of other runs; what was read of it left ${found.length} of the ${n} wanted` };
    }

    // By runs: nothing but this repository's own runs is in these listings, whatever else carries the name.
    found.length = 0;
    const runs = new Map();
    let all = true;
    for (const workflow of workflows) {
      for (const event of TRUSTED_EVENTS) {
        const since = isNum(sinceMs) ? `&created=${encodeURIComponent(`>=${new Date(sinceMs).toISOString().slice(0, 19)}Z`)}` : '';
        let body;
        try {
          body = await get(`/repos/${repo}/actions/workflows/${workflow}/runs?branch=main&event=${event}${since}&per_page=${PER_PAGE}`);
          if (!isObject(body) || !Array.isArray(body.workflow_runs)) throw new Error('no runs list in the answer');
        } catch (e) {
          throw new Error(`the ${event} runs of ${workflow}: ${errMsg(e)}`);
        }
        // An empty listing is an answer: a workflow without a cron has no scheduled run.
        if (isNum(body.total_count) ? body.total_count > body.workflow_runs.length : body.workflow_runs.length >= PER_PAGE) all = false;
        for (const run of body.workflow_runs) if (isNum(run?.id) && trustedRun(run, workflows)) runs.set(run.id, run);
      }
    }
    // A run whose every job was skipped (a tick of a walk that is switched off) uploaded nothing: not worth a read.
    const newest = [...runs.values()].filter((r) => r.conclusion !== 'skipped').sort((a, b) => (timeOf(b.created_at) || 0) - (timeOf(a.created_at) || 0));
    for (const run of newest.slice(0, maxRuns)) {
      try {
        const body = await get(`/repos/${repo}/actions/runs/${run.id}/artifacts?name=${encodeURIComponent(name)}&per_page=${PER_PAGE}`);
        for (const a of namedArtifacts(body, name)) found.push(picked(a, run.id));
      } catch (e) {
        throw new Error(`the ${name} artifact of run ${run.id}: ${errMsg(e)}`);
      }
      if (found.length >= n) return done();
    }
    if (all && newest.length <= maxRuns) return done();
    return {
      ok: true,
      complete: false,
      artifacts: found,
      message: `${name}: the listing holds too many artifacts of other runs, and the newest ${Math.min(newest.length, maxRuns)} run(s) of ${workflows.join(', ')} left ${found.length} of the ${n} wanted`,
    };
  } catch (e) {
    return { ok: false, complete: false, artifacts: [], message: errMsg(e) };
  }
}
