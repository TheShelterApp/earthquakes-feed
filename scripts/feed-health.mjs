#!/usr/bin/env node
// Feed health evaluator (run by .github/workflows/health.yml's `feed` job): the feed's findings for the "[health] feed"
// board (alerting plan of 2026-10-22, section 3b). It replaces the health job's inline scripts (the live manifest
// check, the silent/frozen and pinned-certificate issue sets, the repository and data file sizes) and adds the walks'
// blocked markers.
//
// Stateless, like every health evaluator: it reads, judges as of one moment and writes one findings document
// (scripts/lib/findings.mjs); scripts/reconcile.mjs owns everything that needs memory (the 2-run confirmation of an
// unreachable manifest, resolving, escalation, the board issue). A condition below its line is a P4 sample; a fully
// clear condition emits nothing, because absence is what resolves a board entry. What could not be read this run is
// listed under `unjudged`, so reconcile freezes those entries instead of resolving them.
//
// It reads:
//   - the live v1/manifest.json and v2/manifest.json (the signed envelope the alerts gateway's backstop reads; its
//     signature is not verified here, only its payload's `generated` and `freshness.stale_after_seconds`) and
//     v1/status.json, 4 tries each, 3 s apart, 20 s per try. When a manifest is stale at the first read, or this run
//     sat in the runner queue for over 10 min, both manifests are read again 60 s later (once): a stall upstream of
//     the watchdog must not read as broken publishing (2026-07-25: the queue stalled 1 h 54 min);
//   - with GH_TOKEN and GITHUB_REPOSITORY (GitHub's own API only): this run's created_at (the queue time), the
//     repository's size, the data branch's tree (every file's size) and the newest walk-blocked-<workflow> artifact of
//     each maintenance walk (history, first-solutions, backfill, archive, remerge, stats), whose zip holds the walk's
//     blocked marker: only of a scheduled or dispatched run of that walk's own workflow file on main
//     (scripts/lib/trusted-runs.mjs).
//     A read that fails leaves its keys unjudged and is the finding watcher:feed-github (platform board, P3 after 2
//     runs, never red), so a read that keeps failing does not freeze those rows unseen; without GH_TOKEN in Actions
//     every read fails, in a local run none is made;
//   - providers/registry.json from the checkout (the source ids a marker line is filed under);
//   - providers/stats.json from the checkout (derive_publish, history_enabled) and, when the v1 manifest has a `stats`
//     pointer, v1/stats/index.json (the statistics: feed:stats, feed:stats-through, feed:stats-days);
//   - with GH_TOKEN, the writer queue (scripts/writer-queue.mjs readQueue, the gates' own count: the unfinished runs
//     of the repository and the jobs of each writer run): feed:writer-queue (SHLTR-149). A read that fails, or one that
//     its limits cut short and that shows no problem, leaves it unjudged and is a member of watcher:feed-github;
//   - with GH_TOKEN, the state store's markers (storage phase 3): the newest state-shadow artifacts of the aggregate
//     runs (feed:state-shadow), the newest state-gc, state-backup and state-versions artifacts (a rule each) and the
//     newest repo-size-samples artifact this job keeps (feed:repo-growth; `--samples` writes the next one). Only
//     artifacts of scheduled or dispatched runs of the expected workflow on main count, and a search that cannot settle
//     which is the newest is a failed read: its key is unjudged, and no new sample series is written;
//   - with GH_TOKEN, the newest cf-token-expiry marker of the aggregate runs (scripts/token-expiry-check.mjs):
//     platform:cf-token-expiry:api, the days CF_API_TOKEN has left (scripts/lib/cf-token.mjs). No marker younger than
//     24 h leaves it unjudged (watcher:cf-token-marker);
//   - with the job's OIDC token (permissions: id-token: write), the state Worker's GET /v1/budget (feed:state-budget);
//     the token goes to that host only. A read that fails is the finding watcher:feed-state; one that Cloudflare's
//     block page answers (a zone security rule), or a job's state step refused so, is feed:state-edge-block.
//
//   node scripts/feed-health.mjs --findings findings/feed.json --samples samples/repo-size.json   # the CI invocation
//   node scripts/feed-health.mjs                                 # prints the document (a local run: no GitHub parts)
//
// Exit codes: 0 the document was written (or printed), whatever it says · 3 a bad argument, or the --findings file
// cannot be written · anything else is a crash (the job goes red and reconcile reports the evaluator missing).
// The findings are plain log lines and a step-summary section, never annotations: reconcile annotates them. Only the
// evaluator's own failures are annotated, and a truncated data tree listing (a warning: some files went unjudged).
//
// Dependency-free (Node >= 22, global fetch). The pure helpers are exported for tests/feed-health.test.ts, which never
// touches the network. Types: feed-health.d.mts.

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { annotation, fetchJson } from './alerts-watchdog.mjs';
import { describeToken, judgeToken, MARKER_NAME, readMarker, tokenKey, TOKENS } from './lib/cf-token.mjs';
import { isEdgeBlock } from './lib/edge-block.mjs';
import { ageText, findingsDocument, makeFinding, markdownText, oneLine, RULES, utcText } from './lib/findings.mjs';
import { findTrustedArtifacts } from './lib/trusted-runs.mjs';
import { describe as describeQueue, describeForeign, isQueued, readQueue, WRITER_GROUP } from './writer-queue.mjs';

export const FEED_BASE = 'https://earthquakes-feed.theshelter.app';
export const MANIFEST_V1_URL = `${FEED_BASE}/v1/manifest.json`;
export const MANIFEST_V2_URL = `${FEED_BASE}/v2/manifest.json`;
export const STATUS_V1_URL = `${FEED_BASE}/v1/status.json`;
export const STATS_INDEX_URL = `${FEED_BASE}/v1/stats/index.json`;
/** GitHub's REST API: the only host GH_TOKEN is ever sent to. */
export const GITHUB_API = 'https://api.github.com';
/** The checkout's provider registry (health.yml's sparse checkout includes it). */
export const REGISTRY_PATH = fileURLToPath(new URL('../providers/registry.json', import.meta.url));
export const STATS_CONFIG_PATH = fileURLToPath(new URL('../providers/stats.json', import.meta.url));

/** A zip of a walk's blocked marker: one small text file. Anything bigger is refused, never inflated. */
export const ZIP_MAX_ENTRIES = 10;
export const ZIP_MAX_ENTRY_BYTES = 1_000_000;
const ZIP_MAX_DOWNLOAD_BYTES = 12_000_000;
/** What is read of one line of a walk's marker (capMarkerLines); a walk's own lines are a few hundred characters. */
export const MARKER_LINE_MAX_CHARS = 2_000;

const SEC = 1_000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** A status.json map (silent, frozen, tls_leaves, tls_errors); {} when absent or not a plain object. */
const plainMap = (v) => (isObject(v) ? v : {});
const errMsg = (e) => (e instanceof Error ? e.message : String(e));
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** A source id that can be part of a finding key (scripts/lib/findings.mjs KEY_RE). */
const SAFE_ID = /^[a-z0-9][a-z0-9._-]{0,60}$/;
/** Today's hours in the silent and frozen lines (the aggregate already publishes them in hours). */
const hours = (x) => (isNum(x) ? Math.round(x) : '?');
const mb = (b) => (b / 1e6).toFixed(1);
/** A number Date can format: toISOString throws a RangeError beyond ±8.64e15 ms (a malformed published value). */
const isTime = (v) => isNum(v) && Math.abs(v) <= 8.64e15;
const iso = (ms) => (isTime(ms) ? new Date(ms).toISOString() : '?');

// ---------------------------------------------------------------------------------------------------------
// Manifests: feed:freshness

/** The fetch settings of a manifest or status.json read (RULES['feed:freshness:unreachable'].limits). */
/**
 * Whether the state store is on for this run: health.yml sets FEED_STATE_BACKEND=worker itself since storage phase 3b
 * (phase 3a's kill switch, the repository variable set to `off`, is read by no workflow any more), so it is off only in
 * a local run without it (src/state-store.ts stateBackendSetting reads it the same way).
 */
export function stateBackendOn(env) {
  const raw = (env.FEED_STATE_BACKEND ?? '').trim();
  return raw !== '' && raw !== 'off';
}

function manifestFetchOptions() {
  const { attempts, retryDelayMs, timeoutMs } = RULES['feed:freshness:unreachable'].limits;
  return { attempts, backoffMs: Array.from({ length: Math.max(1, attempts - 1) }, () => retryDelayMs), timeoutMs };
}

/** `stale_after_seconds` of a manifest's freshness block in ms, else the rule's default (1,800 s). */
function staleAfterOf(m) {
  const s = isObject(m.freshness) ? m.freshness.stale_after_seconds : undefined;
  return isNum(s) && s > 0 ? s * SEC : RULES['feed:freshness'].limits.defaultStaleAfterMs;
}

/** The v1 manifest as read: its `generated` (ms) and contract; an unusable body counts as unreachable. */
export function readManifestV1(json) {
  if (!isObject(json)) return { ok: false, message: 'v1/manifest.json is not a JSON object' };
  if (!isNum(json.generated) || json.generated <= 0) return { ok: false, message: 'v1/manifest.json has no numeric generated time' };
  return { ok: true, generatedMs: json.generated, staleAfterMs: staleAfterOf(json) };
}

/**
 * The v2 manifest, an envelope {payload: base64, sig, kid}: the payload decoded and parsed, the signature NOT verified
 * (the watchdog judges age; the gateway verifies). A payload that cannot be decoded counts as unreachable.
 */
