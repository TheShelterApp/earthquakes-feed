// Cloudflare Worker cron: drive the GitHub workflows GitHub itself throttles.
// Exactly one dispatch per (workflow, intended UTC minute): Cron Triggers can fire a minute more than once (2026-10-14:
// twice a minute, 30 s apart), so every activation claims its minute in the dispatch ledger first (ledger.js).
// ONE per-minute trigger, fanned out by the scheduled UTC minute (and, for the daily jobs, the hour). The schedules never
// share a minute, so this reproduces the old three-cron behaviour EXACTLY while spending a single cron trigger
// (the account is capped at 5 cron triggers on the Workers free tier):
//   minute % 5 === 0     -> aggregate (keep the feed fresh, every 5 min)
//   minute 7,22,37,52    -> health    (watchdog every 15 min; offset so it never lands on aggregate)
//   minute 41            -> backfill  (walk history backward, hourly)
//   minute 48            -> first-solutions (earliest-solutions side index, hourly; dispatched with tick=1, so
//                           the workflow goes ahead only while the repository variable FIRST_SOLUTIONS_SCHEDULE
//                           is `on`; its own hourly GitHub cron was delivered about 4 times a day on 2026-10-01)
//   minute 28, 58        -> health-liveness (health's dead-man switch, twice an hour; dispatched with tick=1, so the
//                           run acts instead of the manual dispatch's dry run). Its own GitHub cron (every 10 min) stays
//                           the second, independent path: GitHub delivered it about 20 times in 6.5 days (survey to
//                           2026-11-26), so the check ran hours apart while health was fine. The two paths cover each
//                           other: while the Worker is down (health then gets no dispatches either) the cron is the only
//                           one, as before; while GitHub drops the cron, the Worker's ticks run it every 30 minutes,
//                           well inside its 45-minute self-heal and 90-minute mention lines. :28 and :58 are used by
//                           nothing else: no multiple of 5, none of the Worker's 7/22/26/31/33/37/41/48/52, and none of
//                           health-liveness.yml's own cron slots (3,13,23,33,43,53), so a tick never lands in a minute
//                           the cron may also deliver (the first version, 2026-11-26, ticked at :13 and :43, two of
//                           those slots: a doubled run there and nothing between them); nor any other workflow's cron.
//                           Each tick sits 5 minutes after a cron slot, halfway between two. A tick and a late cron
//                           delivery that still meet wait in the workflow's concurrency group, and the check is
//                           idempotent (no second dispatch while a health run of the last 45 min exists, one comment
//                           per outage)
//   minute 26            -> history   (deep-history walk, hourly; no inputs: the workflow's own first step reads
//                           providers/history.json and does nothing unless `enabled` is true. Its :29 GitHub cron was
//                           not delivered once between 2026-10-01 16:54 and 21:00 UTC. :26 is after the
//                           first-solutions collect job, which shares the walk's group `earthquakes-feed-history`
//                           and ends by about :22, and its run is over before :48; history.yml as a workflow is in
//                           no writer group, so a dispatch never queues beside aggregate, derive or backfill)
//   00:31, 06:31 UTC     -> state-backup (the state store's daily off-Cloudflare copy; no inputs). Twice a day: the
//                           backup is idempotent (a second run finds every day done, lists Releases and renews its
//                           marker). feed:state-backup ages the marker's newest day from its 00:00 UTC and goes P2 at
//                           36 h, i.e. at 12:00 UTC of the next day; with one dispatch a day a single lost dispatch or
//                           failed run (a GitHub 5xx, a skipped or more than an hour late activation, a transient store
//                           503, a Releases upload error) kept that day out until the next day's run, 12 h past the
//                           line. 06:31 retries the day 5.5 h before it (a whole backup takes minutes)
//   03:33 UTC            -> state-gc  (the state store's daily garbage collection; dispatched with tick=1, so the run
//                           is the scheduled run: STATE_GC_SCHEDULED decides dry run or delete, never the dispatch's
//                           dry_run default; it still passes the writer-queue gate and holds the writer lock)
//   Both daily jobs keep their own GitHub crons (00:41, 03:23) as the fallback for a Worker outage: GitHub delivered
//   neither on 2026-11-16 or 11-17 (it delays or drops this repository's schedules; remediate's 04:43 ran at 13:10).
//   A day with more runs is harmless: the backup never clobbers and skips every day that already has its asset, and a
//   second GC pass finds nothing new to delete. :31 and :33 are minutes no other workflow uses (no multiple of 5, none
//   of 7/22/26/37/41/48/52), so the ledger's (workflow, minute) claim is unchanged. 00:31, not earlier: the backup
//   archives the last data commit before 00:00 (GitHub's commits ?until=), and the 23:55 aggregate run can sit queued
//   behind the writer group and push after midnight; an archive is never replaced, so the first run of the day must
//   come after that push (31 minutes of margin; the old cron's 00:41 had 41). :33 is after the backup's catch-up.
//
// health used to run on a bare hourly GitHub cron and was delivered ~20 times per 48h with
// gaps of 2-4.5h. The 2026-07-31 12:02-12:30 Cloudflare Pages outage (522 on /pages/assets/
// upload, 5 red derive runs, Pages copy 33 min stale — past the 30-min contract) fell entirely
// inside the 11:01 -> 13:09 gap, so nothing was ever reported.
//
// After an aggregate dispatch the Worker also looks whether the feed's own runs still finish (releaseHeldGroups below).
// The writer and health workflows take turns in repository-wide concurrency groups, which GitHub matches by name over
// every run of the repository, pull requests included; this Worker is outside those groups. While dispatched aggregate
// runs have not finished for 20 minutes, or health runs for 45, it cancels the unfinished pull request runs that come
// from other repositories, at most 10 a tick. It never cancels a run of this repository, and while both finish on time it
// lists and cancels nothing. A pull request run cancelled this way can be run again. GH_PAT's Actions: write covers it.
import { trustedRun } from '../../scripts/lib/trusted-runs.mjs';

