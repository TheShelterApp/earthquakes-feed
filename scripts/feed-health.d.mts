// Types for scripts/feed-health.mjs (dependency-free JavaScript, so the health workflow runs it without `npm ci`). Only
// the tests import it from TypeScript.

import type { TokenState } from './lib/cf-token.mjs';
import type { Finding } from './lib/findings.mjs';
import type { ForeignRun, QueueEntry } from './writer-queue.mjs';

export const FEED_BASE: string;
export const MANIFEST_V1_URL: string;
export const MANIFEST_V2_URL: string;
export const STATUS_V1_URL: string;
/** GitHub's REST API: the only host GH_TOKEN is ever sent to. */
export const GITHUB_API: string;
/** providers/registry.json of the checkout. */
export const REGISTRY_PATH: string;
export const ZIP_MAX_ENTRIES: number;
export const ZIP_MAX_ENTRY_BYTES: number;

export type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>;

/** A manifest as read: its generated time (ms) and its own freshness contract (ms, default 1,800 s). */
export type ManifestRead = { ok: true; generatedMs: number; staleAfterMs: number } | { ok: false; message: string };

export function readManifestV1(json: unknown): ManifestRead;
/** The v2 envelope {payload: base64, sig, kid}: the payload decoded, the signature NOT verified. */
export function decodeManifestV2(json: unknown): ManifestRead;

/** feed:freshness: stale (P2, rule feed:freshness), else unreachable (P2, rule feed:freshness:unreachable), else null. */
export function evaluateFreshness(opts: { nowMs: number; v1: ManifestRead; v2: ManifestRead; queuedMs?: number; reRead?: boolean }): Finding | null;

export interface FailureClass {
  /** http_status 401/403/404/410, error.kind 'schema' or a TLS failure: the 2 h line of feed:source:definite. */
  definite: boolean;
  reason: string;
}
export function classifyFailure(provider: unknown, opts?: { tlsError?: unknown; tlsLeaf?: unknown }): FailureClass;

/** status.json's own time: generatedAt (ms), else Date.parse(generated); null when neither. */
export function statusRefMs(status: unknown): number | null;

/** feed:source:<id>, feed:breaker:<id>, feed:cert:<id> and feed:systemic of a readable status.json, judged as of `refMs`. */
export function evaluateSources(status: unknown, refMs: number, opts?: { nowMs?: number }): { findings: Finding[]; notes: string[] };

export interface Judged {
  findings: Finding[];
  /** Key patterns not judged this run (reconcile freezes them). */
  unjudged: string[];
  notes: string[];
}
/** feed:size from the data branch's recursive tree listing; null or a body without a tree array: unjudged. */
export function evaluateSizes(tree: unknown): Judged;
/** feed:repo-size from GitHub's repository `size` (KB); not a number: unjudged. */
export function evaluateRepoSize(kb: unknown): Judged;

/** Each non-empty line of a blocked marker, filed under the leftmost whole-word registry id, else 'run'. */
export function parseMarker(text: string, ids: Iterable<string>): Array<{ source: string; line: string }>;

/** What is read of one line of a walk's marker. */
export const MARKER_LINE_MAX_CHARS: number;
/** A marker's text with each line cut to MARKER_LINE_MAX_CHARS; every line stays. */
export function capMarkerLines(text: string): string;

/** One walk's marker read: a failed or unsettled read (listing, run or zip, a marker over the zip limits) leaves `walks:<workflow>:*` unjudged. */
export type WalkRead =
  | { workflow: string; ok: false; message: string }
  | { workflow: string; ok: true; marker: null }
  | { workflow: string; ok: true; marker: { createdAtMs: number; runId: number | null; artifactId?: number; text: string } };

/** The writer queue as read: every unfinished writer run with its state (SHLTR-149), or a part of them (`truncated`). */
export type WriterQueueRead = { ok: true; queue: QueueEntry[]; truncated?: boolean; foreign?: ForeignRun[] } | { ok: false; message: string };

/** feed:writer-queue: more than 3 writer runs queued, or the older manifest older than 15 min while any is. */
export function evaluateWriterQueue(opts: { nowMs: number; writerQueue: WriterQueueRead | undefined; v1: ManifestRead; v2: ManifestRead }): Judged;

/** walks:<workflow>:<source> for each line of a marker younger than 26 h, lines merged per key. */
export function evaluateWalks(reads: WalkRead[], nowMs: number, ids: Iterable<string>): Judged;