export function decodeManifestV2(json) {
  if (!isObject(json)) return { ok: false, message: 'v2/manifest.json is not a JSON object' };
  const b64 = typeof json.payload === 'string' ? json.payload.replace(/\s+/g, '') : null;
  if (!b64 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return { ok: false, message: 'v2/manifest.json has no base64 payload' };
  let payload;
  try {
    payload = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  } catch (e) {
    return { ok: false, message: `v2/manifest.json payload is not JSON (${oneLine(errMsg(e), 120)})` };
  }
  if (!isObject(payload)) return { ok: false, message: 'v2/manifest.json payload is not a JSON object' };
  if (!isNum(payload.generated) || payload.generated <= 0) return { ok: false, message: 'v2/manifest.json payload has no numeric generated time' };
  return { ok: true, generatedMs: payload.generated, staleAfterMs: staleAfterOf(payload) };
}

/** Whether a manifest read is past its contract as of `nowMs`. */
const isStale = (m, nowMs) => m.ok && nowMs - m.generatedMs > m.staleAfterMs;

/** " — this run itself waited N min in the runner queue" past the re-read line, else ''. */
function queueNote(queuedMs) {
  return queuedMs > RULES['feed:freshness'].limits.queueReReadMs ? ` — this run itself waited ${Math.round(queuedMs / MIN)} min in the runner queue` : '';
}

/**
 * feed:freshness. Stale: the older of the manifests read is past its own stale_after_seconds (P2, rule feed:freshness).
 * A manifest read stale is stale even when the other is unreachable (the older of the two is at least that old).
 * Otherwise, either manifest unreachable or undecodable after its retries: P2 by rule feed:freshness:unreachable
 * (reconcile shows P4 on the first run). Fresh: null.
 */
export function evaluateFreshness({ nowMs, v1, v2, queuedMs = 0, reRead = false }) {
  const reads = [['v1', v1], ['v2', v2]];
  const readable = reads.filter(([, m]) => m && m.ok);
  const unreachable = reads.filter(([, m]) => !m || !m.ok);
  if (readable.length > 0) {
    const [olderName, older] = readable.reduce((a, b) => (b[1].generatedMs < a[1].generatedMs ? b : a));
    if (isStale(older, nowMs)) {
      const ages = reads.map(([name, m]) => (m && m.ok ? `${name}/manifest.json generated ${ageText(nowMs - m.generatedMs)} ago` : `${name}/manifest.json unreachable`)).join(', ');
      const what = readable.length === 2 && olderName === 'v2' && !isStale(v1, nowMs)
        ? 'v1 is fresh, so the signing of v2 has stopped: the alerts backstop reads the old v2'
        : 'the feed has stopped publishing (heartbeat Worker, GH_PAT, Actions, the state store or Pages): apps and the alerts backstop run on stale data';
      return makeFinding('feed:freshness', {
        sinceMs: older.generatedMs + older.staleAfterMs,
        text: `live manifest is ${ageText(nowMs - older.generatedMs)} stale (contract: ${ageText(older.staleAfterMs)}): ${ages}${reRead ? '; confirmed by a re-read 60 s later' : ''}${queueNote(queuedMs)}; ${what}`,
      });
    }
  }
  if (unreachable.length > 0) {
    const members = unreachable.map(([name]) => name);
    // Each message names its manifest (collect's fetch failures and the decoders' messages alike).
    const why = unreachable.map(([name, m]) => oneLine(m?.message ?? `${name}/manifest.json not read`, 160)).join('; ');
    return makeFinding('feed:freshness:unreachable', {
      members,
      text: `${members.join(' and ')} manifest unreachable after its retries (${why}): the feed's freshness cannot be judged${queueNote(queuedMs)}`,
    });
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------
// status.json: feed:source:<id>, feed:breaker:<id>, feed:cert:<id>, feed:systemic

const TLS_RE = /certificate|\bcert\b|CERT_|\bTLS\b|\bSSL\b|self[- ]signed|unable to verify|handshake/i;

/** A provider entry's error message: v2 `error.message` or a v1 error string; '' when none. */
function errorMessage(err) {
  if (typeof err === 'string') return err;
  if (isObject(err) && err.message != null) return String(err.message);
  return '';
}

/**
 * When a failing provider last fetched: lastSuccessAt, else error.since (ms, or an ISO time) when it is before the
 * document (`refMs`); null when the start is unknown. src/status-v2.ts publishes error.since = the document's own time
 * for a source with no lastSuccessAt (one that has never fetched successfully): no start, or it would read as a
 * failure that has just begun on every run.
 */
function failingStart(p, refMs) {
  if (isNum(p.lastSuccessAt)) return p.lastSuccessAt;
  const raw = isObject(p.error) ? p.error.since : undefined;
  const since = isNum(raw) ? raw : typeof raw === 'string' && Number.isFinite(Date.parse(raw)) ? Date.parse(raw) : null;
  return since !== null && (!isNum(refMs) || since < refMs) ? since : null;
}

/**
 * Whether a failing provider's error is definite (a 2 h line, rule feed:source:definite) or transient: definite for an
 * http_status of 401/403/404/410, an error.kind of 'schema', or a TLS failure: the source's tls_errors entry, its pinned
 * leaf expired, or a certificate or handshake error message (error.kind files TLS under 'error').
 */
export function classifyFailure(provider, { tlsError = null, tlsLeaf = null } = {}) {
  const lim = RULES['feed:source:definite'].limits;
  const p = isObject(provider) ? provider : {};
  const kind = isObject(p.error) && typeof p.error.kind === 'string' ? p.error.kind : null;
  if (isNum(p.http_status) && lim.httpStatuses.includes(p.http_status)) return { definite: true, reason: `HTTP ${p.http_status}` };
  if (kind !== null && lim.errorKinds.includes(kind)) return { definite: true, reason: `a ${kind} error` };
  if (tlsError != null && tlsError !== false) {
    const since = isObject(tlsError) && tlsError.since ? ` since ${oneLine(tlsError.since, 40)}` : '';
    return { definite: true, reason: `a certificate failure (tls_errors${since})` };
  }
  if (isObject(tlsLeaf) && isNum(tlsLeaf.days_left) && tlsLeaf.days_left < 0) return { definite: true, reason: `its pinned leaf expired ${oneLine(tlsLeaf.not_after ?? '?', 40)}` };
  if (TLS_RE.test(errorMessage(p.error))) return { definite: true, reason: 'a certificate failure' };
  return { definite: false, reason: kind ? `a transient error (${oneLine(kind, 40)})` : 'a transient error' };
}

/** The time status.json was generated: `generatedAt` (ms), else its ISO `generated`; null when neither. */
export function statusRefMs(status) {
  if (!isObject(status)) return null;
  if (isNum(status.generatedAt)) return status.generatedAt;
  const ms = typeof status.generated === 'string' ? Date.parse(status.generated) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

function silentLine(e) {
  const s = plainMap(e);
  return `no rows for ${hours(s.silent_hours)} h (budget ${hours(s.budget_hours)} h, last rows ${s.last_non_empty_at || `not since ${s.counted_from || '?'}`})`;
}

function frozenLine(e) {
  const f = plainMap(e);
  return `frozen, ${f.rows ?? '?'} rows whose newest origin (${f.newest_origin || '?'}) is ${hours(f.newest_origin_age_hours)} h old (window ${hours(f.window_hours)} h + budget ${hours(f.budget_hours)} h)`;
}

function certFinding(id, leaf) {
  const notAfterMs = typeof leaf.not_after === 'string' ? Date.parse(leaf.not_after) : NaN;
  return makeFinding('feed:cert', {
    id,
    sinceMs: Number.isFinite(notAfterMs) ? notAfterMs - RULES['feed:cert'].limits.leafLineMs : null,
    text: `${id}: leaf ${leaf.subject || '?'} (issuer ${leaf.issuer || '?'}) expires ${leaf.not_after || '?'}, in ${leaf.days_left} days (read ${leaf.seen_at || '?'}): pin a new intermediate if the issuer changed: providers/tls/README.md`,
  });
}

/**
 * The per-source findings of a readable status.json, judged as of the document (`refMs`), not now:
 *   feed:source:<id>  one row per source: its fetch failing past its line (2 h definite, 3 h core, 12 h other; a P4
 *                     sample from 30 min to the line), silent, frozen (P3, members ⊆ [fetch, silent, frozen]). A
 *                     source that has never fetched successfully (no start on record) is P3 with sinceMs null at
 *                     once: reconcile holds a finding without a start on its own clock;
 *   feed:breaker:<id> the aggregate's circuit breaker open for 6 h or more (`providers.<id>.breaker.open_since`, P3; a P4
 *                     sample below), so the source has not been asked since but for a probe every 15-20 min;
 *   feed:cert:<id>    a pinned leaf with under 7 days left (P3);
 *   feed:systemic     (shadow) 2 or more core sources, or 6 or more in all, failing for 30 min or more (P2).
 * `opts.nowMs` only adds a note on the document's own age.
 */
export function evaluateSources(status, refMs, { nowMs } = {}) {
  const findings = [];
  const notes = [];
  const s = plainMap(status);
  const providers = plainMap(s.providers);
  const silent = plainMap(s.silent);
  const frozen = plainMap(s.frozen);
  const leaves = plainMap(s.tls_leaves);
  const tlsErrors = plainMap(s.tls_errors);
  const coreIds = RULES['feed:source:core'].limits.ids;
  const sys = RULES['feed:systemic'].limits;
  const longFailing = [];
  if (isNum(nowMs) && isNum(refMs) && nowMs - refMs > RULES['feed:freshness'].limits.defaultStaleAfterMs) {
    notes.push(`status.json was generated ${ageText(nowMs - refMs)} ago: its sources are judged as of ${utcText(refMs)}`);
  }

  const ids = [...new Set([...Object.keys(providers), ...Object.keys(silent), ...Object.keys(frozen)])].sort();
  for (const id of ids) {
    if (!SAFE_ID.test(id)) {
      notes.push(`skipped source id ${JSON.stringify(oneLine(id, 40))}: not usable in a key`);
      continue;
    }
    const p = isObject(providers[id]) ? providers[id] : null;
    const members = [];
    let fetchRule = null;
    let sample = false;
    let start = null;
    let fetchPart = '';
    let errorPart = '';
    if (p && p.ok === false) {
      start = failingStart(p, refMs);
      const cls = classifyFailure(p, { tlsError: tlsErrors[id], tlsLeaf: leaves[id] });
      fetchRule = cls.definite ? 'feed:source:definite' : coreIds.includes(id) ? 'feed:source:core' : 'feed:source';
      const { lineMs, resolveWithinMs } = RULES[fetchRule].limits;
      const kindText = cls.definite ? `definite: ${cls.reason}` : coreIds.includes(id) ? `a core source, ${cls.reason}` : cls.reason;
      if (start === null) {
        // Never fetched successfully: no start to measure the line from, so the finding carries sinceMs null at the
        // rule's severity and reconcile holds it on its own clock.
        members.push('fetch');
        fetchPart = `fetch failing, never fetched successfully (no successful fetch on record, so its failing time is unknown; ${kindText}, line ${ageText(lineMs)})`;
      } else {
        const age = refMs - start;
        if (age >= lineMs) members.push('fetch');
        else if (age >= resolveWithinMs) sample = true;
        fetchPart = `fetch failing for ${ageText(age)} (last successful fetch ${iso(start)}; ${kindText}, line ${ageText(lineMs)})`;
        if (age >= sys.continuousMs) longFailing.push(id);
      }
      const tlsText = isObject(tlsErrors[id]) ? oneLine(tlsErrors[id].error, 240) : '';
      errorPart = `error: ${oneLine(errorMessage(p.error), 240) || tlsText || 'no error message'}`;
    }
    if (Object.hasOwn(silent, id)) members.push('silent');
    if (Object.hasOwn(frozen, id)) members.push('frozen');
    if (members.length > 0 || sample) {
      const hasFetch = members.includes('fetch');
      const quietOnly = members.length > 0 && !hasFetch;
      const parts = [];
      if (fetchPart) parts.push(fetchPart);
      if (Object.hasOwn(silent, id)) parts.push(silentLine(silent[id]));
      if (Object.hasOwn(frozen, id)) parts.push(frozenLine(frozen[id]));
      if (errorPart) parts.push(errorPart);
      const lastRows = Object.hasOwn(silent, id) && typeof plainMap(silent[id]).last_non_empty_at === 'string' ? Date.parse(silent[id].last_non_empty_at) : NaN;
      findings.push(makeFinding(quietOnly ? 'feed:source:quiet' : fetchRule, {
        id,
        severity: members.length > 0 ? 'P3' : 'P4',
        sinceMs: quietOnly ? (Number.isFinite(lastRows) ? lastRows : null) : start,
        ...(members.length > 0 ? { members } : {}),
        text: `${id}: ${parts.join(', ')}`,
      }));
    }
  }

  // Open circuit breakers (SHLTR-147): the source's own row above already counts the failure from its last success; this
  // row says the aggregate has stopped asking it.
  const breakerLine = RULES['feed:breaker'].limits.openLineMs;
  for (const id of Object.keys(providers).sort()) {
    const b = isObject(providers[id]) && isObject(providers[id].breaker) ? providers[id].breaker : null;
    const openSinceMs = b && typeof b.open_since === 'string' ? Date.parse(b.open_since) : NaN;
    if (!SAFE_ID.test(id) || !Number.isFinite(openSinceMs)) continue;
    const age = refMs - openSinceMs;
    findings.push(makeFinding('feed:breaker', {
      id,
      severity: age >= breakerLine ? 'P3' : 'P4',
      sinceMs: openSinceMs,
      text: `${id}: circuit breaker open for ${ageText(Math.max(0, age))} (since ${utcText(openSinceMs)}, ${isNum(b.failures) ? b.failures : '?'} runs without an answer), not asked but for a probe; next probe ${oneLine(b.next_probe ?? '?', 40)}; error: ${oneLine(errorMessage(providers[id].error), 200) || 'no error message'}`,
    }));
  }

  // Pinned leaves under the line (FEED-SEC-1): a week's notice before a renewal under a new intermediate cuts the
  // source off; the escalation (5 days later) lands at 2 days left.
  for (const id of Object.keys(leaves).sort()) {
    const leaf = leaves[id];
    if (!SAFE_ID.test(id) || !isObject(leaf) || !isNum(leaf.days_left)) continue;
    if (leaf.days_left * DAY < RULES['feed:cert'].limits.leafLineMs) findings.push(certFinding(id, leaf));
  }

  const core = longFailing.filter((id) => sys.coreIds.includes(id));
  if (core.length >= sys.coreMin || longFailing.length >= sys.anyMin) {
    findings.push(makeFinding('feed:systemic', {
      members: longFailing,
      text: `${longFailing.length} sources have failed for ${ageText(sys.continuousMs)} or more (${core.length} of the core ${sys.coreIds.join(', ')}): ${longFailing.join(', ')}; the feed's coverage is reduced`,
    }));
  }
  return { findings, notes };
}

// ---------------------------------------------------------------------------------------------------------
// The data branch and the repository: feed:size, feed:repo-size

/**
 * feed:size from the data branch's recursive tree listing (GitHub API): a status/history day file
 * (YYYY-MM-DD.ndjson) over 5 MB, any other file over 45 MB (strict). Unreadable (null, no tree array): unjudged. A
 * truncated listing is judged as far as it goes, with a note: a file over the line is filed, but with none found it
 * leaves feed:size unjudged (an open finding is not resolved on a partial listing).
 */
export function evaluateSizes(tree) {
  const { dayFileBytes, fileBytes } = RULES['feed:size'].limits;
  if (!isObject(tree) || !Array.isArray(tree.tree)) return { findings: [], unjudged: ['feed:size'], notes: ['data tree: unknown (no tree in the answer)'] };
  const isDayFile = (p) => /^status\/history\/\d{4}-\d{2}-\d{2}\.ndjson$/.test(p);
  const limitOf = (p) => (isDayFile(p) ? dayFileBytes : fileBytes);
  const blobs = tree.tree.filter((e) => isObject(e) && e.type === 'blob' && typeof e.path === 'string' && isNum(e.size));
  const notes = [];
  // The status history, whatever its file layout: its current file is rewritten by every aggregate commit.
  const history = blobs.filter((e) => e.path.startsWith('status/history/'));
  const largest = history.reduce((m, e) => (m && m.size >= e.size ? m : e), null);
  const total = history.reduce((n, e) => n + e.size, 0);
  const days = history.filter((e) => isDayFile(e.path)).length;
  notes.push(`status history: ${history.length} file(s) (${days} day file(s)), ${mb(total)} MB, largest ${largest ? `${largest.path} ${mb(largest.size)} MB` : 'none'} (line ${mb(dayFileBytes)} MB a day file, ${mb(fileBytes)} MB any other file)`);
  const dirs = {};
  for (const e of blobs) {
    const top = e.path.includes('/') ? e.path.slice(0, e.path.indexOf('/')) : '(root)';
    dirs[top] = (dirs[top] || 0) + e.size;
  }
  const all = blobs.reduce((n, e) => n + e.size, 0);
  notes.push(`data tree: ${blobs.length} files, ${mb(all)} MB (${Object.entries(dirs).sort((a, b) => b[1] - a[1]).map(([d, n]) => `${d} ${mb(n)} MB`).join(', ')})${tree.truncated ? ', listing TRUNCATED' : ''}`);
  // A truncated listing (over 100,000 entries or 7 MB) may miss a file: said, never guessed.
  if (tree.truncated) notes.push('the data tree listing was truncated, so some files were not judged');
  const over = blobs.filter((e) => e.size > limitOf(e.path)).sort((a, b) => b.size - a.size || (a.path < b.path ? -1 : 1));
  if (over.length === 0) return { findings: [], unjudged: tree.truncated ? ['feed:size'] : [], notes };
  const shown = over.slice(0, 3).map((e) => `${e.path}: ${mb(e.size)} MB, over ${mb(limitOf(e.path))} MB (${e.path.startsWith('status/history/') ? 'the run log, rewritten by every aggregate commit' : 'a file on the data branch'})`);
  const more = over.length > shown.length ? `, +${over.length - shown.length} more` : '';
  return {
    findings: [makeFinding('feed:size', {
      members: over.map((e) => e.path),
      text: `${shown.join('; ')}${more}: every rewrite of a large file grows the repository, and GitHub rejects a pushed file above 100 MiB, which stops the feed publishing (APIs.md Run logs)`,
    })],
    unjudged: [],
    notes,
  };
}

/** feed:repo-size: GitHub's `size` of the repository (KB) over the line (8,000,000 KB); not a number: unjudged. */
export function evaluateRepoSize(kb) {
  const { maxKb } = RULES['feed:repo-size'].limits;
  if (!isNum(kb) || kb < 0) return { findings: [], unjudged: ['feed:repo-size'], notes: ['repository size: unknown'] };
  const gb = (kb / 1e6).toFixed(2);
  const notes = [`repository size: ${gb} GB (${kb} KB, line ${maxKb} KB)`];
  if (kb <= maxKb) return { findings: [], unjudged: [], notes };
  return {
    findings: [makeFinding('feed:repo-size', {
      text: `the repository is ${gb} GB (${kb} KB), over the ${maxKb} KB line: check what grows (the data branch tree by top-level directory; APIs.md Repository size); GitHub recommends staying under 10 GB`,
    })],
    unjudged: [],
    notes,
  };
}

// ---------------------------------------------------------------------------------------------------------
// Statistics: feed:stats, feed:stats-through, feed:stats-days

/** providers/stats.json's switches as health reads them; anything unreadable counts as off. */
export function readStatsConfig(text) {
  try {
    const j = JSON.parse(text);
    if (!isObject(j)) return { mode: 'off', history: false, message: 'providers/stats.json is not an object' };
    const mode = ['off', 'shadow', 'on'].includes(j.derive_publish) ? j.derive_publish : 'off';
    return { mode, history: j.history_enabled === true, message: mode === j.derive_publish ? null : `providers/stats.json derive_publish ${JSON.stringify(j.derive_publish)}: counted as off` };
  } catch (e) {
    return { mode: 'off', history: false, message: `providers/stats.json unreadable (${oneLine(errMsg(e), 120)}): counted as off` };
  }
}

/** The v1 manifest's `stats` pointer from its raw JSON, or null. */
export function statsPointerOf(json) {
  return isObject(json) && isObject(json.stats) && typeof json.stats.path === 'string' ? { path: json.stats.path, headSeq: isNum(json.stats.head_seq) ? json.stats.head_seq : null } : null;
}

/** YYYY-MM-DD of a time, or null when Date cannot format it. */
const dayKey = (ms) => (isTime(ms) ? new Date(ms).toISOString().slice(0, 10) : null);

/**
 * The statistics (derive's side; APIs.md, Statistics):
 *   feed:stats (P2 after a 30-min hold) — derive_publish "on" and the v1 manifest has no `stats` pointer;
 *   feed:stats-through (P3, maintenance) — history_enabled and `through` null or more than lagDays behind the last
 *     frozen day (the run's day - frozenAfterDays - 1);
 *   feed:stats-days (P3) — the index names missing_days (never the day in progress in its first 30 min: derive
 *     publishes it empty).
 * v1 unreadable: nothing judged here (feed:freshness speaks). An index that cannot be read leaves the last two unjudged.
 * The stats builder's gate and verify markers reach the board through the walks (walk-blocked-stats, stats.yml).
 */
export function evaluateStats({ nowMs, v1Ok, pointer, config, index }) {
  const findings = [];
  const unjudged = [];
  const notes = [];
  const cfg = config ?? { mode: 'off', history: false, message: null };
  if (cfg.message) notes.push(cfg.message);
  if (!v1Ok) return { findings, unjudged: ['feed:stats', 'feed:stats-through', 'feed:stats-days'], notes };
  if (cfg.mode === 'on' && !pointer) {
    findings.push(makeFinding('feed:stats', { text: 'providers/stats.json says derive_publish "on" but the live v1 manifest has no stats pointer: derive drops the statistics (its ::warning::stats dropped line says why); the app keeps its last verified copy' }));
  }
  if (!pointer) return { findings, unjudged, notes };
  if (!index || !index.ok || !isObject(index.json)) {
    unjudged.push('feed:stats-through', 'feed:stats-days');
    notes.push(`stats: v1/stats/index.json unreadable (${oneLine(index && !index.ok ? index.message : 'not an object', 200)})`);
    return { findings, unjudged, notes };
  }
  const idx = index.json;
  const missing = Array.isArray(idx.missing_days) ? idx.missing_days.filter((d) => typeof d === 'string') : [];
  if (missing.length > 0) {
    findings.push(makeFinding('feed:stats:days', { text: `the statistics index names ${missing.length} missing day(s): ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', …' : ''} (no event-map day and no partition on data; today counts only 30 min after 00:00 UTC)` }));
  }
  if (cfg.history) {
    const { frozenAfterDays, lagDays } = RULES['feed:stats:through'].limits;
    const expected = dayKey(Date.parse(`${dayKey(nowMs)}T00:00:00Z`) - (frozenAfterDays + 1) * DAY);
    const floor = dayKey(Date.parse(`${expected}T00:00:00Z`) - lagDays * DAY);
    const through = typeof idx.through === 'string' ? idx.through : null;
    if (floor === null) {
      unjudged.push('feed:stats-through');
      notes.push(`stats: the run's clock (${String(nowMs)}) is not a time; feed:stats-through not judged`);
    } else if (through === null || through < floor) {
      findings.push(makeFinding('feed:stats:through', { text: `the statistics year and area files run through ${through ?? 'nothing yet'}, the last frozen day is ${expected}: stats.yml has not caught up (its runs, or a gate failure)` }));
    }
  }
  return { findings, unjudged, notes };
}

// ---------------------------------------------------------------------------------------------------------
// Walk markers: walks:<workflow>:<source>

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The lines of a blocked marker, each filed under the registry id that matches leftmost as a whole word (not inside a
 * longer id-like word: letters, digits, '_' and '-' delimit it), else 'run' (a line about the walk itself). A line
 * starting with '#' is a comment, not a block: every walk states every standing block on every run (SHLTR-151) and
 * uploads `# nothing blocked: run <id>` when it has none, so its newest marker clears the board.
 */
export function parseMarker(text, ids) {
  const res = [...new Set([...ids].filter((id) => typeof id === 'string' && SAFE_ID.test(id)))].map((id) => [id, new RegExp(`(?<![a-z0-9_-])${escapeRe(id)}(?![a-z0-9_-])`)]);
  const out = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    let source = 'run';
    let at = Infinity;
    for (const [id, re] of res) {
      const m = re.exec(line);
      if (m && (m.index < at || (m.index === at && id.length > source.length))) {
        at = m.index;
        source = id;
      }
    }
    out.push({ source, line });
  }
  return out;
}

/**
 * A walk marker's text with each line cut to MARKER_LINE_MAX_CHARS. Every line stays: a walk writes one per standing
 * block, however many there are. The marker as a whole is bounded by its zip entry (ZIP_MAX_ENTRY_BYTES, thousands of
 * lines); one over that is a failed read, not a shorter marker.
 */
export function capMarkerLines(text) {
  return text.split('\n').map((line) => line.slice(0, MARKER_LINE_MAX_CHARS)).join('\n');
}

/**
 * walks:<workflow>:<source> (P3, class maintenance: never red) for each line of the newest marker younger than 26 h;
 * the lines of one key merge into one finding. Only the newest marker counts: a newer marker without a blocked line
 * (a walk's run with nothing blocked) supersedes an older blocked one at once. A read that failed or was cut short by
 * its bounds (listing, run or zip; a marker over the zip entry's limit is one): `walks:<workflow>:*` unjudged, and
 * evaluateFeed names the walk in watcher:feed-github.
 */
export function evaluateWalks(reads, nowMs, ids) {
  const { markerHoldMs } = RULES.walks.limits;
  const findings = [];
  const unjudged = [];
  const notes = [];
  for (const r of reads) {
    if (!r.ok) {
      unjudged.push(`walks:${r.workflow}:*`);
      notes.push(`walks: ${r.workflow}: marker unreadable (${oneLine(r.message, 200)})`);
      continue;
    }
    const m = r.marker;
    if (!m) continue;
    if (!isNum(m.createdAtMs) || nowMs - m.createdAtMs >= markerHoldMs) {
      notes.push(`walks: ${r.workflow}: newest marker ${isNum(m.createdAtMs) ? `${ageText(nowMs - m.createdAtMs)} old` : 'of unknown age'}: the walk has moved on`);
      continue;
    }
    const lines = parseMarker(m.text, ids);
    if (lines.length === 0) {
      notes.push(`walks: ${r.workflow}: the marker of ${utcText(m.createdAtMs)} names nothing blocked`);
      continue;
    }
    const bySource = new Map();
    for (const l of lines) {
      if (!bySource.has(l.source)) bySource.set(l.source, []);
      bySource.get(l.source).push(l.line);
    }
    for (const [source, group] of bySource) {
      const more = group.length > 1 ? ` (+${group.length - 1} more)` : '';
      findings.push(makeFinding('walks', {
        id: `${r.workflow}:${source}`,
        sinceMs: m.createdAtMs,
        text: `${oneLine(group[0], 240)}${more} (marker of ${utcText(m.createdAtMs)}, run ${m.runId ?? '?'})`,
      }));
    }
  }
  return { findings, unjudged, notes };
}

/**
 * The entries of a small zip (a walk marker artifact): stored (method 0) or deflated (method 8), at most 10 entries of
 * at most 1 MB each. Throws on anything else (no zip, zip64, encryption, another method, a size over the limit).
 * @returns {Array<{ name: string, data: Buffer }>}
 */
export function readZipEntries(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : bytes instanceof ArrayBuffer ? Buffer.from(bytes) : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.length < 22) throw new Error('not a zip (too short)');
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a zip (no end of central directory)');
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new Error('zip64 is not supported');
  if (count > ZIP_MAX_ENTRIES) throw new Error(`${count} entries, more than ${ZIP_MAX_ENTRIES}`);
  if (cdOffset + cdSize > eocd) throw new Error('the central directory is out of bounds');
  const out = [];
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (p + 46 > eocd || buf.readUInt32LE(p) !== 0x02014b50) throw new Error(`bad central directory entry ${n}`);
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compressed = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, Math.min(eocd, p + 46 + nameLen));
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    if (flags & 0x1) throw new Error(`${name}: encrypted`);
    if (size > ZIP_MAX_ENTRY_BYTES || compressed > ZIP_MAX_DOWNLOAD_BYTES) throw new Error(`${name}: ${size} bytes, over ${ZIP_MAX_ENTRY_BYTES}`);
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw new Error(`${name}: bad local header`);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    if (start + compressed > buf.length) throw new Error(`${name}: data out of bounds`);
    const raw = buf.subarray(start, start + compressed);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) {
      try {
        data = inflateRawSync(raw, { maxOutputLength: ZIP_MAX_ENTRY_BYTES });
      } catch (e) {
        throw new Error(`${name}: cannot inflate (${errMsg(e)})`);
      }
    } else throw new Error(`${name}: compression method ${method} is not supported`);
    if (data.length !== size) throw new Error(`${name}: ${data.length} bytes, the directory says ${size}`);
    out.push({ name, data });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// The state store (storage phase 3): feed:state-shadow, feed:state-gc, feed:state-backup, feed:state-versions,
// feed:state-budget, feed:repo-growth

/** The state-step files of one marker artifact: `hydrate`, `persist`, and any other file whose JSON names one of those
 *  steps (derive-publish's re-hydrate writes `hydrate-publish`, src/event-map-store.ts markerFile), by file name. */
export function stateSteps(steps) {
  if (!isObject(steps)) return [];
  return Object.entries(steps)
    .filter(([name, j]) => isObject(j) && (name === 'hydrate' || name === 'persist' || j.step === 'hydrate' || j.step === 'persist'))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * feed:state-shadow (P2): a state step that did not succeed in one of the newest markers younger than holdMs (each holds
 * the JSON of every state step of one run: `hydrate`, `persist` and derive-publish's `hydrate-publish`; {ok, off,
 * summary, error_kind}). Since storage phase 3b each is a feed run that stopped at the store. No marker that young:
 * unjudged (the aggregate runs are feed:freshness's), so an open entry is never resolved on silence. A store that is off
 * is a note. `newestFailed`: the newest marker (the newest feed run) has a step that did not succeed, which is what lets
 * feed:freshness name the store as the cause (evaluateFeed); an older failure the next runs got past does not.
 */
export function evaluateStateShadow(read, nowMs) {
  const { holdMs } = RULES['feed:state-shadow'].limits;
  if (!read || !read.ok) return { findings: [], unjudged: ['feed:state-shadow'], notes: [`state shadow: markers unreadable (${oneLine(read ? read.message : 'not read', 200)})`] };
  const recent = read.markers.filter((m) => isNum(m.createdAtMs) && nowMs - m.createdAtMs < holdMs);
  if (recent.length === 0) return { findings: [], unjudged: ['feed:state-shadow'], notes: [`state shadow: no state report in the last ${ageText(holdMs)}`] };
  const problems = [];
  let off = 0;
  for (const m of recent) {
    for (const [step, j] of stateSteps(m.steps)) {
      if (j.off === true) {
        off++;
        continue;
      }
      if (j.ok !== true) problems.push({ m, step, text: `${step} (run ${m.runId ?? '?'}, ${utcText(m.createdAtMs)}): ${oneLine(typeof j.summary === 'string' ? j.summary : 'no summary', 200)}` });
    }
  }
  const notes = [`state shadow: ${recent.length} report(s) in the last ${ageText(holdMs)}, ${problems.length} step(s) not ok${off ? `, the store off in ${off} step(s)` : ''}`];
  if (problems.length === 0) return { findings: [], unjudged: [], notes, newestFailed: false };
  const newest = recent.reduce((a, b) => (b.createdAtMs > a.createdAtMs ? b : a));
  return {
    newestFailed: problems.some((p) => p.m === newest),
    findings: [makeFinding('feed:state-shadow', {
      sinceMs: Math.min(...problems.map((p) => p.m.createdAtMs)),
      members: [...new Set(problems.map((p) => p.step))],
      text: `${problems[0].text}${problems.length > 1 ? ` (+${problems.length - 1} more)` : ''}: the feed run stopped at the state store before its push (phase 3b: the store holds the only copy of the event map); the next run retries, and a lasting failure stops the feed (feed:freshness; APIs.md Repository size, Outage budget)`,
    })],
    unjudged: [],
    notes,
  };
}

/** feed:state-gc (P2): no state-gc marker (of a run that completed) younger than maxAgeMs, or none at all; or the newest
 *  one was held (its `hold`: it deleted nothing), or counts over maxUnverified old blobs without a verified copy. */
export function evaluateStateGc(read, nowMs) {
  const { maxAgeMs, maxUnverified } = RULES['feed:state-gc'].limits;
  if (!read || !read.ok) return { findings: [], unjudged: ['feed:state-gc'], notes: [`state GC: marker unreadable (${oneLine(read ? read.message : 'not read', 200)})`] };
  const a = read.marker;
  if (a && nowMs - a.createdAtMs <= maxAgeMs) {
    const notes = [`state GC: last completed ${ageText(nowMs - a.createdAtMs)} ago (run ${a.runId ?? '?'})`];
    const j = isObject(a.json) ? a.json : {};
    const members = [];
    const parts = [];
    if (typeof j.hold === 'string') {
      members.push('hold');
      parts.push(`the newest state GC run (${a.runId ?? '?'}) was held: ${oneLine(j.hold, 300)}`);
    }
    if (isNum(j.unverified) && j.unverified > maxUnverified) {
      members.push('unverified');
      parts.push(`${j.unverified} old blob(s) of the state store have no verified copy in a published Release and are kept (line ${maxUnverified}; the run's artifact state-gc-candidates names them)`);
    }
    if (!parts.length) return { findings: [], unjudged: [], notes };
    return {
      findings: [makeFinding('feed:state-gc', { sinceMs: a.createdAtMs, members, text: `${parts.join('; ')}: the state bucket grows about 0.1 GB a day while nothing is deleted (APIs.md Repository size, "Reading a GC run")` })],
      unjudged: [],
      notes,
    };
  }
  return {
    findings: [makeFinding('feed:state-gc', {
      sinceMs: a ? a.createdAtMs + maxAgeMs : null,
      text: `${a ? `the last completed state GC run was ${ageText(nowMs - a.createdAtMs)} ago (run ${a.runId ?? '?'})` : 'no completed state GC run on record'}, over ${ageText(maxAgeMs)}: the state bucket grows about 0.1 GB a day without it (state-gc.yml; dispatch it, dry_run first)`,
    })],
    unjudged: [],
    notes: [],
  };
}

/** feed:state-backup: the marker's `newest` day (the state at its 00:00 UTC) older than 36 h (P2) or 7 days (P1); no
 *  marker: P2. A marker without `newest` (no generation to copy yet, or the store off at its run) is aged by its own
 *  date on the same lines: a later run that fails writes no marker, so a null marker must not mute the row for the
 *  artifact's 90 days. */
export function evaluateStateBackup(read, nowMs) {
  const { p2AfterMs, p1AfterMs } = RULES['feed:state-backup'].limits;
  if (!read || !read.ok) return { findings: [], unjudged: ['feed:state-backup'], notes: [`state backup: marker unreadable (${oneLine(read ? read.message : 'not read', 200)})`] };
  if (!read.marker) {
    return { findings: [makeFinding('feed:state-backup', { text: 'no completed state backup on record: the state store has no off-Cloudflare copy (state-backup.yml; dispatch it)' })], unjudged: [], notes: [] };
  }
  const newest = isObject(read.marker.json) && typeof read.marker.json.newest === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(read.marker.json.newest) ? read.marker.json.newest : null;
  if (!newest) {
    const why = isObject(read.marker.json) && read.marker.json.off === true ? 'the state store was off at its run' : 'no generation before a midnight yet';
    const age = nowMs - read.marker.createdAtMs;
    const notes = [`state backup: the marker of ${utcText(read.marker.createdAtMs)} names no backed-up day (${why})`];
    if (age <= p2AfterMs) return { findings: [], unjudged: [], notes };
    return {
      findings: [makeFinding('feed:state-backup', {
        severity: age > p1AfterMs ? 'P1' : 'P2',
        sinceMs: read.marker.createdAtMs + p2AfterMs,
        text: `the newest state-backup marker (${utcText(read.marker.createdAtMs)}, ${ageText(age)} old) names no backed-up day (${why}) and no run has completed since (lines ${ageText(p2AfterMs)} / ${ageText(p1AfterMs)}): state-backup.yml is not copying`,
      })],
      unjudged: [],
      notes,
    };
  }
  const stateMs = Date.parse(`${newest}T00:00:00Z`);
  const age = nowMs - stateMs;
  const notes = [`state backup: newest daily state ${newest} (${ageText(age)} old), marker of ${utcText(read.marker.createdAtMs)}`];
  if (age <= p2AfterMs) return { findings: [], unjudged: [], notes };
  return {
    findings: [makeFinding('feed:state-backup', {
      severity: age > p1AfterMs ? 'P1' : 'P2',
      sinceMs: stateMs + p2AfterMs,
      text: `the newest daily state in a Release is ${newest}, ${ageText(age)} old (lines ${ageText(p2AfterMs)} / ${ageText(p1AfterMs)}): state-backup.yml is not copying; it catches up to the first day it has not copied (at most 120 days), GC keeps every day it has not copied`,
    })],
    unjudged: [],
    notes,
  };
}

/**
 * feed:state-versions: every version of the state between the midnights is in a Release (src/state-versions.ts). The
 * end of the marker's `through` day over 36 h old: P2, over 7 days: P1 (a marker without one is judged from its
 * first_day), but not while a marker younger than catchUpMs sealed days in its run. A failed restore check: P1;
 * versions recorded as missing from the store: P2; no marker, or one that is not readable as one: P2.
 */
export function evaluateStateVersions(read, nowMs) {
  const { p2AfterMs, p1AfterMs, catchUpMs } = RULES['feed:state-versions'].limits;
  if (!read || !read.ok) return { findings: [], unjudged: ['feed:state-versions'], notes: [`state versions: marker unreadable (${oneLine(read ? read.message : 'not read', 200)})`] };
  if (!read.marker) {
    return { findings: [makeFinding('feed:state-versions', { text: 'no versions of the state on record in Releases: only one state a day has a copy off Cloudflare (state-backup.yml; dispatch it)' })], unjudged: [], notes: [] };
  }
  const { json: j, createdAtMs } = read.marker;
  const day = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? Date.parse(`${v}T00:00:00Z`) : NaN);
  const endMs = isObject(j) ? (j.through === null ? day(j.first_day) : day(j.through) + DAY) : NaN;
  if (!Number.isFinite(endMs)) {
    return { findings: [makeFinding('feed:state-versions', { text: `the newest state-versions marker (${utcText(createdAtMs)}, run ${read.marker.runId ?? '?'}) names no day: state-backup.yml's second step cannot go on from it` })], unjudged: [], notes: [] };
  }
  const through = j.through ?? 'no day yet';
  const age = nowMs - endMs;
  const sealed = Array.isArray(j.sealed) ? j.sealed.length : 0;
  const catchingUp = sealed > 0 && nowMs - createdAtMs < catchUpMs;
  const pending = isNum(j.pending_days) ? j.pending_days : 0;
  const notes = [`state versions: copied through ${through}, ${pending} day(s) pending${catchingUp && age > p2AfterMs ? `, catching up (${sealed} day(s) in the newest run)` : ''}, marker of ${utcText(createdAtMs)}`];
  const parts = [];
  const members = [];
  let severity = 'P2';
  if (age > p2AfterMs && !catchingUp) {
    if (age > p1AfterMs) severity = 'P1';
    members.push('behind');
    parts.push(`the versions of the state are copied through ${through}, whose end was ${ageText(age)} ago (lines ${ageText(p2AfterMs)} / ${ageText(p1AfterMs)})${typeof j.failed === 'string' ? `; the newest run failed: ${oneLine(j.failed, 160)}` : ''}`);
  }
  const check = j.restore_check;
  if (isObject(check) && check.ok !== true) {
    severity = 'P1';
    members.push('restore-check');
    parts.push(`the state of ${oneLine(String(check.day), 20)} could not be put together from the Releases: ${oneLine(typeof check.error === 'string' ? check.error : 'no reason given', 200)}`);
  }
  if (isNum(j.missing_blobs) && j.missing_blobs > 0) {
    members.push('missing');
    parts.push(`${j.missing_blobs} version(s) of the last days were no longer in the store when their day was copied (the manifests name them)`);
  }
  if (!parts.length) return { findings: [], unjudged: [], notes };
  return {
    findings: [makeFinding('feed:state-versions', {
      severity,
      sinceMs: members[0] === 'behind' ? endMs + p2AfterMs : createdAtMs,
      members,
      text: `${parts.join('; ')} (state-backup.yml, the step "Copy the versions between the midnights"; APIs.md Repository size)`,
    })],
    unjudged: [],
    notes,
  };
}

/** The used share of each ceiling the state Worker's GET /v1/budget names (state/src/budget.js snapshot): `ceilings`
 *  {class_a, class_b, bytes_written, stored_bytes} against today's `used` counters, `stored_bytes` against the
 *  top-level stored estimate. */
export function budgetShares(json) {
  if (!isObject(json) || !isObject(json.used) || !isObject(json.ceilings)) return null;
  const out = [];
  for (const [k, cap] of Object.entries(json.ceilings)) {
    const used = k === 'stored_bytes' ? json.stored_bytes : json.used[k];
    if (isNum(cap) && cap > 0 && isNum(used) && used >= 0) out.push({ key: k, used, cap, share: used / cap });
  }
  return out.length ? out.sort((a, b) => b.share - a.share) : null;
}

/**
 * The wait for the write pace the newest aggregate run reported: the hydrate marker's `pace` (`hydrate --pace`, so no
 * derive.yml run's) of the newest state-shadow marker younger than feed:state-shadow's holdMs that has one. Null when
 * that run did not wait, or no such marker has the field (one from before it).
 */
export function paceWait(read, nowMs) {
  if (!read || !read.ok) return null;
  const { holdMs } = RULES['feed:state-shadow'].limits;
  const paced = read.markers.filter((m) => isNum(m.createdAtMs) && nowMs - m.createdAtMs < holdMs && isObject(m.steps?.hydrate?.pace));
  if (!paced.length) return null;
  const newest = paced.reduce((a, b) => (b.createdAtMs > a.createdAtMs ? b : a));
  const pace = newest.steps.hydrate.pace;
  return pace.hold === true ? { createdAtMs: newest.createdAtMs, runId: newest.runId, written: pace.written, line: pace.line, since: pace.since } : null;
}

/** feed:state-budget: any ceiling over `share` (0.6, the background lane's line) or this Worker's requests over
 *  requestsPerDay, or today's bytes_written over writtenBytes (the feed's write pace) or a newest aggregate run that
 *  waited for that pace (`shadow`: the state-shadow markers, paceWait): P2; the stored bytes over
 *  storedP1Share (they do not start again at 00:00 UTC), any refusal on the critical lane today, or any reflog
 *  collision (a ref swapped onto a reflog slot already taken: the client failed that run, kind integrity): P1.
 *  Unreadable: unjudged, and so is a budget with nothing to report while the markers are. */
export function evaluateStateBudget(read, shadow = null, nowMs = Date.now()) {
  const { share, storedP1Share, requestsPerDay, writtenBytes, dayBytes } = RULES['feed:state-budget'].limits;
  if (!read || !read.ok) return { findings: [], unjudged: ['feed:state-budget'], notes: [`state budget: ${read ? oneLine(read.message, 200) : 'not read'}`] };
  const shares = budgetShares(read.json);
  if (!shares) return { findings: [], unjudged: ['feed:state-budget'], notes: ['state budget: the answer has no used counters and ceilings'] };
  const fmt = (x) => `${x.key} ${Math.round(x.share * 100)} % (${x.used} of ${x.cap})`;
  const notes = [`state budget${isObject(read.json) && typeof read.json.day === 'string' ? ` ${read.json.day}` : ''}: ${shares.map(fmt).join(', ')}`];
  const over = shares.filter((x) => x.share > share);
  const full = shares.some((x) => x.key === 'stored_bytes' && x.share > storedP1Share);
  const used = read.json.used;
  const requests = isNum(used.requests) ? used.requests : 0;
  const critical = isNum(used.refused_critical) ? used.refused_critical : 0;
  const collisions = isNum(used.reflog_collisions) ? used.reflog_collisions : 0;
  const busy = requests > requestsPerDay;
  const paced = isNum(used.bytes_written) && used.bytes_written > writtenBytes;
  const wait = paceWait(shadow, nowMs);
  if (!over.length && !busy && !paced && !wait && critical === 0 && collisions === 0) {
    // Whether a run waits is in the markers alone: unread, they resolve nothing.
    if (shadow && !shadow.ok) return { findings: [], unjudged: ['feed:state-budget'], notes };
    return { findings: [], unjudged: [], notes };
  }
  const parts = [];
  const mib = (n) => `${Math.round(n / 2 ** 20)} MiB`;
  if (wait) {
    const counts = isNum(wait.written) && isNum(wait.line) ? `: ${mib(wait.written)} written, line ${mib(wait.line)}` : '';
    const since = typeof wait.since === 'string' ? `, and no run has ingested since ${oneLine(wait.since, 30)}` : '';
    parts.push(`the newest aggregate run (run ${wait.runId ?? '?'}, ${utcText(wait.createdAtMs)}) waited for the state store's write pace${counts}: it ingested nothing${since}`);
  } else if (paced) parts.push(`the feed's runs wait, or will soon wait, for the state store's write pace: ${mib(used.bytes_written)} written today (line ${mib(writtenBytes)}; the day's allowance is ${mib(dayBytes)})`);
  if (over.length) parts.push(`the state store is at ${over.map(fmt).join(', ')} of its daily free-tier ceilings (line ${Math.round(share * 100)} %, where background jobs are refused)`);
  if (full) parts.push(`the stored bytes are over ${Math.round(storedP1Share * 100)} % and only GC lowers them (feed:state-gc): at 95 % the feed's own uploads are refused and the feed stops`);
  if (busy) parts.push(`the state Worker served ${requests} requests today (line ${requestsPerDay}; the account's 100,000 Workers requests a day are shared with the platform)`);
  if (critical > 0) parts.push(`${critical} request(s) of the feed itself (aggregate, derive, restore: the critical lane, refused only above 95 %) were refused today`);
  if (collisions > 0) parts.push(`${collisions} ref swap(s) today found their seq's reflog slot already taken (an integrity alarm: a non-atomic compare-and-swap or an entry left by a lost ref; the Worker log names the lane and seq)`);
  const spend = over.length || busy || critical > 0;
  return {
    findings: [makeFinding('feed:state-budget', {
      severity: critical > 0 || collisions > 0 || full ? 'P1' : 'P2',
      members: [...(paced || wait ? ['pace'] : []), ...over.map((x) => x.key), ...(busy ? ['requests'] : []), ...(critical > 0 ? ['critical'] : []), ...(collisions > 0 ? ['reflog'] : [])],
      text: `${parts.join('; ')}${spend ? ': at a ceiling the store refuses until 00:00 UTC; see what spends them' : ''} (state/README.md)`,
    })],
    unjudged: [],
    notes,
  };
}

/** Whether a failed GET /v1/budget was the platform's refusal: a Cloudflare 1027 page, or a 429 that is not the
 *  Worker's own {"error":"budget"} (a zone rate limit). Returns '1027', '429' or null. */
export function quotaOf(read) {
  if (!read || read.ok || !isNum(read.status)) return null;
  const body = typeof read.body === 'string' ? read.body : '';
  if (/\berror(?: code)?:?\s*1027\b/i.test(body)) return '1027';
  if (read.status === 429 && !/"error"\s*:\s*"budget"/.test(body)) return '429';
  return null;
}

/** The state-shadow marker steps younger than holdMs whose error_kind is `kind`, as {atMs, text}. */
function refusedSteps(stateShadow, kind, refusedBy, holdMs, nowMs) {
  const seen = [];
  if (!stateShadow || !stateShadow.ok) return seen;
  for (const m of stateShadow.markers) {
    if (!isNum(m.createdAtMs) || nowMs - m.createdAtMs >= holdMs || !isObject(m.steps)) continue;
    for (const [step, j] of Object.entries(m.steps)) {
      if (isObject(j) && j.error_kind === kind) seen.push({ atMs: m.createdAtMs, text: `${step} of run ${m.runId ?? '?'} (${utcText(m.createdAtMs)}) was refused by ${refusedBy}: ${oneLine(typeof j.summary === 'string' ? j.summary : 'no summary', 160)}` });
    }
  }
  return seen;
}

/**
 * feed:state-quota (P1): health's own budget read refused by the platform (quotaOf), or a state-shadow marker step
 * younger than holdMs whose error_kind is `quota`. Unjudged when neither input could be read.
 */
export function evaluateStateQuota({ stateBudget, stateShadow }, nowMs) {
  const { holdMs } = RULES['feed:state-quota'].limits;
  const seen = [];
  const q = quotaOf(stateBudget);
  if (q) seen.push({ atMs: nowMs, text: q === '1027' ? "health's GET /v1/budget answered Cloudflare error 1027 (the account's daily Workers requests are used up until 00:00 UTC)" : `health's GET /v1/budget answered a platform 429 (a zone rate limit, not the Worker's budget)` });
  const markersRead = !!(stateShadow && stateShadow.ok);
  seen.push(...refusedSteps(stateShadow, 'quota', 'the platform', holdMs, nowMs));
  const budgetRead = !!stateBudget && (stateBudget.ok || isNum(stateBudget.status));
  if (!seen.length) return budgetRead || markersRead ? { findings: [], unjudged: [], notes: [] } : { findings: [], unjudged: ['feed:state-quota'], notes: [] };
  return {
    findings: [makeFinding('feed:state-quota', {
      sinceMs: Math.min(...seen.map((x) => x.atMs)),
      text: `${seen[0].text}${seen.length > 1 ? ` (+${seen.length - 1} more)` : ''}: the Cloudflare account's shared Workers quota, not the store, stopped the state calls; from phase 3b the feed waits until 00:00 UTC (APIs.md outage table; what spends the 100,000 requests: platform:cf-usage)`,
    })],
    unjudged: [],
    notes: [],
  };
}

/**
 * feed:state-edge-block (P1): health's own budget read answered with Cloudflare's block page (readStateBudget's
 * edgeBlock), or a state-shadow marker step younger than holdMs whose error_kind is `edge-block`. Unjudged when neither
 * input could be read.
 */
export function evaluateStateEdgeBlock({ stateBudget, stateShadow }, nowMs) {
  const { holdMs } = RULES['feed:state-edge-block'].limits;
  const seen = [];
  if (stateBudget && !stateBudget.ok && stateBudget.edgeBlock) seen.push({ atMs: nowMs, text: "health's GET /v1/budget answered Cloudflare's block page" });
  seen.push(...refusedSteps(stateShadow, 'edge-block', 'the zone', holdMs, nowMs));
  const read = (!!stateBudget && (stateBudget.ok || isNum(stateBudget.status))) || !!(stateShadow && stateShadow.ok);
  if (!seen.length) return { findings: [], unjudged: read ? [] : ['feed:state-edge-block'], notes: [] };
  return {
    findings: [makeFinding('feed:state-edge-block', {
      sinceMs: Math.min(...seen.map((x) => x.atMs)),
      text: `a theshelter.app security rule (feed-state-callers or worker-hosts-allowlist) refused state calls before the Worker; fix it or switch it off (state/README.md "Edge rules"): ${seen[0].text}${seen.length > 1 ? ` (+${seen.length - 1} more)` : ''}`,
    })],
    unjudged: [],
    notes: [],
  };
}

/** The repository-size samples ({samples: [{atMs, kb}]}) with this run's reading appended when the newest is older
 *  than sampleEveryMs; at most keepSamples kept. `changed` says whether there is a new document to keep. */
export function nextSamples(prev, nowMs, kb) {
  const { sampleEveryMs, keepSamples } = RULES['feed:repo-growth'].limits;
  const samples = (isObject(prev) && Array.isArray(prev.samples) ? prev.samples : []).filter((x) => isObject(x) && isNum(x.atMs) && isNum(x.kb)).sort((a, b) => a.atMs - b.atMs);
  if (!isNum(kb) || kb < 0) return { samples, changed: false };
  const last = samples.at(-1);
  if (last && nowMs - last.atMs < sampleEveryMs) return { samples, changed: false };
  return { samples: [...samples, { atMs: nowMs, kb }].slice(-keepSamples), changed: true };
}

/** feed:repo-growth (P3): MB a day since the newest sample at least minSpanMs old, over maxMbPerDay. */
export function evaluateRepoGrowth(samples, nowMs, kb) {
  const { minSpanMs, maxMbPerDay } = RULES['feed:repo-growth'].limits;
  if (!isNum(kb)) return { findings: [], unjudged: ['feed:repo-growth'], notes: [] };
  const base = [...samples].reverse().find((x) => nowMs - x.atMs >= minSpanMs);
  if (!base) return { findings: [], unjudged: ['feed:repo-growth'], notes: [`repository growth: ${samples.length} daily sample(s), none ${ageText(minSpanMs)} old yet`] };
  const days = (nowMs - base.atMs) / DAY;
  const perDay = (kb - base.kb) / 1000 / days;
  const notes = [`repository growth: ${perDay.toFixed(1)} MB a day over ${days.toFixed(1)} days (line ${maxMbPerDay} MB a day)`];
  if (perDay <= maxMbPerDay) return { findings: [], unjudged: [], notes };
  return {
    findings: [makeFinding('feed:repo-growth', {
      text: `the repository grew ${perDay.toFixed(1)} MB a day over the last ${days.toFixed(1)} days (${base.kb} → ${kb} KB), over the ${maxMbPerDay} MB a day budget: what grows (feed:size's data tree notes) and the storage phases (APIs.md Repository size)`,
    })],
    unjudged: [],
    notes,
  };
}

// ---------------------------------------------------------------------------------------------------------
// The Pages token's expiry: platform:cf-token-expiry:api

/**
 * platform:cf-token-expiry:api from the newest cf-token-expiry marker younger than maxAgeMs. An older one or none at all
 * leaves it unjudged, never passed, and is watcher:cf-token-marker (from the age line when the marker's age is known).
 * A failed read leaves both unjudged, and evaluateFeed names it in watcher:feed-github.
 */
export function evaluateCfToken(read, nowMs) {
  const { maxAgeMs } = RULES['platform:cf-token-expiry'].limits;
  const key = tokenKey('api');
  const { secret } = TOKENS.api;
  if (!read || !read.ok) return { findings: [], unjudged: [key, 'watcher:cf-token-marker'], notes: [`token expiry: marker unreadable (${oneLine(read ? read.message : 'not read', 200)})`] };
  const m = read.marker;
  if (!m || !m.token || nowMs - m.createdAtMs >= maxAgeMs) {
    const what = m ? `the newest expiry marker of ${secret} is ${ageText(nowMs - m.createdAtMs)} old (run ${m.runId ?? '?'})` : `no expiry marker of ${secret} on record`;
    return {
      findings: [makeFinding('watcher:cf-token-marker', {
        sinceMs: m ? m.createdAtMs + maxAgeMs : null,
        text: `${what}, over ${ageText(maxAgeMs)}: ${key} is not judged; see the "Check the Pages token's expiry" step of the aggregate runs`,
      })],
      unjudged: [key],
      notes: [],
    };
  }
  const finding = judgeToken('api', m.token);
  return { findings: finding ? [finding] : [], unjudged: [], notes: [`token expiry: ${secret} ${describeToken(m.token)} (marker of ${utcText(m.createdAtMs)}, run ${m.runId ?? '?'})`] };
}

// ---------------------------------------------------------------------------------------------------------
// The whole document

/** The source ids of providers/registry.json ({providers: [{id}]}, or a bare array of {id}). */
export function registryIds(text) {
  const json = JSON.parse(text);
  const list = Array.isArray(json) ? json : isObject(json) && Array.isArray(json.providers) ? json.providers : null;
  if (list === null) throw new Error('no providers list');
  return list.filter((p) => isObject(p) && typeof p.id === 'string').map((p) => p.id);
}

// ---------------------------------------------------------------------------------------------------------
// The writer queue: feed:writer-queue

/**
 * feed:writer-queue (P2, SHLTR-149): more than `maxQueued` (3) writer runs wait for the earthquakes-feed-writer group or
 * are about to enter it, or the older of the readable manifests is older than `staleWithQueueMs` (15 min) while any
 * writer run waits: every aggregate run waits behind them. `writerQueue` is readQueue()'s answer; unread: unjudged. A
 * truncated answer is judged on the runs it has: they can open the row, but their silence does not clear it (unjudged).
 */
export function evaluateWriterQueue({ nowMs, writerQueue, v1, v2 }) {
  const { maxQueued, staleWithQueueMs } = RULES['feed:writer-queue'].limits;
  if (!writerQueue || !writerQueue.ok) {
    return { findings: [], unjudged: ['feed:writer-queue'], notes: [`writer queue: ${writerQueue ? oneLine(writerQueue.message, 200) : 'not read'}`] };
  }
  const queue = Array.isArray(writerQueue.queue) ? writerQueue.queue : [];
  const truncated = writerQueue.truncated === true;
  const left = describeForeign(writerQueue.foreign);
  const notes = [...(left ? [`writer queue: ${left}`] : []), ...(truncated ? ['writer queue: more open runs than were read; judged on the runs read'] : [])];
  const queued = queue.filter((q) => isQueued(q.state));
  const holding = queue.filter((q) => q.state === 'holding');
  const readable = [v1, v2].filter((m) => m && m.ok);
  const generatedMs = readable.length ? Math.min(...readable.map((m) => m.generatedMs)) : null;
  const ageMs = generatedMs === null ? null : nowMs - generatedMs;
  const over = queued.length > maxQueued;
  const staleBehind = queued.length > 0 && ageMs !== null && ageMs > staleWithQueueMs;
  if (!over && !staleBehind) return { findings: [], unjudged: truncated ? ['feed:writer-queue'] : [], notes };
  const created = queued.map((q) => Date.parse(q.created ?? '')).filter(Number.isFinite);
  const shown = queued.slice(0, 6);
  const list = `${describeQueue(shown)}${queued.length > shown.length ? `, ${queued.length - shown.length} more` : ''}`;
  const why = over
    ? `over ${maxQueued} queued: a burst of dispatches got past the gates (force=true, or a gate that misread the queue)`
    : `the manifest is past ${ageText(staleWithQueueMs)} while writers wait`;
  return {
    findings: [
      makeFinding('feed:writer-queue', {
        sinceMs: staleBehind ? generatedMs + staleWithQueueMs : created.length ? Math.min(...created) : null,
        members: queued.map((q) => q.workflow.replace(/\.yml$/, '')),
        text:
          `${truncated ? 'at least ' : ''}${queued.length} writer run(s) wait for the ${WRITER_GROUP} group (${list}; holding: ${describeQueue(holding)})` +
          `${ageMs !== null ? `, live manifest generated ${ageText(ageMs)} ago` : ''}: every aggregate run (the live feed) waits behind them; ${why}; ` +
          'cancel the surplus (gh run cancel <id>) and pace dispatches (README.md "Writer group")',
      }),
    ],
    unjudged: [],
    notes,
  };
}

/**
 * Every feed finding of one run, from what collect() read. Pure.
 * @returns {{ findings: import('./lib/findings.d.mts').Finding[], unjudged: string[], notes: string[], summary: string }}
 */
export function evaluateFeed(inputs) {
  const { nowMs } = inputs;
  const findings = [];
  const unjudged = [];
  const notes = [...(inputs.notes ?? [])];
  const parts = [];
  const add = (r) => {
    findings.push(...r.findings);
    unjudged.push(...(r.unjudged ?? []));
    notes.push(...r.notes);
  };

  // Manifests.
  const fresh = evaluateFreshness({ nowMs, v1: inputs.v1, v2: inputs.v2, queuedMs: inputs.queuedMs ?? 0, reRead: inputs.reRead === true });
  if (fresh) findings.push(fresh);
  for (const [name, m] of [['v1', inputs.v1], ['v2', inputs.v2]]) {
    parts.push(m && m.ok ? `${name}=${ageText(nowMs - m.generatedMs)} (contract ${ageText(m.staleAfterMs)})` : `${name}=unreachable`);
  }
  parts.push(`queued=${ageText(inputs.queuedMs ?? 0)}${inputs.reRead ? ' re-read' : ''}`);

  // status.json.
  const status = inputs.status;
  const json = status && status.ok ? status.json : null;
  if (!isObject(json) || !isObject(json.providers)) {
    const why = status && !status.ok ? status.message : 'no providers in the answer';
    findings.push(makeFinding('feed:status', { text: `v1/status.json unreadable (${oneLine(why, 200)}): the per-source health of the feed is unknown this run` }));
    unjudged.push('feed:source:*', 'feed:breaker:*', 'feed:cert:*', 'feed:systemic');
    parts.push('status=unreadable');
  } else {
    let refMs = statusRefMs(json);
    if (refMs === null) {
      refMs = nowMs;
      notes.push('status.json carries no generated time: its sources are judged as of now');
    }
    add({ ...evaluateSources(json, refMs, { nowMs }), unjudged: [] });
    const ids = Object.keys(json.providers);
    const failing = ids.filter((id) => isObject(json.providers[id]) && json.providers[id].ok === false).sort();
    const leaves = plainMap(json.tls_leaves);
    parts.push(
      `status=${utcText(refMs)} sources=${ids.length} failing=[${failing.join(',')}] silent=[${Object.keys(plainMap(json.silent)).sort().join(',')}] ` +
        `frozen=[${Object.keys(plainMap(json.frozen)).sort().join(',')}] tls_leaf_days=[${Object.keys(leaves).sort().map((id) => `${id}:${plainMap(leaves[id]).days_left}`).join(',')}]`,
    );
  }

  // Repository and data branch.
  const repo = inputs.repoSize;
  if (repo && !repo.ok) notes.push(`repository size: ${oneLine(repo.message, 200)}`);
  add(evaluateRepoSize(repo && repo.ok ? repo.kb : null));
  const tree = inputs.tree;
  if (tree && !tree.ok) notes.push(`data tree: ${oneLine(tree.message, 200)}`);
  add(evaluateSizes(tree && tree.ok ? tree.json : null));

  // Statistics.
  const st = inputs.stats;
  add(evaluateStats({ nowMs, v1Ok: !!(inputs.v1 && inputs.v1.ok), pointer: st ? st.pointer : null, config: st ? st.config : null, index: st ? st.index : null }));
  if (st) parts.push(`stats=${st.config ? st.config.mode : 'off'}${st.pointer ? ' pointer' : ''}`);

  // Walk markers.
  add(evaluateWalks(inputs.walks ?? [], nowMs, inputs.ids ?? []));
  parts.push(`walks=${(inputs.walks ?? []).map((r) => `${r.workflow}:${!r.ok ? 'unreadable' : r.marker ? 'marker' : 'clear'}`).join(',')}`);

  // The writer queue.
  const wq = inputs.writerQueue;
  add(evaluateWriterQueue({ nowMs, writerQueue: wq, v1: inputs.v1, v2: inputs.v2 }));
  parts.push(`writer-queue=${wq && wq.ok ? `${wq.queue.filter((q) => isQueued(q.state)).length} queued` : 'unread'}`);

  // The state store (storage phase 3); an input that is absent is not judged (as the statistics). The store off
  // (FEED_STATE_BACKEND unset or off: a local run; health.yml always sets `worker` since phase 3b): nothing read, no finding.
  if (inputs.stateOff) notes.push('state store off (FEED_STATE_BACKEND off): feed:state-shadow, feed:state-gc, feed:state-backup, feed:state-versions and feed:state-budget not judged');
  if (inputs.stateShadow) {
    const shadow = evaluateStateShadow(inputs.stateShadow, nowMs);
    add(shadow);
    // Phase 3b: a feed that stopped because its runs fail at the state store says so in its freshness row (first, so the
    // 500-character cut never drops it), which is the row the owner is told about first. Only when the newest feed
    // run's marker failed: an older failure within the 2 h hold, with the runs after it through the store, says nothing
    // about why the feed is stale now (a Pages outage, say), and the freshness row's own list of causes stands.
    const at = findings.findIndex((f) => f.rule === 'feed:freshness');
    if (at >= 0 && shadow.newestFailed) {
      const f = findings[at];
      findings[at] = makeFinding('feed:freshness', { sinceMs: f.sinceMs, text: `the newest feed runs stopped at the state store (feed:state-shadow): ${f.text}` });
    }
  }
  if (inputs.stateGc) add(evaluateStateGc(inputs.stateGc, nowMs));
  if (inputs.stateBackup) add(evaluateStateBackup(inputs.stateBackup, nowMs));
  if (inputs.stateVersions) add(evaluateStateVersions(inputs.stateVersions, nowMs));
  // A failed or unsettled read of the samples never starts a new series: the next run reads the old one again.
  const samplesRead = !!(inputs.repoSamples && inputs.repoSamples.ok);
  const samples = samplesRead ? nextSamples(inputs.repoSamples.json, nowMs, repo && repo.ok ? repo.kb : null) : { samples: [], changed: false };
  if (inputs.repoSamples) add(samplesRead ? evaluateRepoGrowth(samples.samples, nowMs, repo && repo.ok ? repo.kb : null) : { findings: [], unjudged: ['feed:repo-growth'], notes: [] });
  if (inputs.stateBudget || inputs.stateShadow) {
    const state = { stateBudget: inputs.stateBudget ?? null, stateShadow: inputs.stateShadow ?? null };
    add(evaluateStateQuota(state, nowMs));
    add(evaluateStateEdgeBlock(state, nowMs));
  }
  if (inputs.stateBudget) {
    add(evaluateStateBudget(inputs.stateBudget, inputs.stateShadow ?? null, nowMs));
    // A blocked read is feed:state-edge-block's to report: the Worker was never asked.
    if (!inputs.stateBudget.ok && !inputs.stateBudget.skipped && !inputs.stateBudget.edgeBlock) {
      findings.push(makeFinding('watcher', {
        id: 'feed-state',
        text: `feed:state-budget not judged this run: the state Worker's budget could not be read (${oneLine(inputs.stateBudget.message, 200)}); is the state Worker deployed, and does the health workflow hold id-token: write?`,
      }));
    }
  }
  // Before the writer queue's part, which stays last.
  if (inputs.stateShadow) parts.splice(parts.length - 1, 0, `state=${inputs.stateShadow.ok ? `${inputs.stateShadow.markers.length} report(s)` : 'unread'}`);

  if (inputs.cfToken) add(evaluateCfToken(inputs.cfToken, nowMs));

  // The GitHub reads (not in a local run): one that failed froze its keys above; watcher:feed-github says so on the
  // platform board, or a read that keeps failing (a lost `actions: read`, an API outage) would freeze them unseen.
  if (!inputs.githubSkipped) {
    const failed = [];
    if (inputs.queueError) failed.push(['run', "this run's created_at", inputs.queueError]);
    if (!repo || !repo.ok) failed.push(['repository', 'the repository size', repo ? repo.message : 'not read']);
    if (!tree || !tree.ok) failed.push(['data-tree', 'the data tree', tree ? tree.message : 'not read']);
    else if (!isObject(tree.json) || !Array.isArray(tree.json.tree)) failed.push(['data-tree', 'the data tree', 'no tree in the answer']);
    for (const r of inputs.walks ?? []) if (!r.ok) failed.push([`walks:${r.workflow}`, `the ${r.workflow} walk's marker`, r.message]);
    if (!wq || !wq.ok) failed.push(['writer-queue', 'the writer queue', wq ? wq.message : 'not read']);
    else if (unjudged.includes('feed:writer-queue')) failed.push(['writer-queue', 'the writer queue', 'more open runs than were read']);
    for (const [member, what, r] of [['state-shadow', 'the state-shadow markers', inputs.stateShadow], ['state-gc', 'the state-gc marker', inputs.stateGc], ['state-backup', 'the state-backup marker', inputs.stateBackup], ['state-versions', 'the state-versions marker', inputs.stateVersions], ['repo-size-samples', 'the repository-size samples', inputs.repoSamples], [MARKER_NAME, "the Pages token's expiry marker", inputs.cfToken]]) {
      if (r && !r.ok) failed.push([member, what, r.message]);
    }
    const ghKeys = new Set(['feed:repo-size', 'feed:size', 'feed:writer-queue', 'feed:state-gc', 'feed:state-backup', 'feed:state-versions', 'feed:repo-growth', tokenKey('api')]);
    // Unread state-shadow markers freeze feed:state-shadow, and feed:state-budget when the budget itself was read.
    const shadowUnread = inputs.stateShadow && !inputs.stateShadow.ok;
    const frozen = [...new Set(unjudged)].filter((k) => ghKeys.has(k) || k.startsWith('walks:') || (shadowUnread && (k === 'feed:state-shadow' || (k === 'feed:state-budget' && inputs.stateBudget?.ok))));
    if (failed.length > 0) findings.push(githubWatcher(failed, frozen));
  }

  return { findings, unjudged: [...new Set(unjudged)], notes, summary: parts.join(' '), samples: samples.changed ? { samples: samples.samples } : null };
}

/**
 * watcher:feed-github (P3 after 2 runs, never red): the GitHub reads that failed ([member, what, why]; the reasons
 * grouped), and which keys they leave unjudged.
 */
function githubWatcher(failed, frozen) {
  const byWhy = new Map();
  for (const [, what, why] of failed) {
    const reason = oneLine(why, 160);
    byWhy.set(reason, [...(byWhy.get(reason) ?? []), what]);
  }
  const reads = [...byWhy].map(([why, whats]) => `${whats.join(', ')}: ${why}`).join('; ');
  const effect = frozen.length > 0 ? `${frozen.join(', ')} not judged this run` : 'the queue time is unknown this run (counted as 0)';
  return makeFinding('watcher', {
    id: 'feed-github',
    members: failed.map(([member]) => member),
    // The effect first: a long list of reasons is what the 500-character cut takes.
    text: `${effect}: the feed evaluator's GitHub reads failed (check the feed job's GH_TOKEN, actions: read, and GitHub's status): ${reads}`,
  });
}

// ---------------------------------------------------------------------------------------------------------
// I/O

const ghHeaders = (token) => ({
  authorization: `Bearer ${token}`,
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2022-11-28',
  'user-agent': 'earthquakes-feed-health',
});

/** "HTTP 500 after 3 attempt(s)" for a failed fetchJson result. */
const failText = (r) => `${r.message} after ${r.attempts} attempt(s)`;

/** GET with a per-attempt timeout, retried on network errors, 5xx, 408 and 429: the raw bytes. Never throws. */
async function fetchBytes(url, { headers, fetchImpl, sleep, attempts = 3, timeoutMs = 30_000 }) {
  let last = 'not attempted';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) await sleep(attempt === 2 ? 2_000 : 5_000);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, { headers, signal: ctrl.signal });
      if (!res.ok) {
        last = `HTTP ${res.status}`;
        if (res.status >= 500 || res.status === 408 || res.status === 429) continue;
        return { ok: false, message: last };
      }
      const declared = Number(res.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > ZIP_MAX_DOWNLOAD_BYTES) return { ok: false, message: `${declared} bytes, over ${ZIP_MAX_DOWNLOAD_BYTES}` };
      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length > ZIP_MAX_DOWNLOAD_BYTES) return { ok: false, message: `${bytes.length} bytes, over ${ZIP_MAX_DOWNLOAD_BYTES}` };
      return { ok: true, bytes };
    } catch (e) {
      last = ctrl.signal.aborted ? `timed out after ${timeoutMs} ms` : `network error: ${errMsg(e)}`;
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, message: `${last} after ${attempts} attempt(s)` };
}