const REPO = 'TheShelterApp/earthquakes-feed';

/** The daily dispatches: [UTC hour, minute, workflow]. Their minutes are used by nothing hourly. */
export const DAILY = Object.freeze([
  Object.freeze([0, 31, 'state-backup.yml']),
  Object.freeze([3, 33, 'state-gc.yml']),
  Object.freeze([6, 31, 'state-backup.yml']),
]);

/**
 * The workflow to dispatch for a given UTC hour and minute, or null on the ~41 minutes/hour that do nothing.
 * Pure + exported so the fan-out can be unit-checked without the runtime. The order matters only if the
 * ranges overlapped — they don't (28/58, 26, 31, 33, 41, 48 and 7/22/37/52 are never multiples of 5) — but the specific
 * minutes are matched before the every-5 fallback for clarity.
 */
export function workflowFor(minute, hour) {
  for (const [h, m, workflow] of DAILY) if (hour === h && minute === m) return workflow;
  if (minute === 41) return 'backfill.yml';
  if (minute === 48) return 'first-solutions.yml';
  if (minute === 26) return 'history.yml';
  if (minute === 7 || minute === 22 || minute === 37 || minute === 52) return 'health.yml';
  if (minute === 28 || minute === 58) return 'health-liveness.yml';
  if (minute % 5 === 0) return 'aggregate.yml';
  return null;
}

/**
 * The `inputs` of a dispatch, or null for none. GitHub refuses inputs a workflow does not declare, so only the workflows
 * that declare `tick` get it (health-liveness: without it a dispatch would be the manual dry run).
 */
export function inputsFor(workflow) {
  return workflow === 'first-solutions.yml' || workflow === 'state-gc.yml' || workflow === 'health-liveness.yml' ? { tick: '1' } : null;
}

// GitHub answers a dispatch in well under a second; the timeout bounds how long a claim can be in flight, so a failed
// dispatch has released its claim long before the next duplicate activation of the minute (30 s apart on 2026-10-14).
// AbortController + clearTimeout, not AbortSignal.timeout: a pending timer would keep the invocation open.
const DISPATCH_TIMEOUT_MS = 10_000;

const headers = (env) => ({
  authorization: `Bearer ${env.GH_PAT}`,
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2022-11-28',
  'user-agent': 'earthquakes-feed-heartbeat',
});

