import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { findTrustedArtifacts } from '../scripts/lib/trusted-runs.mjs';
import { annotate, crashText, errorLine, logLine, logSafe, markerText } from './actions-log.js';
import { extractTarball } from './archive-io.js';
import { eventDayKey, loadEventMap } from './bitemporal.js';
import { EVENT_MAP_HORIZON_DAYS, REPO, dataPaths, envNumber } from './config.js';
import { AnswerTooLargeError, BODY_CAPS, fetchTextBounded } from './fetch-body.js';
import {
  type FirstSolutionsCursor,
  type SourceCursor,
  type WalkPlan,
  LOG_START_DAY,
  addDays,
  daysLeft,
  markDone,
  newCursor,
  newSourceCursor,
  nextDay,
  recordAnswer,
  recordFailure,
  stallBlocks,
  stallLevel,
  unmarkRange,
} from './first-solutions-cursor.js';
import {
  type FirstSolutionRecord,
  type HistorySource,
  HISTORY_SOURCES,
  missingRecord,
  parseComcatSuperseded,
  parseGeonetHistory,
  parseQuakemlAllOrigins,
} from './first-solutions.js';
import { gh, ghApiJson, ghRetry, ghRetryNet, sleepMs } from './gh.js';
import { type AssetInfo, GitHubStore } from './history-store.js';
import { partitionTexts } from './live-baseline.js';
import { FROZEN_AFTER_DAYS, PAGES_PARTITION_GRACE_DAYS, dayPartitionFile, frozenBefore, loadPartitionFormat } from './partitions.js';
import { isoFromMs } from './util.js';
import type { EventNode } from './types.js';

/**
 * The earliest-solutions collector (PF-5i P-3, `.github/workflows/first-solutions.yml`). Each run walks every
 * HISTORY_SOURCES provider through the feed's day partitions (the in-tree days, the archived months pulled back from
 * their Release, and before the 3-year layer the deep history's current monthly editions, PF-5j), asks the provider for the version history of each report the feed holds (or, for the `day`
 * sources, for the whole day at once), and writes what it gets as gzip NDJSON chunks, one per source and event month.
 * The chunks go to the GitHub Release `first-solutions-YYYY-MM` (never into the `data` branch's git history); the walk's
 * cursor and the list of chunks are small files in `knowledge/first_solutions/`, which the workflow's commit job
 * writes under the writer lock. Nothing in the `data` branch is rewritten: no partition, archive or log line changes.
 *
 * Politeness: one lane per source, every source on its own host, requests in a lane strictly one after another and
 * at least FIRST_SOLUTIONS_MIN_INTERVAL_MS (1 s) apart, the feed's User-Agent, Retry-After honoured, transient errors
 * retried three times with growing pauses (2 s, 8 s, 30 s), then the lane stops for the run and resumes where it stood.
 * An answer over its cap (src/fetch-body.ts, or MAX_DAY_EVENTS events for a day) is not asked again in the run: the
 * lane stops there, and after TOO_LARGE_RETRIES such runs the day, or the one report, is recorded as missing.
 * A run stops taking work after FIRST_SOLUTIONS_BUDGET_MS (30 min), so the job ends far inside its 45-minute timeout: a
 * retry pause that would end later is not waited, and the lane resumes there next run, with no failure counted.
 * A lane that fails with an error of its own loses its work of the run; the other lanes are uploaded (runLanes).
 *
 * Environment: DATA_DIR (a checkout of `data`, read only), FIRST_SOLUTIONS_OUT (output directory, default
 * `first-solutions-out`), FIRST_SOLUTIONS_UPLOAD=1 (upload the chunks; without it nothing leaves the machine),
 * FIRST_SOLUTIONS_BUDGET_MIN (or _MS; whole numbers, see firstSolutionsLimits), FIRST_SOLUTIONS_MIN_INTERVAL_MS (raised to
 * 1000), FIRST_SOLUTIONS_SOURCES (comma list),
 * FIRST_SOLUTIONS_DAYS (a one-off slice: comma list of days or `from..to`; the walk's order is ignored, finished days
 * are marked done), FIRST_SOLUTIONS_ONLY_IDS (with FIRST_SOLUTIONS_DAYS: only these `provider:id` reports; the cursor
 * is left as it was), GH_TOKEN (archived months and uploads).
 */

const DAY = 86_400_000;
/** Names the repository as contact (the feed host's root answers 404), like the deep-history walk's agent. */
export const USER_AGENT = 'earthquakes-feed-first-solutions/1.0 (+https://github.com/TheShelterApp/earthquakes-feed; earliest-solutions side index, one request at a time)';
/** Pauses before the 2nd, 3rd and 4th attempt of a request that failed transiently. */
const RETRY_PAUSES_MS = [2_000, 8_000, 30_000];
/** A Retry-After longer than this stops the lane for the run instead of waiting. */
const MAX_RETRY_AFTER_MS = 120_000;
/** This many answers in a row without the event (404, 204, 409, other 4xx) stop a one-event lane: the provider is more
 *  likely broken or moved than missing that many events. The streak's records are dropped and asked again next run. */
export const GONE_STREAK_LIMIT = 50;
/** A `day` source's day the node answers with no content (204, or 404 for nodes that say "no data" that way) while the
 *  feed holds reports of it, when the node cannot be shown to be up (no earlier day with content to check, or that day
 *  is empty now too: a node that is down answers 204 to everything, as NOA did on 2026-10-01): asked again in later
 *  runs, recorded as missing on the third such answer. */
export const EMPTY_DAY_RETRIES = 3;
/** An answer over its cap (BODY_CAPS.firstSolutionsDay or firstSolutionsEvent) is asked for in this many runs; the last
 *  records the day, or the one report of a one-event source, as missing and the walk goes on. */
export const TOO_LARGE_RETRIES = 3;
/** A lane takes no day of a further event month once its records of the run cover this many months. Each month is one
 *  chunk upload at the end of the run (with its Release checks, a few seconds each); a day source answers a whole day
 *  per request and would otherwise reach dozens of months in one run (GEOFON's 1,170 days with reports at 1–3 s each)
 *  and push the uploads past the job's timeout, run after run. The one-event sources cover one or two months a run. */
export const MAX_MONTHS_PER_LANE = 6;
/** A day answer with more events than this counts as over its cap (TOO_LARGE_RETRIES). Far above a real day: in the
 *  day partitions of the `data` tree on 2027-01-01 no `day` source had more than 89 reports on one day. */
export const MAX_DAY_EVENTS = 20_000;
/** A lane takes no further day once it holds this many records of the run: they are all in memory until the upload. */
export const MAX_RECORDS_PER_LANE = 200_000;

export interface HttpAnswer {
  status: number;
  body: string;
  retryAfterMs: number | null;
}
export type HttpGet = (url: string, opts: { timeoutMs: number; accept: string; maxBytes: number }) => Promise<HttpAnswer>;