/** One walk's newest marker, of a trusted run of its own workflow file (scripts/lib/trusted-runs.mjs), then (when it is
 *  younger than the hold) the artifact's zip. A search that did not settle whether there is one is a failed read. */
async function readWalk(workflow, { get, token, repo, fetchImpl, sleep, nowMs }) {
  const { artifactPrefix, markerHoldMs } = RULES.walks.limits;
  const name = `${artifactPrefix}${workflow}`;
  const search = await findTrustedArtifacts({ get, repo, name, workflows: [`${workflow}.yml`], sinceMs: nowMs - markerHoldMs });
  const [art] = search.artifacts;
  if (!search.ok || (!art && !search.complete)) return { workflow, ok: false, message: search.message };
  if (!art) return { workflow, ok: true, marker: null };
  if (nowMs - art.createdAtMs >= markerHoldMs) return { workflow, ok: true, marker: { createdAtMs: art.createdAtMs, runId: art.runId, artifactId: art.id, text: '' } };
  const zip = await fetchBytes(`${GITHUB_API}/repos/${repo}/actions/artifacts/${art.id}/zip`, { headers: ghHeaders(token), fetchImpl, sleep });
  if (!zip.ok) return { workflow, ok: false, message: `artifact ${art.id} of ${name}: ${zip.message}` };
  try {
    const text = readZipEntries(zip.bytes).filter((e) => !e.name.endsWith('/')).map((e) => e.data.toString('utf8')).join('\n');
    return { workflow, ok: true, marker: { createdAtMs: art.createdAtMs, runId: art.runId, artifactId: art.id, text: capMarkerLines(text) } };
  } catch (e) {
    return { workflow, ok: false, message: `artifact ${art.id} of ${name}: not a readable zip (${errMsg(e)})` };
  }
}