async function dispatch(env, workflow) {
  const inputs = inputsFor(workflow);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), DISPATCH_TIMEOUT_MS);
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/${workflow}/dispatches`, {
      method: 'POST',
      headers: { ...headers(env), 'content-type': 'application/json' },
      body: JSON.stringify(inputs ? { ref: 'main', inputs } : { ref: 'main' }),
      signal: abort.signal,
    });
    if (!res.ok) throw new Error(`GitHub ${res.status} ${(await res.text()).slice(0, 200)}`);
  } finally {
    clearTimeout(timer);
  }
}

/** The feed's own runs count as held when runs were dispatched and none has finished for this many minutes. */
export const HELD_AFTER_MINUTES = Object.freeze({ 'aggregate.yml': 20, 'health.yml': 45 });
/**
 * How a run ends that had its turn in its group. Not `cancelled`: a pending health run is cancelled when a newer one
 * joins its group, so while the group is held a cancelled run ends every 15 minutes. A failed run had its turn.
 */
const HAD_ITS_TURN = Object.freeze(['success', 'failure', 'timed_out']);
/** Completed runs read per workflow and event, the newest: more than the health runs of 45 minutes. */
const FINISHED_READ = 5;
/** The unfinished states (scripts/writer-queue.mjs OPEN_RUN_STATUSES), the runs that may hold a group first. */
export const UNFINISHED_STATUSES = Object.freeze(['in_progress', 'queued', 'pending', 'waiting', 'requested']);
/** The events that start a pull request's own copy of the workflows. */
export const PULL_REQUEST_EVENTS = Object.freeze(['pull_request', 'pull_request_review', 'pull_request_review_comment']);
/** Unfinished runs read per state and event. Small pages: a run is about 14 KB of JSON, and the Workers free plan gives
 *  an activation 10 ms of CPU time. */
const UNFINISHED_READ = 20;
/** Runs cancelled per tick at most. */
export const MAX_CANCELS = 10;
/** For all of releaseHeldGroups. What it did not reach, the next aggregate tick does. */
const RELEASE_TIMEOUT_MS = 10_000;

/** The runs of a listing (GET /repos/{repo}/actions/…). */
async function listRuns(env, path, signal) {
  const res = await fetch(`https://api.github.com/repos/${REPO}/actions/${path}`, { headers: headers(env), signal });
  if (!res.ok) throw new Error(`GitHub ${res.status} for ${path}: ${(await res.text()).slice(0, 200)}`);
  const body = await res.json();
  if (!Array.isArray(body?.workflow_runs)) throw new Error(`no runs list for ${path}`);
  return body.workflow_runs;
}

/** The newest runs of `workflow` on main that `event` started. */
async function ownRuns(env, workflow, event, query, signal) {
  const runs = await listRuns(env, `workflows/${workflow}/runs?branch=main&event=${event}${query}`, signal);
  return runs.filter((run) => trustedRun(run, [workflow]));
}

/** When one of `runs` last ended after its turn (epoch ms), or -Infinity. */
function lastFinished(runs) {
  const ends = runs.filter((run) => HAD_ITS_TURN.includes(run.conclusion)).map((run) => Date.parse(run.updated_at));
  return Math.max(-Infinity, ...ends.filter(Number.isFinite));
}

/**
 * Whether the runs of `workflow` are held: null when they are not, else a few words for the log. Not held: a run
 * finished in the last `minutes` (a dispatched one, or one of the workflow's own cron), or fewer than two were dispatched
 * in that time (the workflow is disabled, or this Worker was down and has just dispatched the first), so none waits yet.
 */
async function heldFor(env, workflow, minutes, nowMs, signal) {
  const sinceMs = nowMs - minutes * 60_000;
  const completed = `&status=completed&per_page=${FINISHED_READ}`;
  const dispatched = lastFinished(await ownRuns(env, workflow, 'workflow_dispatch', completed, signal));
  if (dispatched > sinceMs) return null;
  const [byCron, newest] = await Promise.all([
    ownRuns(env, workflow, 'schedule', completed, signal),
    ownRuns(env, workflow, 'workflow_dispatch', '&per_page=2', signal),
  ]);
  const last = Math.max(dispatched, lastFinished(byCron));
  if (last > sinceMs || newest.filter((run) => Date.parse(run.created_at) > sinceMs).length < 2) return null;
  return `${workflow} ${last === -Infinity ? 'has no finished run listed' : `last finished ${Math.floor((nowMs - last) / 60_000)} min ago`}`;
}

/** Whether a run is a pull request's from another repository. A deleted fork is listed as null; a run that does not say
 *  where it comes from is left alone. */
function fromOtherRepository(run) {
  if (!PULL_REQUEST_EVENTS.includes(run?.event) || !Number.isSafeInteger(run.id) || !Number.isSafeInteger(run.repository?.id)) return false;
  if (run.head_repository === null) return true;
  return Number.isSafeInteger(run.head_repository?.id) && run.head_repository.id !== run.repository.id;
}

