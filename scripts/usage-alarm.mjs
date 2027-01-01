#!/usr/bin/env node
// Free-tier usage alarm (server-content plan of 2026-11-27, guard G11; run by .github/workflows/usage-alarm.yml twice a
// day). It reads the Cloudflare account's usage from the GraphQL Analytics API (scripts/lib/cf-usage.mjs, one query per
// dataset) and the platform's quota breaker status file, and fails the run (GitHub emails the owner) before a free-tier
// limit is reached:
//   R2 Class B   month-to-date over 60 % of the monthly allowance, or the linear month-end projection over 80 %
//   R2 Class A   month-to-date over 60 %, or the projection at 100 %
//   Workers      requests yesterday (UTC) over 70 % of the daily allowance
//   D1           rows written yesterday (UTC) over 60 % of the daily allowance
//   the rest     D1 rows read, Durable Object requests and rows written, KV reads and writes (yesterday) and R2 storage:
//                80 % of the free limit; a line from 70 % is marked but does not fail
//   feed-state   the requests of the two feed-state Workers alone: 10,000 yesterday (about 2,400 is their normal)
//   breaker      the quota breaker at stage 1 or 2, holding R2 reads closed, or reporting R2 writes high
// A line at 95 % (feed-state: 25,000 requests) is marked P1 (state/README.md "A usage line at P1"). A dataset the plan or
// the token cannot read fails the run BY NAME; missing data is never read as zero (an empty answer counts as missing:
// the account always has traffic there). The one exception is KV, which it may not touch on a day.
//
// The repository is public: the log and the job summary show shares in percent only, never an absolute count, the
// account id or the token (an API error is reduced to its status, never echoed).
//
// Sources (accessed 2026-11-27):
//   R2 operation classes and free tier (Class A 1,000,000 and Class B 10,000,000 a month; HeadObject and GetObject are
//   Class B; DeleteObject, DeleteBucket and AbortMultipartUpload are free): https://developers.cloudflare.com/r2/pricing/
//   R2 dataset r2OperationsAdaptiveGroups (dimensions actionType, bucketName, datetime; sum requests; at most 31 days):
//   https://developers.cloudflare.com/r2/platform/metrics-analytics/
//   Workers dataset workersInvocationsAdaptive (filter datetime_geq / datetime_lt; sum requests):
//   https://developers.cloudflare.com/analytics/graphql-api/tutorials/querying-workers-metrics/
//   D1 dataset d1AnalyticsAdaptiveGroups (filter date_geq / date_leq; sum rowsWritten; dimensions date, databaseId):
//   https://developers.cloudflare.com/d1/observability/metrics-analytics/
//   Workers Free 100,000 requests a day and D1 Free 100,000 rows written a day: https://developers.cloudflare.com/workers/platform/limits/
//   and https://developers.cloudflare.com/d1/platform/limits/ (the platform's own mirror: tests/fixtures/platform-constants.json).
//   The other limits and datasets: RULES['platform:cf-usage'] (scripts/lib/findings.mjs) and scripts/lib/cf-usage.mjs.
//
//   CF_ANALYTICS_TOKEN=... CF_ACCOUNT_ID=... node scripts/usage-alarm.mjs
//   node scripts/usage-alarm.mjs --file <fixture.json> [--now <ISO time>]   (no network; tests/usage-alarm.test.ts)
//
// Exit codes: 0 within the lines · 1 a line crossed · 3 a dataset unavailable, or the alarm itself misconfigured.
// Dependency-free (Node >= 22, global fetch).

import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { BREAKER_URL, METRICS, USAGE_DATASETS, breakerRows, datasetValues, usageRequests } from './lib/cf-usage.mjs';
import { RULES } from './lib/findings.mjs';

export { CLASS_A_ACTIONS, CLASS_B_ACTIONS, r2Classes } from './lib/cf-usage.mjs';

export const GRAPHQL_URL = 'https://api.cloudflare.com/client/v4/graphql';

