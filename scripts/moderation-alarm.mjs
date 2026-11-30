#!/usr/bin/env node
// Moderation alarm (server move 2, section 2.6; run by .github/workflows/moderation-alarm.yml every hour). It asks the
// production api whether a complaint waits for the moderator and fails the run (GitHub emails the owner) while one does:
//   GET https://api.theshelter.app/v1/ops/moderation-flag   Authorization: Bearer <MODERATION_FLAG_TOKEN>
//   200 {"waiting": boolean} | 401 | 404 (route off: the api has no token) | 503 (store unreadable) | 403 (edge refusal)
// (services/api/src/routes/ops.ts and docs/runbooks/community.md of the platform repository).
//
// The repository is public, so the log and the job summary carry exactly one verdict word: `ok` or `waiting`, or the NAME
// of a failure. Never the token, a header, the body, the host's answer text or an error message.
//
//   MODERATION_FLAG_TOKEN=... node scripts/moderation-alarm.mjs
//   node scripts/moderation-alarm.mjs --file <fixture.json>   (no network; tests/moderation-alarm.test.ts; the fixture is
//                                                              { "status": 200, "body": "{\"waiting\":false}" })
//
// Exit codes: 0 ok, or not configured yet (a scheduled run only; a green run with a visible warning) · 1 waiting ·
// 3 the alarm could not read a verdict: a named failure.
//
// No token yet. A scheduled run with no MODERATION_FLAG_TOKEN ends GREEN with a warning in the log and in the run summary,
// so the alarm cannot turn red before the owner has had the chance to set the secret, and cannot be forgotten silently
// either (the warning shows on every run). Setting the repository variable MODERATION_ALARM_REQUIRED=true makes a missing
// token a named failure for scheduled runs too (set it together with the secret, or when the alarm is meant to be live).
// A manual run (workflow_dispatch) with no token always fails by name: whoever starts it wants a verdict.
//
// Retries are bounded (3 attempts) and only for what can pass by itself: a network error, a timeout, 429 and 5xx. A 401,
// 403, 404 or an unreadable answer is the same on the next try and fails at once. Dependency-free (Node >= 22).

import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const FLAG_URL = 'https://api.theshelter.app/v1/ops/moderation-flag';
export const USER_AGENT = 'moderation-alarm/1 (+GitHub Actions)';
export const ATTEMPTS = 3;
export const RETRY_DELAYS_MS = Object.freeze([5_000, 20_000]);
export const TIMEOUT_MS = 15_000;
/** The route answers a few bytes; anything longer is not its answer. */
export const MAX_BODY_CHARS = 1024;
/** The platform's token rule (services/api/src/moderation-flag.ts): 32 to 256 printable ASCII characters. */
const TOKEN = /^[\x21-\x7e]{32,256}$/;

/** Named failures, as the log and the summary print them. */
export const FAILURES = Object.freeze({
  notConfigured: 'not configured: MODERATION_FLAG_TOKEN is not set',
  tokenMalformed: 'token malformed: MODERATION_FLAG_TOKEN is not 32 to 256 printable ASCII characters',
  unauthorized: '401: the api refused the token (rotated or wrong; set the same value in the api Worker and the repository secret)',
  forbidden: '403: refused at the edge (check Browser Integrity Check and WAF rules for api.theshelter.app/v1/ops)',
  notFound: '404: the route is off (the api Worker has no valid MODERATION_FLAG_TOKEN)',
  unavailable: '503: the api could not read its store',
  network: 'network: the api could not be reached',
  timeout: 'timeout: the api did not answer in time',
  unreadable: 'unreadable answer: the api answered 200 with something other than {"waiting": boolean}',
});

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Judge one answer: { status, body } (body a string) or { error: 'network' | 'timeout' }. Returns
 * { verdict: 'ok' | 'waiting' } or { failure, transient }; nothing of the answer is carried over.
 */
