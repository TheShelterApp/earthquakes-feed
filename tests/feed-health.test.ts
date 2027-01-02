import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import {
  capMarkerLines,
  classifyFailure,
  collect,
  decodeManifestV2,
  evaluateFeed,
  evaluateFreshness,
  evaluateRepoSize,
  evaluateSizes,
  evaluateSources,
  evaluateStats,
  evaluateRepoGrowth,
  evaluateStateBackup,
  evaluateStateVersions,
  evaluateStateBudget,
  evaluateStateEdgeBlock,
  evaluateStateQuota,
  quotaOf,
  evaluateStateGc,
  evaluateStateShadow,
  evaluateWalks,
  evaluateWriterQueue,
  nextSamples,
  GITHUB_API,
  main,
  MANIFEST_V1_URL,
  MANIFEST_V2_URL,
  MARKER_LINE_MAX_CHARS,
  parseArgs,
  parseMarker,
  readManifestV1,
  readZipEntries,
  readStatsConfig,
  REGISTRY_PATH,
  registryIds,
  STATS_CONFIG_PATH,
  STATS_INDEX_URL,
  statsPointerOf,
  STATUS_V1_URL,
  statusRefMs,
  ZIP_MAX_ENTRY_BYTES,
  type FeedInputs,
  type FetchImpl,
  type ManifestRead,
  type WalkRead,
} from '../scripts/feed-health.mjs';
import { mayTurnRed, parseFindingsDocument, RULES, type Finding } from '../scripts/lib/findings.mjs';
import type { ProviderCursor } from '../src/backfill-cursor.js';
import { saturatedReport, stallReport } from '../src/backfill-plan.js';
import { breakerPlan } from '../src/breaker.js';
import { loadRegistry } from '../src/providers.js';
import { enrichStatusV2 } from '../src/status-v2.js';
import { FakeGitHub } from './fixtures/github-runs.js';

// The feed health evaluator (scripts/feed-health.mjs, the `feed` job of .github/workflows/health.yml): the findings of
// the "[health] feed" board (alerting plan of 2026-10-22, section 3b). The cases of tests/health-check.test.ts (the
// inline scripts it replaces) are ported here. Fixture: tests/fixtures/feed-health/status-2026-10-22.json is the live
// v1/status.json of 2026-10-22 12:12:13Z as derive publishes it (built from the public data branch's status.json,
// provider_health.json and provider_activity.json with src/status-v2.ts), every one of its 42 sources ok; each case
// patches a structuredClone of it. Nothing here touches the network.

const SEC = 1_000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const FIXTURES = join(import.meta.dirname, 'fixtures', 'feed-health');
const STATUS: Record<string, any> = JSON.parse(readFileSync(join(FIXTURES, 'status-2026-10-22.json'), 'utf8'));
const STATUS_MS = STATUS.generatedAt as number;
const REPO = 'TheShelterApp/earthquakes-feed';
const TOKEN = 'test-token-not-a-secret';
/** The job's OIDC request (permissions: id-token: write): its URL and bearer, and the token it mints. */
const OIDC_URL = 'https://token.actions.example/req?api-version=2.0';
const OIDC_REQUEST = 'oidc-request-bearer';
const OIDC_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.eyJhdWQiOiJlYXJ0aHF1YWtlcy1mZWVkLXN0YXRlIn0.sig';
// The state store on (the repository variable health.yml passes), as in production after the phase-3a rollout.
const ENV = { GH_TOKEN: TOKEN, GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: '4242', ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL, ACTIONS_ID_TOKEN_REQUEST_TOKEN: OIDC_REQUEST, FEED_STATE_BACKEND: 'worker' };
const ISO = (ms: number): string => new Date(ms).toISOString();

/** The fixture as of `genMs`, with `patch` applied to a clone. */
function statusAt(genMs: number = STATUS_MS, patch: (s: Record<string, any>) => void = () => {}): Record<string, any> {
  const s = structuredClone(STATUS);
  s.generatedAt = genMs;
  s.generated = ISO(genMs);
  for (const p of Object.values(s.providers) as Array<Record<string, any>>) p.lastSuccessAt = genMs;
  patch(s);
  return s;
}

/** A provider failing since `lastOkMs` (the enriched shape: error {kind, message, since}). */
function failing(s: Record<string, any>, id: string, lastOkMs: number | null, error: Record<string, unknown> | string | null = { kind: 'timeout', message: 'timed out after 30000 ms' }, extra: Record<string, unknown> = {}): void {
  const p = s.providers[id];
  assert.ok(p, `fixture has ${id}`);
  Object.assign(p, { ok: false, lastSuccessAt: lastOkMs, error: error !== null && typeof error === 'object' ? { since: lastOkMs ?? s.generatedAt, ...error } : error, ...extra });
}

const judge = (s: Record<string, any>) => evaluateSources(s, statusRefMs(s)!);
const byKey = (fs: Finding[]): Record<string, Finding> => Object.fromEntries(fs.map((f) => [f.key, f]));
const keys = (fs: Finding[]): string[] => fs.map((f) => f.key).sort();

test('the fixture: the live status of 2026-10-22 has 42 sources, all ok, so it judges to nothing', () => {
  assert.equal(Object.keys(STATUS.providers).length, 42);
  assert.equal(statusRefMs(STATUS), Date.parse('2026-10-22T12:12:13.014Z'));
  const r = judge(statusAt());
  assert.deepEqual(r.findings, []);
  // A status.json of before SD-E3 (no generatedAt) is judged by its ISO `generated`; neither: null.
  assert.equal(statusRefMs({ generated: '2026-10-22T12:12:13.014Z' }), STATUS_MS);
  assert.equal(statusRefMs({}), null);
  assert.equal(statusRefMs('x'), null);
});

