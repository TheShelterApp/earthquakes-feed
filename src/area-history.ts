import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { annotate, errorLine, logLine } from './actions-log.js';
import { writeIfChanged } from './bitemporal.js';
import { DATA_DIR } from './config.js';
import { fetchBounded } from './fetch-body.js';
import { sha256Hex, type AreaHistoryPointer } from './manifest-v2.js';

/**
 * The area-history pointer of the v2 manifest (`area_history`; APIs.md "Area history"). TheShelterApp/region-tiles
 * publishes an earthquake history per country, `stats/adm0/<ISO3>.json`, and a `stats/index.json` whose `files` names
 * the sha256 and size of each. The manifest signs the commit, sha256 and size of that index, so a client can check every
 * country file it gets from a mirror.
 *
 * The files change about once a month and the feed runs every 5 minutes, so the answer is kept on the data branch
 * (AREA_HISTORY_FILE, committed by derive) and region-tiles is asked again only once it is REFRESH_MS old, or RETRY_MS
 * after an attempt that gave none. Asking is one GitHub API request for the commit of `main`, and one raw request for the
 * index only when that commit is not the kept one: 4 API requests a day and at most 4 raw ones, 24 of each at most while
 * every attempt fails.
 *
 * Whatever goes wrong (no answer, a slow one, an index that is too large, does not parse or names no files), the kept
 * pointer stays and the run goes on; without one the manifest has no `area_history`.
 */
export const AREA_HISTORY_REPO = 'TheShelterApp/region-tiles';
export const AREA_HISTORY_INDEX = 'stats/index.json';
export const AREA_HISTORY_FILE = 'knowledge/index/area_history.json';

export const REFRESH_MS = 6 * 3_600_000;
export const RETRY_MS = 3_600_000;
/** The index is 33 kB (255 countries, 2026-12); the schema's `index_bytes` has the same maximum. */
export const MAX_INDEX_BYTES = 256 * 1024;
/** Each of the two requests, its body included. */
const REQUEST_TIMEOUT_MS = 10_000;

const COMMIT = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isSize = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) > 0;

/** `x` as a pointer with exactly its three fields, or null when one is missing or malformed. */
export function asPointer(x: unknown): AreaHistoryPointer | null {
  if (!isRecord(x)) return null;
  const { commit, index_sha256, index_bytes } = x;
  if (typeof commit !== 'string' || !COMMIT.test(commit)) return null;
  if (typeof index_sha256 !== 'string' || !SHA256.test(index_sha256)) return null;
  if (!isSize(index_bytes) || index_bytes > MAX_INDEX_BYTES) return null;
  return { commit, index_sha256, index_bytes };
}

/** Throws unless `bytes` is an index whose `files` names a sha256 and a size for every country it lists. */
export function checkIndex(bytes: Uint8Array): void {
  const index = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  const files = isRecord(index) ? index['files'] : undefined;
  if (!isRecord(files)) throw new Error('the index has no files map');
  const entries = Object.entries(files);
  if (!entries.length) throw new Error('the files map of the index is empty');
  for (const [id, f] of entries) {
    if (!/^[A-Z]{3}$/.test(id) || !isRecord(f) || typeof f['sha256'] !== 'string' || !SHA256.test(f['sha256']) || !isSize(f['bytes'])) {
      throw new Error(`the files map of the index has a malformed entry: ${JSON.stringify(id)}`);
    }
  }
}

export interface AreaHistoryState {
  /** When region-tiles was last asked (ms), and whether that gave a pointer. */
  asked_at: number;
  ok: boolean;
  /** The last good pointer. */
  pointer: AreaHistoryPointer | null;
}

/** The kept state; a missing, unreadable or malformed file, or pointer, reads as none. */
export function readAreaHistory(root: string): AreaHistoryState {
  const none: AreaHistoryState = { asked_at: 0, ok: false, pointer: null };
  const file = join(root, AREA_HISTORY_FILE);
  if (!existsSync(file)) return none;
  try {
    const s = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!isRecord(s)) return none;
    return { asked_at: Number.isSafeInteger(s['asked_at']) ? (s['asked_at'] as number) : 0, ok: s['ok'] === true, pointer: asPointer(s['pointer']) };
  } catch {
    return none;
  }
}

