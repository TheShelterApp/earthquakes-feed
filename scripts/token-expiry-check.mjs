#!/usr/bin/env node
// Writes the expiry marker of CF_API_TOKEN, the token aggregate.yml deploys Pages with (scripts/lib/cf-token.mjs).
// Only a job that holds a token can ask Cloudflare for its date, so this runs in the aggregate job and health reads the
// marker: {schema, token: the secret's name, status, days_left (null: no expiry set)}, never the value. It runs on
// every aggregate run and asks only in the first windowMinutes of every everyHours-th UTC hour (four times a day,
// RULES['platform:cf-token-expiry']). When Cloudflare does not say, no marker is written: health keeps the last one for
// 24 h, then watcher:cf-token-marker.
//
//   CF_API_TOKEN=... CF_ACCOUNT_ID=... node scripts/token-expiry-check.mjs --marker <path>
//
// Exit codes: 0, whatever Cloudflare said (not due, written, or a ::warning::) · 3 a bad argument, or the marker cannot
// be written. The token is never printed.
//
// Dependency-free (Node >= 22, global fetch). Types: token-expiry-check.d.mts.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { annotation, fetchJson } from './alerts-watchdog.mjs';
import { describeToken, MARKER_SCHEMA, TOKENS, verifyToken } from './lib/cf-token.mjs';
import { RULES } from './lib/findings.mjs';

const { secret } = TOKENS.api;
const TITLE = 'Token expiry check';

/** Whether `nowMs` is in one of the day's check windows. */
export function dueNow(nowMs) {
  const { everyHours, windowMinutes } = RULES['platform:cf-token-expiry'].limits;
  const d = new Date(nowMs);
  return d.getUTCHours() % everyHours === 0 && d.getUTCMinutes() < windowMinutes;
}

/** argv to options; throws an Error with a readable message on a bad argument. */
export function parseArgs(argv) {
  if (argv.length !== 2 || argv[0] !== '--marker' || argv[1] === '' || argv[1].startsWith('--')) throw new Error('usage: token-expiry-check.mjs --marker <path>');
  return { markerPath: argv[1] };
}

function writeFileWithDir(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

/** Run the check. Everything with a side effect is injectable so tests stay offline. */
export async function main({ argv = process.argv.slice(2), env = process.env, fetchImpl = globalThis.fetch, now = () => Date.now(), sleep, log = console.log, writeFile = writeFileWithDir } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    log(annotation('error', TITLE, e.message));
    return 3;
  }
  const nowMs = now();
  const { everyHours, windowMinutes } = RULES['platform:cf-token-expiry'].limits;
  if (!dueNow(nowMs)) {
    log(`token expiry: not due (asked in the first ${windowMinutes} min of every ${everyHours}th UTC hour)`);
    return 0;
  }
  const token = (env[secret] ?? '').trim();
  if (token === '') {
    log(annotation('warning', TITLE, `${secret} is not set: no marker written`));
    return 0;
  }
  const v = await verifyToken({ token, accountId: (env.CF_ACCOUNT_ID ?? '').trim(), nowMs, fetchJson, fetchImpl, sleep });
  if (!v.ok) {
    log(annotation('warning', TITLE, `${secret}: ${v.message}; no marker written`));
    return 0;
  }
  try {
    writeFile(opts.markerPath, `${JSON.stringify({ schema: MARKER_SCHEMA, token: secret, status: v.status, days_left: v.daysLeft })}\n`);
  } catch (e) {
    log(annotation('error', TITLE, `the marker could not be written: ${e.message}`));
    return 3;
  }
  log(`token expiry: ${secret} ${describeToken(v)}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