function retryAfterMs(v: string | null): number | null {
  if (!v) return null;
  const s = Number(v);
  if (Number.isFinite(s)) return Math.max(0, s * 1000);
  const at = Date.parse(v);
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

export const httpGet: HttpGet = async (url, { timeoutMs, accept, maxBytes }) => {
  const { status, headers, body } = await fetchTextBounded(url, { timeoutMs, maxBytes, headers: { 'user-agent': USER_AGENT, accept } });
  return { status, body, retryAfterMs: retryAfterMs(headers.get('retry-after')) };
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** At most one request start per `minIntervalMs` per host. */
export class Pacer {
  private readonly last = new Map<string, number>();
  constructor(
    private readonly minIntervalMs: number,
    private readonly now: () => number = Date.now,
    private readonly wait: (ms: number) => Promise<void> = sleep,
  ) {}
  async before(url: string): Promise<void> {
    const host = new URL(url).host;
    const prev = this.last.get(host);
    if (prev != null) {
      const due = prev + this.minIntervalMs - this.now();
      if (due > 0) await this.wait(due);
    }
    this.last.set(host, this.now());
  }
}

export type Fetched =
  | { kind: 'ok'; status: number; body: string; attempts: number }
  | { kind: 'gone'; status: number; attempts: number }
  | { kind: 'too_large'; error: string; attempts: number }
  /** The run's time is up: neither an answer nor the source's failure. */
  | { kind: 'budget'; attempts: number }
  | { kind: 'fail'; error: string; attempts: number };

/** One request with pacing and retries: 2xx with content is `ok`; 204, 404, 409, 410 and other 4xx (but 429) are
 *  `gone`; 429, 5xx, timeouts and network errors are retried, then `fail`; an answer over the source's cap is
 *  `too_large` at once. With the run's deadline, a pause that would end after it is not waited and no retry starts
 *  after it: both are `budget`. The first attempt is always made. */
export async function fetchPolitely(
  url: string,
  src: Pick<HistorySource, 'timeoutMs' | 'accept' | 'unit'>,
  pacer: Pacer,
  get: HttpGet,
  wait: (ms: number) => Promise<void> = sleep,
  run: Pick<LaneContext, 'deadlineMs' | 'now'> = { deadlineMs: Infinity, now: Date.now },
): Promise<Fetched> {
  let lastError = '';
  for (let attempt = 0; attempt <= RETRY_PAUSES_MS.length; attempt++) {
    await pacer.before(url);
    if (attempt > 0 && run.now() > run.deadlineMs) return { kind: 'budget', attempts: attempt };
    let ans: HttpAnswer | null = null;
    try {
      ans = await get(url, { timeoutMs: src.timeoutMs, accept: src.accept, maxBytes: src.unit === 'day' ? BODY_CAPS.firstSolutionsDay : BODY_CAPS.firstSolutionsEvent });
    } catch (err) {
      if (err instanceof AnswerTooLargeError) return { kind: 'too_large', error: err.message, attempts: attempt + 1 };
      lastError = err instanceof Error ? (err.name === 'AbortError' ? `timeout after ${src.timeoutMs} ms` : err.message) : String(err);
    }
    if (ans) {
      if (ans.status >= 200 && ans.status < 300 && ans.status !== 204 && ans.body.trim()) return { kind: 'ok', status: ans.status, body: ans.body, attempts: attempt + 1 };
      if (ans.status === 204 || (ans.status >= 200 && ans.status < 300)) return { kind: 'gone', status: 204, attempts: attempt + 1 };
      if (ans.status >= 400 && ans.status < 500 && ans.status !== 429) return { kind: 'gone', status: ans.status, attempts: attempt + 1 };
      lastError = `HTTP ${ans.status}`;
      if (ans.retryAfterMs != null && ans.retryAfterMs > MAX_RETRY_AFTER_MS) return { kind: 'fail', error: `${lastError}, Retry-After ${Math.round(ans.retryAfterMs / 1000)} s`, attempts: attempt + 1 };
    }
    if (attempt === RETRY_PAUSES_MS.length) break;
    const pause = Math.max(RETRY_PAUSES_MS[attempt]!, ans?.retryAfterMs ?? 0);
    if (run.now() + pause > run.deadlineMs) return { kind: 'budget', attempts: attempt + 1 };
    await wait(pause);
  }
  return { kind: 'fail', error: lastError || 'no answer', attempts: RETRY_PAUSES_MS.length + 1 };
}

/** The native ids of one provider's reports in one event-day partition, deduplicated, in code-point order, and how
 *  many of the provider's lines were not JSON (`bad`). A bad line is skipped, not thrown: one corrupt line would
 *  otherwise stop the lane on that day in every run. */
export function idsInPartition(text: string, provider: string): { ids: string[]; bad: number } {
  const ids = new Set<string>();
  let bad = 0;
  for (const line of text.split('\n')) {
    if (!line.trim() || !line.includes(`"${provider}"`)) continue;
    let f: { properties?: { feed?: { provenance?: Array<{ provider: string; native_id: string }> } } } | null;
    try {
      f = JSON.parse(line);
    } catch {
      bad++;
      continue;
    }
    for (const r of f?.properties?.feed?.provenance ?? []) if (r.provider === provider && r.native_id) ids.add(r.native_id);
  }
  return { ids: [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), bad };
}

interface ArchiveEntry {
  period: string;
  tag: string;
  asset: string;
  days?: string[];
}

/** A month of the deep history (PF-5j, knowledge/index/history.json `editions`): a `history-YYYY` Release asset of day
 *  files in the partitions' feature format, built from the listed raw assets (one or more per source). */
export interface DeepEdition {
  period: string;
  edition: number;
  tag: string;
  asset: string;
  days: string[];
  built_from: string[];
  /** Withdrawn by scripts/remerge-rollback.ts: never current. */
  withdrawn?: { at: string; reason: string };
}

export interface DeepHistory {
  /** The 3-year layer's first day; the deep history lies before it. */
  boundary: string | null;
  /** Each month's current edition (its highest). */
  current: Map<string, DeepEdition>;
  /** The first day of the deep months built back from the boundary without a gap, or null when none is. */
  start: string | null;
}

/** The side index walks no deep month before this day. ComCat's records before 2000 (era B, M4.5+ back to 1973) are
 *  the PDE catalogue loaded years later: their version history holds bulk reloads (2014-2022, sampled on a 1985 event),
 *  not earliest solutions, and walking it would cost about 106,000 ComCat requests (about 2.5 days of the lane). The
 *  day lanes would otherwise download every era-B edition for nothing. */
export const DEEP_WALK_FLOOR = '2000-01-01';

/** The deep history the side index can walk: each month's current edition from DEEP_WALK_FLOOR on, and how far back
 *  they reach without a gap (the history walk builds months newest first, so a gap is a month not built yet). */
export function deepHistory(index: { boundary?: string; editions?: DeepEdition[] } | null): DeepHistory {
  const current = new Map<string, DeepEdition>();
  for (const e of index?.editions ?? []) {
    if (`${e.period}-01` < DEEP_WALK_FLOOR) continue;
    if (e.withdrawn) continue;
    const had = current.get(e.period);
    if (!had || e.edition > had.edition) current.set(e.period, e);
  }
  const boundary = index?.boundary ?? null;
  let start: string | null = null;
  if (boundary) {
    for (let m = addDays(boundary, -1).slice(0, 7); current.has(m); m = addDays(`${m}-01`, -1).slice(0, 7)) start = `${m}-01`;
  }
  return { boundary, current, start };
}

/** Which raw assets of a source an edition was built from: the source's rows in that month change only when these do. */
export const deepKey = (provider: string, e: DeepEdition): string =>
  e.built_from
    .filter((a) => a.startsWith(`raw-${provider}-`))
    .sort()
    .join(',');

/** Re-open the deep months whose current edition was built from other raw assets of the source than the ones it was
 *  collected from (the source joined the era, or was fetched again). Returns the months re-opened. */
export function reopenChangedDeepMonths(provider: string, cur: SourceCursor, deep: DeepHistory): string[] {
  const reopened: string[] = [];
  if (!cur.deep || !deep.boundary) return reopened;
  for (const [period, key] of Object.entries(cur.deep)) {
    const e = deep.current.get(period);
    if (!e || deepKey(provider, e) === key) continue;
    const last = addDays(`${addDays(`${period}-28`, 7).slice(0, 7)}-01`, -1);
    unmarkRange(cur, `${period}-01`, last < deep.boundary ? last : addDays(deep.boundary, -1));
    delete cur.deep[period];
    reopened.push(period);
  }
  return reopened;
}

/** A recent day's partition rebuilt from the event map: `from` is the first day read so (partitions.ts frozenBefore,
 *  a grace day earlier), `text` the day's partition (dayPartitionText; '' for a day without events). `horizonFrom` is
 *  the first day the event map holds whole (its 45-day horizon, the partly loaded edge day excluded): `text` also
 *  serves a frozen day from it on, the fallback for a day missing from the tree (PartitionReader.dayText). */
export interface UnfrozenDays {
  from: string;
  horizonFrom?: string;
  text(day: string): string;
}

/** UnfrozenDays from the data checkout's event map, loaded once, on the first such day asked for. Besides the unfrozen
 *  days, the days frozen within PAGES_PARTITION_GRACE_DAYS: from storage option 4 phase 2 a day reaches the `data`
 *  branch with the first derive commit after it freezes, so a checkout taken between midnight and that commit (or
 *  after a failed derive) does not hold the day that froze at midnight. The event map holds it (45-day horizon), and the
 *  partition derive commits is the same pure function of it. */
export function unfrozenFromEventMap(root: string, nowMs: number): UnfrozenDays {
  let map: Map<string, EventNode> | null = null;
  const texts = new Map<string, string>();
  const from = frozenBefore(nowMs - PAGES_PARTITION_GRACE_DAYS * DAY);
  // loadEventMap reads the shards from this day on; the day itself can be cut at derive's own horizon, so the first
  // day served whole is the next one.
  const horizonFrom = addDays(eventDayKey(nowMs - EVENT_MAP_HORIZON_DAYS * DAY), 1);
  return {
    from,
    horizonFrom,
    text(day) {
      if (day < horizonFrom) throw new Error(`first-solutions: ${day} is outside the event map's horizon (from ${horizonFrom})`);
      let text = texts.get(day);
      if (text === undefined) {
        map ??= loadEventMap(root, { sinceDays: EVENT_MAP_HORIZON_DAYS, nowMs });
        text = partitionTexts(map.values(), [day], loadPartitionFormat(root)).get(day) ?? '';
        texts.set(day, text);
      }
      return text;
    },
  };
}

/** Day partitions: an unfrozen day from the event map (when given), else in the tree when there, else from the month's
 *  Release archive, else (before the 3-year layer) from the month's current deep-history edition; each asset downloaded
 *  once per run. */
export class PartitionReader {
  private readonly archivedDay = new Map<string, ArchiveEntry>();
  private readonly assets = new Map<string, Promise<string>>();
  private staging: string | null = null;

  constructor(
    private readonly root: string,
    archives: ArchiveEntry[],
    private readonly download: (e: { tag: string; asset: string }, intoDir: string) => void = downloadArchive,
    private readonly deep: DeepHistory = { boundary: null, current: new Map(), start: null },
    /** Days the 5-minute run can still change, and the day that froze last: read from the event map, never from the
     *  tree, which from storage option 4 phase 2 holds a day only from the first derive commit after it froze (APIs.md
     *  Repository size). The walk stops at the last frozen day; only a one-off FIRST_SOLUTIONS_DAYS slice reaches the
     *  unfrozen ones. */
    private readonly unfrozen: UnfrozenDays | null = null,
  ) {
    for (const a of archives) for (const d of a.days ?? []) this.archivedDay.set(d, a);
  }

  private fetchAsset(e: { tag: string; asset: string }): Promise<string> {
    let dir = this.assets.get(e.asset);
    if (!dir) {
      this.staging ??= mkdtempSync(join(tmpdir(), 'efd-fs-arch-'));
      const into = join(this.staging, e.asset.replace(/[^A-Za-z0-9.-]/g, '_'));
      dir = Promise.resolve().then(() => {
        mkdirSync(into, { recursive: true });
        this.download(e, into);
        return into;
      });
      this.assets.set(e.asset, dir);
      dir.catch(() => this.assets.delete(e.asset));
    }
    return dir;
  }

  /** The partition's text, '' when the feed has no partition of that day; throws when an archive or edition cannot be
   *  read. A frozen day missing from the tree and the archives but inside the event map's horizon is read from the
   *  event map: from storage option 4 phase 2 a day reaches the tree with the first derive commit after it froze, so a
   *  derive that has not committed for over PAGES_PARTITION_GRACE_DAYS leaves the newest frozen days out of the tree,
   *  and reading them as empty would move the walk past them. */
  async dayText(day: string): Promise<string> {
    if (this.unfrozen && day >= this.unfrozen.from) return this.unfrozen.text(day);
    const inTree = dayPartitionFile(this.root, day);
    if (existsSync(inTree)) return readFileSync(inTree, 'utf8');
    let entry: { tag: string; asset: string } | undefined = this.archivedDay.get(day);
    if (!entry && this.deep.boundary && day < this.deep.boundary) {
      const e = this.deep.current.get(day.slice(0, 7));
      if (e && e.days.includes(day)) entry = e;
    }
    if (!entry && this.unfrozen?.horizonFrom && day >= this.unfrozen.horizonFrom) {
      console.warn(annotate('warning', `first-solutions: the frozen day ${day} is not in the data checkout (no derive commit since it froze?); read from the event map`));
      return this.unfrozen.text(day);
    }
    if (!entry) return '';
    const file = join(await this.fetchAsset(entry), `${day.slice(8, 10)}.ndjson`);
    return existsSync(file) ? readFileSync(file, 'utf8') : '';
  }

  close(): void {
    if (this.staging) rmSync(this.staging, { recursive: true, force: true });
  }
}

function downloadArchive(e: { tag: string; asset: string }, intoDir: string): void {
  const asset = join(intoDir, e.asset);
  ghRetry(['release', 'download', e.tag, '-R', REPO, '-p', e.asset, '-O', asset, '--clobber']);
  extractTarball(asset, intoDir);
  rmSync(asset, { force: true });
}

export interface LaneContext {
  deadlineMs: number;
  now: () => number;
  collectedAt: () => string;
  pacer: Pacer;
  get: HttpGet;
  wait?: (ms: number) => Promise<void>;
  partitions: { dayText(day: string): Promise<string> };
  plan: (src: HistorySource) => WalkPlan;
  /** One-off slice (FIRST_SOLUTIONS_DAYS): these days in this order instead of the walk. */
  days?: string[];
  /** With `days`: only these native ids of each provider; the cursor is not moved. */
  onlyIds?: Map<string, Set<string>>;
  /** For a deep-history day, the source's raw assets its month's edition was built from (deepKey); null otherwise. */
  deepKeyOf?: (provider: string, day: string) => string | null;
}

export interface LaneResult {
  provider: string;
  records: FirstSolutionRecord[];
  requests: number;
  daysDone: string[];
  error: string | null;
  /** The day the lane stopped before because of MAX_MONTHS_PER_LANE (not a failure: the next run starts there). */
  monthCapAt?: string;
  /** The same for MAX_RECORDS_PER_LANE. */
  recordCapAt?: string;
  /** A request was given up because the run's time was up (`budget`): not a failure either. */
  outOfTime?: boolean;
}

function parseAnswer(src: HistorySource, body: string, id: string, day: string, collected: string): FirstSolutionRecord {
  const base = { provider: src.provider, providerEventId: id, day, collected };
  if (src.method === 'comcat-superseded') return parseComcatSuperseded(body, base);
  if (src.method === 'geonet-history') return parseGeonetHistory(body, base);
  const recs = parseQuakemlAllOrigins(body, src.provider, day, collected, (p) => p, id);
  return recs.find((r) => r.provider_event_id === id) ?? missingRecord(src, base, 'no such event in the answer');
}

/** Walk one source until the deadline, the end of its plan or a failed request. Mutates `cur`. */
export async function runLane(src: HistorySource, cur: SourceCursor, ctx: LaneContext): Promise<LaneResult> {
  const out: LaneResult = { provider: src.provider, records: [], requests: 0, daysDone: [], error: null };
  const oneOff = ctx.days != null;
  const moveCursor = !ctx.onlyIds;
  const only = ctx.onlyIds ? (ctx.onlyIds.get(src.provider) ?? new Set<string>()) : undefined;
  const queue = oneOff ? [...ctx.days!] : null;
  const take = (): string | null => (queue ? (queue.shift() ?? null) : nextDay(cur, ctx.plan(src)));
  /** A one-off slice never replaces the walk's own pending day: that day's offset would be lost and its reports asked
   *  again from the start. The slice's unfinished day stays undone and the walk takes it in its turn. */
  const setPending = (p: NonNullable<SourceCursor['pending']>): void => {
    if (!moveCursor || (oneOff && cur.pending && cur.pending.day !== p.day)) return;
    cur.pending = p;
  };
  const finishDay = (day: string): void => {
    out.daysDone.push(day);
    if (moveCursor) {
      markDone(cur, day);
      if (cur.pending?.day === day) delete cur.pending;
      const key = ctx.deepKeyOf?.(src.provider, day) ?? null;
      if (key != null) (cur.deep ??= {})[day.slice(0, 7)] = key;
    }
  };
  const months = new Set<string>();
  let counted = 0;
  for (let day = take(); day != null && ctx.now() < ctx.deadlineMs; day = take()) {
    if (out.records.length >= MAX_RECORDS_PER_LANE) {
      out.recordCapAt = day;
      break;
    }
    for (; counted < out.records.length; counted++) months.add(out.records[counted]!.day.slice(0, 7));
    if (!months.has(day.slice(0, 7)) && months.size >= MAX_MONTHS_PER_LANE) {
      out.monthCapAt = day;
      break;
    }
    let ids: string[];
    try {
      const read = idsInPartition(await ctx.partitions.dayText(day), src.provider);
      ids = read.ids;
      if (read.bad) console.log(annotate('warning', `first-solutions ${src.provider}: partition ${day}: ${read.bad} unreadable line(s) skipped`));
    } catch (err) {
      out.error = `partition ${day}: ${err instanceof Error ? err.message : String(err)}`;
      break;
    }
    if (only) ids = ids.filter((id) => only.has(id));
    const collected = ctx.collectedAt();

    if (src.unit === 'day') {
      if (!ids.length) {
        finishDay(day);
        continue;
      }
      const res = await fetchPolitely(src.url(day), src, ctx.pacer, ctx.get, ctx.wait, ctx);
      out.requests += res.attempts;
      if (res.kind === 'fail') {
        out.error = `${day}: ${res.error}`;
        break;
      }
      if (res.kind === 'budget') {
        out.outOfTime = true;
        break;
      }
      let recs: FirstSolutionRecord[] = [];
      /** Why the answer is over its cap, when it is. */
      let tooLarge = res.kind === 'too_large' ? res.error : null;
      if (res.kind === 'ok') {
        try {
          recs = parseQuakemlAllOrigins(res.body, src.provider, day, collected, src.idOf ?? ((p) => p));
        } catch (err) {
          out.error = `${day}: unreadable answer: ${err instanceof Error ? err.message : String(err)}`;
          break;
        }
        if (recs.length > MAX_DAY_EVENTS) tooLarge = `over ${MAX_DAY_EVENTS} events in the day answer`;
      }
      if (tooLarge != null) {
        const tries = (cur.pending?.day === day ? (cur.pending.tooLarge ?? 0) : 0) + 1;
        if (tries < TOO_LARGE_RETRIES) {
          setPending({ day, offset: 0, tooLarge: tries });
          out.error = `${day}: ${tooLarge}; asked again next run (${tries}/${TOO_LARGE_RETRIES})`;
          break;
        }
        recs = ids.map((id) => missingRecord(src, { provider: src.provider, providerEventId: id, day, collected }, 'answer too large'));
      } else if (res.kind === 'gone') {
        // Any other client error to a day query means the request itself is refused (a parameter the node stopped
        // supporting): never record a whole day as missing for that.
        if (res.status !== 204 && res.status !== 404) {
          out.error = `${day}: HTTP ${res.status} to the day query`;
          break;
        }
        // Nothing for a day the feed holds reports of: either the node dropped those events (USP answered 204 for
        // 2026-08-25, whose one report it no longer lists, and 200 for the day before, on 2026-10-01), or it is down
        // and answers 204 to everything (NOA that day). Ask it again for the last day it answered with content: if
        // that day still has content the node is up and the empty day is real, recorded at once.
        let alive = false;
        if (cur.contentDay && cur.contentDay !== day) {
          const probe = await fetchPolitely(src.url(cur.contentDay), src, ctx.pacer, ctx.get, ctx.wait, ctx);
          out.requests += probe.attempts;
          if (probe.kind === 'budget') {
            out.outOfTime = true;
            break;
          }
          if (probe.kind === 'fail') {
            out.error = `${day}: no content (HTTP ${res.status}), and the check of ${cur.contentDay} failed: ${probe.error}`;
            break;
          }
          // An answer over the cap has content, and so shows the node is up.
          alive = probe.kind === 'ok' || probe.kind === 'too_large';
        }
        if (!alive) {
          const tries = (cur.pending?.day === day ? (cur.pending.empty ?? 0) : 0) + 1;
          if (tries < EMPTY_DAY_RETRIES) {
            setPending({ day, offset: 0, empty: tries });
            out.error = `${day}: no content (HTTP ${res.status}) for a day the feed holds ${ids.length} report(s) of${cur.contentDay ? `, and none for ${cur.contentDay}, which had content` : ''}; asked again next run (${tries}/${EMPTY_DAY_RETRIES})`;
            break;
          }
        }
        recs = ids.map((id) => missingRecord(src, { provider: src.provider, providerEventId: id, day, collected }, `http ${res.status}`));
      } else {
        if (moveCursor && recs.length) cur.contentDay = day;
        const have = new Set(recs.map((r) => r.provider_event_id));
        for (const id of ids) if (!have.has(id)) recs.push(missingRecord(src, { provider: src.provider, providerEventId: id, day, collected }, 'not in the day answer'));
      }
      // One at a time: a day can list more events than one call takes as arguments (util.ts minOf).
      for (const rec of recs) out.records.push(rec);
      finishDay(day);
      continue;
    }

    // One request per report, resumable inside the day.
    let i = cur.pending?.day === day && moveCursor ? cur.pending.offset : 0;
    /** The report that answered over the cap in an earlier run, and in how many. */
    let held = cur.pending?.day === day && moveCursor && cur.pending.tooLargeId != null ? { tooLargeId: cur.pending.tooLargeId, tooLarge: cur.pending.tooLarge ?? 0 } : null;
    let streakStart = -1;
    let streakRecords = 0;
    /** Where the streak's records begin in out.records. */
    let streakFrom = 0;
    for (; i < ids.length; i++) {
      if (ctx.now() >= ctx.deadlineMs) break;
      const id = ids[i]!;
      // No request address can be built from a surrogate without its pair. Admission refuses such an id (admit.ts);
      // one that a stored partition holds is recorded as missing.
      if (/\p{Cs}/u.test(id)) {
        out.records.push(missingRecord(src, { provider: src.provider, providerEventId: id, day, collected: ctx.collectedAt() }, 'id is not well-formed text'));
        continue;
      }
      const res = await fetchPolitely(src.url(id), src, ctx.pacer, ctx.get, ctx.wait, ctx);
      out.requests += res.attempts;
      if (res.kind === 'fail') {
        out.error = `${src.provider}:${id}: ${res.error}`;
        break;
      }
      if (res.kind === 'budget') {
        out.outOfTime = true;
        break;
      }
      const at = ctx.collectedAt();
      if (res.kind === 'too_large') {
        const tries = (held?.tooLargeId === id ? held.tooLarge : 0) + 1;
        if (tries < TOO_LARGE_RETRIES) {
          held = { tooLargeId: id, tooLarge: tries };
          out.error = `${src.provider}:${id}: ${res.error}; asked again next run (${tries}/${TOO_LARGE_RETRIES})`;
          break;
        }
        out.records.push(missingRecord(src, { provider: src.provider, providerEventId: id, day, collected: at }, 'answer too large'));
        streakStart = -1;
        streakRecords = 0;
        continue;
      }
      if (res.kind === 'gone') {
        if (streakStart < 0) {
          streakStart = i;
          streakFrom = out.records.length;
        }
        streakRecords++;
        out.records.push(missingRecord(src, { provider: src.provider, providerEventId: id, day, collected: at }, `http ${res.status}`));
        if (streakRecords >= GONE_STREAK_LIMIT) {
          out.records.splice(streakFrom);
          i = streakStart;
          out.error = `${src.provider}: ${GONE_STREAK_LIMIT} answers in a row without the event (last HTTP ${res.status}); stopped at ${ids[streakStart]} of ${day}`;
          break;
        }
        continue;
      }
      streakStart = -1;
      streakRecords = 0;
      try {
        out.records.push(parseAnswer(src, res.body, id, day, at));
      } catch (err) {
        out.error = `${src.provider}:${id}: unreadable answer: ${err instanceof Error ? err.message : String(err)}`;
        break;
      }
    }
    if (i >= ids.length && !out.error) {
      finishDay(day);
      continue;
    }
    // The count stays while its report is still ahead, also when the run stopped before reaching it.
    setPending({ day, offset: i, ...(held && ids.indexOf(held.tooLargeId) >= i ? held : {}) });
    break;
  }
  return out;
}

// --- chunks, Releases, cursor files ------------------------------------------------------------------------------------

export interface ChunkLine {
  source: string;
  month: string;
  /** The Release holding the asset; null for a local run that uploaded nothing. */
  tag: string | null;
  asset: string;
  records: number;
  bytes: number;
  sha256: string;
  days: [string, string];
  run: string;
  collected: string;
}

export const releaseTag = (month: string): string => `first-solutions-${month}`;
const chunkAsset = (source: string, month: string, run: string): string => `fs-${source}-${month}-${run}.ndjson.gz`;

/** Group a lane's records into chunks, one per event month: gzip NDJSON, records in (day, id) order. */
export function buildChunks(provider: string, records: FirstSolutionRecord[], run: string): Array<{ line: ChunkLine; body: Buffer }> {
  const byMonth = new Map<string, FirstSolutionRecord[]>();
  for (const r of records) {
    const m = r.day.slice(0, 7);
    (byMonth.get(m) ?? byMonth.set(m, []).get(m)!).push(r);
  }
  const out: Array<{ line: ChunkLine; body: Buffer }> = [];
  for (const [month, recs] of [...byMonth].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    recs.sort((a, b) => (a.day + a.provider_event_id < b.day + b.provider_event_id ? -1 : a.day + a.provider_event_id > b.day + b.provider_event_id ? 1 : 0));
    const body = gzipSync(Buffer.from(recs.map((r) => JSON.stringify(r)).join('\n') + '\n'), { level: 9 });
    const days = recs.map((r) => r.day).sort();
    out.push({
      line: {
        source: provider,
        month,
        tag: null,
        asset: chunkAsset(provider, month, run),
        records: recs.length,
        bytes: body.length,
        sha256: createHash('sha256').update(body).digest('hex'),
        days: [days[0]!, days[days.length - 1]!],
        run,
        collected: recs.map((r) => r.collected).sort().pop()!,
      },
      body,
    });
  }
  return out;
}

/** The lane's run, entered in its cursor. A run with nothing to do leaves it as it was, so the commit job has nothing to
 *  commit. An error counts a failure; a run that the time budget stopped before it got any record counts neither a
 *  failure nor an answer. */
export function noteLaneRun(cur: SourceCursor, res: LaneResult, at: string): void {
  if (res.requests === 0 && res.daysDone.length === 0 && !res.error) return;
  cur.requests += res.requests;
  cur.records += res.records.length;
  cur.lastRun = at;
  if (res.error) recordFailure(cur, res.error, at);
  else if (res.requests > 0 && !(res.outOfTime && !res.records.length)) recordAnswer(cur);
}

export interface LaneOutput {
  res: LaneResult;
  chunks: ReturnType<typeof buildChunks>;
}

/** Walk the sources side by side and pack each one's records into chunks. A lane that throws in either gives the run no
 *  records: its cursor goes back to `before` (the run's starting point, JSON by provider) and its result carries the
 *  error. The other lanes go on. */
export async function runLanes(
  sources: readonly HistorySource[],
  cursor: FirstSolutionsCursor,
  before: ReadonlyMap<string, string>,
  ctx: LaneContext,
  run: string,
): Promise<LaneOutput[]> {
  return Promise.all(
    sources.map(async (s): Promise<LaneOutput> => {
      try {
        const res = await runLane(s, cursor.sources[s.provider]!, ctx);
        return { res, chunks: buildChunks(s.provider, res.records, run) };
      } catch (err) {
        cursor.sources[s.provider] = JSON.parse(before.get(s.provider)!) as SourceCursor;
        console.error(crashText(`first-solutions ${s.provider}: the lane failed:`, err));
        console.log(annotate('warning', `first-solutions ${s.provider}: the lane failed, its work of this run is asked again next run: ${errorLine(err)}`));
        return { res: { provider: s.provider, records: [], requests: 0, daysDone: [], error: errorLine(err) }, chunks: [] };
      }
    }),
  );
}

function ensureRelease(tag: string): void {
  try {
    gh(['release', 'view', tag, '-R', REPO, '--json', 'tagName']);
    return;
  } catch {
    /* not there yet */
  }
  const notes =
    'Earliest-solutions side index (PF-5i P-3): gzip NDJSON chunks, one line per provider report with every solution ' +
    "the provider still keeps in its version history. Listed in the data branch's knowledge/first_solutions/chunks.ndjson; " +
    'read with scripts/first-observations.ts (APIs.md, Earliest solutions).';
  try {
    ghRetryNet(['release', 'create', tag, '-R', REPO, '--target', 'main', '--title', tag, '--notes', notes, '--latest=false']);
  } catch {
    sleepMs(3_000);
    ghRetryNet(['release', 'view', tag, '-R', REPO, '--json', 'tagName']);
  }
}

/** Upload one chunk to its month's Release and check it is listed with its size. Asset names carry the run, so an
 *  upload never replaces anything. */
function uploadChunk(line: ChunkLine, file: string): void {
  const tag = releaseTag(line.month);
  ensureRelease(tag);
  ghRetry(['release', 'upload', tag, file, '-R', REPO]);
  // The paginated assets endpoint (history-store.ts), not `gh release view --json assets`: a month's Release collects
  // one chunk per source and run (a few hundred over its life), and the check must see the newest one.
  const a = new GitHubStore().list(tag).find((x) => x.name === line.asset);
  if (!a || a.size !== line.bytes || a.state !== 'uploaded') throw new Error(`asset ${line.asset} not listed as uploaded with ${line.bytes} bytes`);
}

const sha256Of = (s: string | null): string | null => (s == null ? null : createHash('sha256').update(s).digest('hex'));
const readOr = (f: string): string | null => (existsSync(f) ? readFileSync(f, 'utf8') : null);

/** A run's output as its `first-solutions-out` artifact holds it. */
export interface RunOutput {
  cursorText: string;
  chunksText: string;
  base: { cursor_sha256: string | null; chunks_sha256: string | null };
  summary: { run?: string; uploaded?: boolean };
}

/** The files of a `first-solutions-out` artifact this collector takes over, each with the most it reads of it. On
 *  2026-12-22 `data` held a 116 KB cursor and a 1.6 MB chunk list, which grows by up to about 0.6 MB a month. */
export const ADOPTED_FILE_CAPS = {
  'cursor.json': 4 * 2 ** 20,
  'chunks.ndjson': 48 * 2 ** 20,
  'base.json': 64 * 1024,
  'summary.json': 2 ** 20,
} as const;
/** first-solutions.yml keeps the artifact this many days. */
export const ADOPT_RETENTION_DAYS = 7;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isCount = (v: unknown): boolean => Number.isSafeInteger(v) && (v as number) >= 0;
const isText = (max: number) => (v: unknown): boolean => typeof v === 'string' && v.length <= max;
const isInstant = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(v) && !Number.isNaN(Date.parse(v));
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const RUN = /^(r\d{1,20}-\d{1,6}|local-\d{8}T\d{6})$/;
/** `invalid`: the output is not one this collector writes, which is worth a warning; the other reasons are everyday. */
export type AdoptVerdict = { added: ChunkLine[] } | { reason: string; invalid?: true };
type Checks<T> = { [K in keyof Required<T>]: (v: unknown) => boolean };

/** The first field of `o` that `checks` does not know or refuses, else the first of `needed` that is missing, or null. */
function badField<T>(o: Record<string, unknown>, checks: Checks<T>, needed: readonly (keyof T & string)[]): string | null {
  for (const [k, v] of Object.entries(o)) if (!Object.hasOwn(checks, k) || !checks[k as keyof T](v)) return k.slice(0, 40);
  return needed.find((k) => !Object.hasOwn(o, k)) ?? null;
}

/**
 * Whether an earlier run's cursor and the chunk lines it added have the shape this collector writes: known sources,
 * known fields (Checks makes the type check fail when SourceCursor or ChunkLine gains one), real days that are not in the
 * future, chunks named as buildChunks names them. Returns the added lines, or why not.
 */
export function validateAdoptedOutput(cursorText: string, addedText: string, nowMs: number): AdoptVerdict {
  const invalid = (reason: string): AdoptVerdict => ({ reason, invalid: true });
  const today = eventDayKey(nowMs);
  const isDay = (v: unknown): v is string => {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
    const ms = Date.parse(`${v}T00:00:00Z`);
    return !Number.isNaN(ms) && eventDayKey(ms) === v && v <= today;
  };
  const isSource = (v: unknown): boolean => HISTORY_SOURCES.some((s) => s.provider === v);
  const isRange = (v: unknown): v is [string, string] => Array.isArray(v) && v.length === 2 && isDay(v[0]) && isDay(v[1]) && v[0] <= v[1];
  const pending: Checks<NonNullable<SourceCursor['pending']>> = { day: isDay, offset: isCount, empty: isCount, tooLarge: isCount, tooLargeId: isText(200) };
  const file: Checks<FirstSolutionsCursor> = { schema: (v) => v === 1, sources: isObj };
  const source: Checks<SourceCursor> = {
    done: (v) => Array.isArray(v) && v.every((r, i) => isRange(r) && (i === 0 || (v[i - 1] as [string, string])[1] < r[0])),
    pending: (v) => isObj(v) && badField(v, pending, ['day', 'offset']) === null,
    contentDay: isDay,
    failures: isCount,
    lastError: isText(300),
    failingSince: isInstant,
    deep: (v) => isObj(v) && Object.entries(v).every(([month, key]) => MONTH.test(month) && isDay(`${month}-01`) && isText(2_000)(key)),
    requests: isCount,
    records: isCount,
    lastRun: isInstant,
  };
  const line: Checks<ChunkLine> = {
    source: isSource,
    month: (v) => typeof v === 'string' && MONTH.test(v),
    tag: (v) => v === null || isText(40)(v),
    asset: isText(120),
    records: isCount,
    bytes: isCount,
    sha256: (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v),
    days: isRange,
    run: (v) => typeof v === 'string' && RUN.test(v),
    collected: isInstant,
  };
  try {
    const cursor = JSON.parse(cursorText) as unknown;
    const badFile = isObj(cursor) ? badField(cursor, file, ['schema', 'sources']) : 'not an object';
    if (badFile) return invalid(`its cursor is not valid: ${badFile}`);
    for (const [provider, cur] of Object.entries((cursor as FirstSolutionsCursor).sources)) {
      if (!isSource(provider)) return invalid(`its cursor names an unknown source: ${provider.slice(0, 40)}`);
      const bad = isObj(cur) ? badField(cur, source, ['done', 'failures', 'requests', 'records']) : 'not an object';
      if (bad) return invalid(`its cursor of ${provider} is not valid: ${bad}`);
    }
    const added: ChunkLine[] = [];
    for (const text of addedText.split('\n').filter((l) => l.trim())) {
      const l = JSON.parse(text) as unknown;
      const bad = isObj(l) ? badField(l, line, Object.keys(line) as (keyof ChunkLine)[]) : 'not an object';
      if (bad) return invalid(`a chunk line is not valid: ${bad}`);
      const c = l as ChunkLine;
      if (c.tag !== releaseTag(c.month)) return invalid('a chunk line names no Release asset');
      if (c.asset !== chunkAsset(c.source, c.month, c.run) || !c.days.every((d) => d.startsWith(c.month))) return invalid('a chunk line does not match its asset');
      added.push(c);
    }
    return { added };
  } catch (err) {
    return invalid(`its output does not parse: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Whether an earlier run's output can be taken over as this run's starting point. A commit job waiting for the writer
 * lock is cancelled when another writer queues behind it (GitHub keeps one pending job per group; run 36909538501 on
 * 2026-10-01 lost its commit that way, 41 uploaded chunks and half an hour of requests unlisted). Its output is still
 * valid when it was uploaded and built on exactly the cursor and chunk list `data` holds now: then its commit never
 * landed and nothing else did, and its chunk list is the current one with lines added. What it adds has to pass
 * validateAdoptedOutput. Returns the added lines, or why not.
 */
export function adoptable(prev: RunOutput, now: { cursorText: string | null; chunksText: string | null }, nowMs: number = Date.now()): AdoptVerdict {
  if (prev.summary.uploaded !== true) return { reason: 'it uploaded nothing' };
  if (prev.base.cursor_sha256 !== sha256Of(now.cursorText) || prev.base.chunks_sha256 !== sha256Of(now.chunksText)) {
    return { reason: 'it was built on another cursor or chunk list than data holds now (its commit landed, or a later one did)' };
  }
  const have = now.chunksText ?? '';
  if (!prev.chunksText.startsWith(have)) return { reason: 'its chunk list does not extend the current one' };
  if (prev.chunksText === have && prev.cursorText === (now.cursorText ?? '')) return { reason: 'it changed nothing' };
  return validateAdoptedOutput(prev.cursorText, prev.chunksText.slice(have.length), nowMs);
}

/** What adoptEarlierRun reads from GitHub. */
export interface AdoptIo {
  /** GitHub's parsed JSON for an API path; throws when it cannot be read. */
  json(path: string): Promise<unknown>;
  /** Unpack the run's `first-solutions-out` artifact into `dir`. */
  download(runId: number, dir: string): void;
  /** The assets of a Release. */
  assets(tag: string): AssetInfo[];
}

const ghAdoptIo = (): AdoptIo => {
  const store = new GitHubStore();
  return {
    json: ghApiJson,
    download: (runId, dir) => void gh(['run', 'download', String(runId), '-R', REPO, '-n', 'first-solutions-out', '-D', dir]),
    assets: (tag) => store.list(tag),
  };
};

/** The newest earlier run of first-solutions.yml on `main` (scripts/lib/trusted-runs.mjs) that left a
 *  `first-solutions-out` artifact, when its output is adoptable and every chunk it added is in its Release with the
 *  listed size. Read only; any failure, and a search its bounds cut short, means no adoption. */
export async function adoptEarlierRun(
  now: { cursorText: string | null; chunksText: string | null },
  io: AdoptIo = ghAdoptIo(),
  nowMs: number = Date.now(),
): Promise<{ run: string; cursorText: string; chunksText: string; added: ChunkLine[] } | null> {
  const staging = mkdtempSync(join(tmpdir(), 'efd-fs-adopt-'));
  try {
    // This run's own artifact does not exist yet; on a re-run of the whole run it is the first attempt's, which is
    // exactly the output to take over.
    const search = await findTrustedArtifacts({
      get: (path) => io.json(path),
      repo: REPO,
      name: 'first-solutions-out',
      workflows: ['first-solutions.yml'],
      sinceMs: nowMs - ADOPT_RETENTION_DAYS * DAY,
    });
    const [newest] = search.artifacts;
    if (!newest) {
      if (search.complete) console.log('first-solutions: no earlier run left an output to take over');
      else console.log(annotate('warning', `first-solutions: could not look for an earlier run to take over: ${search.message}`));
      return null;
    }
    io.download(newest.runId, staging);
    const read = (f: keyof typeof ADOPTED_FILE_CAPS): string | null => {
      const file = join(staging, f);
      const size = existsSync(file) ? statSync(file).size : 0;
      if (size > ADOPTED_FILE_CAPS[f]) throw new Error(`${f} of run ${newest.runId} has ${size} bytes, over ${ADOPTED_FILE_CAPS[f]}`);
      return readOr(file);
    };
    const [cursorText, chunksText, baseText, summaryText] = [read('cursor.json'), read('chunks.ndjson'), read('base.json'), read('summary.json')];
    if (cursorText == null || chunksText == null || baseText == null || summaryText == null) return null;
    const prev: RunOutput = { cursorText, chunksText, base: JSON.parse(baseText) as RunOutput['base'], summary: JSON.parse(summaryText) as RunOutput['summary'] };
    const name = typeof prev.summary.run === 'string' && RUN.test(prev.summary.run) ? prev.summary.run : `r${newest.runId}`;
    const verdict = adoptable(prev, now, nowMs);
    if ('reason' in verdict) {
      const why = `first-solutions: nothing to take over from run ${name}: ${logSafe(verdict.reason, 300)}`;
      if (verdict.invalid) console.log(annotate('warning', why));
      else logLine(why);
      return null;
    }
    const listed = new Map<string, Map<string, AssetInfo>>();
    for (const l of verdict.added) {
      const assets = listed.get(l.tag!) ?? listed.set(l.tag!, new Map(io.assets(l.tag!).map((a) => [a.name, a]))).get(l.tag!)!;
      const a = assets.get(l.asset);
      if (!a || a.size !== l.bytes || a.state !== 'uploaded') {
        console.log(annotate('warning', `first-solutions: run ${name} is not taken over: ${l.tag}/${l.asset} is not in its Release with ${l.bytes} bytes`));
        return null;
      }
    }
    return { run: name, cursorText, chunksText, added: verdict.added };
  } catch (err) {
    console.log(annotate('warning', `first-solutions: could not look for an earlier run to take over: ${errorLine(err)}`));
    return null;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export function firstSolutionsPaths(root: string) {
  const dir = join(root, 'knowledge', 'first_solutions');
  return { dir, cursor: join(dir, 'cursor.json'), chunks: join(dir, 'chunks.ndjson') };
}

function expandDays(spec: string): string[] {
  const out: string[] = [];
  for (const part of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
    const [a, b] = part.split('..');
    if (!b) out.push(a!);
    else for (let d = a!; d <= b; d = addDays(d, 1)) out.push(d);
  }
  return out;
}

/** The run's budget and request spacing: FIRST_SOLUTIONS_BUDGET_MIN (the dispatch's `budget_minutes`) when set, else
 *  FIRST_SOLUTIONS_BUDGET_MS (30 min); FIRST_SOLUTIONS_MIN_INTERVAL_MS raised to 1000. Blank means the default; any
 *  other value that is not a whole number >= 1 stops the run with an error naming the variable (envNumber). */
export function firstSolutionsLimits(env: NodeJS.ProcessEnv = process.env): { budgetMs: number; minIntervalMs: number } {
  const budgetMs = env.FIRST_SOLUTIONS_BUDGET_MIN?.trim()
    ? envNumber('FIRST_SOLUTIONS_BUDGET_MIN', 30, {}, env) * 60_000
    : envNumber('FIRST_SOLUTIONS_BUDGET_MS', 30 * 60_000, {}, env);
  const minIntervalMs = Math.max(1000, envNumber('FIRST_SOLUTIONS_MIN_INTERVAL_MS', 1000, {}, env));
  return { budgetMs, minIntervalMs };
}

async function main(): Promise<void> {
  const root = dataPaths().root;
  const outDir = process.env.FIRST_SOLUTIONS_OUT ?? 'first-solutions-out';
  const upload = process.env.FIRST_SOLUTIONS_UPLOAD === '1';
  const startedMs = Date.now();
  const { budgetMs, minIntervalMs } = firstSolutionsLimits();
  const run = process.env.GITHUB_RUN_ID ? `r${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT ?? '1'}` : `local-${isoFromMs(startedMs).replace(/[-:]/g, '').slice(0, 15)}`;
  const onlySources = process.env.FIRST_SOLUTIONS_SOURCES ? new Set(process.env.FIRST_SOLUTIONS_SOURCES.split(',').map((s) => s.trim()).filter(Boolean)) : null;
  const days = process.env.FIRST_SOLUTIONS_DAYS ? expandDays(process.env.FIRST_SOLUTIONS_DAYS) : undefined;
  let onlyIds: Map<string, Set<string>> | undefined;
  if (process.env.FIRST_SOLUTIONS_ONLY_IDS) {
    if (!days) throw new Error('FIRST_SOLUTIONS_ONLY_IDS needs FIRST_SOLUTIONS_DAYS');
    onlyIds = new Map();
    for (const key of process.env.FIRST_SOLUTIONS_ONLY_IDS.split(',').map((s) => s.trim()).filter(Boolean)) {
      const i = key.indexOf(':');
      const p = key.slice(0, i);
      (onlyIds.get(p) ?? onlyIds.set(p, new Set()).get(p)!).add(key.slice(i + 1));
    }
  }

  const fsp = firstSolutionsPaths(root);
  const cursorText = readOr(fsp.cursor);
  const chunksText = readOr(fsp.chunks);
  // An uploading run first takes over an earlier run whose commit never landed (FIRST_SOLUTIONS_ADOPT=1 / 0 forces or
  // forbids the look, which only reads). What this run writes is then that run's work plus its own.
  const adopt = process.env.FIRST_SOLUTIONS_ADOPT ? process.env.FIRST_SOLUTIONS_ADOPT === '1' : upload;
  const adopted = adopt ? await adoptEarlierRun({ cursorText, chunksText }) : null;
  if (adopted) {
    logLine(`first-solutions: taking over run ${adopted.run}, whose commit never landed: ${adopted.added.length} chunk(s), ${adopted.added.reduce((n, l) => n + l.records, 0)} record(s) already uploaded`);
  }
  const startCursorText = adopted ? adopted.cursorText : cursorText;
  const startChunksText = adopted ? adopted.chunksText : chunksText;
  const cursor: FirstSolutionsCursor = startCursorText ? (JSON.parse(startCursorText) as FirstSolutionsCursor) : newCursor();
  const backfillText = readOr(dataPaths(root).backfillCursor);
  const targetStart = (backfillText ? (JSON.parse(backfillText) as { targetStart?: string }).targetStart : undefined) ?? '2023-07-06';
  const archivesText = readOr(dataPaths(root).archivesIndex);
  const archives = archivesText ? ((JSON.parse(archivesText) as { list: ArchiveEntry[] }).list ?? []) : [];
  const historyText = readOr(join(dataPaths(root).indexDir, 'history.json'));
  const deep = deepHistory(historyText ? (JSON.parse(historyText) as { boundary?: string; editions?: DeepEdition[] }) : null);
  const walkStart = deep.start && deep.start < targetStart ? deep.start : targetStart;
  const settledEnd = addDays(eventDayKey(startedMs - FROZEN_AFTER_DAYS * DAY), -1);
  const plan = (src: HistorySource): WalkPlan => ({
    targetStart: walkStart,
    logStart: LOG_START_DAY,
    settledEnd,
    retentionStart: src.retentionDays ? addDays(eventDayKey(Date.now() - src.retentionDays * DAY), 1) : null,
  });

  const sources = HISTORY_SOURCES.filter((s) => !onlySources || onlySources.has(s.provider));
  const before = new Map<string, string>();
  for (const s of sources) {
    cursor.sources[s.provider] ??= newSourceCursor();
    before.set(s.provider, JSON.stringify(cursor.sources[s.provider]));
    if (!onlyIds) {
      const reopened = reopenChangedDeepMonths(s.provider, cursor.sources[s.provider]!, deep);
      if (reopened.length) logLine(`first-solutions ${s.provider}: deep month(s) ${reopened.join(', ')} have a new edition with other ${s.provider} rows; collected again`);
    }
  }
  const partitions = new PartitionReader(root, archives, undefined, deep, unfrozenFromEventMap(root, startedMs));
  const deepKeyOf = (provider: string, day: string): string | null => {
    if (!deep.boundary || day >= deep.boundary) return null;
    const e = deep.current.get(day.slice(0, 7));
    return e ? deepKey(provider, e) : null;
  };
  const pacer = new Pacer(minIntervalMs);
  const ctx: LaneContext = {
    deadlineMs: startedMs + budgetMs,
    now: Date.now,
    collectedAt: () => isoFromMs(Date.now()),
    pacer,
    get: httpGet,
    partitions,
    plan,
    days,
    onlyIds,
    deepKeyOf,
  };
  logLine(`first-solutions: run ${run}, budget ${Math.round(budgetMs / 1000)} s, target ${walkStart}${walkStart !== targetStart ? ` (deep history from ${walkStart}, 3-year layer from ${targetStart})` : ''}, settled to ${settledEnd}, sources ${sources.map((s) => s.provider).join(',')}${days ? `, one-off days ${days.join(',')}` : ''}`);
  let lanes: LaneOutput[];
  try {
    lanes = await runLanes(sources, cursor, before, ctx, run);
  } finally {
    partitions.close();
  }
  // One bounded line, once: the log line below, summary.json and the cursor all hold this text.
  for (const { res } of lanes) if (res.error) res.error = logSafe(res.error);

  mkdirSync(join(outDir, 'chunks'), { recursive: true });
  const newLines: ChunkLine[] = [];
  const blockers: string[] = [];
  const summary: Record<string, unknown> = {};
  const nowIso = isoFromMs(Date.now());
  for (const { res, chunks } of lanes) {
    const cur = cursor.sources[res.provider]!;
    let uploadError: string | null = null;
    for (const c of chunks) {
      const file = join(outDir, 'chunks', c.line.asset);
      writeFileSync(file, c.body);
      if (upload && !uploadError) {
        try {
          uploadChunk(c.line, file);
          c.line.tag = releaseTag(c.line.month);
        } catch (err) {
          uploadError = errorLine(err);
        }
      }
    }
    if (uploadError) {
      // Nothing of this source counts: its cursor goes back to where the run found it, its chunks stay unlisted.
      const reverted = JSON.parse(before.get(res.provider)!) as SourceCursor;
      if (!onlyIds) recordFailure(reverted, `upload: ${uploadError}`, nowIso);
      cursor.sources[res.provider] = reverted;
      console.log(annotate('warning', `first-solutions ${res.provider}: upload failed, the run's work is asked again next run: ${uploadError}`));
      summary[res.provider] = { upload_error: uploadError, requests: res.requests, failures: reverted.failures };
      continue;
    }
    newLines.push(...chunks.map((c) => c.line));
    if (!onlyIds) noteLaneRun(cur, res, nowIso);
    const level = stallLevel(cur);
    const left = daysLeft(cur, plan(HISTORY_SOURCES.find((s) => s.provider === res.provider)!));
    summary[res.provider] = { requests: res.requests, records: res.records.length, days: res.daysDone.length, pending: cur.pending ?? null, days_left: left, failures: cur.failures, error: res.error };
    logLine(
      `first-solutions ${res.provider}: ${res.requests} request(s), ${res.records.length} record(s), ${res.daysDone.length} day(s) done${res.daysDone.length ? ` (${res.daysDone[0]}..${res.daysDone[res.daysDone.length - 1]})` : ''}, pending ${cur.pending ? `${cur.pending.day}+${cur.pending.offset}` : 'none'}, ${left} day(s) left${res.error ? `, stopped: ${res.error}` : ''}${res.monthCapAt ? `, stopped before ${res.monthCapAt}: ${MAX_MONTHS_PER_LANE} event months this run` : ''}${res.recordCapAt ? `, stopped before ${res.recordCapAt}: ${MAX_RECORDS_PER_LANE} records this run` : ''}${res.outOfTime ? ', stopped at the time budget' : ''}`,
    );
    if (level === 'warn') console.log(annotate('warning', `first-solutions ${res.provider}: ${cur.failures} failed runs in a row since ${cur.failingSince}: ${cur.lastError}`));
  }
  // Every standing block, on every run (SHLTR-151): each lane whose walk has failed for days, whether or not this run
  // asked it (a one-off `sources` dispatch); none = the workflow uploads a '#' marker and the board resolves.
  blockers.push(...stallBlocks(cursor, HISTORY_SOURCES.map((s) => s.provider)));

  writeFileSync(join(outDir, 'cursor.json'), JSON.stringify(cursor, null, 2) + '\n');
  writeFileSync(join(outDir, 'chunks.ndjson'), (startChunksText ?? '') + newLines.map((l) => JSON.stringify(l) + '\n').join(''));
  // The base is what `data` holds (the commit job checks it), also when the run started from a taken-over run's output.
  writeFileSync(join(outDir, 'base.json'), JSON.stringify({ cursor_sha256: sha256Of(cursorText), chunks_sha256: sha256Of(chunksText) }, null, 2) + '\n');
  writeFileSync(
    join(outDir, 'summary.json'),
    JSON.stringify({ run, started: isoFromMs(startedMs), finished: nowIso, uploaded: upload, ...(adopted ? { took_over: { run: adopted.run, chunks: adopted.added.length } } : {}), sources: summary }, null, 2) + '\n',
  );
  if (blockers.length) writeFileSync(join(outDir, 'blocked.txt'), markerText(blockers));
  const total = newLines.reduce((s, l) => s + l.bytes, 0);
  logLine(`first-solutions: ${newLines.length} chunk(s), ${newLines.reduce((s, l) => s + l.records, 0)} record(s), ${total} bytes${upload ? ' uploaded' : ' (local only)'}; ${Math.round((Date.now() - startedMs) / 1000)} s`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await main().catch((err) => {
    console.error(crashText('first-solutions failed:', err));
    process.exit(1);
  });
}