test('a last success Date cannot format (a malformed published number) reads as ?, not a RangeError', () => {
  const r = judge(statusAt(STATUS_MS, (s) => failing(s, 'bgs', -9e15)));
  assert.match(byKey(r.findings)['feed:source:bgs']!.text, /^bgs: fetch failing for .* \(last successful fetch \?; /);
});

// --- ported from tests/health-check.test.ts: silent, frozen, pinned leaves, TLS failures (FEED-3, FEED-SEC-1, round 24) ---

test('silent and frozen sources: one feed:source row each, rule quiet, members naming why, never the systemic line', () => {
  const s = statusAt(STATUS_MS, (x) => {
    x.degraded = ['egypt', 'bgs'];
    x.silent = { egypt: { last_non_empty_at: '2026-07-29T12:06:21.443Z', counted_from: '2026-07-05T00:00:00Z', silent_hours: 1608, budget_hours: 12 } };
    x.frozen = { bgs: { newest_origin: '2026-09-25T00:00:00.000Z', newest_origin_age_hours: 264.5, window_hours: 48, budget_hours: 216, rows: 40 } };
  });
  const r = judge(s);
  assert.deepEqual(keys(r.findings), ['feed:source:bgs', 'feed:source:egypt']);
  const f = byKey(r.findings);
  assert.equal(f['feed:source:egypt']!.rule, 'feed:source:quiet');
  assert.equal(f['feed:source:egypt']!.severity, 'P3');
  assert.deepEqual(f['feed:source:egypt']!.members, ['silent']);
  assert.equal(f['feed:source:egypt']!.text, 'egypt: no rows for 1608 h (budget 12 h, last rows 2026-07-29T12:06:21.443Z)');
  assert.equal(f['feed:source:egypt']!.sinceMs, Date.parse('2026-07-29T12:06:21.443Z'));
  assert.equal(f['feed:source:egypt']!.class, 'external');
  assert.equal(mayTurnRed(f['feed:source:egypt']!.class), false, 'one source is never a red run');
  assert.deepEqual(f['feed:source:bgs']!.members, ['frozen']);
  assert.equal(f['feed:source:bgs']!.text, 'bgs: frozen, 40 rows whose newest origin (2026-09-25T00:00:00.000Z) is 265 h old (window 48 h + budget 216 h)');
  assert.equal(f['feed:source:bgs']!.sinceMs, null);
  // A silent source never counted since its counting began reads "not since".
  const never = judge(statusAt(STATUS_MS, (x) => (x.silent = { egypt: { counted_from: '2026-07-05T00:00:00Z', silent_hours: 1608.4, budget_hours: 12 } })));
  assert.equal(never.findings[0]!.text, 'egypt: no rows for 1608 h (budget 12 h, last rows not since 2026-07-05T00:00:00Z)');
  assert.equal(never.findings[0]!.sinceMs, null);
  // A frozen source whose fetch also fails past its line: one row, both members, the fetch's rule.
  const both = judge(statusAt(STATUS_MS, (x) => {
    x.frozen = { bgs: { newest_origin: '2026-09-25T00:00:00.000Z', newest_origin_age_hours: 264.5, window_hours: 48, budget_hours: 216, rows: 40 } };
    failing(x, 'bgs', STATUS_MS - 13 * HOUR);
  }));
  assert.equal(both.findings.length, 1);
  assert.deepEqual(both.findings[0]!.members, ['fetch', 'frozen']);
  assert.equal(both.findings[0]!.rule, 'feed:source');
  assert.equal(both.findings[0]!.sinceMs, STATUS_MS - 13 * HOUR);
  assert.match(both.findings[0]!.text, /^bgs: fetch failing for 13\.0 h \(last successful fetch .*\), frozen, 40 rows .*, error: timed out after 30000 ms$/);
});

// --- SHLTR-147: the aggregate's circuit breaker ---

/** NOA's status.json entry while its breaker is open: the aggregate's skipped status (src/breaker.ts) as derive enriches
 *  it, the breaker opened `openAgoMs` before the document and the last answer `lastOkAgoMs` before it. */
function noaSkipped(genMs: number, openAgoMs: number, lastOkAgoMs: number): Record<string, unknown> {
  const noa = loadRegistry().find((p) => p.id === 'noa')!;
  const openSinceMs = genMs - openAgoMs;
  const index = { noa: { failures: 9, lastError: 'This operation was aborted', openSinceMs, opens: 4, skipRuns: 12, nextProbeMs: genMs + 40 * MIN } };
  const raw = breakerPlan(index, [noa], genMs).skipped['noa']!;
  const v2 = enrichStatusV2({ generated: ISO(genMs), head_seq: 1, providers: { noa: { ...raw } } }, { generatedMs: genMs, expectedIntervalSeconds: 300, staleAfterSeconds: 1800, health: { noa: genMs - lastOkAgoMs } });
  return (v2.providers as Record<string, Record<string, unknown>>)['noa']!;
}

test('feed:breaker: a breaker open 6 h or more is a P3 row of its own, below that a P4 sample; it clears once the source answers', () => {
  const gen = STATUS_MS;
  const at = (openAgoMs: number, lastOkAgoMs = openAgoMs + 15 * MIN) => judge(statusAt(gen, (x) => (x.providers.noa = noaSkipped(gen, openAgoMs, lastOkAgoMs))));
  const r = at(7 * HOUR);
  assert.deepEqual(r.findings.map((f) => [f.key, f.rule, f.severity]), [['feed:source:noa', 'feed:source', 'P4'], ['feed:breaker:noa', 'feed:breaker', 'P3']]);
  const f = byKey(r.findings)['feed:breaker:noa']!;
  assert.equal(f.sinceMs, gen - 7 * HOUR);
  assert.equal(f.board, 'feed');
  assert.equal(mayTurnRed(f.class), false, 'one source is never a red run');
  assert.equal(f.text, 'noa: circuit breaker open for 7.0 h (since 2026-10-22 05:12Z, 9 runs without an answer), not asked but for a probe; next probe 2026-10-22T12:52:13.014Z; error: not asked: circuit breaker open after 9 runs without an answer (last: This operation was aborted)');
  assert.equal(RULES['feed:breaker'].limits['openLineMs'], 6 * HOUR);
  assert.equal(RULES['feed:breaker'].severity, 'P3');
  // Below the line: a P4 sample (the job summary), no board row of its own.
  assert.deepEqual(at(6 * HOUR - MIN).findings.map((x) => [x.key, x.severity]), [['feed:source:noa', 'P4'], ['feed:breaker:noa', 'P4']]);
  assert.deepEqual(at(6 * HOUR).findings.find((x) => x.key === 'feed:breaker:noa')!.severity, 'P3');
  // The probe got an answer: the breaker field is gone, and with the source ok, so is every row.
  assert.deepEqual(judge(statusAt(gen)).findings, []);
});

test('feed:breaker: a skipped source is judged exactly as a failing one by its feed:source row (no false recovery)', () => {
  const gen = STATUS_MS;
  for (const lastOkAgo of [20 * MIN, 2 * HOUR, 13 * HOUR]) {
    const skipped = judge(statusAt(gen, (x) => (x.providers.noa = noaSkipped(gen, lastOkAgo - 15 * MIN, lastOkAgo))));
    const failed = judge(statusAt(gen, (x) => failing(x, 'noa', gen - lastOkAgo, { kind: 'error', message: 'This operation was aborted' })));
    const row = (rs: { findings: Finding[] }) => {
      const s = rs.findings.find((x) => x.key === 'feed:source:noa');
      return s ? [s.rule, s.severity, s.sinceMs, s.members ?? null] : null;
    };
    assert.deepEqual(row(skipped), row(failed), `last answer ${lastOkAgo / MIN} min ago`);
  }
  // 13 h: past the 12 h line of a transient failure, the source's own P3 row, beside the breaker's.
  const long = judge(statusAt(gen, (x) => (x.providers.noa = noaSkipped(gen, 12 * HOUR + 45 * MIN, 13 * HOUR))));
  assert.deepEqual(long.findings.map((f) => [f.key, f.severity]), [['feed:source:noa', 'P3'], ['feed:breaker:noa', 'P3']]);
  assert.deepEqual(byKey(long.findings)['feed:source:noa']!.members, ['fetch']);
});

test('pinned leaves: under 7 days is feed:cert with sinceMs 7 days before its end (escalating at 2 days left); 192 days or no field: nothing', () => {
  const leaves = {
    tmd: { not_after: '2026-10-09T01:59:47.000Z', days_left: 3.1, issuer: 'GlobalSign GCC R6 AlphaSSL CA 2025', subject: '*.tmd.go.th', seen_at: '2026-10-06T00:00:00.000Z' },
    phivolcs: { not_after: '2027-04-16T23:59:59.000Z', days_left: 192.9, issuer: 'Amazon RSA 2048 M04', subject: 'phivolcs.dost.gov.ph', seen_at: '2026-10-06T00:00:00.000Z' },
  };
  const r = judge(statusAt(STATUS_MS, (x) => (x.tls_leaves = leaves)));
  assert.deepEqual(keys(r.findings), ['feed:cert:tmd']);
  const f = r.findings[0]!;
  assert.equal(f.rule, 'feed:cert');
  assert.equal(f.severity, 'P3');
  assert.equal(f.class, 'expiry');
  assert.equal(f.sinceMs, Date.parse('2026-10-09T01:59:47.000Z') - 7 * DAY);
  assert.equal(f.sinceMs! + RULES['feed:cert'].escalateAfterMs!, Date.parse('2026-10-09T01:59:47.000Z') - 2 * DAY, 'the escalation lands at 2 days left');
  assert.equal(f.text, 'tmd: leaf *.tmd.go.th (issuer GlobalSign GCC R6 AlphaSSL CA 2025) expires 2026-10-09T01:59:47.000Z, in 3.1 days (read 2026-10-06T00:00:00.000Z): pin a new intermediate if the issuer changed: providers/tls/README.md');
  assert.deepEqual(judge(statusAt(STATUS_MS, (x) => (x.tls_leaves = { phivolcs: leaves.phivolcs }))).findings, []);
  // A status.json without the field (before round 14), or with a leaf missing days_left: nothing.
  assert.deepEqual(judge(statusAt(STATUS_MS, (x) => delete x.tls_leaves)).findings, []);
  assert.deepEqual(judge(statusAt(STATUS_MS, (x) => (x.tls_leaves = { tmd: { not_after: 'x' } }))).findings, []);
  // An unparseable not_after: still a finding, with an unknown start.
  assert.equal(judge(statusAt(STATUS_MS, (x) => (x.tls_leaves = { tmd: { ...leaves.tmd, not_after: 'soon' } }))).findings[0]!.sinceMs, null);
});

test('a pinned source failing on its certificate is a definite feed:source finding naming the certificate error (TMD, 2026-10-13)', () => {
  // TMD failed every handshake from 2026-10-09 (its leaf renewed under another intermediate). error.kind files TLS under
  // 'error', so the certificate is recognised from tls_errors and the message.
  const gen = Date.parse('2026-10-16T02:00:00.000Z');
  const lastOk = Date.parse('2026-10-09T02:01:00.000Z');
  const phivolcs = { not_after: '2026-11-19T05:01:03.000Z', days_left: 36.5, issuer: 'GlobalSign RSA OV SSL CA 2018', subject: '*.phivolcs.dost.gov.ph', seen_at: '2026-10-13T17:56:58.926Z' };
  const message = "unable to verify the first certificate (the pinned intermediate no longer completes this host's chain: pin the one its leaf names, providers/tls/README.md)";
  const tlsErrors = { tmd: { error: message, since: '2026-10-09T02:01:00.000Z', last_at: '2026-10-16T02:00:00.000Z' } };
  const s = statusAt(gen, (x) => {
    x.tls_leaves = { phivolcs };
    x.tls_errors = tlsErrors;
    failing(x, 'tmd', lastOk, { kind: 'error', message });
  });
  const r = judge(s);
  assert.deepEqual(keys(r.findings), ['feed:source:tmd']);
  const f = r.findings[0]!;
  assert.equal(f.rule, 'feed:source:definite');
  assert.equal(f.severity, 'P3');
  assert.deepEqual(f.members, ['fetch']);
  assert.equal(f.sinceMs, lastOk);
  assert.equal(f.text, `tmd: fetch failing for 6.9 d (last successful fetch 2026-10-09T02:01:00.000Z; definite: a certificate failure (tls_errors since 2026-10-09T02:01:00.000Z), line 2.0 h), error: ${message}`);
  // With its expired leaf as well, both rows: the source and the certificate.
  const tmdLeaf = { not_after: '2026-10-09T01:59:47.000Z', days_left: -4.7, issuer: 'GlobalSign GCC R6 AlphaSSL CA 2025', subject: '*.tmd.go.th', seen_at: '2026-10-09T01:56:48.498Z' };
  const both = judge(statusAt(gen, (x) => {
    x.tls_leaves = { phivolcs, tmd: tmdLeaf };
    x.tls_errors = tlsErrors;
    failing(x, 'tmd', lastOk, { kind: 'error', message });
  }));
  assert.deepEqual(keys(both.findings), ['feed:cert:tmd', 'feed:source:tmd']);
  // The upstream text is one line without control characters or backticks.
  const odd = judge(statusAt(gen, (x) => {
    x.tls_errors = tlsErrors;
    failing(x, 'tmd', lastOk, { kind: 'error', message: 'a; b\nc`d' });
  }));
  assert.match(odd.findings[0]!.text, /, error: a; b c d$/);
  // Without a message of its own, the tls_errors text stands in.
  const bare = judge(statusAt(gen, (x) => {
    x.tls_errors = tlsErrors;
    failing(x, 'tmd', lastOk, null);
  }));
  assert.ok(bare.findings[0]!.text.endsWith(`error: ${message}`));
  // Fixed (no tls_errors, the source ok, the current leaf far from its end): nothing.
  assert.deepEqual(judge(statusAt(gen, (x) => ((x.tls_leaves = { phivolcs }), (x.tls_errors = {})))).findings, []);
});

/** The live status.json of 2026-10-13 18:07 UTC in miniature: TMD silent because its fetch fails (v2 error object). */
const tmdStatus = (generatedAt: number, lastOkAgoH = 112.2, message: unknown = "unable to verify the first certificate (the pinned intermediate no longer completes this host's chain: pin the one its leaf names, providers/tls/README.md)"): Record<string, any> =>
  statusAt(generatedAt, (x) => {
    x.degraded = ['tmd'];
    x.silent = { tmd: { last_non_empty_at: '2026-10-09T01:56:48.498Z', counted_from: '2026-07-05T05:42:10.043Z', silent_hours: lastOkAgoH, budget_hours: 12 } };
    x.frozen = {};
    x.tls_errors = {};
    Object.assign(x.providers.tmd, { ok: false, latency_ms: 6281, error: { kind: 'error', message, since: generatedAt - lastOkAgoH * HOUR }, observations: 0, lastSuccessAt: generatedAt - lastOkAgoH * HOUR, lastNonEmptyAt: generatedAt - lastOkAgoH * HOUR, silent: true });
  });

test('a silent source whose fetch fails is named with its error and failing time, not only "no rows" (round 24)', () => {
  const gen = Date.parse('2026-10-13T18:07:01.145Z');
  const r = judge(tmdStatus(gen));
  assert.equal(r.findings.length, 1);
  const f = r.findings[0]!;
  assert.equal(f.key, 'feed:source:tmd');
  assert.deepEqual(f.members, ['fetch', 'silent']);
  assert.equal(f.rule, 'feed:source:definite', 'its message names the certificate');
  assert.equal(f.sinceMs, gen - 112.2 * HOUR, 'with a fetch failing, the start is its last success');
  assert.equal(
    f.text,
    "tmd: fetch failing for 4.6 d (last successful fetch 2026-10-09T01:55:01.145Z; definite: a certificate failure, line 2.0 h), no rows for 112 h (budget 12 h, last rows 2026-10-09T01:56:48.498Z), error: unable to verify the first certificate (the pinned intermediate no longer completes this host's chain: pin the one its leaf names, providers/tls/README.md)",
  );
});

test('an answer without rows says only "no rows"; an unknown start keeps the source named, its failing time unknown', () => {
  const gen = Date.parse('2026-10-13T18:07:01.145Z');
  const quiet = tmdStatus(gen);
  Object.assign(quiet.providers.tmd, { ok: true, error: null, lastSuccessAt: gen });
  const q = judge(quiet).findings[0]!;
  assert.equal(q.text, 'tmd: no rows for 112 h (budget 12 h, last rows 2026-10-09T01:56:48.498Z)');
  assert.equal(q.rule, 'feed:source:quiet');
  assert.equal(q.sinceMs, Date.parse('2026-10-09T01:56:48.498Z'));
  // No last success and no error.since on record (a source that never succeeded): its fetch is a P3 member at once,
  // with no start (reconcile holds it on its own clock).
  const never = tmdStatus(gen);
  never.providers.tmd.lastSuccessAt = null;
  delete never.providers.tmd.error.since;
  const n = judge(never).findings[0]!;
  assert.deepEqual([n.severity, n.members, n.rule, n.sinceMs], ['P3', ['fetch', 'silent'], 'feed:source:definite', null]);
  assert.match(n.text, /^tmd: fetch failing, never fetched successfully \(no successful fetch on record, so its failing time is unknown; definite: a certificate failure, line 2\.0 h\), no rows for 112 h/);
  // error.since stands in for lastSuccessAt (ms, or an ISO time).
  const since = tmdStatus(gen);
  since.providers.tmd.lastSuccessAt = null;
  since.providers.tmd.error.since = ISO(gen - 3 * HOUR);
  assert.equal(judge(since).findings[0]!.sinceMs, gen - 3 * HOUR);
});

test('the error text is one line without control characters or backticks, cut at 240; a v1 string error and no message work too', () => {
  const gen = Date.parse('2026-10-13T18:07:01.145Z');
  const nasty = judge(tmdStatus(gen, 60, 'HTTP 502;\n::error::injected `code`\r\nproblem=x' + 'y'.repeat(400))).findings[0]!;
  assert.ok(!/[\u0000-\u001f`]/.test(nasty.text), nasty.text);
  assert.ok(nasty.text.length <= 500);
  const err = nasty.text.slice(nasty.text.indexOf(', error: ') + 9);
  assert.match(err, /^HTTP 502; ::error::injected code problem=xy+…$/);
  assert.equal(err.length, 240);
  assert.equal(nasty.rule, 'feed:source', 'an HTTP 502 is transient');
  const v1 = tmdStatus(gen, 60);
  v1.providers.tmd.error = 'deadline: 45000 ms spent after 3 attempt(s); last: This operation was aborted';
  assert.match(judge(v1).findings[0]!.text, /, error: deadline: 45000 ms spent after 3 attempt\(s\); last: This operation was aborted$/);
  const none = tmdStatus(gen, 60);
  none.providers.tmd.error = null;
  assert.match(judge(none).findings[0]!.text, /, error: no error message$/);
  // A source id that cannot be part of a key is skipped with a note, never a crash.
  const odd = statusAt(STATUS_MS, (x) => (x.silent = { 'Bad Id!': { silent_hours: 13 } }));
  const r = judge(odd);
  assert.deepEqual(r.findings, []);
  assert.match(r.notes.join('\n'), /skipped source id "Bad Id!"/);
});

// --- feed:source lines and classes ---

test('feed:source lines: 12 h for a transient error, 3 h for a core source, 2 h for a definite one; P4 from 30 min to the line', () => {
  const at = (id: string, ageMs: number, error?: Record<string, unknown> | string | null, extra: Record<string, unknown> = {}): Finding[] =>
    judge(statusAt(STATUS_MS, (x) => failing(x, id, STATUS_MS - ageMs, error, extra))).findings;
  const one = (fs: Finding[]): Finding => {
    assert.equal(fs.length, 1, JSON.stringify(fs));
    return fs[0]!;
  };
  // tmd, transient: 11.9 h a sample, 12.1 h the line.
  let f = one(at('tmd', 11.9 * HOUR));
  assert.deepEqual([f.key, f.rule, f.severity, f.members, f.sinceMs], ['feed:source:tmd', 'feed:source', 'P4', undefined, STATUS_MS - 11.9 * HOUR]);
  f = one(at('tmd', 12.1 * HOUR));
  assert.deepEqual([f.rule, f.severity, f.members], ['feed:source', 'P3', ['fetch']]);
  assert.match(f.text, /^tmd: fetch failing for 12\.1 h \(last successful fetch .*; a transient error \(timeout\), line 12\.0 h\), error: timed out after 30000 ms$/);
  // usgs, core: 2.9 h a sample, 3.1 h the line (escalating at 24 h).
  f = one(at('usgs', 2.9 * HOUR));
  assert.deepEqual([f.rule, f.severity], ['feed:source:core', 'P4']);
  f = one(at('usgs', 3.1 * HOUR));
  assert.deepEqual([f.rule, f.severity, f.members], ['feed:source:core', 'P3', ['fetch']]);
  assert.match(f.text, /a core source, a transient error \(timeout\), line 3\.0 h/);
  // kagsr answering 404: definite, 2 h.
  f = one(at('kagsr', 2.1 * HOUR, { kind: 'http', message: 'HTTP 404' }, { http_status: 404 }));
  assert.deepEqual([f.rule, f.severity], ['feed:source:definite', 'P3']);
  assert.match(f.text, /definite: HTTP 404, line 2\.0 h/);
  assert.equal(one(at('kagsr', 1.9 * HOUR, { kind: 'http', message: 'HTTP 404' }, { http_status: 404 })).severity, 'P4');
  // A definite class wins over core: usgs answering 403 is on the 2 h line.
  assert.equal(one(at('usgs', 2.1 * HOUR, { kind: 'http', message: 'HTTP 403' }, { http_status: 403 })).rule, 'feed:source:definite');
  // error.kind schema: definite.
  f = one(at('ign', 2.5 * HOUR, { kind: 'schema', message: 'missing field properties' }));
  assert.deepEqual([f.rule, f.severity], ['feed:source:definite', 'P3']);
  // A 500 is transient.
  assert.equal(one(at('ign', 2.5 * HOUR, { kind: 'http', message: 'HTTP 500' }, { http_status: 500 })).severity, 'P4');
  // Failing 20 min (under 30 min: the entry resolves), or ok: nothing.
  assert.deepEqual(at('tmd', 20 * MIN), []);
  assert.deepEqual(at('usgs', 29.9 * MIN), []);
  assert.deepEqual(judge(statusAt()).findings, []);
  // No lastSuccessAt and no error.since (a v1 string error): never fetched successfully, P3 with an unknown start.
  f = one(at('tmd', 0, 'HTTP 503', { lastSuccessAt: null }));
  assert.deepEqual([f.severity, f.sinceMs, f.rule, f.members], ['P3', null, 'feed:source', ['fetch']]);
  assert.match(f.text, /^tmd: fetch failing, never fetched successfully \(no successful fetch on record, so its failing time is unknown; a transient error, line 12\.0 h\), error: HTTP 503$/);
  // Every threshold is the rule table's.
  assert.equal(RULES['feed:source'].limits.lineMs, 12 * HOUR);
  assert.equal(RULES['feed:source:core'].limits.lineMs, 3 * HOUR);
  assert.equal(RULES['feed:source:definite'].limits.lineMs, 2 * HOUR);
});

test('a source that has never fetched successfully, as derive publishes it (error.since = the document time): P3 with no start, a 404 too', () => {
  // src/status-v2.ts, unchanged: a source without a success on record gets lastSuccessAt null and error.since = the
  // document's own time. Read as a start, that failure began "just now" on every run and never reached a line.
  const raw = {
    generated: ISO(STATUS_MS),
    head_seq: 1,
    providers: {
      newsrc: { ok: false, http_status: 404, error: 'HTTP 404', events_returned: 0 },
      slowsrc: { ok: false, error: 'timed out after 30000 ms', events_returned: 0 },
      usgs: { ok: false, http_status: 503, error: 'HTTP 503', events_returned: 0 },
      emsc: { ok: true, http_status: 200, events_returned: 12 },
    },
  };
  const opts = { generatedMs: STATUS_MS, expectedIntervalSeconds: 300, staleAfterSeconds: 1_800 };
  const status = enrichStatusV2(raw, { ...opts, health: { emsc: STATUS_MS } }) as Record<string, any>;
  assert.deepEqual([status.providers.newsrc.lastSuccessAt, status.providers.newsrc.error.since, status.generatedAt], [null, STATUS_MS, STATUS_MS]);
  const r = judge(status);
  assert.deepEqual(r.findings.map((f) => [f.key, f.rule, f.severity, f.members, f.sinceMs]), [
    ['feed:source:newsrc', 'feed:source:definite', 'P3', ['fetch'], null],
    ['feed:source:slowsrc', 'feed:source', 'P3', ['fetch'], null],
    ['feed:source:usgs', 'feed:source:core', 'P3', ['fetch'], null],
  ]);
  assert.equal(byKey(r.findings)['feed:source:newsrc']!.text, 'newsrc: fetch failing, never fetched successfully (no successful fetch on record, so its failing time is unknown; definite: HTTP 404, line 2.0 h), error: HTTP 404');
  assert.ok(r.findings.every((f) => f.check === null && !f.shadow && !mayTurnRed(f.class)), 'one source never turns a run red');
  // A start that is known wins: a success on record (lastSuccessAt, and error.since with it) is measured as before.
  const known = judge(enrichStatusV2(raw, { ...opts, health: { newsrc: STATUS_MS - 3 * HOUR } }));
  assert.deepEqual(known.findings.filter((f) => f.key === 'feed:source:newsrc').map((f) => [f.severity, f.members, f.sinceMs]), [['P3', ['fetch'], STATUS_MS - 3 * HOUR]]);
  // An error.since at or after the document's time is no start either (ms or ISO alike).
  for (const since of [STATUS_MS, STATUS_MS + MIN, ISO(STATUS_MS)]) {
    const odd = statusAt(STATUS_MS, (x) => failing(x, 'tmd', null, { kind: 'http', message: 'HTTP 410', since }, { http_status: 410 }));
    assert.deepEqual(judge(odd).findings.map((f) => [f.key, f.rule, f.severity, f.sinceMs]), [['feed:source:tmd', 'feed:source:definite', 'P3', null]], String(since));
  }
});

test('TMD replay (2026-10-09): certificate failing from 02:01Z; nothing at 02:20, a sample at 03:30, definite P3 at 04:02 from 02:01', () => {
  const lastOk = Date.parse('2026-10-09T02:01:00.000Z');
  const message = 'unable to verify the first certificate';
  const at = (iso: string): Finding[] =>
    judge(statusAt(Date.parse(iso), (x) => {
      x.tls_errors = { tmd: { error: message, since: ISO(lastOk), last_at: iso } };
      failing(x, 'tmd', lastOk, { kind: 'error', message });
    })).findings;
  assert.deepEqual(at('2026-10-09T02:20:00.000Z'), []);
  const sample = at('2026-10-09T03:30:00.000Z');
  assert.deepEqual(sample.map((f) => [f.key, f.rule, f.severity, f.sinceMs]), [['feed:source:tmd', 'feed:source:definite', 'P4', lastOk]]);
  const p3 = at('2026-10-09T04:02:00.000Z');
  assert.deepEqual(p3.map((f) => [f.key, f.rule, f.severity, f.sinceMs]), [['feed:source:tmd', 'feed:source:definite', 'P3', lastOk]]);
  assert.equal(p3[0]!.check, null, 'a P3 pings no verdict check');
  // Judged as of the document, not now: the same document read an hour later judges the same.
  const s = statusAt(Date.parse('2026-10-09T03:30:00.000Z'), (x) => failing(x, 'tmd', lastOk, { kind: 'error', message }));
  assert.equal(evaluateSources(s, statusRefMs(s)!, { nowMs: s.generatedAt + HOUR }).findings[0]!.severity, 'P4');
  assert.match(evaluateSources(s, statusRefMs(s)!, { nowMs: s.generatedAt + HOUR }).notes.join(), /status\.json was generated 60 min ago: its sources are judged as of 2026-10-09 03:30Z/);
});

test('classifyFailure: definite for 401/403/404/410, a schema error or a TLS failure; transient otherwise', () => {
  for (const code of [401, 403, 404, 410]) assert.deepEqual(classifyFailure({ ok: false, http_status: code, error: { kind: 'http', message: `HTTP ${code}` } }), { definite: true, reason: `HTTP ${code}` });
  for (const code of [429, 500, 502, 503]) assert.equal(classifyFailure({ ok: false, http_status: code, error: { kind: 'http', message: `HTTP ${code}` } }).definite, false);
  assert.deepEqual(classifyFailure({ ok: false, error: { kind: 'schema', message: 'x' } }), { definite: true, reason: 'a schema error' });
  assert.equal(classifyFailure({ ok: false, error: 'x' }, { tlsError: { error: 'chain', since: '2026-10-09T02:01:00.000Z' } }).definite, true);
  assert.match(classifyFailure({ ok: false, error: 'x' }, { tlsLeaf: { days_left: -0.1, not_after: '2026-10-09T01:59:47.000Z' } }).reason, /pinned leaf expired 2026-10-09/);
  assert.equal(classifyFailure({ ok: false, error: 'x' }, { tlsLeaf: { days_left: 3 } }).definite, false, 'a leaf about to expire is feed:cert, not a failure');
  for (const message of ['certificate has expired', 'CERT_HAS_EXPIRED', 'self-signed certificate in certificate chain', 'self signed', 'unable to verify the first certificate', 'SSL routines:ssl3_read_bytes', 'TLS alert', 'handshake failure', 'bad cert']) {
    assert.equal(classifyFailure({ ok: false, error: { kind: 'error', message } }).definite, true, message);
    assert.equal(classifyFailure({ ok: false, error: message }).definite, true, `${message} (v1 string)`);
  }
  for (const message of ['timed out after 30000 ms', 'fetch failed', 'ECONNRESET', 'concert hall', 'certainly not', '']) {
    assert.equal(classifyFailure({ ok: false, error: { kind: 'timeout', message } }).definite, false, message);
  }
  assert.deepEqual(classifyFailure(null), { definite: false, reason: 'a transient error' });
});

test('feed:systemic (shadow): 2 core sources or 6 in all failing for 30 min or more is a P2; 5 others, or core under 30 min, nothing', () => {
  const sys = (fail: Record<string, number>): Finding | undefined =>
    byKey(judge(statusAt(STATUS_MS, (x) => {
      for (const [id, ageMs] of Object.entries(fail)) failing(x, id, STATUS_MS - ageMs);
    })).findings)['feed:systemic'];
  const two = sys({ usgs: 31 * MIN, emsc: 31 * MIN });
  assert.ok(two);
  assert.deepEqual([two.severity, two.shadow, two.check, two.rule], ['P2', true, 'gh-feed', 'feed:systemic']);
  assert.deepEqual(two.members, ['emsc', 'usgs']);
  assert.equal(two.text, "2 sources have failed for 30 min or more (2 of the core usgs, emsc, geofon): emsc, usgs; the feed's coverage is reduced");
  assert.equal(sys({ usgs: 29 * MIN, emsc: 31 * MIN }), undefined);
  assert.equal(sys({ usgs: 31 * MIN }), undefined);
  const six = sys({ tmd: 31 * MIN, ign: 2 * HOUR, bgs: 40 * MIN, ga: 31 * MIN, imo: DAY, koeri: 31 * MIN });
  assert.ok(six);
  assert.equal(six.members!.length, 6);
  assert.equal(sys({ tmd: 31 * MIN, ign: 2 * HOUR, bgs: 40 * MIN, ga: 31 * MIN, imo: DAY }), undefined);
  // A source with no start on record never counts.
  assert.equal(byKey(judge(statusAt(STATUS_MS, (x) => {
    failing(x, 'usgs', STATUS_MS - HOUR);
    failing(x, 'emsc', null, 'HTTP 503');
  })).findings)['feed:systemic'], undefined);
});

// --- manifests: feed:freshness ---

const NOW = STATUS_MS + 2 * MIN;
const v1Manifest = (generated: number, staleAfter: number | null = 1800): Record<string, unknown> => ({
  schema_version: 1,
  generated,
  generated_iso: ISO(generated),
  head_seq: 7,
  event_count: 10,
  ...(staleAfter === null ? {} : { freshness: { expected_interval_seconds: 300, stale_after_seconds: staleAfter } }),
});
const v2Envelope = (generated: number, staleAfter: number | null = 1800): Record<string, unknown> => ({
  payload: Buffer.from(JSON.stringify({ ...v1Manifest(generated, staleAfter), schema_version: 2 })).toString('base64'),
  sig: 'c2lnbmF0dXJl',
  kid: 'feed-2026c',
});
const okRead = (generatedMs: number, staleAfterMs = 1_800 * SEC): ManifestRead => ({ ok: true, generatedMs, staleAfterMs });

test('manifest reads: v1 its generated time; v2 its base64 payload decoded (not verified); anything unusable reads as unreachable', () => {
  assert.deepEqual(readManifestV1(v1Manifest(NOW - MIN)), okRead(NOW - MIN));
  assert.deepEqual(readManifestV1(v1Manifest(NOW - MIN, 3600)), okRead(NOW - MIN, 3_600 * SEC));
  assert.deepEqual(readManifestV1(v1Manifest(NOW - MIN, null)), okRead(NOW - MIN), 'default 1,800 s');
  assert.equal(readManifestV1({ generated: '2026-10-22' }).ok, false);
  assert.equal(readManifestV1([]).ok, false);
  assert.deepEqual(decodeManifestV2(v2Envelope(NOW - MIN, 900)), okRead(NOW - MIN, 900 * SEC));
  for (const bad of [null, {}, { payload: 7 }, { payload: '!!not base64!!' }, { payload: 'abc' }, { payload: Buffer.from('not json').toString('base64') }, { payload: Buffer.from('[1]').toString('base64') }, { payload: Buffer.from('{"generated":"x"}').toString('base64') }]) {
    const r = decodeManifestV2(bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
  }
});

test('feed:freshness: both fresh nothing; v2 41 min old with v1 fresh is P2 (the signing has stopped); the contract is each manifest\'s own', () => {
  assert.equal(evaluateFreshness({ nowMs: NOW, v1: okRead(NOW - MIN), v2: okRead(NOW - 2 * MIN), queuedMs: 0, reRead: false }), null);
  const f = evaluateFreshness({ nowMs: NOW, v1: okRead(NOW - MIN), v2: okRead(NOW - 41 * MIN), queuedMs: 0, reRead: true })!;
  assert.deepEqual([f.key, f.rule, f.severity, f.check, f.class, f.shadow], ['feed:freshness', 'feed:freshness', 'P2', 'gh-feed', 'symptom', false]);
  assert.equal(f.sinceMs, NOW - 41 * MIN + 30 * MIN);
  assert.equal(f.text, 'live manifest is 41 min stale (contract: 30 min): v1/manifest.json generated 60 s ago, v2/manifest.json generated 41 min ago; confirmed by a re-read 60 s later; v1 is fresh, so the signing of v2 has stopped: the alerts backstop reads the old v2');
  // Both old: publishing stopped.
  assert.match(evaluateFreshness({ nowMs: NOW, v1: okRead(NOW - 50 * MIN), v2: okRead(NOW - 52 * MIN) })!.text, /^live manifest is 52 min stale .*; the feed has stopped publishing/);
  // stale_after_seconds honoured: 3,600 s holds a 50 min old manifest fresh; past it, stale.
  assert.equal(evaluateFreshness({ nowMs: NOW, v1: okRead(NOW - 50 * MIN, 3_600 * SEC), v2: okRead(NOW - 50 * MIN, 3_600 * SEC) }), null);
  assert.equal(evaluateFreshness({ nowMs: NOW, v1: okRead(NOW - 61 * MIN, 3_600 * SEC), v2: okRead(NOW - MIN) })!.severity, 'P2');
  // The default contract (1,800 s) applies to a manifest without freshness.
  assert.equal(RULES['feed:freshness'].limits.defaultStaleAfterMs, 1_800 * SEC);
  assert.equal(evaluateFreshness({ nowMs: NOW, v1: readManifestV1(v1Manifest(NOW - 31 * MIN, null)), v2: okRead(NOW - MIN) })!.severity, 'P2');
  assert.equal(evaluateFreshness({ nowMs: NOW, v1: readManifestV1(v1Manifest(NOW - 29 * MIN, null)), v2: okRead(NOW - MIN) }), null);
  // The queue note of today's alarm.
  assert.match(evaluateFreshness({ nowMs: NOW, v1: okRead(NOW - 40 * MIN), v2: okRead(NOW - 40 * MIN), queuedMs: 12 * MIN, reRead: true })!.text, /; confirmed by a re-read 60 s later — this run itself waited 12 min in the runner queue; /);
});

test('feed:freshness unreachable: v1 or v2 unreadable after its retries is the unreachable rule (P2, confirmed by reconcile); a stale one read wins', () => {
  const gone: ManifestRead = { ok: false, message: 'v2/manifest.json: HTTP 404 after 1 attempt(s)' };
  const f = evaluateFreshness({ nowMs: NOW, v1: okRead(NOW - MIN), v2: gone })!;
  assert.deepEqual([f.key, f.rule, f.severity, f.members, f.sinceMs, f.class], ['feed:freshness', 'feed:freshness:unreachable', 'P2', ['v2'], null, 'unknown']);
  assert.equal(RULES['feed:freshness:unreachable'].confirmRuns, 2, 'reconcile shows it as P4 on its first run');
  assert.equal(f.text, "v2 manifest unreachable after its retries (v2/manifest.json: HTTP 404 after 1 attempt(s)): the feed's freshness cannot be judged");
  assert.deepEqual(evaluateFreshness({ nowMs: NOW, v1: gone, v2: gone })!.members, ['v1', 'v2']);
  assert.deepEqual(evaluateFreshness({ nowMs: NOW, v1: gone, v2: decodeManifestV2({ payload: 'garbage!' }) })!.members, ['v1', 'v2']);
  // The one read is stale: the older of the two is at least that old, so it is stale (P2 at once), not unreachable.
  const stale = evaluateFreshness({ nowMs: NOW, v1: okRead(NOW - 45 * MIN), v2: gone })!;
  assert.equal(stale.rule, 'feed:freshness');
  assert.match(stale.text, /v2\/manifest\.json unreachable/);
});

// --- data branch and repository sizes (ported) ---

const blob = (path: string, size: number) => ({ path, mode: '100644', type: 'blob', sha: '0'.repeat(40), size });
const dirEntry = (path: string) => ({ path, mode: '040000', type: 'tree', sha: '1'.repeat(40) });
/** The data tree of 2026-10-06 11:4x UTC in miniature: the October run log at 6.5 MB, a day partition, an index. */
const todaysTree = (historySize = 6_495_366, extra: object[] = []): Record<string, unknown> => ({
  sha: 'f'.repeat(40),
  truncated: false,
  tree: [
    blob('manifest.json', 150_000),
    dirEntry('events'),
    blob('events/2026/10/05.ndjson', 2_364_837),
    dirEntry('knowledge/index/event_map'),
    blob('knowledge/index/event_map/2026-10-05.ndjson', 950_000),
    dirEntry('status/history'),
    blob('status/history/2026-10.ndjson', historySize),
    ...extra,
  ],
});
const sizeMembers = (tree: unknown): string[] => evaluateSizes(tree).findings[0]?.members ?? [];

test('data file sizes: today\'s tree is logged as notes and judges to nothing', () => {
  const r = evaluateSizes(todaysTree());
  assert.deepEqual([r.findings, r.unjudged], [[], []]);
  assert.match(r.notes.join('\n'), /status history: 1 file\(s\) \(0 day file\(s\)\), 6\.5 MB, largest status\/history\/2026-10\.ndjson 6\.5 MB \(line 5\.0 MB a day file, 45\.0 MB any other file\)/);
  assert.match(r.notes.join('\n'), /data tree: 4 files, 10\.0 MB \(status 6\.5 MB, events 2\.4 MB, knowledge 0\.9 MB, \(root\) 0\.1 MB\)/);
});

test('data file sizes: a run-log file past 45 MB and any other large file are one feed:size finding, largest first', () => {
  const r = evaluateSizes(todaysTree(46_200_000, [blob('knowledge/index/huge.json', 52_000_000)]));
  assert.equal(r.findings.length, 1);
  const f = r.findings[0]!;
  assert.deepEqual([f.key, f.rule, f.severity, f.class], ['feed:size', 'feed:size', 'P3', 'capacity']);
  assert.deepEqual(f.members, ['knowledge/index/huge.json', 'status/history/2026-10.ndjson']);
  assert.equal(
    f.text,
    'knowledge/index/huge.json: 52.0 MB, over 45.0 MB (a file on the data branch); status/history/2026-10.ndjson: 46.2 MB, over 45.0 MB (the run log, rewritten by every aggregate commit): every rewrite of a large file grows the repository, and GitHub rejects a pushed file above 100 MiB, which stops the feed publishing (APIs.md Run logs)',
  );
  // The boundary is strict, like the aggregate's.
  assert.deepEqual(sizeMembers(todaysTree(45_000_000)), []);
  assert.deepEqual(sizeMembers(todaysTree(45_000_001)), ['status/history/2026-10.ndjson']);
  // More than three files: the first three named, the rest counted; every one a member.
  const many = evaluateSizes(todaysTree(1, Array.from({ length: 5 }, (_, i) => blob(`big/${i}.bin`, 46_000_000 + i)))).findings[0]!;
  assert.equal(many.members!.length, 5);
  assert.match(many.text, /, \+2 more: every rewrite/);
});

test('data file sizes: day files (YYYY-MM-DD.ndjson) past 5 MB, the month file of before only past 45 MB', () => {
  const days = Array.from({ length: 3 }, (_, i) => blob(`status/history/2026-10-${String(i + 7).padStart(2, '0')}.ndjson`, 1_300_000 + i * 1000));
  const calm = evaluateSizes(todaysTree(6_495_366, days));
  assert.match(calm.notes.join('\n'), /status history: 4 file\(s\) \(3 day file\(s\)\), 10\.4 MB, largest status\/history\/2026-10\.ndjson 6\.5 MB/);
  assert.deepEqual(calm.findings, [], 'a 6.5 MB month file is under its 45 MB line');
  const grown = evaluateSizes(todaysTree(6_495_366, [...days, blob('status/history/2026-10-10.ndjson', 5_200_000)]));
  assert.deepEqual(grown.findings[0]!.members, ['status/history/2026-10-10.ndjson']);
  assert.match(grown.findings[0]!.text, /^status\/history\/2026-10-10\.ndjson: 5\.2 MB, over 5\.0 MB \(the run log/);
  assert.deepEqual(sizeMembers(todaysTree(1, [blob('status/history/2026-10-10.ndjson', 5_000_000)])), []);
  // Only a day file's name gets the day line.
  assert.deepEqual(sizeMembers(todaysTree(1, [blob('status/history/2026-10-10.ndjson.gz', 6_000_000), blob('status/history/notes.txt', 6_000_000)])), []);
  assert.equal(RULES['feed:size'].limits.dayFileBytes, 5_000_000);
  assert.equal(RULES['feed:size'].limits.fileBytes, 45_000_000);
});

test('data file sizes: any layout under status/history is summed and its largest file named (gzip, sub-folders)', () => {
  const days = Array.from({ length: 6 }, (_, i) => blob(`status/history/2026-10/${String(i + 1).padStart(2, '0')}.ndjson`, 1_300_000 + i * 1000));
  const r = evaluateSizes({ truncated: false, tree: [dirEntry('status/history'), dirEntry('status/history/2026-10'), ...days, blob('status/history/2026-09.ndjson.gz', 4_000_000), blob('status.json', 9_000)] });
  assert.match(r.notes.join('\n'), /status history: 7 file\(s\) \(0 day file\(s\)\), 11\.8 MB, largest status\/history\/2026-09\.ndjson\.gz 4\.0 MB/);
  assert.deepEqual(r.findings, []);
  const moved = evaluateSizes({ truncated: false, tree: [blob('logs/status/2026-10.ndjson', 47_000_000)] });
  assert.match(moved.notes.join('\n'), /status history: 0 file\(s\) \(0 day file\(s\)\), 0\.0 MB, largest none/);
  assert.deepEqual(moved.findings[0]!.members, ['logs/status/2026-10.ndjson']);
});

test('data file sizes: a truncated listing is a note; an unreadable answer leaves feed:size unjudged', () => {
  const t = evaluateSizes({ ...todaysTree(), truncated: true });
  assert.match(t.notes.join('\n'), /listing TRUNCATED/);
  assert.match(t.notes.join('\n'), /the data tree listing was truncated, so some files were not judged/);
  // Nothing over the line in a partial listing proves nothing: an open feed:size is held, not resolved.
  assert.deepEqual([t.findings, t.unjudged], [[], ['feed:size']]);
  // A file over the line in a partial listing is still filed.
  const big = evaluateSizes({ ...todaysTree(46_200_000), truncated: true });
  assert.deepEqual([big.findings[0]!.members, big.unjudged], [['status/history/2026-10.ndjson'], []]);
  for (const bad of [null, '', 'not json', { message: 'Not Found' }, { tree: 'x' }]) {
    const r = evaluateSizes(bad);
    assert.deepEqual([r.findings, r.unjudged], [[], ['feed:size']], JSON.stringify(bad));
    assert.match(r.notes.join(), /data tree: unknown/);
  }
  // Entries without a numeric size (submodules, odd shapes) are skipped, not counted.
  const odd = evaluateSizes({ truncated: false, tree: [null, { path: 'status/history/x', type: 'blob' }, { type: 'blob', size: 99_000_000 }, blob('status/history/2026-10.ndjson', 10)] });
  assert.match(odd.notes.join('\n'), /status history: 1 file\(s\) \(0 day file\(s\)\)/);
  assert.deepEqual(odd.findings, []);
});

test('feed:repo-size: over 8,000,000 KB is P3; at the line nothing; not a number unjudged', () => {
  const calm = evaluateRepoSize(6_100_000);
  assert.deepEqual([calm.findings, calm.unjudged, calm.notes], [[], [], ['repository size: 6.10 GB (6100000 KB, line 8000000 KB)']]);
  assert.deepEqual(evaluateRepoSize(8_000_000).findings, []);
  const over = evaluateRepoSize(8_000_001).findings[0]!;
  assert.deepEqual([over.key, over.severity, over.class], ['feed:repo-size', 'P3', 'capacity']);
  assert.match(over.text, /^the repository is 8\.00 GB \(8000001 KB\), over the 8000000 KB line: check what grows/);
  for (const bad of [null, undefined, '8000001', -1, Number.NaN]) assert.deepEqual(evaluateRepoSize(bad).unjudged, ['feed:repo-size']);
});

// --- walk markers ---

const IDS = registryIds(readFileSync(REGISTRY_PATH, 'utf8'));
/** The checkout's files, with the statistics switches off whatever providers/stats.json says today (its own tests are
 *  below): a run's findings must not depend on the rollout state. */
const switchesOff = (p: string): string => (p === STATS_CONFIG_PATH ? '{"derive_publish":"off","history_enabled":false}' : readFileSync(p, 'utf8'));

test('the registry: 42 ids from providers/registry.json; a bare array works; anything else throws', () => {
  assert.equal(IDS.length, 42);
  for (const id of ['usgs', 'emsc', 'geofon', 'tmd', 'ign', 'ga', 'noa']) assert.ok(IDS.includes(id), id);
  assert.deepEqual(registryIds('[{"id":"a"},{"x":1},{"id":"b"}]'), ['a', 'b']);
  assert.throws(() => registryIds('{}'), /no providers list/);
  assert.throws(() => registryIds('not json'));
});

test('parseMarker: each line under the leftmost whole-word registry id, else run', () => {
  const lines = parseMarker(
    [
      'first-solutions emsc: 30 failed runs in a row since 2026-10-20T10:00:00.000Z: HTTP 503',
      '',
      'history: tmd/2024-03 has failed 3 runs since 2026-10-19T00:00:00.000Z (last error: timeout)',
      'backfill: dispatched window 2026-01-01..2026-01-08 of geofon failed: usgs also slow',
      'history: no progress for 24 run(s) since 2026-10-21T00:00:00.000Z; the walk has stopped',
      '2026-09: refused shrink 120 -> 80 events (-40)',
      'run log status/history/2026-08.ndjson: kept',
      'ignore geofon-allorigins and usgs_x, but ga.',
    ].join('\r\n'),
    IDS,
  );
  assert.deepEqual(lines.map((l) => l.source), ['emsc', 'tmd', 'geofon', 'run', 'run', 'run', 'ga']);
  assert.equal(lines[0]!.line, 'first-solutions emsc: 30 failed runs in a row since 2026-10-20T10:00:00.000Z: HTTP 503');
  assert.deepEqual(parseMarker('usgs and emsc', ['emsc', 'usgs']).map((l) => l.source), ['usgs']);
  assert.deepEqual(parseMarker('  \n\n', IDS), []);
  // '#' lines are comments (the marker of a run with nothing blocked), even when they name an id.
  assert.deepEqual(parseMarker('# nothing blocked: run 7\n  # usgs\nusgs # x', IDS).map((l) => l.source), ['usgs']);
  // An id that cannot be part of a key is never used.
  assert.deepEqual(parseMarker('Bad: x', ['Bad']).map((l) => l.source), ['run']);
  // first-solutions' collect job when its state hydrate failed (first-solutions.yml, "Mark a walk the state store
  // stopped"): a line about the walk itself, walks:first-solutions:run, whatever the store's summary says.
  const fs = readFileSync(new URL('../.github/workflows/first-solutions.yml', import.meta.url), 'utf8');
  assert.ok(fs.includes("printf 'state store: the hydrate failed, the walk read nothing (run %s; the next run retries): %s\\n'"));
  assert.deepEqual(parseMarker('state store: the hydrate failed, the walk read nothing (run 9; the next run retries): failed: batchGet: HTTP 429 {"error":"budget"}', IDS).map((l) => l.source), ['run']);
});

const MARKER_AT = NOW - 2 * HOUR;
const walk = (workflow: string, text: string, createdAtMs = MARKER_AT, runId: number | null = 18_000_001): WalkRead => ({ workflow, ok: true, marker: { createdAtMs, runId, text } });

test('evaluateWalks: a marker under 26 h is one P3 per walks:<workflow>:<source>, lines merged; older, clear or unreadable markers', () => {
  const r = evaluateWalks(
    [
      walk('first-solutions', 'first-solutions emsc: 30 failed runs in a row since 2026-10-20T10:00:00.000Z: HTTP 503\nfirst-solutions emsc: second line\nfirst-solutions geofon: 31 failed runs'),
      walk('backfill', 'backfill: no progress, the walk has stopped'),
      { workflow: 'history', ok: true, marker: null },
      { workflow: 'archive', ok: false, message: 'listing walk-blocked-archive: HTTP 500 after 3 attempt(s)' },
    ],
    NOW,
    IDS,
  );
  assert.deepEqual(keys(r.findings), ['walks:backfill:run', 'walks:first-solutions:emsc', 'walks:first-solutions:geofon']);
  const f = byKey(r.findings)['walks:first-solutions:emsc']!;
  assert.deepEqual([f.rule, f.severity, f.class, f.board, f.sinceMs, f.check], ['walks', 'P3', 'maintenance', 'feed', MARKER_AT, null]);
  assert.equal(mayTurnRed(f.class), false, 'a maintenance walk is never red');
  assert.equal(f.text, `first-solutions emsc: 30 failed runs in a row since 2026-10-20T10:00:00.000Z: HTTP 503 (+1 more) (marker of 2026-10-22 10:14Z, run 18000001)`);
  assert.deepEqual(r.unjudged, ['walks:archive:*']);
  assert.match(r.notes.join('\n'), /walks: archive: marker unreadable \(listing walk-blocked-archive: HTTP 500 after 3 attempt\(s\)\)/);
  // 27 h old: the walk has moved on.
  const old = evaluateWalks([walk('history', 'history: tmd stalled', NOW - 27 * HOUR)], NOW, IDS);
  assert.deepEqual([old.findings, old.unjudged], [[], []]);
  assert.match(old.notes.join(), /history: newest marker 27\.0 h old: the walk has moved on/);
  assert.equal(RULES.walks.limits.markerHoldMs, 26 * HOUR);
  assert.equal(evaluateWalks([walk('history', 'x', NOW - 25.9 * HOUR)], NOW, IDS).findings.length, 1);
  // An empty marker, or one with only '#' lines (a run with nothing blocked): a note, no finding.
  assert.match(evaluateWalks([walk('history', '\n')], NOW, IDS).notes.join(), /names nothing blocked/);
  const clean = evaluateWalks([walk('stats', '# nothing blocked: run 42520416260\n')], NOW, IDS);
  assert.deepEqual([clean.findings, clean.unjudged], [[], []]);
  assert.match(clean.notes.join(), /walks: stats: the marker of .* names nothing blocked/);
  // A very long line is cut to one line of 240.
  const long = evaluateWalks([walk('history', `history: tmd ${'z'.repeat(600)}`)], NOW, IDS).findings[0]!;
  assert.ok(long.text.length < 300);
});

test('evaluateWalks: a one-off block clears with the walk\'s next run (its "#" marker), not 26 h later; the hold is the fallback for a walk that stops (SHLTR-151)', () => {
  const T0 = NOW - 48 * HOUR;
  const blocked = 'history: re-merge of 2019-07 waits: the archive of the boundary days could not be read (2023-07)';
  // Every walk now uploads a marker on every run: the blocked one, then (the next run, the archive readable again) '#'.
  for (const workflow of RULES.walks.limits.workflows as string[]) {
    const at1 = evaluateWalks([walk(workflow, blocked, T0)], T0 + 30 * 60_000, IDS);
    assert.deepEqual(keys(at1.findings), [`walks:${workflow}:run`], workflow);
    const next = walk(workflow, `# nothing blocked: run ${18_000_002}`, T0 + HOUR);
    assert.deepEqual(evaluateWalks([next], T0 + HOUR + 10 * 60_000, IDS).findings, [], `${workflow}: clear on the next health run`);
    // The walk stops running after its blocked marker: the hold still ends the row after 26 h, long before 48 h.
    assert.equal(evaluateWalks([walk(workflow, blocked, T0)], T0 + 26 * HOUR, IDS).findings.length, 0, workflow);
    assert.equal(evaluateWalks([walk(workflow, blocked, T0)], T0 + 48 * HOUR, IDS).findings.length, 0, workflow);
  }
  // A standing block is restated by every run: the row stays while it lasts, whatever the hold.
  let open = 0;
  for (let h = 0; h <= 48; h++) open += evaluateWalks([walk('history', 'history: usgs:2022-12 has failed 30 runs', T0 + h * HOUR)], T0 + h * HOUR + 600_000, IDS).findings.length;
  assert.equal(open, 49);
});

test('capMarkerLines: each line is cut to 2,000 characters; no line is dropped, however many there are', () => {
  assert.equal(MARKER_LINE_MAX_CHARS, 2_000);
  assert.equal(capMarkerLines('history: tmd stalled\n'), 'history: tmd stalled\n');
  assert.equal(capMarkerLines('x'.repeat(2_000)), 'x'.repeat(2_000));
  assert.equal(capMarkerLines(`a\n${'x'.repeat(2_001)}\nb\n`), `a\n${'x'.repeat(2_000)}\nb\n`);
  const many = 'history: tmd stalled\n'.repeat(5_000);
  assert.equal(capMarkerLines(many), many);
});

test('readZipEntries: fflate zips, deflated and stored, both read; refuses no zip, too many entries, too large an entry, a lying size', () => {
  const text = 'first-solutions emsc: 30 failed runs in a row\n';
  const deflated = zipSync({ 'blocked.txt': strToU8(text) });
  const stored = zipSync({ 'blocked.txt': [strToU8(text), { level: 0 }] });
  assert.equal(new DataView(stored.buffer).getUint16(8, true), 0, 'stored');
  assert.equal(new DataView(deflated.buffer).getUint16(8, true), 8, 'deflated');
  for (const z of [deflated, stored]) {
    const e = readZipEntries(z);
    assert.deepEqual(e.map((x) => [x.name, x.data.toString('utf8')]), [['blocked.txt', text]]);
  }
  assert.equal(readZipEntries(deflated.buffer.slice(deflated.byteOffset, deflated.byteOffset + deflated.byteLength) as ArrayBuffer).length, 1, 'an ArrayBuffer');
  assert.deepEqual(readZipEntries(zipSync({ 'a.txt': strToU8('a'), 'dir/b.txt': strToU8('b') })).map((x) => x.name), ['a.txt', 'dir/b.txt']);
  assert.throws(() => readZipEntries(Buffer.from('this is not a zip file, just text that is long enough')), /not a zip/);
  assert.throws(() => readZipEntries(new Uint8Array(4)), /too short/);
  assert.throws(() => readZipEntries(zipSync(Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`${i}.txt`, strToU8('x')])))), /11 entries, more than 10/);
  assert.throws(() => readZipEntries(zipSync({ 'big.txt': new Uint8Array(ZIP_MAX_ENTRY_BYTES + 1) })), /over 1000000/);
  // A central directory that understates the size never inflates past the limit.
  const bomb = Buffer.from(zipSync({ 'b.txt': new Uint8Array(2_000_000) }));
  const cen = bomb.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  bomb.writeUInt32LE(100, cen + 24);
  assert.throws(() => readZipEntries(bomb), /cannot inflate/);
  // A cut-off zip.
  assert.throws(() => readZipEntries(deflated.subarray(10)));
});