/**
 * Everything GitHub tells, started at once: queue time, repository size, data tree, walk markers (promises, so the
 * re-read decision waits for the queue time only). Never rejects. `notes` fills in as they settle. Without GH_TOKEN or
 * GITHUB_REPOSITORY nothing is read: on purpose in a local run (`skipped`), a failed read of every part in Actions.
 */
function collectGitHub({ env, fetchImpl, sleep, now }) {
  const token = env.GH_TOKEN;
  const repo = env.GITHUB_REPOSITORY;
  const workflows = RULES.walks.limits.workflows;
  if (!token || !repo) {
    const local = env.GITHUB_ACTIONS !== 'true';
    const message = local ? 'no GH_TOKEN or GITHUB_REPOSITORY (a local run)' : 'GH_TOKEN or GITHUB_REPOSITORY is not set in the job';
    return {
      queue: Promise.resolve({ ms: 0, error: local ? null : message }),
      repoSize: Promise.resolve({ ok: false, message }),
      tree: Promise.resolve({ ok: false, message }),
      walks: Promise.resolve(workflows.map((workflow) => ({ workflow, ok: false, message }))),
      writerQueue: Promise.resolve({ ok: false, message }),
      stateShadow: Promise.resolve({ ok: false, message }),
      stateGc: Promise.resolve({ ok: false, message }),
      stateBackup: Promise.resolve({ ok: false, message }),
      stateVersions: Promise.resolve({ ok: false, message }),
      repoSamples: Promise.resolve({ ok: false, message }),
      cfToken: Promise.resolve({ ok: false, message }),
      notes: [`GitHub parts not judged: ${message}`],
      skipped: local ? message : null,
    };
  }
  const gh = (path, opts = {}) => fetchJson(`${GITHUB_API}${path}`, { init: { headers: ghHeaders(token) }, fetchImpl, sleep, attempts: 3, backoffMs: [2_000, 5_000], ...opts });
  const get = async (path) => {
    const r = await gh(path);
    if (!r.ok) throw new Error(failText(r));
    return r.json;
  };
  const notes = [];
  const queue = (async () => {
    if (!env.GITHUB_RUN_ID) {
      notes.push('queue time unknown (no GITHUB_RUN_ID): counted as 0');
      return { ms: 0, error: null };
    }
    const r = await gh(`/repos/${repo}/actions/runs/${encodeURIComponent(env.GITHUB_RUN_ID)}`);
    const created = r.ok && isObject(r.json) && typeof r.json.created_at === 'string' ? Date.parse(r.json.created_at) : NaN;
    if (!Number.isFinite(created)) {
      const error = r.ok ? 'no created_at in the answer' : failText(r);
      notes.push(`queue time unknown (${error}): counted as 0`);
      return { ms: 0, error };
    }
    return { ms: Math.max(0, now() - created), error: null };
  })();
  const repoSize = gh(`/repos/${repo}`).then((r) => {
    if (!r.ok) return { ok: false, message: failText(r) };
    return isObject(r.json) && isNum(r.json.size) ? { ok: true, kb: r.json.size } : { ok: false, message: 'no size in the answer' };
  });
  const tree = gh(`/repos/${repo}/git/trees/data?recursive=1`, { timeoutMs: 60_000 }).then((r) => (r.ok ? { ok: true, json: r.json } : { ok: false, message: failText(r) }));
  const walks = Promise.all(workflows.map((workflow) => readWalk(workflow, { get, token, repo, fetchImpl, sleep, nowMs: now() })));
  const zipOf = (id) => fetchBytes(`${GITHUB_API}/repos/${repo}/actions/artifacts/${id}/zip`, { headers: ghHeaders(token), fetchImpl, sleep });
  // The newest `n` artifacts of a rule, of trusted runs of its workflows only (scripts/lib/trusted-runs.mjs). A search
  // that did not settle which they are is a failed read, never "none on record".
  const trusted = async ({ artifact, workflows }, { n = 1, ...search }) => {
    const r = await findTrustedArtifacts({ get, repo, name: artifact, workflows, n, ...search });
    if (!r.complete) throw new Error(r.message);
    return r.artifacts;
  };
  /** The JSON files of an artifact's zip, by base name without .json. */
  const jsonFiles = async (a) => {
    const zip = await zipOf(a.id);
    if (!zip.ok) throw new Error(`artifact ${a.id}: ${zip.message}`);
    const out = {};
    for (const e of readZipEntries(zip.bytes)) if (e.name.endsWith('.json')) out[e.name.replace(/^.*\//, '').replace(/\.json$/, '')] = JSON.parse(e.data.toString('utf8'));
    return out;
  };
  const settle = (p) => p.catch((e) => ({ ok: false, message: errMsg(e) }));
  const sh = RULES['feed:state-shadow'].limits;
  // The store off (FEED_STATE_BACKEND off): its markers are not read at all (collect drops them).
  const stateOn = stateBackendOn(env);
  const off = Promise.resolve(null);
  const stateShadow = !stateOn ? off : settle(
    (async () => {
      const arts = (await trusted(sh, { n: sh.runs, sinceMs: now() - sh.holdMs })).filter((a) => now() - a.createdAtMs < sh.holdMs);
      const markers = [];
      for (const a of arts) markers.push({ createdAtMs: a.createdAtMs, runId: a.runId, steps: await jsonFiles(a) });
      return { ok: true, markers };
    })(),
  );
  /** The newest marker of a rule, the JSON of its artifact's `<artifact>.json`. */
  const marker = (limits) => (!stateOn ? off : settle(
    (async () => {
      const [a] = await trusted(limits, { sinceMs: now() - limits.retentionMs });
      if (!a) return { ok: true, marker: null };
      const files = await jsonFiles(a);
      return { ok: true, marker: { createdAtMs: a.createdAtMs, runId: a.runId, json: files[limits.artifact] ?? null } };
    })(),
  ));
  const stateGc = marker(RULES['feed:state-gc'].limits);
  const stateBackup = marker(RULES['feed:state-backup'].limits);
  const stateVersions = marker(RULES['feed:state-versions'].limits);
  // About one health run in a hundred uploads the samples, so only the listing is searched for them.
  const repoSamples = settle(
    (async () => {
      const [a] = await trusted(RULES['feed:repo-growth'].limits, { listingOnly: true });
      if (!a) return { ok: true, json: null };
      return { ok: true, json: (await jsonFiles(a))['repo-size'] ?? null };
    })(),
  );
  // A few aggregate runs a day upload the Pages token's marker: only the listing is searched for it.
  const expiry = RULES['platform:cf-token-expiry'].limits;
  const cfToken = settle(
    (async () => {
      const [a] = await trusted(expiry, { listingOnly: true });
      if (!a) return { ok: true, marker: null };
      const marker = { createdAtMs: a.createdAtMs, runId: a.runId, token: null };
      if (now() - a.createdAtMs >= expiry.maxAgeMs) return { ok: true, marker };
      const token = readMarker((await jsonFiles(a))[MARKER_NAME]);
      if (!token) throw new Error(`artifact ${a.id}: not a token expiry marker`);
      return { ok: true, marker: { ...marker, token } };
    })(),
  );
  const writerQueue = readQueue({ repo, token, nowMs: now(), fetchImpl, sleep }).then(
    (q) => ({ ok: true, ...q }),
    (e) => ({ ok: false, message: errMsg(e) }),
  );
  return { queue, repoSize, tree, walks, writerQueue, stateShadow, stateGc, stateBackup, stateVersions, repoSamples, cfToken, notes, skipped: null };
}

/**
 * The state Worker's GET /v1/budget with the job's GitHub OIDC token (audience earthquakes-feed-state; the token is
 * sent to that host only). Without ACTIONS_ID_TOKEN_REQUEST_URL: skipped in a local run, a failure in Actions (the job
 * lacks id-token: write). Never throws.
 */
export async function readStateBudget({ env, fetchImpl, sleep }) {
  const { url, audience } = RULES['feed:state-budget'].limits;
  const reqUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const reqToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!reqUrl || !reqToken) {
    const local = env.GITHUB_ACTIONS !== 'true';
    return { ok: false, skipped: local, message: local ? 'no OIDC token (a local run)' : 'no OIDC token in the job (permissions: id-token: write)' };
  }
  const minted = await fetchJson(`${reqUrl}${reqUrl.includes('?') ? '&' : '?'}audience=${encodeURIComponent(audience)}`, {
    init: { headers: { authorization: `bearer ${reqToken}`, accept: 'application/json' } },
    fetchImpl,
    sleep,
    attempts: 3,
    backoffMs: [2_000, 5_000],
  });
  if (!minted.ok || !isObject(minted.json) || typeof minted.json.value !== 'string') return { ok: false, message: `the OIDC token request failed: ${minted.ok ? 'no token in the answer' : failText(minted)}` };
  const r = await fetchJson(url, {
    init: { headers: { authorization: `Bearer ${minted.json.value}`, accept: 'application/json', 'user-agent': 'earthquakes-feed-state-client/1', 'x-feed-state-protocol': '1' } },
    fetchImpl,
    sleep,
    attempts: 3,
    backoffMs: [2_000, 5_000],
  });
  if (r.ok) return { ok: true, json: r.json };
  const body = typeof r.body === 'string' ? r.body : '';
  return { ok: false, message: `GET /v1/budget: ${failText(r)}`, ...(isNum(r.status) ? { status: r.status, body: body.slice(0, 300) } : {}), ...(isEdgeBlock(r.status, body) ? { edgeBlock: true } : {}) };
}

/**
 * Read everything a feed judgement needs. Never throws on a network or API error (each input then reads as
 * unreadable); `nowMs` of the result is the time of the judgement, after the last manifest read.
 * `nowMs` (a fixed clock) is an alternative to `now` for tests.
 * @returns {Promise<import('./feed-health.d.mts').FeedInputs>}
 */
export async function collect({ env = process.env, fetchImpl = globalThis.fetch, nowMs, now, sleep = sleepMs, readFile = (p) => readFileSync(p, 'utf8') } = {}) {
  const clock = typeof now === 'function' ? now : isNum(nowMs) ? () => nowMs : () => Date.now();
  const notes = [];
  const feedInit = { headers: { 'cache-control': 'no-cache', accept: 'application/json' } };
  const read = (url) => fetchJson(url, { init: feedInit, fetchImpl, sleep, ...manifestFetchOptions() });
  const asManifest = (r, decode, name) => (r.ok ? decode(r.json) : { ok: false, message: `${name}/manifest.json: ${failText(r)}` });

  const gh = collectGitHub({ env, fetchImpl, sleep, now: clock });
  // The state store's switch, the same repository variable the state jobs read (health.yml passes it).
  const stateOff = !stateBackendOn(env);
  const [r1, r2, rs, queue] = await Promise.all([read(MANIFEST_V1_URL), read(MANIFEST_V2_URL), read(STATUS_V1_URL), gh.queue]);
  const queuedMs = queue.ms;
  let v1 = asManifest(r1, readManifestV1, 'v1');
  let v2 = asManifest(r2, decodeManifestV2, 'v2');
  const status = rs.ok ? { ok: true, json: rs.json } : { ok: false, message: failText(rs) };

  // One re-read, 60 s later: a stale manifest is confirmed (or a deploy that was landing is seen), and a run that sat
  // in the runner queue gives publishing the chance to catch up before it judges.
  const lim = RULES['feed:freshness'].limits;
  const firstMs = clock();
  let reRead = false;
  if (isStale(v1, firstMs) || isStale(v2, firstMs) || queuedMs > lim.queueReReadMs) {
    const why = queuedMs > lim.queueReReadMs ? `this run waited ${Math.round(queuedMs / MIN)} min in the runner queue` : 'a manifest was stale at the first read';
    await sleep(lim.reReadAfterMs);
    reRead = true;
    const [a, b] = await Promise.all([read(MANIFEST_V1_URL), read(MANIFEST_V2_URL)]);
    const n1 = asManifest(a, readManifestV1, 'v1');
    const n2 = asManifest(b, decodeManifestV2, 'v2');
    // A failed re-read keeps the first copy.
    if (n1.ok || !v1.ok) v1 = n1;
    else notes.push(`the re-read failed (${n1.message}): v1 is judged on its first copy`);
    if (n2.ok || !v2.ok) v2 = n2;
    else notes.push(`the re-read failed (${n2.message}): v2 is judged on its first copy`);
    notes.push(`re-read both manifests ${ageText(lim.reReadAfterMs)} later (${why})`);
  }

  // The registry's ids name a marker line's source; the status's ids stand in when the registry cannot be read.
  let ids = [];
  try {
    ids = registryIds(readFile(REGISTRY_PATH));
  } catch (e) {
    const fromStatus = status.ok && isObject(status.json) && isObject(status.json.providers) ? Object.keys(status.json.providers) : [];
    ids = fromStatus;
    notes.push(`providers/registry.json unreadable (${oneLine(errMsg(e), 120)}): marker lines are filed by status.json's ${fromStatus.length} source ids`);
  }

  // The statistics: the switches from the checkout, the index only when the live v1 manifest points at it.
  let statsConfig;
  try {
    statsConfig = readStatsConfig(readFile(STATS_CONFIG_PATH));
  } catch (e) {
    statsConfig = { mode: 'off', history: false, message: `providers/stats.json unreadable (${oneLine(errMsg(e), 120)}): counted as off` };
  }
  const pointer = r1.ok ? statsPointerOf(r1.json) : null;
  let statsIndex = null;
  if (pointer) {
    const ri = await read(STATS_INDEX_URL);
    statsIndex = ri.ok ? { ok: true, json: ri.json } : { ok: false, message: failText(ri) };
  }
  const stats = { config: statsConfig, pointer, index: statsIndex };

  const [repoSize, tree, walks, writerQueue, stateShadow, stateGc, stateBackup, stateVersions, repoSamples, cfToken, stateBudget] = await Promise.all([
    gh.repoSize,
    gh.tree,
    gh.walks,
    gh.writerQueue,
    gh.stateShadow,
    gh.stateGc,
    gh.stateBackup,
    gh.stateVersions,
    gh.repoSamples,
    gh.cfToken,
    stateOff ? null : readStateBudget({ env, fetchImpl, sleep }),
  ]);
  return {
    nowMs: clock(),
    v1,
    v2,
    reRead,
    queuedMs,
    queueError: queue.error,
    githubSkipped: gh.skipped,
    status,
    repoSize,
    tree,
    walks,
    writerQueue,
    // Off: the state inputs are absent (not judged, no watcher), whatever their reads said.
    stateShadow: stateOff ? null : stateShadow,
    stateGc: stateOff ? null : stateGc,
    stateBackup: stateOff ? null : stateBackup,
    stateVersions: stateOff ? null : stateVersions,
    repoSamples,
    cfToken,
    stateBudget,
    stateOff,
    ids,
    stats,
    notes: [...gh.notes, ...notes],
  };
}

/** argv to options; throws an Error with a readable message on a bad argument. */
export function parseArgs(argv) {
  const opts = { findingsPath: null, samplesPath: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--findings' || a === '--samples') {
      const value = argv[i + 1];
      if (value === undefined || value === '' || value.startsWith('--')) throw new Error(`${a} needs a path`);
      opts[a === '--findings' ? 'findingsPath' : 'samplesPath'] = value;
      i += 1;
      continue;
    }
    throw new Error(`unknown argument ${JSON.stringify(a)}`);
  }
  return opts;
}