/** R2 free tier, operations a month. */
export const R2_CLASS_A_LIMIT = 1_000_000;
export const R2_CLASS_B_LIMIT = 10_000_000;
/** Workers Free requests a day; D1 Free rows written a day. */
export const WORKERS_DAILY_LIMIT = 100_000;
export const D1_ROWS_WRITTEN_DAILY_LIMIT = 100_000;

/** The alarm lines. Class B's projection line is 80 % of the month's allowance. */
export const CLASS_B_SHARE_LINE = 0.6;
export const CLASS_B_PROJECTION_LINE = 0.8;
export const CLASS_A_SHARE_LINE = 0.6;
export const WORKERS_REQUESTS_LINE = 70_000;
export const D1_ROWS_WRITTEN_LINE = 60_000;
/** The projection is not judged before this much of the month has passed (day 1's partial data swings it). */
export const MIN_PROJECTION_DAYS = 1;

/** Dataset names, as the messages name them. */
export const DATASETS = USAGE_DATASETS;

/** What to do when it fires, in this order (the plan's switch order; core is never switched off by this alarm). */
export const ACTION_ORDER = Object.freeze([
  'remove `learn` from ios-config (the signed config\'s content list)',
  'switch the `quiz_compare` flag off',
  'core is never switched off by this alarm',
]);

const DAY_MS = 86_400_000;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const pct = (x) => `${Math.round(x * 1000) / 10} %`;

/** UTC month start, next month start and today's start of `nowMs`. */
export function periods(nowMs) {
  const n = new Date(nowMs);
  const y = n.getUTCFullYear();
  const m = n.getUTCMonth();
  const monthStart = Date.UTC(y, m, 1);
  const nextMonth = Date.UTC(y, m + 1, 1);
  const todayStart = Date.UTC(y, m, n.getUTCDate());
  return { monthStart, nextMonth, todayStart, yesterdayStart: todayStart - DAY_MS };
}

const dateOnly = (ms) => new Date(ms).toISOString().slice(0, 10);

/** One GraphQL request per dataset: R2 operations the month to date, R2 storage as it is now, the rest yesterday (UTC).
 *  `accountTag` goes in a variable, never into the text. */
export function buildRequests(accountTag, nowMs) {
  const p = periods(nowMs);
  return usageRequests(accountTag, { day: dateOnly(p.yesterdayStart), dayStartMs: p.yesterdayStart, dayEndMs: p.todayStart }, nowMs);
}

const NO_ROWS = 'the dataset returned no rows';

/**
 * The rows of one dataset from a GraphQL response body, or an `unavailable` reason (no secrets in it): an errors array,
 * no account, a null or missing dataset, or no rows at all.
 */
export function datasetRows(body, dataset) {
  if (!isObject(body)) return { unavailable: 'no readable answer' };
  if (Array.isArray(body.errors) && body.errors.length > 0) return { unavailable: 'the API refused the query (plan, token permission or schema)' };
  const accounts = body.data?.viewer?.accounts;
  if (!Array.isArray(accounts) || accounts.length === 0) return { unavailable: 'the account is not visible to the token' };
  const rows = accounts[0]?.[dataset];
  if (!Array.isArray(rows)) return { unavailable: 'the dataset is missing from the answer' };
  if (rows.length === 0) return { unavailable: NO_ROWS };
  return { rows };
}

/** The metrics with a line of their own above (their older, stricter ones); the rest fail at the rule's P2 share. */
const OWN_LINES = Object.freeze(['workersRequests', 'd1RowsWritten', 'r2ClassA', 'r2ClassB']);

/**
 * Judge the answers. `answers` is { r2, workers, d1, doRequests, doRows, kv, r2Storage }, each a GraphQL response body,
 * and `breaker`, the breaker's status document (absent before it is first written). Returns
 * { lines, failures, unavailable, exitCode }; lines carry shares only.
 */