// --- evaluateFeed and the I/O wrapper ---

const healthyInputs = (over: Partial<FeedInputs> = {}): FeedInputs => ({
  nowMs: NOW,
  v1: okRead(NOW - MIN),
  v2: okRead(NOW - MIN),
  reRead: false,
  queuedMs: 0,
  status: { ok: true, json: statusAt() },
  repoSize: { ok: true, kb: 6_100_000 },
  tree: { ok: true, json: todaysTree() },
  walks: ['history', 'first-solutions', 'backfill', 'archive', 'remerge', 'stats'].map((workflow) => ({ workflow, ok: true, marker: null })),
  writerQueue: { ok: true, queue: [] },
  ids: IDS,
  notes: [],
  ...over,
});

test('evaluateFeed: a healthy run is no finding and nothing unjudged; status.json unreadable is feed:status and three unjudged patterns', () => {
  const ok = evaluateFeed(healthyInputs());
  assert.deepEqual([ok.findings, ok.unjudged], [[], []]);
  assert.match(ok.summary, /^v1=60 s \(contract 30 min\) v2=60 s \(contract 30 min\) queued=0 s status=2026-10-22 12:12Z sources=42 failing=\[\] silent=\[\] frozen=\[\] tls_leaf_days=\[phivolcs:27\.7,tmd:171\.6\] walks=history:clear,first-solutions:clear,backfill:clear,archive:clear,remerge:clear,stats:clear writer-queue=0 queued$/);
  for (const status of [{ ok: false as const, message: 'HTTP 502 after 4 attempt(s)' }, { ok: true as const, json: { generated: 'x' } }, { ok: true as const, json: [] }]) {
    const r = evaluateFeed(healthyInputs({ status }));
    assert.deepEqual(r.findings.map((f) => [f.key, f.severity, f.rule]), [['feed:status', 'P3', 'feed:status']]);
    assert.deepEqual(r.unjudged, ['feed:source:*', 'feed:breaker:*', 'feed:cert:*', 'feed:systemic']);
    assert.match(r.findings[0]!.text, /^v1\/status\.json unreadable \(.+\): the per-source health of the feed is unknown this run$/);
  }
  // A status.json without a generated time is judged as of now, with a note.
  const noTime = evaluateFeed(healthyInputs({ status: { ok: true, json: statusAt(STATUS_MS, (x) => (delete x.generatedAt, delete x.generated)) } }));
  assert.match(noTime.notes.join(), /carries no generated time/);
  // GitHub parts unreadable: each unjudged.
  const gh = evaluateFeed(healthyInputs({ repoSize: { ok: false, message: 'HTTP 403 after 1 attempt(s)' }, tree: { ok: false, message: 'HTTP 500 after 3 attempt(s)' }, walks: [{ workflow: 'history', ok: false, message: 'x' }] }));
  assert.deepEqual(gh.unjudged, ['feed:repo-size', 'feed:size', 'walks:history:*']);
  assert.match(gh.notes.join('\n'), /repository size: HTTP 403 after 1 attempt\(s\)/);
  // ... and one watcher finding says so (platform board, P3 after 2 runs, never red), or the rows freeze unseen.
  assert.deepEqual(gh.findings.map((f) => [f.key, f.rule, f.board, f.severity, f.class, f.members]), [['watcher:feed-github', 'watcher', 'platform', 'P3', 'watcher', ['repository', 'data-tree', 'walks:history']]]);
  assert.equal(
    gh.findings[0]!.text,
    "feed:repo-size, feed:size, walks:history:* not judged this run: the feed evaluator's GitHub reads failed (check the feed job's GH_TOKEN, actions: read, and GitHub's status): the repository size: HTTP 403 after 1 attempt(s); the data tree: HTTP 500 after 3 attempt(s); the history walk's marker: x",
  );
});