/** The default writer: creates the file's directory first (health.yml writes findings/feed.json into a fresh checkout). */
function writeFileWithDir(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

/**
 * Run the evaluator. Everything with a side effect is injectable so tests stay offline.
 * @returns {Promise<number>} the exit code
 */
export async function main({
  argv = process.argv.slice(2),
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  sleep = sleepMs,
  log = console.log,
  readFile = (p) => readFileSync(p, 'utf8'),
  writeFile = writeFileWithDir,
} = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    log(annotation('error', 'Feed health misconfigured', errMsg(e)));
    return 3;
  }

  const inputs = await collect({ env, fetchImpl, now, sleep, readFile });
  const verdict = evaluateFeed(inputs);
  const doc = findingsDocument({ evaluator: 'feed', generatedAtMs: inputs.nowMs, findings: verdict.findings, unjudged: verdict.unjudged, notes: verdict.notes });

  log(`feed health: ${verdict.summary}`);
  for (const f of doc.findings) {
    log(`finding ${f.severity} ${f.key} [${f.rule}]${f.shadow ? ' (shadow)' : ''}${f.sinceMs !== null ? ` since ${utcText(f.sinceMs)}` : ''}: ${f.text}`);
  }
  for (const n of doc.notes) log(`note: ${n}`);
  if (doc.unjudged.length > 0) log(`not judged this run: ${doc.unjudged.join(', ')}`);
  // GitHub lists at most 100,000 entries (7 MB): feed:size was judged only as far as the listing went.
  if (inputs.tree.ok && isObject(inputs.tree.json) && inputs.tree.json.truncated === true) {
    log(annotation('warning', 'Data file size', 'the data tree listing was truncated, so some files were not judged'));
  }

  let code = 0;
  if (opts.findingsPath) {
    try {
      writeFile(opts.findingsPath, `${JSON.stringify(doc, null, 2)}\n`);
      log(`findings: ${doc.findings.length} written to ${opts.findingsPath}`);
    } catch (e) {
      log(annotation('error', 'Feed health could not write its findings', `${opts.findingsPath}: ${errMsg(e)}`));
      code = 3;
    }
  } else {
    log(JSON.stringify(doc, null, 2));
  }
  // The next repository-size sample series (feed:repo-growth), about once a day: the job keeps it as the artifact
  // repo-size-samples, which the next runs read. Nothing new: no file, and the job uploads nothing.
  if (opts.samplesPath && verdict.samples) {
    try {
      writeFile(opts.samplesPath, `${JSON.stringify(verdict.samples)}\n`);
      log(`repository-size samples: ${verdict.samples.samples.length} written to ${opts.samplesPath}`);
    } catch (e) {
      log(annotation('warning', 'Feed health', `could not write the repository-size samples: ${errMsg(e)}`));
    }
  }

  if (env.GITHUB_STEP_SUMMARY) {
    const lines = ['### Feed health', '', `\`${verdict.summary}\``, ''];
    if (doc.findings.length > 0) {
      lines.push('| Sev | Key | Rule | Since | Condition |', '|---|---|---|---|---|');
      for (const f of doc.findings) lines.push(`| ${f.severity}${f.shadow ? ' (shadow)' : ''} | \`${f.key}\` | ${f.rule} | ${f.sinceMs !== null ? utcText(f.sinceMs) : ''} | ${markdownText(f.text)} |`);
    } else {
      lines.push('No feed findings.');
    }
    if (doc.unjudged.length > 0) lines.push('', `Not judged this run: ${doc.unjudged.map((u) => `\`${u}\``).join(', ')}`);
    if (doc.notes.length > 0) lines.push('', ...doc.notes.map((n) => `- ${markdownText(n)}`));
    try {
      appendFileSync(env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
    } catch (e) {
      log(annotation('warning', 'Feed health', `could not write the step summary: ${errMsg(e)}`));
    }
  }
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      console.log(annotation('error', 'Feed health crashed', errMsg(e)));
      process.exitCode = 1;
    },
  );
}