/** The entries of a small zip (stored or deflated; at most 10 entries of 1 MB). Throws on anything else. */
export function readZipEntries(bytes: Uint8Array | ArrayBuffer): Array<{ name: string; data: Buffer }>;

/** The ids of providers/registry.json ({providers: [{id}]} or a bare array). Throws on an unusable file. */
export function registryIds(text: string): string[];

/** What collect() read; evaluateFeed judges it (pure). */
export interface FeedInputs {
  /** The time of the judgement (after the last manifest read). */
  nowMs: number;
  v1: ManifestRead;
  v2: ManifestRead;
  /** Whether both manifests were read again 60 s after the first read. */
  reRead: boolean;
  /** How long this run waited in the runner queue (ms); 0 when unknown. */
  queuedMs: number;
  /** Why this run's created_at could not be read (a failed GitHub read: watcher:feed-github); null or absent when read. */
  queueError?: string | null;
  /** Why the GitHub parts were not read on purpose (a local run without GH_TOKEN): no watcher:feed-github then. */
  githubSkipped?: string | null;
  status: { ok: true; json: unknown } | { ok: false; message: string };
  repoSize: { ok: true; kb: number } | { ok: false; message: string };
  tree: { ok: true; json: unknown } | { ok: false; message: string };
  walks: WalkRead[];
  /** The writer queue (scripts/writer-queue.mjs readQueue); a failed read or absent: feed:writer-queue unjudged. */
  writerQueue?: WriterQueueRead;
  /** Source ids a marker line is filed under. */
  ids: string[];
  /** The statistics (providers/stats.json, the v1 pointer, the index); absent: not judged. */
  stats?: StatsInputs;
  /** The state store's markers and budget (storage phase 3); absent or null: not judged. */
  stateShadow?: StateShadowRead | null;
  stateGc?: { ok: true; marker: { createdAtMs: number; runId: number | null; json: unknown } | null } | { ok: false; message: string } | null;
  stateBackup?: { ok: true; marker: { createdAtMs: number; runId: number | null; json: unknown } | null } | { ok: false; message: string } | null;
  stateVersions?: { ok: true; marker: { createdAtMs: number; runId: number | null; json: unknown } | null } | { ok: false; message: string } | null;
  stateBudget?: StateBudgetRead | null;
  /** The store is off (FEED_STATE_BACKEND off): the state inputs are absent and a note says so. */
  stateOff?: boolean;
  /** The newest repo-size-samples document ({samples: [{atMs, kb}]}), null when there is none yet. */
  repoSamples?: { ok: true; json: unknown } | { ok: false; message: string };
  /** The newest cf-token-expiry marker of a trusted aggregate run; `token` null when it is too old to be read. */
  cfToken?: CfTokenRead;
  notes: string[];
}

/** The newest state-shadow markers (each the JSON of its `hydrate` and `persist` step). */
export type StateShadowRead =
  | { ok: true; markers: Array<{ createdAtMs: number; runId: number | null; steps: Record<string, unknown> }> }
  | { ok: false; message: string };
export type StateBudgetRead = { ok: true; json: unknown } | { ok: false; message: string; skipped?: boolean; status?: number; body?: string; edgeBlock?: boolean };
export interface RepoSample {
  atMs: number;
  kb: number;
}

/** The state-step files of one marker artifact (hydrate, persist, and any file whose JSON names one, e.g. hydrate-publish), by name. */
export function stateSteps(steps: unknown): Array<[string, Record<string, unknown>]>;
/** feed:state-shadow (P2): a state step not ok in the newest markers younger than 2 h; none that young: unjudged.
 *  `newestFailed`: the newest marker has a step not ok (feed:freshness then names the store). */
export function evaluateStateShadow(read: StateShadowRead | undefined, nowMs: number): Judged & { newestFailed?: boolean };
/** feed:state-gc (P2): no completed state GC run in 3 days, or none on record; the newest one held; over 500 old blobs without a verified copy. */
/** The Pages token's expiry marker as read. */
export type CfTokenRead = { ok: true; marker: { createdAtMs: number; runId: number | null; token: TokenState | null } | null } | { ok: false; message: string };
/** platform:cf-token-expiry:api; no marker younger than 24 h: unjudged and watcher:cf-token-marker. */
export function evaluateCfToken(read: CfTokenRead | undefined, nowMs: number): Judged;