test('evaluateFeed: watcher:feed-github for every GitHub read that fails, the reasons grouped; none in a local run', () => {
  const watcher = (over: Partial<FeedInputs>): Finding | undefined => evaluateFeed(healthyInputs(over)).findings.find((f) => f.key === 'watcher:feed-github');
  // This run's created_at alone: nothing is unjudged, the queue time is 0.
  const queue = watcher({ queueError: 'HTTP 404 after 1 attempt(s)' })!;
  assert.deepEqual(queue.members, ['run']);
  assert.match(queue.text, /^the queue time is unknown this run \(counted as 0\): .*: this run's created_at: HTTP 404 after 1 attempt\(s\)$/);
  // An answer without the field read: a tree answer without its list.
  const noTree = evaluateFeed(healthyInputs({ tree: { ok: true, json: { sha: 'x' } } }));
  assert.deepEqual([noTree.unjudged, noTree.findings.map((f) => [f.key, f.members])], [['feed:size'], [['watcher:feed-github', ['data-tree']]]]);
  // One reason for many reads (GH_TOKEN missing in Actions, a lost permission) is said once.
  const why = 'HTTP 403 after 1 attempt(s)';
  const lost = watcher({ walks: ['history', 'first-solutions', 'backfill', 'archive', 'remerge', 'stats'].map((workflow) => ({ workflow, ok: false as const, message: why })) })!;
  assert.match(lost.text, /: the history walk's marker, the first-solutions walk's marker, the backfill walk's marker, the archive walk's marker, the remerge walk's marker, the stats walk's marker: HTTP 403 after 1 attempt\(s\)$/);
  // Every read fine, or a local run that reads none on purpose: no watcher.
  assert.equal(watcher({}), undefined);
  const local = 'no GH_TOKEN or GITHUB_REPOSITORY (a local run)';
  const skipped = evaluateFeed(healthyInputs({ githubSkipped: local, repoSize: { ok: false, message: local }, tree: { ok: false, message: local }, walks: [{ workflow: 'history', ok: false, message: local }] }));
  assert.deepEqual([skipped.findings, skipped.unjudged], [[], ['feed:repo-size', 'feed:size', 'walks:history:*']]);
});

/** A fetch stub routing by exact URL (or a RegExp); unmatched URLs fail like a network error. Records every call. */
function stub(routes: Array<[string | RegExp, (url: string, n: number) => Response | Promise<Response>]>) {
  const calls: Array<{ url: string; auth: string | null }> = [];
  const counts = new Map<string, number>();
  const fetchImpl: FetchImpl = async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, auth: headers.authorization ?? null });
    for (const [m, r] of routes) {
      if (typeof m === 'string' ? url === m : m.test(url)) {
        const n = (counts.get(String(m)) ?? 0) + 1;
        counts.set(String(m), n);
        return r(url, n);
      }
    }
    throw new TypeError(`fetch failed (no route for ${url})`);
  };
  return { fetchImpl, calls };
}
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const API_REPO = `${GITHUB_API}/repos/${REPO}`;
const listing = (workflow: string) => `${API_REPO}/actions/artifacts?name=walk-blocked-${workflow}&per_page=100&page=1`;

/** A clock that `sleep` advances, so a 60 s re-read moves time like the real one. */
function clock(start = NOW) {
  let t = start;
  const sleeps: number[] = [];
  return { now: () => t, sleep: async (ms: number) => void (sleeps.push(ms), (t += ms)), sleeps };
}

/** The healthy world of 2026-10-22 12:14Z: fresh manifests, the fixture status, a small repository, no walk marker. */
function world(over: Array<[string | RegExp, (url: string, n: number) => Response | Promise<Response>]> = [], createdAt = NOW - 30 * SEC) {
  return stub([
    ...over,
    [MANIFEST_V1_URL, () => json(v1Manifest(NOW - MIN))],
    [MANIFEST_V2_URL, () => json(v2Envelope(NOW - MIN))],
    [STATUS_V1_URL, () => json(statusAt())],
    [`${API_REPO}/actions/runs/4242`, () => json({ id: 4242, created_at: ISO(createdAt) })],
    [API_REPO, () => json({ full_name: REPO, size: 6_100_000 })],
    [`${API_REPO}/git/trees/data?recursive=1`, () => json(todaysTree())],
    [/\/actions\/artifacts\?name=walk-blocked-/, () => json({ total_count: 0, artifacts: [] })],
    // The writer queue (scripts/writer-queue.mjs): no unfinished run.
    [/\/actions\/runs\?status=\w+&per_page=100$/, () => json({ total_count: 0, workflow_runs: [] })],
    // The state store (storage phase 3): an aggregate run's markers 3 min ago, all ok; GC 20 h ago; the backup of today's
    // state an hour ago; no repository-size samples yet.
    ...stateWorld(),
  ]);
}

const REPO_ID = 1_100_000_001;
/** A workflow run as GET /repos/…/actions/runs/{id} answers it: a scheduled run of `file` on this repository's main. */
const trustedRunJson = (id: number, file: string, over: Record<string, unknown> = {}) => ({
  id,
  path: `.github/workflows/${file}`,
  event: 'schedule',
  head_branch: 'main',
  repository: { id: REPO_ID },
  head_repository: { id: REPO_ID },
  ...over,
});

/** The run behind an artifact, as a listing entry names it: on this repository's main. */
const onMain = (id: number) => ({ id, repository_id: REPO_ID, head_repository_id: REPO_ID, head_branch: 'main' });
/** The route of a run that is a dispatched run of `file` on main. */
const runRoute = (id: number, file: string): [string, () => Response] => [`${API_REPO}/actions/runs/${id}`, () => json(trustedRunJson(id, file, { event: 'workflow_dispatch' }))];

/** src/state-versions.ts's marker, as health reads it: the day before NOW's is copied. */
const versionsMarker = (over: Record<string, unknown> = {}) => ({ ok: true, first_day: '2026-10-01', through: '2026-10-21', pending_days: 0, sealed: ['2026-10-21'], missing_blobs: 0, restore_check: { day: '2026-10-21', ok: true }, failed: null, ...over });

/** Healthy state-store markers as GitHub lists and zips them. */
function stateWorld(o: { shadow?: Record<string, unknown>; gcAgoMs?: number | null; gc?: Record<string, unknown>; backupNewest?: string | null } = {}): Array<[string | RegExp, (url: string, n: number) => Response]> {
  const art = (id: number, name: string, agoMs: number) => ({ id, name, created_at: ISO(NOW - agoMs), expired: false, workflow_run: { id: id * 10, repository_id: REPO_ID, head_repository_id: REPO_ID, head_branch: 'main' } });
  const run = (id: number, file: string) => [`${API_REPO}/actions/runs/${id}`, () => json(trustedRunJson(id, file))] as [string, () => Response];
  const zipJson = (files: Record<string, unknown>) => new Response(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [`${k}.json`, strToU8(JSON.stringify(v))]))));
  return [
    [`${API_REPO}/actions/artifacts?name=state-shadow&per_page=100&page=1`, () => json({ total_count: 1, artifacts: [art(901, 'state-shadow', 3 * MIN)] })],
    [`${API_REPO}/actions/artifacts/901/zip`, () => zipJson(o.shadow ?? { hydrate: { step: 'hydrate', ok: true, summary: '46 day(s), identical' }, persist: { step: 'persist', ok: true, summary: '46 day(s)' } })],
    [`${API_REPO}/actions/artifacts?name=state-gc&per_page=100&page=1`, () => json({ artifacts: o.gcAgoMs === null ? [] : [art(902, 'state-gc', o.gcAgoMs ?? 20 * HOUR)] })],
    [`${API_REPO}/actions/artifacts/902/zip`, () => zipJson({ 'state-gc': { ok: true, hold: null, unverified: 0, ...o.gc } })],
    [`${API_REPO}/actions/artifacts?name=state-backup&per_page=100&page=1`, () => json({ artifacts: o.backupNewest === null ? [] : [art(903, 'state-backup', HOUR)] })],
    [`${API_REPO}/actions/artifacts/903/zip`, () => zipJson({ 'state-backup': { ok: true, newest: o.backupNewest ?? '2026-10-22' } })],
    [`${API_REPO}/actions/artifacts?name=state-versions&per_page=100&page=1`, () => json({ artifacts: [art(906, 'state-versions', HOUR)] })],
    [`${API_REPO}/actions/artifacts/906/zip`, () => zipJson({ 'state-versions': versionsMarker() })],
    [`${API_REPO}/actions/artifacts?name=repo-size-samples&per_page=100&page=1`, () => json({ artifacts: [art(904, 'repo-size-samples', 2 * HOUR)] })],
    // A week ago the repository was 50 MB smaller: about 7 MB a day, under the 11 MB line.
    [`${API_REPO}/actions/artifacts/904/zip`, () => zipJson({ 'repo-size': { samples: [{ atMs: NOW - 7 * DAY, kb: 6_050_000 }, { atMs: NOW - 2 * HOUR, kb: 6_099_000 }] } })],
    // The Pages token's expiry marker, 2 h old, far from its date.
    [`${API_REPO}/actions/artifacts?name=cf-token-expiry&per_page=100&page=1`, () => json({ artifacts: [art(905, 'cf-token-expiry', 2 * HOUR)] })],
    [`${API_REPO}/actions/artifacts/905/zip`, () => zipJson({ 'cf-token-expiry': { schema: 'cf-token-expiry/1', token: 'CF_API_TOKEN', status: 'active', days_left: 200 } })],
    // The runs behind them: scheduled runs of the expected workflow files on main.
    run(9050, 'aggregate.yml'),
    run(9010, 'aggregate.yml'),
    run(9020, 'state-gc.yml'),
    run(9030, 'state-backup.yml'),
    run(9060, 'state-backup.yml'),
    run(9040, 'health.yml'),
    [`${OIDC_URL}&audience=earthquakes-feed-state`, () => json({ value: OIDC_TOKEN })],
    ['https://feed-state.theshelter.app/v1/budget', () => json({ day: '2026-10-22', used: { class_a: 120, class_b: 9_000, bytes_written: 4e6, requests: 900, refused: 0 }, stored_bytes: 2e9, stored_seeded_at: null, gc_pass_open: false, ceilings: { class_a: 20_000, class_b: 200_000, bytes_written: 2 ** 30, stored_bytes: 6 * 2 ** 30 } })],
  ];
}

test('collect: a stale first read is read again 60 s later (once) and judged on the re-read', async () => {
  const c = clock();
  const w = world([
    [MANIFEST_V1_URL, (_u, n) => json(v1Manifest(n === 1 ? NOW - 40 * MIN : NOW + 30 * SEC))],
    [MANIFEST_V2_URL, (_u, n) => json(v2Envelope(n === 1 ? NOW - 40 * MIN : NOW + 30 * SEC))],
  ]);
  const inputs = await collect({ readFile: switchesOff, env: ENV, fetchImpl: w.fetchImpl, now: c.now, sleep: c.sleep });
  assert.equal(c.sleeps.filter((ms) => ms === 60_000).length, 1);
  assert.equal(inputs.reRead, true);
  assert.equal(inputs.nowMs, NOW + 60_000);
  assert.deepEqual(inputs.v1, okRead(NOW + 30 * SEC));
  const r = evaluateFeed(inputs);
  assert.deepEqual(r.findings, []);
  assert.match(r.notes.join('\n'), /re-read both manifests 60 s later \(a manifest was stale at the first read\)/);
  // Still stale at the re-read: P2, "confirmed".
  const c2 = clock();
  const stale = world([
    [MANIFEST_V1_URL, () => json(v1Manifest(NOW - 40 * MIN))],
    [MANIFEST_V2_URL, () => json(v2Envelope(NOW - 40 * MIN))],
  ]);
  const r2 = evaluateFeed(await collect({ readFile: switchesOff, env: ENV, fetchImpl: stale.fetchImpl, now: c2.now, sleep: c2.sleep }));
  assert.equal(c2.sleeps.filter((ms) => ms === 60_000).length, 1, 'at most once');
  assert.deepEqual(r2.findings.map((f) => [f.key, f.rule, f.severity]), [['feed:freshness', 'feed:freshness', 'P2']]);
  assert.match(r2.findings[0]!.text, /^live manifest is 41 min stale .*; confirmed by a re-read 60 s later; the feed has stopped publishing/);
  // A failed re-read keeps the first copy.
  const c3 = clock();
  const flaky = world([[MANIFEST_V2_URL, (_u, n) => (n === 1 ? json(v2Envelope(NOW - 40 * MIN)) : json({ message: 'gone' }, 404))]]);
  const in3 = await collect({ readFile: switchesOff, env: ENV, fetchImpl: flaky.fetchImpl, now: c3.now, sleep: c3.sleep });
  assert.deepEqual(in3.v2, okRead(NOW - 40 * MIN));
  assert.match(in3.notes.join('\n'), /the re-read failed \(v2\/manifest\.json: HTTP 404 after 1 attempt\(s\)\): v2 is judged on its first copy/);
});

test('collect: a run queued 12 min re-reads even when fresh, and says so; a fresh run on time reads once', async () => {
  const c = clock();
  const w = world([], NOW - 12 * MIN);
  const inputs = await collect({ readFile: switchesOff, env: ENV, fetchImpl: w.fetchImpl, now: c.now, sleep: c.sleep });
  assert.equal(inputs.queuedMs, 12 * MIN);
  assert.equal(inputs.reRead, true);
  assert.deepEqual(c.sleeps, [60_000]);
  const r = evaluateFeed(inputs);
  assert.deepEqual(r.findings, []);
  assert.match(r.notes.join('\n'), /re-read both manifests 60 s later \(this run waited 12 min in the runner queue\)/);
  assert.match(r.summary, /queued=12 min re-read/);
  // Queued and stale: the alarm names the queue.
  const c2 = clock();
  const stale = world([[MANIFEST_V2_URL, () => json(v2Envelope(NOW - 50 * MIN))]], NOW - 12 * MIN);
  const f = evaluateFeed(await collect({ readFile: switchesOff, env: ENV, fetchImpl: stale.fetchImpl, now: c2.now, sleep: c2.sleep })).findings[0]!;
  assert.match(f.text, /confirmed by a re-read 60 s later — this run itself waited 12 min in the runner queue; v1 is fresh, so the signing of v2 has stopped/);
  // On time and fresh: one read, no sleep at all.
  const c3 = clock();
  const calm = world();
  const in3 = await collect({ readFile: switchesOff, env: ENV, fetchImpl: calm.fetchImpl, now: c3.now, sleep: c3.sleep });
  assert.deepEqual([in3.reRead, c3.sleeps, in3.queuedMs], [false, [], 30 * SEC]);
  assert.equal(calm.calls.filter((x) => x.url === MANIFEST_V1_URL).length, 1);
});

test('collect: manifests use 4 tries 3 s apart; a 404 or a garbage v2 payload is the unreachable rule', async () => {
  const c = clock();
  const w = world([[MANIFEST_V2_URL, () => new Response('Bad Gateway', { status: 502 })]]);
  const inputs = await collect({ readFile: switchesOff, env: ENV, fetchImpl: w.fetchImpl, now: c.now, sleep: c.sleep });
  assert.equal(w.calls.filter((x) => x.url === MANIFEST_V2_URL).length, 4);
  assert.deepEqual(c.sleeps, [3_000, 3_000, 3_000]);
  const f = evaluateFeed(inputs).findings[0]!;
  assert.deepEqual([f.rule, f.members], ['feed:freshness:unreachable', ['v2']]);
  assert.match(f.text, /HTTP 502 after 4 attempt\(s\)/);
  const c2 = clock();
  const garbage = world([[MANIFEST_V2_URL, () => json({ payload: 'bm90IGpzb24=', sig: 'x', kid: 'y' })]]);
  const g = evaluateFeed(await collect({ readFile: switchesOff, env: ENV, fetchImpl: garbage.fetchImpl, now: c2.now, sleep: c2.sleep })).findings[0]!;
  assert.deepEqual([g.rule, g.members], ['feed:freshness:unreachable', ['v2']]);
  assert.match(g.text, /payload is not JSON/);
  const c3 = clock();
  const gone = world([[MANIFEST_V2_URL, () => json({ message: 'Not Found' }, 404)]]);
  assert.equal(evaluateFeed(await collect({ readFile: switchesOff, env: ENV, fetchImpl: gone.fetchImpl, now: c3.now, sleep: c3.sleep })).findings[0]!.rule, 'feed:freshness:unreachable');
  assert.deepEqual(c3.sleeps, [], 'a 404 is not retried');
});