/** Whether region-tiles is to be asked at `nowMs`. A time in the future (a clock that was wrong) never holds it back. */
export function isDue(s: AreaHistoryState, nowMs: number): boolean {
  const age = nowMs - s.asked_at;
  return age < 0 || age >= (s.ok && s.pointer ? REFRESH_MS : RETRY_MS);
}

export interface AreaHistorySource {
  /** The full sha of the commit region-tiles' `main` is at. */
  mainCommit(): Promise<string>;
  /** The bytes of the index at `commit`. */
  indexAt(commit: string): Promise<Uint8Array>;
}

/** GitHub: the API through `gh` (GH_TOKEN; without a token the limit is 60 requests an hour for every job behind the
 *  runner's address) and the raw host, which gets no token. One attempt each. */
export function githubSource(rawBase = 'https://raw.githubusercontent.com/', timeoutMs = REQUEST_TIMEOUT_MS): AreaHistorySource {
  return {
    async mainCommit() {
      const args = ['api', '-H', 'Accept: application/vnd.github.sha', `repos/${AREA_HISTORY_REPO}/commits/heads/main`];
      const { stdout } = await promisify(execFile)('gh', args, { encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 });
      return stdout.trim();
    },
    async indexAt(commit) {
      const res = await fetchBounded(`${rawBase}${AREA_HISTORY_REPO}/${commit}/${AREA_HISTORY_INDEX}`, { timeoutMs, maxBytes: MAX_INDEX_BYTES });
      if (res.status !== 200) throw new Error(`${AREA_HISTORY_INDEX}: HTTP ${res.status}`);
      return res.bytes;
    },
  };
}

/** The pointer to region-tiles' `main` as it is now. The index is read at the commit, never at the branch, and not at
 *  all when `kept` already names that commit. */
export async function readPointer(source: AreaHistorySource, kept: AreaHistoryPointer | null): Promise<AreaHistoryPointer> {
  const commit = await source.mainCommit();
  if (!COMMIT.test(commit)) throw new Error(`the commit of main is not a full git sha: ${JSON.stringify(commit.slice(0, 80))}`);
  if (kept?.commit === commit) return kept;
  const bytes = await source.indexAt(commit);
  if (bytes.byteLength > MAX_INDEX_BYTES) throw new Error(`the index is over ${MAX_INDEX_BYTES} bytes`);
  checkIndex(bytes);
  return { commit, index_sha256: sha256Hex(bytes), index_bytes: bytes.byteLength };
}

/** Asks region-tiles when that is due and keeps the answer in the data checkout at `root`; a failed attempt keeps the
 *  last good pointer and its own time. Returns the state and, after a failed attempt, why it failed. */
export async function refreshAreaHistory(root: string, nowMs: number, source: AreaHistorySource): Promise<{ state: AreaHistoryState; asked: boolean; error?: unknown }> {
  const kept = readAreaHistory(root);
  if (!isDue(kept, nowMs)) return { state: kept, asked: false };
  let state: AreaHistoryState;
  let failure: { error?: unknown } = {};
  try {
    state = { asked_at: nowMs, ok: true, pointer: await readPointer(source, kept.pointer) };
  } catch (error) {
    state = { asked_at: nowMs, ok: false, pointer: kept.pointer };
    failure = { error };
  }
  writeIfChanged(join(root, AREA_HISTORY_FILE), JSON.stringify(state) + '\n');
  return { state, asked: true, ...failure };
}

/** The derive-publish step, before the derive commit. Never fails the run. AREA_HISTORY_RAW_BASE overrides the raw host
 *  (tests). */
async function main(): Promise<void> {
  try {
    const { state, asked, error } = await refreshAreaHistory(DATA_DIR, Date.now(), githubSource(process.env.AREA_HISTORY_RAW_BASE || undefined));
    const p = state.pointer;
    const has = p ? `${p.commit.slice(0, 8)} index ${p.index_sha256.slice(0, 8)} (${p.index_bytes} B)` : 'none';
    if (error !== undefined) {
      console.warn(annotate('warning', `area-history: ${AREA_HISTORY_REPO} gave no usable index (${errorLine(error)}); the kept pointer stays: ${has}`));
    } else {
      logLine(`area-history: ${has}, ${asked ? 'asked now' : `asked ${new Date(state.asked_at).toISOString()}`}`);
    }
  } catch (err) {
    console.warn(annotate('warning', `area-history: ${errorLine(err)}`));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