export function evaluate(answers, nowMs) {
  const p = periods(nowMs);
  const l = RULES['platform:cf-usage'].limits;
  const lines = [];
  const failures = [];
  const unavailable = [];
  /** A failed line, marked P1 from the rule's P1 share. */
  const fail = (share, text) => failures.push(share >= l.p1ActualShare ? `${text}; P1` : text);

  const values = {};
  for (const [key, name] of Object.entries(DATASETS)) {
    let { rows, unavailable: why } = datasetRows(answers[key], name);
    // KV is the one dataset the account may leave empty on a day.
    if (key === 'kv' && why === NO_ROWS) [rows, why] = [[], undefined];
    const v = rows ? datasetValues(key, rows) : null;
    if (v) Object.assign(values, v);
    else unavailable.push(`${name}: ${why ?? 'a row lacks a number it needs'}`);
  }

  if (values.r2ClassB !== undefined) {
    const elapsedDays = (nowMs - p.monthStart) / DAY_MS;
    const monthDays = (p.nextMonth - p.monthStart) / DAY_MS;
    const judged = elapsedDays >= MIN_PROJECTION_DAYS;
    for (const [id, name, shareLine, projectionLine] of [
      ['r2ClassB', 'R2 Class B', CLASS_B_SHARE_LINE, CLASS_B_PROJECTION_LINE],
      ['r2ClassA', 'R2 Class A', CLASS_A_SHARE_LINE, l.p2ProjectedShare],
    ]) {
      const share = values[id] / l.caps[id];
      lines.push(`${name}, month to date: ${pct(share)} of the free tier (alarm at ${pct(shareLine)})`);
      if (share > shareLine) fail(share, `${name} is at ${pct(share)} of the monthly free tier (line ${pct(shareLine)})`);
      if (!judged) {
        lines.push(`${name}, month-end projection: not judged before day ${MIN_PROJECTION_DAYS + 1} of the month`);
        continue;
      }
      const projection = (share * monthDays) / elapsedDays;
      lines.push(`${name}, month-end projection: ${pct(projection)} (alarm at ${pct(projectionLine)})`);
      if (projection > projectionLine) fail(share, `${name} projects to ${pct(projection)} of the monthly free tier by month end (line ${pct(projectionLine)})`);
    }
  }

  for (const [id, lineAt] of [['workersRequests', WORKERS_REQUESTS_LINE], ['d1RowsWritten', D1_ROWS_WRITTEN_LINE]]) {
    if (values[id] === undefined) continue;
    const { label } = METRICS[id];
    const share = values[id] / l.caps[id];
    const line = lineAt / l.caps[id];
    lines.push(`${label}, yesterday: ${pct(share)} of the daily free tier (alarm at ${pct(line)})`);
    if (values[id] > lineAt) fail(share, `${label} were at ${pct(share)} of the daily free tier yesterday (line ${pct(line)})`);
  }

  if (values.feedStateRequests !== undefined) {
    const cap = l.caps.workersRequests;
    const share = values.feedStateRequests / cap;
    const name = "Feed-state Workers' requests";
    lines.push(`${name}, yesterday: ${pct(share)} of the daily free tier (alarm at ${pct(l.feedStateP2Requests / cap)})`);
    if (values.feedStateRequests >= l.feedStateP2Requests) {
      failures.push(`${name} were at ${pct(share)} of the daily free tier yesterday (line ${pct(l.feedStateP2Requests / cap)})${values.feedStateRequests >= l.feedStateP1Requests ? '; P1' : ''}`);
    }
  }

  for (const [id, m] of Object.entries(METRICS)) {
    if (OWN_LINES.includes(id) || values[id] === undefined) continue;
    const share = values[id] / l.caps[id];
    const when = m.window === 'level' ? 'now' : 'yesterday';
    const noted = share >= l.resolveShare && share < l.p2ActualShare ? `, over ${pct(l.resolveShare)}` : '';
    lines.push(`${m.label}, ${when}: ${pct(share)} of the free tier (alarm at ${pct(l.p2ActualShare)}${noted})`);
    if (share >= l.p2ActualShare) fail(share, `${m.label}: ${pct(share)} of the free tier ${when} (line ${pct(l.p2ActualShare)})`);
  }

  if (answers.breaker !== undefined && answers.breaker !== null) {
    const rows = breakerRows(answers.breaker);
    if (rows === null) unavailable.push('status/quota-breaker.json: no readable status');
    else if (rows.length === 0) lines.push('Quota breaker: holding nothing');
    for (const r of rows ?? []) {
      lines.push(`Quota breaker: ${r.text}`);
      if (r.severity !== 'P4') failures.push(r.severity === 'P1' ? `${r.text}; P1` : r.text);
    }
  }

  return { lines, failures, unavailable, exitCode: failures.length > 0 ? 1 : unavailable.length > 0 ? 3 : 0 };
}