test('collect: walk markers: the newest artifact under 26 h is downloaded and read; older or expired ones are not; failures leave the walk unjudged', async () => {
  const marker = 'first-solutions emsc: 30 failed runs in a row since 2026-10-20T10:00:00.000Z: HTTP 503\n';
  const artifact = (id: number, agoMs: number, extra: Record<string, unknown> = {}) => ({ id, name: '', expired: false, created_at: ISO(NOW - agoMs), workflow_run: onMain(900 + id), ...extra });
  const c = clock();
  const w = world([
    [listing('first-solutions'), () => json({ total_count: 2, artifacts: [{ ...artifact(11, 2 * HOUR), name: 'walk-blocked-first-solutions' }, { ...artifact(10, 30 * HOUR), name: 'walk-blocked-first-solutions' }] })],
    [`${API_REPO}/actions/artifacts/11/zip`, () => new Response(zipSync({ 'blocked.txt': strToU8(marker) }))],
    runRoute(911, 'first-solutions.yml'),
    [listing('backfill'), () => json({ total_count: 1, artifacts: [{ ...artifact(20, 27 * HOUR), name: 'walk-blocked-backfill' }] })],
    runRoute(920, 'backfill.yml'),
    [listing('archive'), () => json({ total_count: 1, artifacts: [{ ...artifact(31, HOUR, { expired: true }), name: 'walk-blocked-archive' }] })],
    [listing('history'), () => new Response('oops', { status: 500 })],
  ]);
  const r = evaluateFeed(await collect({ readFile: switchesOff, env: ENV, fetchImpl: w.fetchImpl, now: c.now, sleep: c.sleep }));
  assert.deepEqual(keys(r.findings), ['walks:first-solutions:emsc', 'watcher:feed-github']);
  assert.match(r.findings[0]!.text, /\(marker of 2026-10-22 10:14Z, run 911\)$/);
  assert.deepEqual(r.unjudged, ['walks:history:*']);
  assert.match(byKey(r.findings)['watcher:feed-github']!.text, /^walks:history:\* not judged this run: .*: the history walk's marker: listing walk-blocked-history: HTTP 500 after 3 attempt\(s\)$/);
  assert.match(r.notes.join('\n'), /walks: history: marker unreadable \(listing walk-blocked-history: HTTP 500 after 3 attempt\(s\)\)/);
  assert.match(r.notes.join('\n'), /walks: backfill: newest marker 27\.0 h old: the walk has moved on/);
  // (artifacts 901-904 are the state store's healthy markers of the world, read on every run.)
  const zips = w.calls.filter((x) => x.url.endsWith('/zip') && !/\/artifacts\/90\d\/zip$/.test(x.url)).map((x) => x.url);
  assert.deepEqual(zips, [`${API_REPO}/actions/artifacts/11/zip`], 'only the young, unexpired marker is downloaded');
  // A stored zip reads the same; a non-zip is a note and leaves the walk unjudged.
  const c2 = clock();
  const w2 = world([
    [listing('history'), () => json({ artifacts: [{ ...artifact(40, HOUR), name: 'walk-blocked-history' }] })],
    [`${API_REPO}/actions/artifacts/40/zip`, () => new Response(zipSync({ 'history-blocked.txt': [strToU8('history: no progress for 24 run(s)\n'), { level: 0 }] }))],
    runRoute(940, 'history.yml'),
    [listing('archive'), () => json({ artifacts: [{ ...artifact(41, HOUR), name: 'walk-blocked-archive' }] })],
    runRoute(941, 'archive.yml'),
    [`${API_REPO}/actions/artifacts/41/zip`, () => new Response('<html>not a zip</html>')],
  ]);
  const r2 = evaluateFeed(await collect({ readFile: switchesOff, env: ENV, fetchImpl: w2.fetchImpl, now: c2.now, sleep: c2.sleep }));
  assert.deepEqual(keys(r2.findings), ['walks:history:run', 'watcher:feed-github']);
  assert.deepEqual(byKey(r2.findings)['watcher:feed-github']!.members, ['walks:archive']);
  assert.deepEqual(r2.unjudged, ['walks:archive:*']);
  assert.match(r2.notes.join('\n'), /artifact 41 of walk-blocked-archive: not a readable zip \(not a zip/);
});

/** The world with the walk markers' reads answered by `gh` (the zip of artifact N holds `texts[N]`). */
function walkWorld(gh: FakeGitHub, texts: Record<number, string>) {
  return world([
    [/\/actions\/(?:artifacts\?name=walk-blocked-|workflows\/|runs\/\d{6}(?:$|\/))/, async (url) => {
      try {
        return json(await gh.get(url.slice(GITHUB_API.length)));
      } catch {
        return json({ message: 'Server Error' }, 500);
      }
    }],
    [/\/actions\/artifacts\/\d{1,2}\/zip$/, (url) => new Response(zipSync({ 'blocked.txt': strToU8(texts[Number(/(\d+)\/zip$/.exec(url)![1])]!) }))],
  ]);
}

test('collect: a walk marker counts only from a run of that walk\'s own workflow file on main; newer ones of other runs neither open nor clear a row', async () => {
  const judge = async (gh: FakeGitHub, texts: Record<number, string>) => {
    const c = clock();
    const w = walkWorld(gh, texts);
    const r = evaluateFeed(await collect({ readFile: switchesOff, env: ENV, fetchImpl: w.fetchImpl, now: c.now, sleep: c.sleep }));
    return { r, zips: w.calls.flatMap((x) => /\/artifacts\/(\d{1,2})\/zip$/.exec(x.url)?.[1] ?? []) };
  };
  const name = 'walk-blocked-history';
  const others: Array<[string, (gh: FakeGitHub) => void]> = [
    ['a fork', (gh) => gh.crowd(name, 'history.yml', 1, NOW - HOUR)],
    ['a pull request of this repository', (gh) => void gh.artifact(name, gh.run(100_002, 'history.yml', NOW - HOUR, { event: 'pull_request' }))],
    ['another branch', (gh) => void gh.artifact(name, gh.run(100_002, 'history.yml', NOW - HOUR, { head_branch: 'feature' }))],
    ['another workflow', (gh) => void gh.artifact(name, gh.run(100_002, 'validate.yml', NOW - HOUR))],
    ['no run', (gh) => void gh.artifact(name, gh.run(100_002, 'history.yml', NOW - HOUR), { workflow_run: null })],
    ['a crowd past the first pages', (gh) => gh.crowd(name, 'history.yml', 250, NOW - 5 * HOUR)],
    ['a crowd past every page', (gh) => gh.crowd(name, 'history.yml', 1_001, NOW - 20 * HOUR)],
  ];
  for (const [what, add] of others) {
    const blocked = new FakeGitHub();
    blocked.artifact(name, blocked.run(100_001, 'history.yml', NOW - 21 * HOUR));
    add(blocked);
    const standing = await judge(blocked, { 1: 'history: tmd stalled\n', 2: '# nothing blocked\n' });
    assert.deepEqual([keys(standing.r.findings), standing.r.unjudged, standing.zips], [['walks:history:tmd'], [], ['1']], `${what}: the row stays`);
    const alone = new FakeGitHub();
    add(alone);
    const none = await judge(alone, { 1: 'history: usgs stalled\n' });
    assert.deepEqual([none.r.findings, none.r.unjudged, none.zips], [[], [], []], `${what}: no row, and the walk is judged clear`);
  }
});

test('collect: a walk marker search that fails or stays unsettled leaves the walk unjudged, never clear', async () => {
  const judge = async (gh: FakeGitHub) => {
    const c = clock();
    return evaluateFeed(await collect({ readFile: switchesOff, env: ENV, fetchImpl: walkWorld(gh, { 1: 'history: tmd stalled\n' }).fetchImpl, now: c.now, sleep: c.sleep }));
  };
  const name = 'walk-blocked-history';
  const gh = new FakeGitHub();
  gh.artifact(name, gh.run(100_001, 'history.yml', NOW - HOUR));
  gh.fail = /\/runs\/100001$/;
  const broken = await judge(gh);
  assert.deepEqual([keys(broken.findings), broken.unjudged], [['watcher:feed-github'], ['walks:history:*']]);
  assert.match(broken.notes.join('\n'), /walks: history: marker unreadable \(the run of walk-blocked-history artifact 1: HTTP 500 after 3 attempt\(s\)\)/);
  // Crowded past every page, and more own runs without a marker than the search reads.
  const crowded = new FakeGitHub();
  crowded.crowd(name, 'history.yml', 1_001, NOW - 20 * HOUR);
  for (let i = 0; i < 41; i++) crowded.run(100_100 + i, 'history.yml', NOW - i * 10 * MIN);
  const unsettled = await judge(crowded);
  assert.deepEqual([keys(unsettled.findings), unsettled.unjudged], [['watcher:feed-github'], ['walks:history:*']]);
  assert.match(unsettled.notes.join('\n'), /too many artifacts of other runs/);
});

test('collect: every line of a long walk marker is read: each source it names opens its row', async () => {
  // Backfill's own lines (src/backfill-plan.ts): nine saturated days of one source, then three stalled walks.
  const job = (id: string, over: Partial<ProviderCursor>) => ({
    p: loadRegistry().find((p) => p.id === id)!,
    cur: { filledBackTo: '2024-06-01', windowDays: 1, done: false, failures: 0, lastCount: 0, lastRun: '', ...over },
  });
  const saturated = job('usgs', { saturatedDays: Array.from({ length: 9 }, (_, i) => `2024-05-0${i + 1}`) });
  const stalled = ['emsc', 'geofon', 'ingv'].map((id) => job(id, { failures: 80, failingSince: '2026-10-18T10:00:00.000Z', lastError: 'HTTP 503' }));
  const lines = [...saturatedReport([saturated], { raw: [], editions: [] }, NOW).blockers, ...stallReport(stalled).blockers];
  assert.equal(lines.length, 12);
  const text = lines.join('\n') + '\n';
  assert.ok(text.length > MARKER_LINE_MAX_CHARS, `${text.length} characters in all`);
  const name = 'walk-blocked-backfill';
  const gh = new FakeGitHub();
  gh.artifact(name, gh.run(100_001, 'backfill.yml', NOW - HOUR));
  const c = clock();
  const r = evaluateFeed(await collect({ readFile: switchesOff, env: ENV, fetchImpl: walkWorld(gh, { 1: text }).fetchImpl, now: c.now, sleep: c.sleep }));
  assert.deepEqual([keys(r.findings), r.unjudged], [['walks:backfill:emsc', 'walks:backfill:geofon', 'walks:backfill:ingv', 'walks:backfill:usgs'], []]);
  assert.match(byKey(r.findings)['walks:backfill:usgs']!.text, /\(\+8 more\)/);
});

test('collect: a walk marker line over 2,000 characters is cut and files under its source; the lines after it are read', async () => {
  const name = 'walk-blocked-history';
  const gh = new FakeGitHub();
  gh.artifact(name, gh.run(100_001, 'history.yml', NOW - HOUR));
  const c = clock();
  const text = `history: tmd ${'z'.repeat(3_000)}\nhistory: ${'z'.repeat(3_000)} usgs\nhistory: emsc stalled\n`;
  const inputs = await collect({ readFile: switchesOff, env: ENV, fetchImpl: walkWorld(gh, { 1: text }).fetchImpl, now: c.now, sleep: c.sleep });
  const read = inputs.walks!.find((w) => w.workflow === 'history')!;
  assert.deepEqual(read.ok && read.marker?.text.split('\n').map((l) => l.length), [2_000, 2_000, 'history: emsc stalled'.length, 0]);
  const r = evaluateFeed(inputs);
  assert.deepEqual([keys(r.findings), r.unjudged], [['walks:history:emsc', 'walks:history:run', 'walks:history:tmd'], []], 'a source named past the cut is not read: the line is about the walk');
});

test('collect: a walk marker over the 1 MB limit is a failed read: the walk stays unjudged and the board says so', async () => {
  const name = 'walk-blocked-history';
  const gh = new FakeGitHub();
  gh.artifact(name, gh.run(100_001, 'history.yml', NOW - HOUR));
  const line = 'history: tmd stalled\n';
  const c = clock();
  const over = line.repeat(Math.ceil((ZIP_MAX_ENTRY_BYTES + 1) / line.length));
  const r = evaluateFeed(await collect({ readFile: switchesOff, env: ENV, fetchImpl: walkWorld(gh, { 1: over }).fetchImpl, now: c.now, sleep: c.sleep }));
  assert.deepEqual([keys(r.findings), r.unjudged], [['watcher:feed-github'], ['walks:history:*']]);
  assert.deepEqual(byKey(r.findings)['watcher:feed-github']!.members, ['walks:history']);
  assert.match(byKey(r.findings)['watcher:feed-github']!.text, /^walks:history:\* not judged this run: .*the history walk's marker: artifact 1 of walk-blocked-history: not a readable zip \(blocked\.txt: \d+ bytes, over 1000000\)/);
  // Just under it, thousands of lines are read.
  const c2 = clock();
  const under = line.repeat(Math.floor(ZIP_MAX_ENTRY_BYTES / line.length));
  const ok = evaluateFeed(await collect({ readFile: switchesOff, env: ENV, fetchImpl: walkWorld(gh, { 1: under }).fetchImpl, now: c2.now, sleep: c2.sleep }));
  assert.deepEqual([keys(ok.findings), ok.unjudged], [['walks:history:tmd'], []]);
});

test('main --findings: a healthy run writes a valid document and exits 0; only GitHub calls carry the token, and it is never logged', async () => {
  const c = clock();
  const w = world();
  const logs: string[] = [];
  const written: Record<string, string> = {};
  const code = await main({ readFile: switchesOff, argv: ['--findings', 'findings/feed.json'], env: ENV, fetchImpl: w.fetchImpl, now: c.now, sleep: c.sleep, log: (l) => logs.push(l), writeFile: (p, d) => void (written[p] = d) });
  assert.equal(code, 0);
  const doc = JSON.parse(written['findings/feed.json']!);
  const parsed = parseFindingsDocument(doc);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  assert.deepEqual([doc.evaluator, doc.generatedAtMs, doc.findings, doc.unjudged], ['feed', NOW, [], []]);
  // GH_TOKEN goes to GitHub's API only; the OIDC request bearer to GitHub's token service only; the OIDC token it
  // mints to the state Worker only.
  for (const call of w.calls) {
    if (call.url.startsWith(`${GITHUB_API}/`)) assert.equal(call.auth, `Bearer ${TOKEN}`, call.url);
    else if (call.url.startsWith(OIDC_URL)) assert.equal(call.auth, `bearer ${OIDC_REQUEST}`, call.url);
    else if (call.url.startsWith('https://feed-state.theshelter.app/')) assert.equal(call.auth, `Bearer ${OIDC_TOKEN}`, call.url);
    else assert.equal(call.auth, null, call.url);
  }
  assert.ok(w.calls.some((x) => x.url === 'https://feed-state.theshelter.app/v1/budget'));
  for (const secret of [TOKEN, OIDC_REQUEST, OIDC_TOKEN]) assert.ok(!logs.join('\n').includes(secret));
  assert.match(logs[0]!, /^feed health: v1=60 s/);
});

test('main --findings: an unhealthy feed is still exit 0, with plain log lines (no annotations) and a step summary', async () => {
  const c = clock();
  const w = world([
    [STATUS_V1_URL, () => json(tmdStatus(STATUS_MS))],
    [API_REPO, () => json({ size: 8_100_000 })],
  ]);
  const logs: string[] = [];
  const written: Record<string, string> = {};
  const dir = mkdtempSync(join(tmpdir(), 'feed-health-'));
  const summary = join(dir, 'summary.md');
  const code = await main({ readFile: switchesOff, argv: ['--findings', 'f.json'], env: { ...ENV, GITHUB_STEP_SUMMARY: summary }, fetchImpl: w.fetchImpl, now: c.now, sleep: c.sleep, log: (l) => logs.push(l), writeFile: (p, d) => void (written[p] = d) });
  assert.equal(code, 0);
  const doc = JSON.parse(written['f.json']!);
  // 8.1 GB against the week-old sample's 6.05 GB is also far over the growth budget.
  assert.deepEqual(doc.findings.map((f: Finding) => f.key).sort(), ['feed:repo-growth', 'feed:repo-size', 'feed:source:tmd']);
  assert.ok(!logs.some((l) => l.startsWith('::')), 'reconcile annotates findings, the evaluator does not');
  assert.ok(logs.some((l) => /^finding P3 feed:source:tmd \[feed:source:definite\] since 2026-10-17 /.test(l)), logs.join('\n'));
  const md = readFileSync(summary, 'utf8');
  assert.match(md, /^### Feed health\n/);
  assert.match(md, /\| P3 \| `feed:source:tmd` \| feed:source:definite \|/);
});

test('main: the text of a finding and of a note is plain text in the step summary', async () => {
  const c = clock();
  const text = 'a [x](http://a.b) <img> http://c.example | d';
  const plain = 'a &#91;x&#93;(http:\u200b//a.b) &lt;img&gt; http:\u200b//c.example \\| d';
  // The finding quotes the error of a source; the note names the directories of the data branch.
  const w = world([
    [STATUS_V1_URL, () => json(tmdStatus(STATUS_MS, 112.2, text))],
    [`${API_REPO}/git/trees/data?recursive=1`, () => json(todaysTree(undefined, [blob('[y](www.a.example) <img>/f.json', 9_000_000)]))],
  ]);
  const summary = join(mkdtempSync(join(tmpdir(), 'feed-health-')), 'summary.md');
  const written: Record<string, string> = {};
  const env = { ...ENV, GITHUB_STEP_SUMMARY: summary };
  assert.equal(await main({ readFile: switchesOff, argv: ['--findings', 'f.json'], env, fetchImpl: w.fetchImpl, now: c.now, sleep: c.sleep, log: () => {}, writeFile: (p, d) => void (written[p] = d) }), 0);
  const md = readFileSync(summary, 'utf8');
  assert.ok(md.split('\n').some((l) => l.startsWith('| P3 | `feed:source:tmd` |') && l.includes(plain)), md);
  assert.ok(md.split('\n').some((l) => l.startsWith('- data tree: ') && l.includes('&#91;y&#93;(www\u200b.a.example) &lt;img&gt; ')), md);
  const doc = JSON.parse(written['f.json']!);
  assert.ok(doc.findings.some((f: Finding) => f.text.includes(text)), 'the document keeps the text');
  assert.doesNotMatch(md, /\]\(|<img|:\/\//);
});

test('main: every network call failing still writes a document: unreachable manifests, feed:status, every GitHub part unjudged; exit 0', async () => {
  const c = clock();
  const w = stub([]);
  const written: Record<string, string> = {};
  const code = await main({ readFile: switchesOff, argv: ['--findings', 'f.json'], env: ENV, fetchImpl: w.fetchImpl, now: c.now, sleep: c.sleep, log: () => {}, writeFile: (p, d) => void (written[p] = d) });
  assert.equal(code, 0);
  const doc = JSON.parse(written['f.json']!);
  assert.ok(parseFindingsDocument(doc).ok);
  assert.deepEqual(doc.findings.map((f: Finding) => [f.key, f.rule, f.severity, f.members ?? null]), [
    ['feed:freshness', 'feed:freshness:unreachable', 'P2', ['v1', 'v2']],
    ['feed:status', 'feed:status', 'P3', null],
    ['watcher:feed-state', 'watcher', 'P3', null],
    ['watcher:feed-github', 'watcher', 'P3', ['run', 'repository', 'data-tree', 'walks:history', 'walks:first-solutions', 'walks:backfill', 'walks:archive', 'walks:remerge', 'walks:stats', 'writer-queue', 'state-shadow', 'state-gc', 'state-backup', 'state-versions', 'repo-size-samples', 'cf-token-expiry']],
  ]);
  assert.match(doc.findings[3].text, /^feed:repo-size, feed:size, walks:history:\*, walks:first-solutions:\*, walks:backfill:\*, walks:archive:\*, walks:remerge:\*, walks:stats:\*, feed:writer-queue, feed:state-shadow, feed:state-gc, feed:state-backup, feed:state-versions, feed:repo-growth, platform:cf-token-expiry:api not judged this run: the feed evaluator's GitHub reads failed/);
  assert.ok(doc.findings[3].text.length <= 500);
  assert.match(doc.findings[2].text, /^feed:state-budget not judged this run: the state Worker's budget could not be read \(the OIDC token request failed/);
  assert.deepEqual(doc.unjudged, ['feed:source:*', 'feed:breaker:*', 'feed:cert:*', 'feed:systemic', 'feed:repo-size', 'feed:size', 'feed:stats', 'feed:stats-through', 'feed:stats-days', 'walks:history:*', 'walks:first-solutions:*', 'walks:backfill:*', 'walks:archive:*', 'walks:remerge:*', 'walks:stats:*', 'feed:writer-queue', 'feed:state-shadow', 'feed:state-gc', 'feed:state-backup', 'feed:state-versions', 'feed:repo-growth', 'feed:state-quota', 'feed:state-edge-block', 'feed:state-budget', 'platform:cf-token-expiry:api', 'watcher:cf-token-marker']);
  assert.match(doc.notes.join('\n'), /queue time unknown \(network error: .*\): counted as 0/);
});

test('main: no GH_TOKEN (a local run): the GitHub parts are unjudged, nothing is asked of GitHub, the document is printed; exit 0', async () => {
  const c = clock();
  const w = world();
  const logs: string[] = [];
  const code = await main({ readFile: switchesOff, argv: [], env: { FEED_STATE_BACKEND: 'worker' }, fetchImpl: w.fetchImpl, now: c.now, sleep: c.sleep, log: (l) => logs.push(l) });
  assert.equal(code, 0);
  assert.equal(w.calls.filter((x) => x.url.startsWith(GITHUB_API)).length, 0);
  const printed = logs.find((l) => l.startsWith('{'))!;
  const doc = JSON.parse(printed);
  assert.ok(parseFindingsDocument(doc).ok);
  assert.deepEqual(doc.findings, []);
  assert.deepEqual(doc.unjudged, ['feed:repo-size', 'feed:size', 'walks:history:*', 'walks:first-solutions:*', 'walks:backfill:*', 'walks:archive:*', 'walks:remerge:*', 'walks:stats:*', 'feed:writer-queue', 'feed:state-shadow', 'feed:state-gc', 'feed:state-backup', 'feed:state-versions', 'feed:repo-growth', 'feed:state-quota', 'feed:state-edge-block', 'feed:state-budget', 'platform:cf-token-expiry:api', 'watcher:cf-token-marker']);
  assert.match(doc.notes.join(), /GitHub parts not judged: no GH_TOKEN or GITHUB_REPOSITORY \(a local run\)/);
  assert.match(doc.notes.join(), /state budget: no OIDC token \(a local run\)/);
  // A token without the run id: the queue time is 0, with a note.
  const c2 = clock();
  const inputs = await collect({ readFile: switchesOff, env: { GH_TOKEN: TOKEN, GITHUB_REPOSITORY: REPO }, fetchImpl: world().fetchImpl, now: c2.now, sleep: c2.sleep });
  assert.equal(inputs.queuedMs, 0);
  assert.match(inputs.notes.join(), /no GITHUB_RUN_ID/);
});

test('main: in Actions, no GH_TOKEN or a failed created_at read is watcher:feed-github; a truncated tree listing is a warning', async () => {
  const written: Record<string, string> = {};
  const findingsOf = async (env: Record<string, string>, w = world()): Promise<{ doc: { findings: Finding[]; unjudged: string[] }; logs: string[] }> => {
    const c = clock();
    const logs: string[] = [];
    assert.equal(await main({ readFile: switchesOff, argv: ['--findings', 'f.json'], env, fetchImpl: w.fetchImpl, now: c.now, sleep: c.sleep, log: (l) => logs.push(l), writeFile: (p, d) => void (written[p] = d) }), 0);
    const doc = JSON.parse(written['f.json']!);
    assert.ok(parseFindingsDocument(doc).ok);
    return { doc, logs };
  };
  // GH_TOKEN dropped from the feed job: every GitHub part unjudged, and the watcher names the cause once.
  const noToken = (await findingsOf({ GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: '4242', FEED_STATE_BACKEND: 'worker' })).doc;
  assert.deepEqual(noToken.unjudged, ['feed:repo-size', 'feed:size', 'walks:history:*', 'walks:first-solutions:*', 'walks:backfill:*', 'walks:archive:*', 'walks:remerge:*', 'walks:stats:*', 'feed:writer-queue', 'feed:state-shadow', 'feed:state-gc', 'feed:state-backup', 'feed:state-versions', 'feed:repo-growth', 'feed:state-quota', 'feed:state-edge-block', 'feed:state-budget', 'platform:cf-token-expiry:api', 'watcher:cf-token-marker']);
  assert.deepEqual(noToken.findings.map((f) => [f.key, f.members]), [
    ['watcher:feed-state', undefined],
    ['watcher:feed-github', ['run', 'repository', 'data-tree', 'walks:history', 'walks:first-solutions', 'walks:backfill', 'walks:archive', 'walks:remerge', 'walks:stats', 'writer-queue', 'state-shadow', 'state-gc', 'state-backup', 'state-versions', 'repo-size-samples', 'cf-token-expiry']],
  ]);
  assert.match(noToken.findings[0]!.text, /no OIDC token in the job \(permissions: id-token: write\)/);
  // The effect first: the 500-character cut takes the end of the list of reads (and the reason) here.
  assert.match(noToken.findings[1]!.text, /: this run's created_at, the repository size, the data tree, the history walk's marker, .*…$/);
  assert.ok(noToken.findings[1]!.text.length <= 500);
  // This run's created_at unreadable: the queue time is 0, and the watcher says why.
  const runGone = await findingsOf(ENV, world([[`${API_REPO}/actions/runs/4242`, () => json({ message: 'Not Found' }, 404)]]));
  assert.deepEqual(runGone.doc.findings.map((f) => [f.key, f.members]), [['watcher:feed-github', ['run']]]);
  assert.deepEqual(runGone.doc.unjudged, []);
  assert.match(runGone.doc.findings[0]!.text, /^the queue time is unknown this run \(counted as 0\): .*: this run's created_at: HTTP 404 after 1 attempt\(s\)$/);
  // A truncated listing is judged as far as it goes, with the warning the health job always gave; with nothing over the
  // line found, feed:size stays unjudged (an open finding is not resolved on a partial listing).
  const truncated = await findingsOf(ENV, world([[`${API_REPO}/git/trees/data?recursive=1`, () => json({ ...todaysTree(), truncated: true })]]));
  assert.deepEqual([truncated.doc.findings, truncated.doc.unjudged], [[], ['feed:size']]);
  assert.deepEqual(truncated.logs.filter((l) => l.startsWith('::')), ['::warning title=Data file size::the data tree listing was truncated, so some files were not judged']);
  assert.ok(!(await findingsOf(ENV)).logs.some((l) => l.startsWith('::')));
});

test('main: the registry unreadable files marker lines by status.json\'s ids', async () => {
  const c = clock();
  const w = world([
    [listing('history'), () => json({ artifacts: [{ id: 5, name: 'walk-blocked-history', expired: false, created_at: ISO(NOW - HOUR), workflow_run: onMain(6) }] })],
    runRoute(6, 'history.yml'),
    [`${API_REPO}/actions/artifacts/5/zip`, () => new Response(zipSync({ 'history-blocked.txt': strToU8('history: tmd/2024-03 has failed 3 runs\n') }))],
  ]);
  const inputs = await collect({ env: ENV, fetchImpl: w.fetchImpl, now: c.now, sleep: c.sleep, readFile: () => { throw new Error('ENOENT'); } });
  assert.equal(inputs.ids.length, 42);
  assert.match(inputs.notes.join(), /providers\/registry\.json unreadable \(ENOENT\)/);
  assert.deepEqual(keys(evaluateFeed(inputs).findings), ['walks:history:tmd']);
});

test('main: exit 3 for a bad argument or an unwritable --findings path; the default writer creates the directory', async () => {
  const logs: string[] = [];
  assert.equal(await main({ readFile: switchesOff, argv: ['--findings'], env: {}, fetchImpl: stub([]).fetchImpl, log: (l) => logs.push(l) }), 3);
  assert.match(logs.join('\n'), /^::error title=Feed health misconfigured::--findings needs a path$/m);
  assert.equal(await main({ readFile: switchesOff, argv: ['--bogus'], env: {}, fetchImpl: stub([]).fetchImpl, log: () => {} }), 3);
  assert.throws(() => parseArgs(['--findings', '--x']), /needs a path/);
  assert.deepEqual(parseArgs(['--findings', 'a/b.json']), { findingsPath: 'a/b.json', samplesPath: null });
  assert.deepEqual(parseArgs(['--findings', 'a/b.json', '--samples', 's.json']), { findingsPath: 'a/b.json', samplesPath: 's.json' });
  assert.throws(() => parseArgs(['--samples']), /--samples needs a path/);
  const c = clock();
  const out: string[] = [];
  const code = await main({ readFile: switchesOff, argv: ['--findings', 'x.json'], env: ENV, fetchImpl: world().fetchImpl, now: c.now, sleep: c.sleep, log: (l) => out.push(l), writeFile: () => { throw new Error('EACCES: permission denied'); } });
  assert.equal(code, 3);
  assert.match(out.join('\n'), /^::error title=Feed health could not write its findings::x\.json: EACCES: permission denied$/m);
  // The real writer: findings/feed.json in a fresh checkout has no findings/ yet.
  const dir = mkdtempSync(join(tmpdir(), 'feed-health-write-'));
  const path = join(dir, 'findings', 'feed.json');
  const c2 = clock();
  assert.equal(await main({ readFile: switchesOff, argv: ['--findings', path], env: ENV, fetchImpl: world().fetchImpl, now: c2.now, sleep: c2.sleep, log: () => {} }), 0);
  assert.ok(existsSync(path));
  assert.ok(parseFindingsDocument(JSON.parse(readFileSync(path, 'utf8'))).ok);
});

// --- statistics (APIs.md, Statistics; providers/stats.json) ---

const statsCfg = (mode: 'off' | 'shadow' | 'on', history = false) => ({ mode, history, message: null });
const statsIndex = (through: string | null, missing: string[] = []) => ({ ok: true as const, json: { format: 1, through, missing_days: missing, days: [] } });
const POINTER = { path: 'v1/stats/index.json', headSeq: 7 };

test('evaluateStats: on without a pointer is feed:stats (P2, held 30 min); shadow or off never', () => {
  const on = evaluateStats({ nowMs: NOW, v1Ok: true, pointer: null, config: statsCfg('on'), index: null });
  assert.deepEqual(keys(on.findings), ['feed:stats']);
  const f = on.findings[0]!;
  assert.deepEqual([f.rule, f.severity, f.class, f.board, f.check], ['feed:stats', 'P2', 'config', 'feed', 'gh-feed']);
  assert.equal(RULES['feed:stats'].holdMs, 30 * MIN);
  for (const mode of ['off', 'shadow'] as const) assert.deepEqual(evaluateStats({ nowMs: NOW, v1Ok: true, pointer: null, config: statsCfg(mode), index: null }).findings, []);
  // v1 unreadable: feed:freshness speaks, the stats keys freeze.
  assert.deepEqual(evaluateStats({ nowMs: NOW, v1Ok: false, pointer: null, config: statsCfg('on'), index: null }).unjudged, ['feed:stats', 'feed:stats-through', 'feed:stats-days']);
  // On with the pointer and a clean index: nothing.
  const clean = evaluateStats({ nowMs: NOW, v1Ok: true, pointer: POINTER, config: statsCfg('on', true), index: statsIndex('2026-10-10') });
  assert.deepEqual([clean.findings, clean.unjudged], [[], []]);
});

test('evaluateStats: through behind the last frozen day by more than 3 days (history on), missing days, an unreadable index', () => {
  // NOW is 2026-10-22: the last frozen day is 10-11, the line 10-08.
  const at = (through: string | null, history = true) => keys(evaluateStats({ nowMs: NOW, v1Ok: true, pointer: POINTER, config: statsCfg('on', history), index: statsIndex(through) }).findings);
  assert.deepEqual(at('2026-10-08'), []);
  assert.deepEqual(at('2026-10-07'), ['feed:stats-through']);
  assert.deepEqual(at(null), ['feed:stats-through']);
  assert.deepEqual(at(null, false), [], 'the builder is off: no year files expected');
  // A clock Date cannot format (beyond ±8.64e15 ms) leaves the rule unjudged instead of a RangeError.
  const odd = evaluateStats({ nowMs: 9e15, v1Ok: true, pointer: POINTER, config: statsCfg('on', true), index: statsIndex(null) });
  assert.deepEqual([odd.findings, odd.unjudged], [[], ['feed:stats-through']]);
  const t = evaluateStats({ nowMs: NOW, v1Ok: true, pointer: POINTER, config: statsCfg('on', true), index: statsIndex('2026-10-01') }).findings[0]!;
  assert.deepEqual([t.severity, t.class, t.check], ['P3', 'maintenance', null]);
  assert.equal(mayTurnRed(t.class), false);
  const d = evaluateStats({ nowMs: NOW, v1Ok: true, pointer: POINTER, config: statsCfg('shadow'), index: statsIndex(null, ['2026-09-01', '2026-09-02']) });
  assert.deepEqual(keys(d.findings), ['feed:stats-days']);
  assert.match(d.findings[0]!.text, /2 missing day\(s\): 2026-09-01, 2026-09-02/);
  assert.match(d.findings[0]!.text, /today counts only 30 min after 00:00 UTC/, 'derive publishes the day in progress empty before that');
  const u = evaluateStats({ nowMs: NOW, v1Ok: true, pointer: POINTER, config: statsCfg('on', true), index: { ok: false, message: 'HTTP 404 after 4 attempt(s)' } });
  assert.deepEqual([u.findings, u.unjudged], [[], ['feed:stats-through', 'feed:stats-days']]);
  assert.match(u.notes.join(), /index\.json unreadable \(HTTP 404/);
});

test('readStatsConfig and statsPointerOf: anything unreadable is off; the pointer from the raw v1 JSON', () => {
  const committed = readStatsConfig(readFileSync(STATS_CONFIG_PATH, 'utf8'));
  assert.equal(committed.message, null, 'the committed providers/stats.json reads cleanly');
  assert.deepEqual(readStatsConfig('{"derive_publish":"on","history_enabled":true}'), { mode: 'on', history: true, message: null });
  assert.equal(readStatsConfig('{"derive_publish":"loud"}').mode, 'off');
  assert.match(readStatsConfig('{').message!, /unreadable/);
  assert.deepEqual(statsPointerOf({ stats: { path: 'v1/stats/index.json', head_seq: 9 } }), { path: 'v1/stats/index.json', headSeq: 9 });
  assert.equal(statsPointerOf({}), null);
  assert.equal(statsPointerOf(null), null);
});

test('collect: the stats index is read only when the v1 manifest points at it; evaluateFeed judges it', async () => {
  const files = (stats: string) => (p: string): string => (p === STATS_CONFIG_PATH ? stats : readFileSync(p, 'utf8'));
  const c = clock();
  const w = world([
    [MANIFEST_V1_URL, () => json({ ...v1Manifest(NOW - MIN), stats: { path: 'v1/stats/index.json', url: STATS_INDEX_URL, head_seq: 7, format: 1 } })],
    [STATS_INDEX_URL, () => json({ format: 1, through: null, missing_days: ['2026-09-01'], days: [] })],
  ]);
  const inputs = await collect({ env: ENV, fetchImpl: w.fetchImpl, now: c.now, sleep: c.sleep, readFile: files('{"derive_publish":"on","history_enabled":true}') });
  assert.deepEqual(inputs.stats?.pointer, { path: 'v1/stats/index.json', headSeq: 7 });
  assert.ok(w.calls.some((x) => x.url === STATS_INDEX_URL));
  assert.deepEqual(keys(evaluateFeed(inputs).findings), ['feed:stats-days', 'feed:stats-through']);
  assert.match(evaluateFeed(inputs).summary, / stats=on pointer /);
  // No pointer: the index is not asked for.
  const c2 = clock();
  const w2 = world();
  const off = await collect({ env: ENV, fetchImpl: w2.fetchImpl, now: c2.now, sleep: c2.sleep, readFile: files('{"derive_publish":"shadow","history_enabled":false}') });
  assert.equal(off.stats?.pointer, null);
  assert.ok(!w2.calls.some((x) => x.url === STATS_INDEX_URL));
  assert.deepEqual(evaluateFeed(off).findings, []);
});

// --- feed:writer-queue (SHLTR-149) ---

const q = (id: number, workflow: string, state: 'holding' | 'waiting' | 'approaching' | 'refused' | 'stale', minAgo = 1) => ({ id, workflow, event: 'workflow_dispatch', created: ISO(NOW - minAgo * MIN), state });

test('feed:writer-queue: more than 3 writer runs queued is P2; 3 is not; the manifest past 15 min while any waits is P2; ghosts and refused runs never count', () => {
  const judge = (queue: ReturnType<typeof q>[], generatedMs = NOW - MIN, v2 = okRead(NOW - MIN)) => evaluateWriterQueue({ nowMs: NOW, writerQueue: { ok: true, queue }, v1: okRead(generatedMs), v2 });
  const holder = q(1, 'aggregate.yml', 'holding', 2);
  // The steady worst case the gates allow: 2 gated runs and aggregate's own.
  assert.deepEqual(judge([holder, q(2, 'aggregate.yml', 'waiting'), q(3, 'backfill.yml', 'waiting'), q(4, 'backfill.yml', 'approaching')]).findings, []);
  const burst = judge([holder, q(2, 'aggregate.yml', 'waiting', 9), q(3, 'backfill.yml', 'waiting', 8), q(4, 'backfill.yml', 'waiting', 7), q(5, 'derive.yml', 'approaching', 6)]).findings;
  assert.deepEqual(burst.map((f) => [f.key, f.rule, f.board, f.severity, f.class, f.check, f.sinceMs, f.members]), [
    ['feed:writer-queue', 'feed:writer-queue', 'feed', 'P2', 'symptom', 'gh-feed', NOW - 9 * MIN, ['aggregate', 'backfill', 'backfill', 'derive']],
  ]);
  assert.equal(
    burst[0]!.text,
    '4 writer run(s) wait for the earthquakes-feed-writer group (aggregate #2 waiting, backfill #3 waiting, backfill #4 waiting, derive #5 approaching; holding: aggregate #1 holding), live manifest generated 60 s ago: every aggregate run (the live feed) waits behind them; over 3 queued: a burst of dispatches got past the gates (force=true, or a gate that misread the queue); cancel the surplus (gh run cancel <id>) and pace dispatches (README.md "Writer group")',
  );
  assert.ok(mayTurnRed(burst[0]!.class), 'a P2 symptom: red in its first hour');
  // 16 min old with one aggregate waiting: the queue is why the feed is late, before feed:freshness sees it at 30 min.
  const late = judge([holder, q(2, 'aggregate.yml', 'waiting')], NOW - 16 * MIN).findings;
  assert.deepEqual(late.map((f) => [f.key, f.severity, f.sinceMs]), [['feed:writer-queue', 'P2', NOW - MIN]]);
  assert.match(late[0]!.text, /^1 writer run\(s\) wait .*, live manifest generated 16 min ago: .*; the manifest is past 15 min while writers wait; /);
  // The older of the two manifests counts (v2 signed late).
  assert.equal(judge([holder, q(2, 'aggregate.yml', 'waiting')], NOW - MIN, okRead(NOW - 20 * MIN)).findings.length, 1);
  // Stale with nothing queued is feed:freshness's business, not this rule's; 15 min exactly is not past the line.
  assert.deepEqual(judge([holder], NOW - 40 * MIN).findings, []);
  assert.deepEqual(judge([holder, q(2, 'aggregate.yml', 'waiting')], NOW - 15 * MIN).findings, []);
  const ghosts = [holder, ...[2, 3, 4, 5].map((id) => q(id, 'backfill.yml', 'refused')), q(6, 'derive.yml', 'stale', 60 * 24 * 60), q(7, 'backfill.yml', 'stale', 60 * 24 * 38)];
  assert.deepEqual(judge(ghosts, NOW - 20 * MIN).findings, []);
  // Unread: unjudged, never resolved by a read that failed.
  const unread = evaluateWriterQueue({ nowMs: NOW, writerQueue: { ok: false, message: 'GET /repos/x/actions/runs?status=queued&per_page=100: HTTP 403' }, v1: okRead(NOW), v2: okRead(NOW) });
  assert.deepEqual([unread.findings, unread.unjudged], [[], ['feed:writer-queue']]);
  assert.match(unread.notes.join(), /^writer queue: GET .*HTTP 403$/);
  assert.equal(RULES['feed:writer-queue'].limits['maxQueued'], 3);
  assert.equal(RULES['feed:writer-queue'].limits['staleWithQueueMs'], 15 * MIN);
});

test('feed:writer-queue through collect: the runs and their jobs read from GitHub with the job token; a failed read is unjudged and a watcher member', async () => {
  const runsAt = (status: string) => `${API_REPO}/actions/runs?status=${status}&per_page=100`;
  const run = (id: number, wf: string, minAgo: number) => ({ id, path: `.github/workflows/${wf}`, status: 'in_progress', event: 'workflow_dispatch', created_at: ISO(NOW - minAgo * MIN), repository: { id: REPO_ID }, head_repository: { id: REPO_ID } });
  const c = clock();
  const w = world([
    [runsAt('in_progress'), () => json({ workflow_runs: [run(10, 'aggregate.yml', 3), run(11, 'aggregate.yml', 1), run(12, 'backfill.yml', 1), run(13, 'history.yml', 1)] })],
    [`${API_REPO}/actions/runs/10/jobs?filter=latest&per_page=100`, () => json({ jobs: [{ name: 'aggregate', status: 'in_progress', conclusion: null }] })],
    [`${API_REPO}/actions/runs/11/jobs?filter=latest&per_page=100`, () => json({ jobs: [{ name: 'aggregate', status: 'pending', conclusion: null }] })],
    [`${API_REPO}/actions/runs/12/jobs?filter=latest&per_page=100`, () => json({ jobs: [{ name: 'gate', status: 'completed', conclusion: 'success' }, { name: 'backfill', status: 'pending', conclusion: null }] })],
    [MANIFEST_V1_URL, () => json(v1Manifest(NOW - 17 * MIN))],
    [MANIFEST_V2_URL, () => json(v2Envelope(NOW - 17 * MIN))],
  ]);
  const inputs = await collect({ readFile: switchesOff, env: ENV, fetchImpl: w.fetchImpl, now: c.now, sleep: c.sleep });
  assert.ok(inputs.writerQueue?.ok);
  const r = evaluateFeed(inputs);
  assert.deepEqual(r.findings.map((f) => [f.key, f.members]), [['feed:writer-queue', ['aggregate', 'backfill']]]);
  assert.match(r.summary, / writer-queue=2 queued$/);
  assert.equal(w.calls.filter((x) => x.url.includes('/runs/13/')).length, 0, 'history is no writer');
  for (const call of w.calls.filter((x) => x.url.includes('/actions/runs'))) assert.equal(call.auth, `Bearer ${TOKEN}`);
  // The listing fails: unjudged, and watcher:feed-github names it.
  const c2 = clock();
  const broken = world([[/\/actions\/runs\?status=/, () => json({ message: 'Resource not accessible by integration' }, 403)]]);
  const r2 = evaluateFeed(await collect({ readFile: switchesOff, env: ENV, fetchImpl: broken.fetchImpl, now: c2.now, sleep: c2.sleep }));
  assert.deepEqual(r2.unjudged, ['feed:writer-queue']);
  assert.deepEqual(r2.findings.map((f) => [f.key, f.members]), [['watcher:feed-github', ['writer-queue']]]);
  assert.match(r2.findings[0]!.text, /^feed:writer-queue not judged this run: .*: the writer queue: GET \/repos\/TheShelterApp\/earthquakes-feed\/actions\/runs\?status=queued&per_page=100: HTTP 403$/);
});

test('feed:writer-queue: a queue read in part can open the row; when it shows no problem the key is unjudged, never cleared', async () => {
  const judge = (queue: ReturnType<typeof q>[]) => evaluateWriterQueue({ nowMs: NOW, writerQueue: { ok: true, queue, truncated: true, foreign: [] }, v1: okRead(NOW - MIN), v2: okRead(NOW - MIN) });
  const quiet = judge([q(1, 'aggregate.yml', 'holding')]);
  assert.deepEqual([quiet.findings, quiet.unjudged], [[], ['feed:writer-queue']]);
  assert.match(quiet.notes.join(), /more open runs than were read/);
  // 250 open backfill runs of this repository through collect: P2 on the runs that were read.
  const listed = Array.from({ length: 250 }, (_, i) => ({ id: 1249 - i, path: '.github/workflows/backfill.yml', status: 'queued', event: 'workflow_dispatch', created_at: ISO(NOW - MIN), repository: { id: REPO_ID }, head_repository: { id: REPO_ID } }));
  const queued = (runs: typeof listed, overcount = 0) => world([
    [/\/actions\/runs\?status=queued&/, (url) => {
      const u = new URL(url);
      const all = runs.filter((r) => !u.searchParams.has('event') || r.event === u.searchParams.get('event'));
      const from = (Number(u.searchParams.get('page') ?? 1) - 1) * 100;
      return json({ total_count: all.length + overcount, workflow_runs: all.slice(from, from + 100) });
    }],
    [/\/actions\/runs\/\d+\/jobs\?/, () => json({ jobs: [{ name: 'gate', status: 'completed', conclusion: 'success' }, { name: 'backfill', status: 'pending', conclusion: null }] })],
  ]);
  const judged = async (w: ReturnType<typeof world>) => {
    const c = clock();
    return evaluateFeed(await collect({ readFile: switchesOff, env: ENV, fetchImpl: w.fetchImpl, now: c.now, sleep: c.sleep }));
  };
  const flood = await judged(queued(listed));
  assert.deepEqual([flood.findings.map((f) => [f.key, f.severity]), flood.unjudged], [[['feed:writer-queue', 'P2']], []]);
  assert.match(flood.findings[0]!.text, /^at least 100 writer run\(s\) wait /);
  // The same runs of a fork's pull requests: no row; the log says what was not counted.
  const forks = await judged(queued(listed.map((r) => ({ ...r, event: 'pull_request', head_repository: { id: 7 } }))));
  assert.deepEqual([forks.findings, forks.unjudged], [[], []]);
  assert.match(forks.notes.join('\n'), /writer queue: 100 open run\(s\) not counted, neither scheduled nor dispatched in this repository: /);
  // One run waits and the count says two: judged, no row.
  const counted = await judged(queued(listed.slice(0, 1), 1));
  assert.deepEqual([counted.findings, counted.unjudged], [[], []]);
  // More dispatched runs of other workflows than are read: unjudged, and the watcher says so.
  const other = await judged(queued(Array.from({ length: 301 }, (_, i) => ({ ...listed[0]!, id: 5000 - i, path: '.github/workflows/history.yml' }))));
  assert.deepEqual([other.findings.map((f) => [f.key, f.members]), other.unjudged], [[['watcher:feed-github', ['writer-queue']]], ['feed:writer-queue']]);
  assert.match(other.findings[0]!.text, /^feed:writer-queue not judged this run: .*: the writer queue: more open runs than were read$/);
});

// ---------------------------------------------------------------------------------------------------------------------
// The state store (storage phase 3): feed:state-shadow, feed:state-gc, feed:state-backup, feed:state-budget,
// feed:repo-growth.

test('feed:state-shadow: a state step not ok in the newest markers of the last 2 h is P2; none that young is unjudged; the store off is a note', () => {
  const m = (agoMs: number, hydrate: Record<string, unknown>, persist?: Record<string, unknown>) => ({ createdAtMs: NOW - agoMs, runId: 7, steps: { hydrate, ...(persist ? { persist } : {}) } });
  const ok = { ok: true, summary: 'identical' };
  const clean = evaluateStateShadow({ ok: true, markers: [m(MIN, ok, ok), m(6 * MIN, ok, ok)] }, NOW);
  assert.deepEqual([clean.findings, clean.unjudged], [[], []]);
  const bad = evaluateStateShadow({ ok: true, markers: [m(MIN, ok, ok), m(6 * MIN, { ok: false, summary: '1 MISMATCH(ES) with the checkout' }, { ok: false, summary: 'failed: PUT: HTTP 429 budget' })] }, NOW);
  assert.deepEqual(bad.findings.map((f) => [f.key, f.severity, f.members, f.sinceMs]), [['feed:state-shadow', 'P2', ['hydrate', 'persist'], NOW - 6 * MIN]]);
  // Storage phase 3b: each is a feed run that stopped before its push (the store holds the only copy of the event map).
  assert.match(bad.findings[0]!.text, /^hydrate \(run 7, .*\): 1 MISMATCH\(ES\) with the checkout \(\+1 more\): the feed run stopped at the state store before its push \(phase 3b/);
  assert.equal(RULES['feed:state-shadow'].title, 'feed run stopped at the state store');
  // A stale feed whose runs stop at the store says so first in its freshness row (the one the owner is told about).
  const stale = { ok: true as const, generatedMs: NOW - 40 * MIN, staleAfterMs: 30 * MIN };
  const shadowBad = { ok: true as const, markers: [m(6 * MIN, { ok: false, summary: 'failed: batchGet: HTTP 503 after 4 attempt(s)', error_kind: 'transport' })] };
  const both = evaluateFeed(healthyInputs({ v1: stale, v2: stale, stateShadow: shadowBad }));
  const fresh = both.findings.find((f) => f.key === 'feed:freshness')!;
  assert.match(fresh.text, /^the newest feed runs stopped at the state store \(feed:state-shadow\): live manifest is 40 min stale .*the state store/);
  assert.ok(both.findings.some((f) => f.key === 'feed:state-shadow'));
  assert.match(evaluateFeed(healthyInputs({ v1: stale, v2: stale })).findings.find((f) => f.key === 'feed:freshness')!.text, /^live manifest is 40 min stale/, 'no state row: as before');
  // An older failure the newest run got past (the hold is 2 h) is still a state row, but the stale feed has another
  // cause (a Pages outage, say): its freshness row does not blame the store.
  const recovered = { ok: true as const, markers: [m(MIN, ok, ok), m(40 * MIN, { ok: false, summary: 'failed: batchGet: HTTP 503', error_kind: 'transport' })] };
  assert.equal(evaluateStateShadow(recovered, NOW).newestFailed, false);
  assert.equal(evaluateStateShadow(shadowBad, NOW).newestFailed, true);
  const pages = evaluateFeed(healthyInputs({ v1: stale, v2: stale, stateShadow: recovered }));
  assert.ok(pages.findings.some((f) => f.key === 'feed:state-shadow'));
  assert.match(pages.findings.find((f) => f.key === 'feed:freshness')!.text, /^live manifest is 40 min stale/);
  // derive-publish's re-hydrate (hydrate-publish.json, after the push) counts as any state step; a stray file of the
  // artifact that is no state step does not.
  const publish = evaluateStateShadow({ ok: true, markers: [{ createdAtMs: NOW - MIN, runId: 8, steps: { hydrate: ok, persist: ok, 'hydrate-publish': { step: 'hydrate', ok: false, summary: 'failed: batchGet: HTTP 429 budget' }, other: { ok: false } } }] }, NOW);
  assert.deepEqual(publish.findings.map((f) => [f.key, f.members]), [['feed:state-shadow', ['hydrate-publish']]]);
  assert.match(publish.findings[0]!.text, /^hydrate-publish \(run 8, /);
  assert.equal(publish.newestFailed, true);
  // Since 3b nothing covers a run the store stopped: a symptom on the feed's path, not a lost redundancy.
  assert.deepEqual([RULES['feed:state-shadow'].class, RULES['feed:state-shadow'].check], ['symptom', 'gh-feed']);
  assert.deepEqual(evaluateStateShadow({ ok: true, markers: [m(3 * HOUR, { ok: false, summary: 'old' })] }, NOW).unjudged, ['feed:state-shadow']);
  const off = evaluateStateShadow({ ok: true, markers: [m(MIN, { ok: true, off: true, summary: 'off' }, { ok: true, off: true })] }, NOW);
  assert.deepEqual(off.findings, []);
  assert.match(off.notes.join(), /the store off in 2 step\(s\)/);
  assert.deepEqual(evaluateStateShadow({ ok: false, message: 'HTTP 500' }, NOW).unjudged, ['feed:state-shadow']);
});

test('collect: a state marker from an untrusted run (a pull request\'s, say) is passed over for the newest trusted one', async () => {
  const c = clock();
  const zipJson = (files: Record<string, unknown>) => new Response(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [`${k}.json`, strToU8(JSON.stringify(v))]))));
  const wr = (id: number) => ({ id, repository_id: REPO_ID, head_repository_id: REPO_ID, head_branch: 'main' });
  const w = world([
    // A forged state-backup marker (newest today) from a pull_request run of a modified state-backup.yml, newer than
    // the real one, which is 9 days behind.
    [`${API_REPO}/actions/artifacts?name=state-backup&per_page=100&page=1`, () => json({ artifacts: [
      { id: 950, name: 'state-backup', created_at: ISO(NOW - MIN), expired: false, workflow_run: wr(9500) },
      { id: 903, name: 'state-backup', created_at: ISO(NOW - HOUR), expired: false, workflow_run: wr(9030) },
    ] })],
    [`${API_REPO}/actions/runs/9500`, () => json(trustedRunJson(9500, 'state-backup.yml', { event: 'pull_request' }))],
    [`${API_REPO}/actions/artifacts/950/zip`, () => zipJson({ 'state-backup': { ok: true, newest: '2026-10-22' } })],
    [`${API_REPO}/actions/artifacts/903/zip`, () => zipJson({ 'state-backup': { ok: true, newest: '2026-10-13' } })],
  ]);
  const inputs = await collect({ readFile: switchesOff, env: ENV, fetchImpl: w.fetchImpl, now: c.now, sleep: c.sleep });
  assert.equal(inputs.stateBackup && inputs.stateBackup.ok && inputs.stateBackup.marker!.runId, 9030);
  assert.equal(w.calls.filter((x) => x.url.endsWith('/artifacts/950/zip')).length, 0, 'the forged marker is never downloaded');
  const r = evaluateFeed(inputs);
  assert.deepEqual(r.findings.map((f) => [f.key, f.severity]), [['feed:state-backup', 'P1']]);
});

/** The world with the artifact searches of the state markers and the samples answered by `gh` (the zip of artifact N holds
 *  `files[N]` as JSON files). */
function stateSearchWorld(gh: FakeGitHub, files: Record<number, Record<string, unknown>>) {
  return world([
    [/\/actions\/(?:artifacts\?name=(?:state-|repo-size)|workflows\/|runs\/\d{6}(?:$|\/))/, async (url) => {
      try {
        return json(await gh.get(url.slice(GITHUB_API.length)));
      } catch {
        return json({ message: 'Server Error' }, 500);
      }
    }],
    [/\/actions\/artifacts\/\d\/zip$/, (url) => new Response(zipSync(Object.fromEntries(Object.entries(files[Number(/(\d+)\/zip$/.exec(url)![1])]!).map(([k, v]) => [`${k}.json`, strToU8(JSON.stringify(v))]))))],
  ]);
}
const STATE_KEYS = ['feed:state-shadow', 'feed:state-gc', 'feed:state-backup', 'feed:state-versions', 'feed:repo-growth'];
/** One health run on that world: the judgement and the sample series it wrote, if any. */
async function judgeState(gh: FakeGitHub, files: Record<number, Record<string, unknown>>) {
  const c = clock();
  const w = stateSearchWorld(gh, files);
  const inputs = await collect({ readFile: switchesOff, env: ENV, fetchImpl: w.fetchImpl, now: c.now, sleep: c.sleep });
  const r = evaluateFeed(inputs);
  return { r, found: keys(r.findings), unjudged: r.unjudged.filter((k) => STATE_KEYS.includes(k)), samples: r.samples };
}
const SERIES = { samples: [{ atMs: NOW - 7 * DAY, kb: 6_050_000 }, { atMs: NOW - 22 * HOUR, kb: 6_092_000 }] };
/** This repository's own artifacts: a feed run that stopped at the store, a GC of 20 h ago, a backup 9 days behind, the
 *  samples written 90 health runs ago, and the versions copied through yesterday. */
function ownState(gh: FakeGitHub): Record<number, Record<string, unknown>> {
  gh.artifact('state-shadow', gh.run(100_001, 'aggregate.yml', NOW - 100 * MIN));
  gh.artifact('state-gc', gh.run(100_002, 'state-gc.yml', NOW - 20 * HOUR, { event: 'schedule' }));
  gh.artifact('state-backup', gh.run(100_003, 'state-backup.yml', NOW - 23 * HOUR));
  gh.artifact('repo-size-samples', gh.run(100_004, 'health.yml', NOW - 22 * HOUR));
  gh.artifact('state-versions', gh.run(100_005, 'state-backup.yml', NOW - 23 * HOUR));
  for (let i = 0; i < 90; i++) gh.run(110_000 + i, 'health.yml', NOW - i * 14 * MIN);
  return {
    1: { hydrate: { step: 'hydrate', ok: false, summary: 'failed: HTTP 503' } },
    2: {},
    3: { 'state-backup': { ok: true, newest: '2026-10-13' } },
    4: { 'repo-size': SERIES },
    5: { 'state-versions': versionsMarker() },
  };
}
const STATE_FILES = { 'state-shadow': 'aggregate.yml', 'state-gc': 'state-gc.yml', 'state-backup': 'state-backup.yml', 'state-versions': 'state-backup.yml', 'repo-size-samples': 'health.yml' };
const crowdState = (gh: FakeGitHub, count: number): void =>
  Object.entries(STATE_FILES).forEach(([name, file], i) => gh.crowd(name, file, count, NOW - 90 * MIN - (count - 90) * MIN, 900_000 + i * 10_000));

test('collect: newer artifacts of other runs leave the state rows and the sample series as they are, however many there are', async () => {
  const quiet = new FakeGitHub();
  const plain = await judgeState(quiet, ownState(quiet));
  assert.deepEqual([plain.found, plain.unjudged], [['feed:state-backup', 'feed:state-shadow'], []]);
  assert.equal(byKey(plain.r.findings)['feed:state-backup']!.severity, 'P1');
  assert.deepEqual(plain.samples, { samples: [...SERIES.samples, { atMs: NOW, kb: 6_100_000 }] }, 'the series is extended');
  const crowded = new FakeGitHub();
  const files = ownState(crowded);
  crowdState(crowded, 300);
  const same = await judgeState(crowded, files);
  assert.deepEqual([same.found, same.unjudged, same.samples], [plain.found, [], plain.samples]);
  assert.equal(byKey(same.r.findings)['feed:state-backup']!.severity, 'P1');
  // Past every page of the listing the state markers are found by their workflows' runs; the samples, which only a few
  // of the many health runs upload, are not settled: unjudged, and no new series.
  const flooded = new FakeGitHub();
  const more = ownState(flooded);
  crowdState(flooded, 1_001);
  const r = await judgeState(flooded, more);
  assert.deepEqual([r.found, r.unjudged, r.samples], [['feed:state-backup', 'feed:state-shadow', 'watcher:feed-github'], ['feed:repo-growth'], null]);
  assert.deepEqual(byKey(r.r.findings)['watcher:feed-github']!.members, ['repo-size-samples']);
  assert.ok(!flooded.calls.some((x) => x.includes('/workflows/health.yml/')), 'the health runs are not searched');
});

test('collect: a state marker search that fails or stays unsettled is unjudged, never "none on record"; a settled one with nothing is', async () => {
  const broken = new FakeGitHub();
  const files = ownState(broken);
  broken.fail = /\/runs\/\d+$/;
  const failed = await judgeState(broken, files);
  assert.deepEqual([failed.found, failed.unjudged.sort(), failed.samples], [['watcher:feed-github'], [...STATE_KEYS].sort(), null]);
  assert.deepEqual(byKey(failed.r.findings)['watcher:feed-github']!.members, ['state-shadow', 'state-gc', 'state-backup', 'state-versions', 'repo-size-samples']);
  // Crowded past every page, and more own runs without an artifact than the search reads.
  const unsettled = new FakeGitHub();
  crowdState(unsettled, 1_001);
  for (const [i, file] of ['aggregate.yml', 'state-gc.yml', 'state-backup.yml'].entries()) for (let n = 0; n < 41; n++) unsettled.run(120_000 + i * 100 + n, file, NOW - n * 2 * MIN);
  const open = await judgeState(unsettled, {});
  assert.deepEqual([open.found, open.unjudged.sort(), open.samples], [['watcher:feed-github'], [...STATE_KEYS].sort(), null]);
  assert.match(open.r.notes.join('\n'), /state backup: marker unreadable \(state-backup: the listing holds too many artifacts of other runs/);
  // Only artifacts of other runs, all of them read: there is none, and a first series is started.
  const none = new FakeGitHub();
  crowdState(none, 300);
  const empty = await judgeState(none, {});
  assert.deepEqual([empty.found, empty.samples], [['feed:state-backup', 'feed:state-gc', 'feed:state-versions'], { samples: [{ atMs: NOW, kb: 6_100_000 }] }]);
});

test('the state markers\' search looks as far back as their workflows keep them', () => {
  for (const key of ['feed:state-gc', 'feed:state-backup', 'feed:state-versions'] as const) {
    const { artifact, workflows, retentionMs } = RULES[key].limits as { artifact: string; workflows: string[]; retentionMs: number };
    const yml = readFileSync(new URL(`../.github/workflows/${workflows[0]}`, import.meta.url), 'utf8');
    assert.match(yml, new RegExp(`name: ${artifact}\\n(?: {10}.*\\n)*? {10}retention-days: ${retentionMs / DAY}\\n`), key);
  }
});

test('feed:state-gc and feed:state-backup: a GC older than 3 days or none is P2; the newest daily state past 36 h is P2, past 7 days P1', () => {
  const gc = (ageMs: number, json: unknown = { ok: true, hold: null, unverified: 0 }) => evaluateStateGc({ ok: true, marker: { createdAtMs: NOW - ageMs, runId: 3, json } }, NOW);
  assert.deepEqual(gc(2 * DAY).findings, []);
  const stale = gc(4 * DAY);
  assert.deepEqual(stale.findings.map((f) => [f.key, f.severity, f.sinceMs]), [['feed:state-gc', 'P2', NOW - DAY]]);
  assert.match(evaluateStateGc({ ok: true, marker: null }, NOW).findings[0]!.text, /^no completed state GC run on record/);
  const backup = (newest: string | null) => evaluateStateBackup({ ok: true, marker: { createdAtMs: NOW - HOUR, runId: 1, json: { ok: true, newest } } }, NOW);
  assert.deepEqual(backup('2026-10-22').findings, []);
  assert.deepEqual(backup('2026-10-20').findings.map((f) => [f.key, f.severity]), [['feed:state-backup', 'P2']]);
  assert.deepEqual(backup('2026-10-14').findings.map((f) => [f.key, f.severity]), [['feed:state-backup', 'P1']]);
  assert.deepEqual([backup(null).findings, backup(null).unjudged], [[], []]);
  // A marker that names no day (no generation yet, or the store off at its run) is aged by its own date on the same
  // lines: later runs that fail write no marker, so it must not mute the row for the artifact's 90 days.
  const nullMarker = (ageMs: number, off = false) => evaluateStateBackup({ ok: true, marker: { createdAtMs: NOW - ageMs, runId: 1, json: { ok: true, newest: null, first_missing: null, ...(off ? { off: true } : {}) } } }, NOW);
  assert.deepEqual(nullMarker(30 * HOUR).findings, []);
  assert.match(nullMarker(30 * HOUR, true).notes.join(), /the state store was off at its run/);
  assert.deepEqual(nullMarker(40 * HOUR).findings.map((f) => [f.key, f.severity, f.sinceMs]), [['feed:state-backup', 'P2', NOW - 40 * HOUR + 36 * HOUR]]);
  assert.deepEqual(nullMarker(8 * DAY).findings.map((f) => [f.key, f.severity]), [['feed:state-backup', 'P1']]);
  assert.match(nullMarker(8 * DAY).findings[0]!.text, /names no backed-up day \(no generation before a midnight yet\) and no run has completed since/);
  assert.match(evaluateStateBackup({ ok: true, marker: null }, NOW).findings[0]!.text, /^no completed state backup on record/);
  assert.deepEqual(evaluateStateBackup({ ok: false, message: 'x' }, NOW).unjudged, ['feed:state-backup']);
});

test('feed:state-gc: a held newest run, or more than 500 old blobs without a verified copy, is P2', () => {
  const gc = (json: unknown) => evaluateStateGc({ ok: true, marker: { createdAtMs: NOW - HOUR, runId: 3, json } }, NOW);
  const rows = (json: unknown) => gc(json).findings.map((f) => [f.key, f.severity, f.members, f.sinceMs]);
  assert.deepEqual(rows({ hold: 'there is no state-versions marker', unverified: null }), [['feed:state-gc', 'P2', ['hold'], NOW - HOUR]]);
  assert.match(gc({ hold: 'there is no state-versions marker' }).findings[0]!.text, /^the newest state GC run \(3\) was held: there is no state-versions marker/);
  assert.deepEqual(rows({ hold: null, unverified: 500 }), []);
  assert.deepEqual(rows({ hold: null, unverified: 501 }), [['feed:state-gc', 'P2', ['unverified'], NOW - HOUR]]);
  assert.deepEqual(rows({ hold: 'x', unverified: 501 }).map((r) => r[2]), [['hold', 'unverified']]);
  // A marker from before these fields, one of a store that is off, and one that is no object are judged by their age.
  for (const json of [{ ok: true, deleted: 0 }, { ok: true, off: true }, null, 'x']) assert.deepEqual(rows(json), [], JSON.stringify(json));
  assert.deepEqual(evaluateStateGc({ ok: false, message: 'x' }, NOW).unjudged, ['feed:state-gc']);
});

test('feed:state-versions: the copied versions over 36 h behind are P2, over 7 days P1, not while a young marker sealed days; a failed restore check is P1, missing versions P2', () => {
  const judge = (over: Record<string, unknown> = {}, ageMs = HOUR, now = NOW) => evaluateStateVersions({ ok: true, marker: { createdAtMs: now - ageMs, runId: 9, json: versionsMarker(over) } }, now);
  const rows = (r: ReturnType<typeof judge>) => r.findings.map((f) => [f.key, f.severity, f.members, f.sinceMs]);
  const end = (day: string): number => Date.parse(`${day}T00:00:00Z`) + DAY;
  assert.deepEqual([judge().findings, judge().unjudged], [[], []]);
  assert.match(judge().notes.join(), /copied through 2026-10-21, 0 day\(s\) pending/);
  // NOW is 2026-10-22T12:17Z: 2026-10-20 ended a little over 36 h ago.
  const idle = { sealed: [], through: '2026-10-20' };
  assert.deepEqual(judge(idle, HOUR, NOW - HOUR).findings, []);
  assert.deepEqual(rows(judge(idle)), [['feed:state-versions', 'P2', ['behind'], end('2026-10-20') + 36 * HOUR]]);
  assert.deepEqual(rows(judge({ sealed: [], through: '2026-10-13' })), [['feed:state-versions', 'P1', ['behind'], end('2026-10-13') + 36 * HOUR]]);
  assert.match(judge({ ...idle, failed: '2026-10-21: GraphQL: HTTP 502' }).findings[0]!.text, /the newest run failed: 2026-10-21: GraphQL: HTTP 502/);
  // A backlog worked through 12 days a run: nothing to report while the runs go on, and the age counts once they stop.
  const backlog = { sealed: ['2026-10-02', '2026-10-03'], through: '2026-10-03', pending_days: 18 };
  assert.deepEqual(judge(backlog).findings, []);
  assert.match(judge(backlog).notes.join(), /catching up \(2 day\(s\) in the newest run\)/);
  assert.deepEqual(rows(judge(backlog, 25 * HOUR)).map((r) => r[1]), ['P1']);
  // No day yet: judged from the first one.
  assert.deepEqual(rows(judge({ through: null, sealed: [], first_day: '2026-10-01' })).map((r) => r[1]), ['P1']);
  assert.deepEqual(rows(judge({ restore_check: { day: '2026-10-21', ok: false, error: '1 of 46 blob(s) could not be read' } })), [['feed:state-versions', 'P1', ['restore-check'], NOW - HOUR]]);
  assert.deepEqual(rows(judge({ missing_blobs: 2 })), [['feed:state-versions', 'P2', ['missing'], NOW - HOUR]]);
  assert.deepEqual(rows(judge({ ...backlog, missing_blobs: 2 })).map((r) => [r[1], r[2]]), [['P2', ['missing']]], 'also while catching up');
  assert.match(evaluateStateVersions({ ok: true, marker: null }, NOW).findings[0]!.text, /^no versions of the state on record in Releases/);
  assert.match(judge({ through: 'x' }).findings[0]!.text, /names no day/);
  assert.deepEqual(evaluateStateVersions({ ok: false, message: 'x' }, NOW).unjudged, ['feed:state-versions']);
});

test('feed:state-budget: a ceiling over 60 % (the background lane\'s line) is P2 (the Worker\'s snapshot shape); an answer without used counters and ceilings is unjudged', () => {
  // The answer exactly as state/src/budget.js snapshot() writes it.
  const snap = (used: { class_a: number; class_b: number; bytes_written: number }, stored: number) => ({
    day: '2026-10-22',
    used: { ...used, requests: 400, refused: 0 },
    stored_bytes: stored,
    stored_seeded_at: '2026-10-21T03:00:00.000Z',
    gc_pass_open: false,
    ceilings: { class_a: 20_000, class_b: 200_000, bytes_written: 2 ** 30, stored_bytes: 6 * 2 ** 30 },
  });
  const r = evaluateStateBudget({ ok: true, json: snap({ class_a: 15_000, class_b: 1_000, bytes_written: 1e6 }, 1e9) });
  assert.deepEqual(r.unjudged, []);
  assert.deepEqual(r.findings.map((f) => [f.key, f.severity, f.members]), [['feed:state-budget', 'P2', ['class_a']]]);
  assert.match(r.findings[0]!.text, /class_a 75 % \(15000 of 20000\)/);
  const full = evaluateStateBudget({ ok: true, json: snap({ class_a: 1, class_b: 1, bytes_written: 1 }, 5 * 2 ** 30) });
  assert.deepEqual(full.findings.map((f) => [f.severity, f.members]), [['P1', ['stored_bytes']]], 'stored bytes are judged against the top-level estimate, P1 over 80 %');
  assert.match(full.findings[0]!.text, /the stored bytes are over 80 % and only GC lowers them/);
  const stored = (share: number) => evaluateStateBudget({ ok: true, json: snap({ class_a: 1, class_b: 1, bytes_written: 1 }, share * 6 * 2 ** 30) }).findings.map((f) => f.severity);
  assert.deepEqual([stored(0.59), stored(0.79), stored(0.81)], [[], ['P2'], ['P1']]);
  assert.deepEqual(evaluateStateBudget({ ok: true, json: snap({ class_a: 18_000, class_b: 1, bytes_written: 1 }, 1) }).findings.map((f) => f.severity), ['P2'], 'a daily ceiling starts again at 00:00 UTC');
  const calm = evaluateStateBudget({ ok: true, json: snap({ class_a: 1, class_b: 1, bytes_written: 1 }, 1) });
  assert.deepEqual([calm.findings, calm.unjudged], [[], []]);
  assert.match(calm.notes[0]!, /^state budget 2026-10-22: /);
  assert.deepEqual(evaluateStateBudget({ ok: true, json: { counters: { classA: 1 }, ceilings: { classA: 20_000 } } }).unjudged, ['feed:state-budget'], 'the old shape is not read');
  assert.deepEqual(evaluateStateBudget({ ok: true, json: { a: 1 } }).unjudged, ['feed:state-budget']);
});

test('feed:state-budget: a newest aggregate run that waited for the write pace is P2 under 192 MiB; a run that ingested clears it', () => {
  const MiB = 1024 * 1024;
  const snap = (written: number) => ({ day: '2027-01-05', used: { class_a: 1, class_b: 1, bytes_written: written, requests: 1, refused: 0 }, stored_bytes: 1, ceilings: { class_a: 20_000, class_b: 200_000, bytes_written: 2 ** 30, stored_bytes: 6 * 2 ** 30 } });
  const budget = { ok: true as const, json: snap(100 * MiB) };
  const waited = { step: 'hydrate', ok: true, summary: 's', pace: { hold: true, written: 100 * MiB, line: 99 * MiB, since: '2027-01-05T09:35:12.000Z' } };
  const ingested = { step: 'hydrate', ok: true, summary: 's', pace: { hold: false } };
  // derive.yml's hydrate, and one from before the field: no `pace`.
  const silent = { step: 'hydrate', ok: true, summary: 's' };
  const at = (age: number, hydrate: object, runId = 9) => ({ createdAtMs: NOW - age, runId, steps: { hydrate, persist: { ok: true } } });
  const judge = (...markers: ReturnType<typeof at>[]) => evaluateStateBudget(budget, { ok: true, markers }, NOW);

  const held = judge(at(6 * MIN, ingested), at(MIN, waited, 12));
  assert.deepEqual(held.findings.map((f) => [f.key, f.severity, f.members]), [['feed:state-budget', 'P2', ['pace']]]);
  assert.match(held.findings[0]!.text, /^the newest aggregate run \(run 12, [^)]+\) waited for the state store's write pace: 100 MiB written, line 99 MiB: it ingested nothing, and no run has ingested since 2027-01-05T09:35:12\.000Z \(state\/README\.md\)$/);
  // Over 192 MiB as well: one member.
  assert.deepEqual(evaluateStateBudget({ ok: true, json: snap(200 * MiB) }, { ok: true, markers: [at(MIN, waited)] }, NOW).findings[0]!.members, ['pace']);
  assert.deepEqual(judge(at(6 * MIN, waited), at(MIN, ingested)).findings, [], 'a run that ingested');
  assert.equal(judge(at(6 * MIN, waited), at(MIN, silent)).findings.length, 1, 'a marker that says nothing of the pace clears nothing');
  assert.deepEqual(judge(at(MIN, silent)).findings, [], 'an older marker');
  assert.deepEqual(judge(at(3 * HOUR, waited)).findings, [], 'too old to say');
  // Markers that could not be read resolve nothing; what the budget itself shows is still reported.
  const unread = { ok: false as const, message: 'HTTP 500' };
  assert.deepEqual([evaluateStateBudget(budget, unread, NOW).findings, evaluateStateBudget(budget, unread, NOW).unjudged], [[], ['feed:state-budget']]);
  assert.deepEqual(evaluateStateBudget({ ok: true, json: snap(200 * MiB) }, unread, NOW).findings.map((f) => f.members), [['pace']]);
  // watcher:feed-github names what the unread markers leave unjudged: the budget's row only when the budget was read
  // (an unreadable one is watcher:feed-state's to report).
  const watcher = (stateBudget: NonNullable<FeedInputs['stateBudget']>) => evaluateFeed(healthyInputs({ stateBudget, stateShadow: unread })).findings.find((f) => f.key === 'watcher:feed-github')!.text;
  assert.match(watcher(budget), /^feed:state-shadow, feed:state-budget not judged this run: .*the state-shadow markers: HTTP 500$/);
  assert.match(watcher({ ok: false, message: 'HTTP 503' }), /^feed:state-shadow not judged this run: /);

  const feed = evaluateFeed(healthyInputs({ stateBudget: budget, stateShadow: { ok: true, markers: [at(MIN, waited)] } }));
  assert.deepEqual(feed.findings.filter((f) => f.key === 'feed:state-budget').map((f) => f.members), [['pace']]);
});

test('feed:state-budget: a refusal on the critical lane is P1; this Worker over 10,000 requests a day is a member', () => {
  const snap = (used: Record<string, number>) => ({
    day: '2026-11-16',
    used: { class_a: 10, class_b: 10, bytes_written: 10, requests: 400, refused: 0, refused_critical: 0, ref_conflicts: 0, ...used },
    stored_bytes: 10,
    meta_bytes: 0,
    lanes: { critical: 0.95, background: 0.6 },
    stored_seeded_at: null,
    gc_pass_open: false,
    ceilings: { class_a: 20_000, class_b: 200_000, bytes_written: 2 ** 30, stored_bytes: 6 * 2 ** 30 },
  });
  assert.deepEqual(evaluateStateBudget({ ok: true, json: snap({}) }).findings, []);
  const critical = evaluateStateBudget({ ok: true, json: snap({ refused: 3, refused_critical: 1 }) });
  assert.deepEqual(critical.findings.map((f) => [f.key, f.severity, f.members]), [['feed:state-budget', 'P1', ['critical']]]);
  assert.match(critical.findings[0]!.text, /1 request\(s\) of the feed itself/);
  const collided = evaluateStateBudget({ ok: true, json: snap({ reflog_collisions: 1 }) });
  assert.deepEqual(collided.findings.map((f) => [f.severity, f.members]), [['P1', ['reflog']]]);
  assert.match(collided.findings[0]!.text, /reflog slot already taken/);
  const busy = evaluateStateBudget({ ok: true, json: snap({ requests: 12_000, class_a: 13_000 }) });
  assert.deepEqual(busy.findings.map((f) => [f.severity, f.members]), [['P2', ['class_a', 'requests']]]);
  // A protocol-1 Worker (no refused_critical) is judged as before.
  const old = snap({});
  delete (old.used as Record<string, number>).refused_critical;
  assert.deepEqual(evaluateStateBudget({ ok: true, json: old }).findings, []);
});

test('feed:state-quota: a 1027 or a platform 429 on health\'s budget read, or a quota step in a recent marker, is P1', () => {
  assert.equal(quotaOf({ ok: false, message: 'x', status: 429, body: 'error code: 1027' }), '1027');
  assert.equal(quotaOf({ ok: false, message: 'x', status: 503, body: '<title>Error 1027</title>' }), '1027');
  assert.equal(quotaOf({ ok: false, message: 'x', status: 429, body: 'Too Many Requests' }), '429');
  assert.equal(quotaOf({ ok: false, message: 'x', status: 429, body: '{"error":"budget","ceiling":"class_a"}' }), null, 'the Worker\'s own budget');
  assert.equal(quotaOf({ ok: false, message: 'x', status: 502, body: 'bad gateway' }), null);
  assert.equal(quotaOf({ ok: false, message: 'no token' }), null);
  const fromBudget = evaluateStateQuota({ stateBudget: { ok: false, message: 'x', status: 429, body: 'error code: 1027' }, stateShadow: null }, NOW);
  assert.deepEqual(fromBudget.findings.map((f) => [f.key, f.severity, f.sinceMs]), [['feed:state-quota', 'P1', NOW]]);
  const marker = (ageMs: number, kind: string) => ({ createdAtMs: NOW - ageMs, runId: 7, steps: { hydrate: { ok: false, summary: 'failed: error 1027', error_kind: kind } } });
  const shadow = (ms: unknown[]) => ({ ok: true as const, markers: ms as never });
  const fromMarker = evaluateStateQuota({ stateBudget: { ok: true, json: {} }, stateShadow: shadow([marker(HOUR, 'quota'), marker(3 * HOUR, 'quota')]) }, NOW);
  assert.deepEqual(fromMarker.findings.map((f) => [f.key, f.sinceMs]), [['feed:state-quota', NOW - HOUR]], 'only markers within 2 h');
  assert.match(fromMarker.findings[0]!.text, /^hydrate of run 7/);
  assert.deepEqual(evaluateStateQuota({ stateBudget: { ok: true, json: {} }, stateShadow: shadow([marker(HOUR, 'transport')]) }, NOW), { findings: [], unjudged: [], notes: [] });
  assert.deepEqual(evaluateStateQuota({ stateBudget: { ok: false, message: 'no token' }, stateShadow: { ok: false, message: 'x' } as never }, NOW).unjudged, ['feed:state-quota']);
});

test('feed:state-edge-block: Cloudflare\'s block page on health\'s budget read, or an edge-block step in a recent marker, is P1', () => {
  const marker = (ageMs: number, kind: string) => ({ createdAtMs: NOW - ageMs, runId: 7, steps: { hydrate: { ok: false, summary: 'failed: a Cloudflare block page', error_kind: kind } } });
  const shadow = (ms: unknown[]) => ({ ok: true as const, markers: ms as never });
  const blocked = { ok: false as const, message: 'GET /v1/budget: HTTP 403', status: 403, body: '<!DOCTYPE html>', edgeBlock: true };
  const fromBudget = evaluateStateEdgeBlock({ stateBudget: blocked, stateShadow: null }, NOW);
  assert.deepEqual(fromBudget.findings.map((f) => [f.key, f.severity, f.sinceMs]), [['feed:state-edge-block', 'P1', NOW]]);
  assert.match(fromBudget.findings[0]!.text, /feed-state-callers or worker-hosts-allowlist/);
  const fromMarker = evaluateStateEdgeBlock({ stateBudget: { ok: true, json: {} }, stateShadow: shadow([marker(HOUR, 'edge-block'), marker(3 * HOUR, 'edge-block')]) }, NOW);
  assert.deepEqual(fromMarker.findings.map((f) => [f.key, f.sinceMs]), [['feed:state-edge-block', NOW - HOUR]], 'only markers within 2 h');
  assert.match(fromMarker.findings[0]!.text, /hydrate of run 7/);
  const forbidden = { ok: false as const, message: 'GET /v1/budget: HTTP 403', status: 403, body: '{"error":"forbidden"}' };
  assert.deepEqual(evaluateStateEdgeBlock({ stateBudget: forbidden, stateShadow: shadow([marker(HOUR, 'forbidden')]) }, NOW), { findings: [], unjudged: [], notes: [] });
  assert.deepEqual(evaluateStateEdgeBlock({ stateBudget: { ok: false, message: 'no token' }, stateShadow: { ok: false, message: 'x' } as never }, NOW).unjudged, ['feed:state-edge-block']);
});

test('main: a block page on the budget read is feed:state-edge-block, not a budget watcher or a quota', async () => {
  const c = clock();
  const page = readFileSync(new URL('./fixtures/cf-block-page.html', import.meta.url), 'utf8');
  const w = world([['https://feed-state.theshelter.app/v1/budget', () => new Response(page, { status: 403, headers: { 'content-type': 'text/html' } })]]);
  const written: Record<string, string> = {};
  assert.equal(await main({ readFile: switchesOff, argv: ['--findings', 'f.json'], env: ENV, fetchImpl: w.fetchImpl, now: c.now, sleep: c.sleep, log: () => {}, writeFile: (p, d) => void (written[p] = d) }), 0);
  const doc = JSON.parse(written['f.json']!);
  assert.deepEqual(doc.findings.map((f: Finding) => [f.key, f.severity]), [['feed:state-edge-block', 'P1']]);
  assert.deepEqual(doc.unjudged, ['feed:state-budget']);
});

test('feed:repo-growth: a sample a day kept as a series; MB a day since the newest sample 6 days old, over the phase\'s 11 is P3', () => {
  const first = nextSamples(null, NOW - 8 * DAY, 6_000_000);
  assert.deepEqual(first, { samples: [{ atMs: NOW - 8 * DAY, kb: 6_000_000 }], changed: true });
  assert.equal(nextSamples(first, NOW - 8 * DAY + HOUR, 6_000_100).changed, false, 'one sample a day');
  assert.equal(nextSamples(first, NOW, null).changed, false, 'no reading, no sample');
  let series = first;
  for (let d = 7; d >= 0; d--) series = nextSamples(series, NOW - d * DAY, 6_000_000 + (8 - d) * 9_000);
  assert.equal(series.samples.length, 9);
  const ok = evaluateRepoGrowth(series.samples, NOW, 6_072_000);
  assert.deepEqual(ok.findings, []);
  assert.match(ok.notes[0]!, /^repository growth: 9\.0 MB a day over 6\.0 days/);
  // Phase 3b grows 8–10.7 MB a day (APIs.md): within the line, no standing row; phase 3a's 14–15 MB a day is now over it.
  assert.deepEqual(evaluateRepoGrowth(series.samples, NOW, 6_018_000 + 10.7 * 6_000).findings, [], '10.7 MB a day');
  assert.deepEqual(evaluateRepoGrowth(series.samples, NOW, 6_018_000 + 15 * 6_000).findings.map((f) => f.key), ['feed:repo-growth'], '15 MB a day');
  assert.equal(RULES['feed:repo-growth'].limits.maxMbPerDay, 11);
  const fast = evaluateRepoGrowth(series.samples, NOW, 6_200_000);
  assert.deepEqual(fast.findings.map((f) => [f.key, f.severity]), [['feed:repo-growth', 'P3']]);
  assert.deepEqual(evaluateRepoGrowth(first.samples, NOW - 7 * DAY, 6_000_000).unjudged, ['feed:repo-growth'], 'not 6 days of samples yet');
  assert.equal(nextSamples({ samples: Array.from({ length: 45 }, (_, i) => ({ atMs: i * DAY, kb: i })) }, 50 * DAY, 1).samples.length, 40);
});

test('main --samples: the next sample series is written about once a day; a failed samples read never starts a new one', async () => {
  const run = async (samplesRoute: [string | RegExp, (url: string, n: number) => Response] | null) => {
    const c = clock();
    const w = world(samplesRoute ? [samplesRoute] : []);
    const written: Record<string, string> = {};
    await main({ readFile: switchesOff, argv: ['--findings', 'f.json', '--samples', 's.json'], env: ENV, fetchImpl: w.fetchImpl, now: c.now, sleep: c.sleep, log: () => {}, writeFile: (p, d) => void (written[p] = d) });
    return written;
  };
  // The world's newest sample is 2 h old: nothing new.
  assert.equal((await run(null))['s.json'], undefined);
  const fresh = await run([`${API_REPO}/actions/artifacts?name=repo-size-samples&per_page=100&page=1`, () => json({ artifacts: [] })]);
  assert.deepEqual(JSON.parse(fresh['s.json']!), { samples: [{ atMs: NOW, kb: 6_100_000 }] });
  const broken = await run([`${API_REPO}/actions/artifacts?name=repo-size-samples&per_page=100&page=1`, () => json({ message: 'boom' }, 500)]);
  assert.equal(broken['s.json'], undefined);
});

test('collect: the state store off (FEED_STATE_BACKEND unset) reads no state marker and no budget and files no state row', async () => {
  const c = clock();
  const w = world();
  const { FEED_STATE_BACKEND: _on, ...offEnv } = ENV;
  const inputs = await collect({ readFile: switchesOff, env: offEnv, fetchImpl: w.fetchImpl, now: c.now, sleep: c.sleep });
  assert.equal(inputs.stateOff, true);
  assert.deepEqual([inputs.stateShadow, inputs.stateGc, inputs.stateBackup, inputs.stateBudget], [null, null, null, null]);
  assert.equal(w.calls.filter((x) => /actions\/artifacts\?name=state-|\/v1\/budget|token\.actions|audience=/.test(x.url)).length, 0, 'nothing of the store asked');
  const r = evaluateFeed(inputs);
  assert.deepEqual(r.findings.filter((f) => /state/.test(f.key)), []);
  assert.deepEqual(r.unjudged.filter((k) => /state/.test(k)), [], 'judged clean: an open entry from before is resolved');
  assert.match(r.notes.join(), /state store off \(FEED_STATE_BACKEND off\)/);
});

test('collect: a state step\'s mismatch in the newest aggregate marker reaches the board as feed:state-shadow', async () => {
  const c = clock();
  const zipJson = (files: Record<string, unknown>) => new Response(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [`${k}.json`, strToU8(JSON.stringify(v))]))));
  const w = world([[`${API_REPO}/actions/artifacts/901/zip`, () => zipJson({ hydrate: { ok: false, summary: '46 day(s) verified; 2 MISMATCH(ES) with the checkout', mismatches: ['2026-10-20: …'] } })]]);
  const r = evaluateFeed(await collect({ readFile: switchesOff, env: ENV, fetchImpl: w.fetchImpl, now: c.now, sleep: c.sleep }));
  assert.deepEqual(r.findings.map((f) => [f.key, f.severity]), [['feed:state-shadow', 'P2']]);
  assert.match(r.summary, / state=1 report\(s\) writer-queue=0 queued$/);
});

// ---------------------------------------------------------------------------------------------------------
// The Pages token's expiry marker (scripts/token-expiry-check.mjs): platform:cf-token-expiry:api

const marker = (days_left: number | null, over: Record<string, unknown> = {}) => ({ schema: 'cf-token-expiry/1', token: 'CF_API_TOKEN', status: 'active', days_left, ...over });
/** The world with the marker's artifact search answered by `gh`; the zip of artifact N holds `files[N]`. */
async function judgeMarker(gh: FakeGitHub, files: Record<number, unknown> = {}) {
  const c = clock();
  const w = world([
    [/\/actions\/(?:artifacts\?name=cf-token-expiry|workflows\/|runs\/\d{6}(?:$|\/))/, async (url) => {
      try {
        return json(await gh.get(url.slice(GITHUB_API.length)));
      } catch {
        return json({ message: 'Server Error' }, 500);
      }
    }],
    [/\/actions\/artifacts\/\d\/zip$/, (url) => new Response(zipSync({ 'cf-token-expiry.json': strToU8(JSON.stringify(files[Number(/(\d+)\/zip$/.exec(url)![1])])) }))],
  ]);
  const r = evaluateFeed(await collect({ readFile: switchesOff, env: ENV, fetchImpl: w.fetchImpl, now: c.now, sleep: c.sleep }));
  const token = r.findings.filter((x) => /cf-token/.test(x.key));
  return { r, token, rows: token.map((x) => `${x.key} ${x.severity}`), unjudged: r.unjudged.filter((k) => /cf-token/.test(k)), downloads: w.calls.filter((x) => /\/artifacts\/\d\/zip$/.test(x.url)).length };
}

test('collect: the token expiry marker of an aggregate run is judged; 22 days is quiet, 21 is P2, 7 is P1, none set is P4', async () => {
  for (const [days, rows] of [
    [22, []],
    [21, ['platform:cf-token-expiry:api P2']],
    [7, ['platform:cf-token-expiry:api P1']],
    [null, ['platform:cf-token-expiry:api P4']],
  ] as const) {
    const gh = new FakeGitHub();
    gh.artifact('cf-token-expiry', gh.run(100_001, 'aggregate.yml', NOW - 3 * HOUR));
    const got = await judgeMarker(gh, { 1: marker(days) });
    assert.deepEqual([got.rows, got.unjudged], [rows, []], String(days));
  }
});

test('collect: a marker from a fork run or another workflow is not read; with no trusted one the watcher says so', async () => {
  const gh = new FakeGitHub();
  gh.artifact('cf-token-expiry', gh.run(100_001, 'aggregate.yml', NOW - HOUR, { event: 'pull_request', head_repository: { id: 7 } }));
  gh.artifact('cf-token-expiry', gh.run(100_002, 'validate.yml', NOW - HOUR));
  const got = await judgeMarker(gh, { 1: marker(200), 2: marker(200) });
  assert.deepEqual([got.rows, got.unjudged, got.downloads], [['watcher:cf-token-marker P3'], ['platform:cf-token-expiry:api'], 0]);
  assert.equal(got.token[0]!.sinceMs, null);
  assert.match(got.token[0]!.text, /^no expiry marker of CF_API_TOKEN on record/);
  // A trusted one beside them is the one that is read.
  gh.artifact('cf-token-expiry', gh.run(100_003, 'aggregate.yml', NOW - 5 * HOUR));
  const own = await judgeMarker(gh, { 1: marker(1), 2: marker(1), 3: marker(20) });
  assert.deepEqual([own.rows, own.unjudged], [['platform:cf-token-expiry:api P2'], []]);
});

test('collect: a marker 24 h old or more judges nothing; its age line is where the watcher counts from', async () => {
  const gh = new FakeGitHub();
  gh.artifact('cf-token-expiry', gh.run(100_001, 'aggregate.yml', NOW - 25 * HOUR));
  const got = await judgeMarker(gh, { 1: marker(200) });
  assert.deepEqual([got.rows, got.unjudged, got.downloads], [['watcher:cf-token-marker P3'], ['platform:cf-token-expiry:api'], 0]);
  assert.equal(got.token[0]!.sinceMs, NOW - HOUR);
});

test('collect: an unreadable marker leaves the token unjudged and is watcher:feed-github, never a pass', async () => {
  for (const bad of [{ schema: 'other' }, marker(200, { token: 'OTHER' }), marker(200, { status: 'Active: see http://x' }), marker(1.5)]) {
    const gh = new FakeGitHub();
    gh.artifact('cf-token-expiry', gh.run(100_001, 'aggregate.yml', NOW - HOUR));
    const got = await judgeMarker(gh, { 1: bad });
    assert.deepEqual([got.rows, got.unjudged], [[], ['platform:cf-token-expiry:api', 'watcher:cf-token-marker']], JSON.stringify(bad));
    assert.deepEqual(byKey(got.r.findings)['watcher:feed-github']!.members, ['cf-token-expiry']);
  }
});

test('feed:state-budget: more than 192 MiB written today is P2, the feed\'s runs waiting for the write pace', () => {
  const snap = (bytes_written: number) => ({
    day: '2027-01-05',
    used: { class_a: 10, class_b: 10, bytes_written, requests: 400, refused: 0, refused_critical: 0 },
    stored_bytes: 10,
    stored_seeded_at: null,
    gc_pass_open: false,
    ceilings: { class_a: 20_000, class_b: 200_000, bytes_written: 2 ** 30, stored_bytes: 6 * 2 ** 30 },
  });
  assert.deepEqual(evaluateStateBudget({ ok: true, json: snap(192 * 2 ** 20) }).findings, []);
  const paced = evaluateStateBudget({ ok: true, json: snap(192 * 2 ** 20 + 1) });
  assert.deepEqual(paced.findings.map((f) => [f.key, f.severity, f.members]), [['feed:state-budget', 'P2', ['pace']]]);
  assert.match(paced.findings[0]!.text, /^the feed's runs wait, or will soon wait, for the state store's write pace: 192 MiB written today \(line 192 MiB; the day's allowance is 256 MiB\) \(state\/README\.md\)$/);
  // Past the background lane's line too, both are said.
  const both = evaluateStateBudget({ ok: true, json: snap(700 * 2 ** 20) });
  assert.deepEqual(both.findings.map((f) => f.members), [['pace', 'bytes_written']]);
  assert.match(both.findings[0]!.text, /700 MiB written today.*bytes_written 68 %.*refuses until 00:00 UTC/);
});