export function evaluateStateGc(read: FeedInputs['stateGc'], nowMs: number): Judged;
/** feed:state-backup: the newest daily state over 36 h old (P2) or 7 days (P1); no backup on record: P2. */
export function evaluateStateBackup(read: FeedInputs['stateBackup'], nowMs: number): Judged;
/** feed:state-versions: the versions copied through a day over 36 h past (P2) or 7 days (P1), a failed restore check
 *  (P1), versions missing from the store (P2), no marker (P2). */
export function evaluateStateVersions(read: FeedInputs['stateVersions'], nowMs: number): Judged;
/** Each ceiling's used share from GET /v1/budget ({used, stored_bytes, ceilings}, snake_case), the highest first. */
export function budgetShares(json: unknown): Array<{ key: string; used: number; cap: number; share: number }> | null;
/** The wait for the write pace the newest aggregate run's hydrate marker reports, or null. */
export function paceWait(read: StateShadowRead | null | undefined, nowMs: number): { createdAtMs: number; runId: number | null; written?: number; line?: number; since?: string } | null;
/** feed:state-budget (P2): a ceiling over 60 % used, today's bytes written over the write pace's line, or the newest
 *  aggregate run waiting for the pace (`shadow`). */
export function evaluateStateBudget(read: StateBudgetRead | undefined, shadow?: StateShadowRead | null, nowMs?: number): Judged;
export function quotaOf(read: StateBudgetRead | null | undefined): '1027' | '429' | null;
export function evaluateStateQuota(inputs: { stateBudget: StateBudgetRead | null; stateShadow: StateShadowRead | null }, nowMs: number): Judged;
export function evaluateStateEdgeBlock(inputs: { stateBudget: StateBudgetRead | null; stateShadow: StateShadowRead | null }, nowMs: number): Judged;
export function readStateBudget(opts: { env: Record<string, string | undefined>; fetchImpl: FetchImpl; sleep: (ms: number) => Promise<void> }): Promise<StateBudgetRead>;
/** This run's repository-size sample appended when the newest is 20 h old or more (at most 40 kept). */
export function nextSamples(prev: unknown, nowMs: number, kb: unknown): { samples: RepoSample[]; changed: boolean };
/** feed:repo-growth (P3): MB a day since the newest sample at least 6 days old, over 10. */
export function evaluateRepoGrowth(samples: RepoSample[], nowMs: number, kb: unknown): Judged;

/** Every feed finding of one run; a failed GitHub read (unless `githubSkipped`) adds watcher:feed-github. */
export interface StatsConfigRead {
  mode: 'off' | 'shadow' | 'on';
  history: boolean;
  message: string | null;
}
export interface StatsInputs {
  config: StatsConfigRead | null;
  /** The live v1 manifest's `stats` pointer, or null. */
  pointer: { path: string; headSeq: number | null } | null;
  /** v1/stats/index.json, read only when the pointer exists. */
  index: { ok: true; json: unknown } | { ok: false; message: string } | null;
}
export const STATS_INDEX_URL: string;
export const STATS_CONFIG_PATH: string;
export function readStatsConfig(text: string): StatsConfigRead;
export function statsPointerOf(json: unknown): StatsInputs['pointer'];
/** feed:stats (P2, held 30 min), feed:stats-through (P3), feed:stats-days (P3). */
export function evaluateStats(opts: { nowMs: number; v1Ok: boolean; pointer: StatsInputs['pointer']; config: StatsConfigRead | null; index: StatsInputs['index'] }): { findings: Finding[]; unjudged: string[]; notes: string[] };

export function evaluateFeed(inputs: FeedInputs): { findings: Finding[]; unjudged: string[]; notes: string[]; summary: string; samples: { samples: RepoSample[] } | null };

export function collect(opts?: {
  env?: Record<string, string | undefined>;
  fetchImpl?: FetchImpl;
  /** A fixed clock (tests); `now` wins when both are given. */
  nowMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  readFile?: (path: string) => string;
}): Promise<FeedInputs>;

export function parseArgs(argv: string[]): { findingsPath: string | null; samplesPath: string | null };

export function main(opts?: {
  argv?: string[];
  env?: Record<string, string | undefined>;
  fetchImpl?: FetchImpl;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  readFile?: (path: string) => string;
  writeFile?: (path: string, data: string) => void;
}): Promise<number>;

/** Whether the state store is on: FEED_STATE_BACKEND set and not `off`. */
export function stateBackendOn(env: NodeJS.ProcessEnv | Record<string, string | undefined>): boolean;