/** Cancel one run and log the outcome. A refusal is not retried: the next aggregate tick lists the run again. */
async function cancelRun(env, run, signal) {
  // Only numbers and the event: a branch or a workflow name is the pull request's text.
  const what = `run ${run.id} (${run.event} from ${run.head_repository ? `repository ${run.head_repository.id}` : 'a deleted repository'})`;
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO}/actions/runs/${run.id}/cancel`, { method: 'POST', headers: headers(env), signal });
    const text = await res.text();
    if (!res.ok) throw new Error(`GitHub ${res.status} ${text.slice(0, 200)}`);
    console.log(`cancel ${what}`);
  } catch (err) {
    console.error(`cancel failed ${what}: ${err}`);
  }
}

/**
 * While the feed's own runs are held (HELD_AFTER_MINUTES), cancel the unfinished pull request runs of other
 * repositories, the running ones first, then the oldest, at most MAX_CANCELS. Never throws: a failure is one log line,
 * and nothing is cancelled when the feed's own runs could not be read. At most 32 requests with the tick's dispatch (the
 * Workers free plan allows 50 per activation).
 */
export async function releaseHeldGroups(env, nowMs) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), RELEASE_TIMEOUT_MS);
  try {
    const held = (
      await Promise.all(Object.entries(HELD_AFTER_MINUTES).map(([workflow, minutes]) => heldFor(env, workflow, minutes, nowMs, abort.signal)))
    ).filter((line) => line !== null);
    if (held.length === 0) return;
    const seen = new Set();
    for (const status of UNFINISHED_STATUSES) {
      const listed = await Promise.all(
        PULL_REQUEST_EVENTS.map((event) => listRuns(env, `runs?event=${event}&status=${status}&per_page=${UNFINISHED_READ}`, abort.signal)),
      );
      const runs = new Map(listed.flat().filter((run) => fromOtherRepository(run) && !seen.has(run.id)).map((run) => [run.id, run]));
      const next = [...runs.values()].sort((a, b) => a.id - b.id).slice(0, MAX_CANCELS - seen.size);
      for (const run of next) seen.add(run.id);
      await Promise.all(next.map((run) => cancelRun(env, run, abort.signal)));
      if (seen.size >= MAX_CANCELS) break;
    }
    console.log(`held: ${held.join(', ')}; ${seen.size} pull request run(s) of other repositories to cancel`);
  } catch (err) {
    console.error(`release failed: ${err}`);
  } finally {
    clearTimeout(timer);
    // The listings still open after another one failed.
    abort.abort();
  }
}

/** The intended UTC minute of an activation, in epoch minutes: every activation of the same tick maps to it. */
export function minuteOf(scheduledTime) {
  return Math.floor(scheduledTime / 60_000);
}

/** The one dispatch ledger (heartbeat/src/ledger.js, Durable Object class DispatchLedger in index.js). */
export const LEDGER_NAME = 'dispatch-ledger';

/**
 * One cron activation: claim (workflow, minute) in the ledger, dispatch only if this activation won the claim, and
 * release the claim when the dispatch fails so a later activation of the same minute may retry. Logs one line per
 * activation of a dispatch minute: `dispatch ...`, `skip ...: duplicate|stale` or `dispatch failed ...`.
 *
 * If the ledger itself cannot be reached the Worker dispatches anyway (fail open): the feed's freshness must not depend
 * on the ledger, and the worst case is the pre-ledger behaviour (a duplicate dispatch while Cloudflare duplicates).
 *
 * An aggregate activation then runs releaseHeldGroups: after its dispatch was sent and logged, so it can neither delay
 * nor fail it.
 */
export async function tick(scheduledTime, env) {
  const at = new Date(scheduledTime);
  const workflow = workflowFor(at.getUTCMinutes(), at.getUTCHours());
  if (!workflow) return;
  const minute = minuteOf(scheduledTime);
  const what = `${workflow} ${new Date(minute * 60_000).toISOString().slice(0, 16)}Z (scheduledTime ${new Date(scheduledTime).toISOString()})`;
  let claim = null;
  try {
    const ledger = env.DISPATCH_LEDGER.get(env.DISPATCH_LEDGER.idFromName(LEDGER_NAME));
    const verdict = await ledger.claim(workflow, minute);
    if (verdict !== 'claimed') {
      console.log(`skip ${what}: ${verdict}`);
      return;
    }
    claim = ledger;
  } catch (err) {
    console.error(`ledger unavailable, dispatching unguarded ${what}: ${err}`);
  }
  try {
    await dispatch(env, workflow);
  } catch (err) {
    if (claim) {
      try {
        await claim.release(workflow, minute);
      } catch (releaseErr) {
        console.error(`release failed ${what}: ${releaseErr}`);
      }
    }
    console.error(`dispatch failed ${what}: ${err}`);
    throw err;
  }
  console.log(`dispatch ${what}`);
  // The time now, not the scheduled one: a late activation would judge the runs by an old clock.
  if (workflow === 'aggregate.yml') await releaseHeldGroups(env, Date.now());
}

export default {
  async scheduled(event, env) {
    // Use scheduledTime (the INTENDED tick), not Date.now(), so late delivery never shifts the minute.
    await tick(event.scheduledTime, env);
  },
  // No HTTP surface. The old "GET dispatches aggregate" test hook was reachable on the public workers.dev URL
  // with no auth: every GET spent a GitHub API call, burned a Worker request against the account-wide free-tier
  // cap, and — because aggregate/derive/backfill/archive share one concurrency group — a loop of GETs kept
  // cancelling the pending feed runs. Manual dispatch is `gh workflow run aggregate.yml`.
  async fetch() {
    return new Response('not found\n', { status: 404 });
  },
};