/** One GraphQL request; the answer body, or { errors } with a status-only reason (never the response text). */
async function query(fetchImpl, token, req) {
  try {
    const res = await fetchImpl(GRAPHQL_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(req),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return { errors: [{ message: `HTTP ${res.status}` }] };
    return await res.json();
  } catch {
    return { errors: [{ message: 'request failed' }] };
  }
}

/** The breaker's status document; null before it is first written, {} (no status) when it cannot be read. */
async function breakerStatus(fetchImpl) {
  try {
    const res = await fetchImpl(BREAKER_URL, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
    if (res.status === 404) return null;
    return res.ok ? ((await res.json()) ?? {}) : {};
  } catch {
    return {};
  }
}

export function parseArgs(argv) {
  const opts = { file: null, now: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--file' || a === '--now') {
      const v = argv[++i];
      if (!v) throw new Error(`${a} needs a value`);
      opts[a.slice(2)] = v;
    } else throw new Error(`unknown argument ${a}`);
  }
  return opts;
}

export async function main({ argv = process.argv.slice(2), env = process.env, fetchImpl = fetch, now = () => Date.now(), log = console.log, summaryPath = env.GITHUB_STEP_SUMMARY } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    log(`::error title=usage alarm::${e.message}`);
    return 3;
  }
  const nowMs = opts.now ? Date.parse(opts.now) : now();
  if (!isNum(nowMs)) {
    log('::error title=usage alarm::--now is not a time');
    return 3;
  }
  let answers;
  if (opts.file) {
    try {
      answers = JSON.parse(readFileSync(opts.file, 'utf8'));
    } catch {
      log('::error title=usage alarm::the fixture file cannot be read');
      return 3;
    }
  } else {
    const token = env.CF_ANALYTICS_TOKEN;
    const account = env.CF_ACCOUNT_ID;
    if (!token || !account) {
      log(`::error title=usage alarm::${!token ? 'CF_ANALYTICS_TOKEN' : 'CF_ACCOUNT_ID (the repository variable CF_ANALYTICS_ACCOUNT_ID)'} is not set: the alarm cannot run`);
      return 3;
    }
    const reqs = buildRequests(account, nowMs);
    answers = {};
    for (const k of Object.keys(reqs)) answers[k] = await query(fetchImpl, token, reqs[k]);
    answers.breaker = await breakerStatus(fetchImpl);
  }
  const r = evaluate(answers ?? {}, nowMs);
  const out = ['Free-tier usage (shares of the free tier, percent only)', ...r.lines.map((l) => `- ${l}`)];
  for (const f of r.failures) out.push(`FAILED: ${f}`);
  for (const u of r.unavailable) out.push(`UNAVAILABLE: ${u}`);
  if (r.failures.length > 0) {
    out.push('Action order:');
    ACTION_ORDER.forEach((s, i) => out.push(`  ${i + 1}. ${s}`));
    if (r.failures.some((f) => f.endsWith('; P1'))) out.push('P1: state/README.md "A usage line at P1"');
  }
  for (const l of out) log(l);
  for (const f of r.failures) log(`::error title=free-tier usage::${f}`);
  for (const u of r.unavailable) log(`::error title=usage dataset unavailable::${u}`);
  if (summaryPath) {
    try {
      appendFileSync(summaryPath, `## Free-tier usage\n\n${out.map((l) => (l.startsWith('- ') || l.startsWith('  ') ? l : `${l}\n`)).join('\n')}\n`);
    } catch {
      // The log has the same lines.
    }
  }
  return r.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code));
}