export function classify(answer) {
  if (answer?.error === 'timeout') return { failure: FAILURES.timeout, transient: true };
  if (answer?.error === 'network' || !isObject(answer)) return { failure: FAILURES.network, transient: true };
  const s = answer.status;
  if (s === 200) {
    const body = answer.body;
    if (typeof body !== 'string' || body.length > MAX_BODY_CHARS) return { failure: FAILURES.unreadable, transient: false };
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      return { failure: FAILURES.unreadable, transient: false };
    }
    if (!isObject(parsed) || typeof parsed.waiting !== 'boolean') return { failure: FAILURES.unreadable, transient: false };
    return { verdict: parsed.waiting ? 'waiting' : 'ok' };
  }
  if (s === 401) return { failure: FAILURES.unauthorized, transient: false };
  if (s === 403) return { failure: FAILURES.forbidden, transient: false };
  if (s === 404) return { failure: FAILURES.notFound, transient: false };
  if (s === 503) return { failure: FAILURES.unavailable, transient: true };
  if (s === 429 || (Number.isInteger(s) && s >= 500 && s <= 599)) return { failure: `${s}: the api answered with a server-side error`, transient: true };
  return { failure: `${Number.isInteger(s) ? s : 'status'}: unexpected answer from the api`, transient: false };
}

/** One request. The token goes into the header only; any error is reduced to its kind (never its message). */
async function ask(fetchImpl, token) {
  try {
    const res = await fetchImpl(FLAG_URL, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', 'user-agent': USER_AGENT },
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = res.status === 200 ? await res.text() : '';
    return { status: res.status, body };
  } catch (e) {
    return { error: e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'timeout' : 'network' };
  }
}

/** Ask up to ATTEMPTS times; only transient failures are tried again. */
export async function check({ fetchImpl, token, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  let result;
  for (let i = 0; i < ATTEMPTS; i++) {
    result = classify(await ask(fetchImpl, token));
    if (result.verdict || !result.transient || i === ATTEMPTS - 1) return { ...result, attempts: i + 1 };
    await sleep(RETRY_DELAYS_MS[i] ?? RETRY_DELAYS_MS.at(-1));
  }
  return { ...result, attempts: ATTEMPTS };
}

export function parseArgs(argv) {
  const opts = { file: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--file') {
      const v = argv[++i];
      if (!v) throw new Error('--file needs a value');
      opts.file = v;
    } else throw new Error(`unknown argument ${argv[i]}`);
  }
  return opts;
}

function writeSummary(path, text) {
  if (!path) return;
  try {
    appendFileSync(path, `## Moderation alarm\n\n${text}\n`);
  } catch {
    // The log carries the same line.
  }
}

export async function main({
  argv = process.argv.slice(2),
  env = process.env,
  fetchImpl = fetch,
  sleep,
  log = console.log,
  summaryPath = env.GITHUB_STEP_SUMMARY,
} = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    log(`::error title=moderation alarm::${e.message}`);
    return 3;
  }

  let result;
  if (opts.file) {
    try {
      const f = JSON.parse(readFileSync(opts.file, 'utf8'));
      result = { ...classify(f), attempts: 1 };
    } catch {
      log('::error title=moderation alarm::the fixture file cannot be read');
      return 3;
    }
  } else {
    const token = env.MODERATION_FLAG_TOKEN;
    if (!token) {
      const scheduled = env.GITHUB_EVENT_NAME === 'schedule';
      const required = env.MODERATION_ALARM_REQUIRED === 'true';
      if (scheduled && !required) {
        // Green on purpose, loud on purpose (see the header).
        const note = `${FAILURES.notConfigured}. This run checked nothing. Set the secret (docs/runbooks/community.md of the platform repository), then the alarm is live.`;
        log('not configured');
        log(`::warning title=moderation alarm not configured::${note}`);
        writeSummary(summaryPath, `**not configured** (no verdict)\n\n${note}`);
        return 0;
      }
      log(FAILURES.notConfigured);
      log(`::error title=moderation alarm::${FAILURES.notConfigured}`);
      writeSummary(summaryPath, FAILURES.notConfigured);
      return 3;
    }
    if (!TOKEN.test(token)) {
      log(FAILURES.tokenMalformed);
      log(`::error title=moderation alarm::${FAILURES.tokenMalformed}`);
      writeSummary(summaryPath, FAILURES.tokenMalformed);
      return 3;
    }
    result = await check({ fetchImpl, token, sleep });
  }

  if (result.verdict === 'ok') {
    log('ok');
    writeSummary(summaryPath, 'ok');
    return 0;
  }
  if (result.verdict === 'waiting') {
    log('waiting');
    log('::error title=moderation alarm::waiting');
    writeSummary(summaryPath, 'waiting');
    return 1;
  }
  log(result.failure);
  log(`::error title=moderation alarm::${result.failure}`);
  writeSummary(summaryPath, result.failure);
  return 3;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code));
}
