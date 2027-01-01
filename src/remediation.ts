import { eventDayKey, nodeToFeature } from './bitemporal.js';
import { REMERGE_EPOCH, REMERGE_INGEST_TIME } from './config.js';
import { afadCorrections } from './correction.js';
import { Resolver } from './dedup.js';
import { dayPartitionText, type PartitionFormat } from './partitions.js';
import { configMap, priorityMap } from './providers.js';
import { remergeNodes } from './remerge.js';
import { byIngestOrder, emptyTally, screen } from './quality.js';
import type { EventNode, ProviderConfig, RawObs } from './types.js';

/**
 * FEED-DQ-1 / DQ-3: the saturated backfill days. When even a one-day backfill window filled a source's page cap, the
 * walk kept the capped rows (partial) and recorded the day in its cursor (`saturatedDays`, knowledge/index/
 * backfill.json) "for later sub-day remediation", which never came: on 2026-10-04 KAGSR 2025-07-30 (the day after the
 * M8.8 Kamchatka mainshock), 23 AFAD days of the Sındırgı sequences (2025-08-11…25, 2025-10-28…11-12) and 3 IMO days.
 *
 * Every one of them lies in a month already rolled to an `archive-YYYY-MM` Release, i.e. frozen: the normal path
 * (backfill's Resolver writing the day partition, the month re-rolled) would rewrite a frozen day and replace a
 * published Release asset, which the feed never does. So the remediation is ADDITIVE, like the deep-history editions:
 * the source's whole day is asked again in sub-day windows (split until no window fills the cap), the rows go through
 * the same screen and Resolver as backfill (merge off) on top of the archived day and its neighbours, and the result
 * is published as an immutable day edition — the complete day after remediation, in the day-partition format — beside
 * a raw asset with exactly what the source answered, in the Release `remediation-YYYY`, indexed in
 * knowledge/index/remediation.json. The archived day, its Release asset and the manifest stay as they were; a consumer
 * that wants the repaired day reads the edition the index names (APIs.md, Remediation editions).
 *
 * The same mechanism repairs the 2026-06-28..07-03 seam (`reason: 'seam'`): days the live layer's start left empty for
 * the 15 sources the onboarding bootstrap seeded as complete. Explicit refills go through a persistent queue in the
 * index (`refill_queue`), taken day by day once each day is archived; one edition is built per day from all of its
 * sources' raw assets, and a neighbour is read as consumers read it (its current edition, else its archived day).
 */

/** Kamchatka first, then the Sındırgı sequence (AFAD), then the rest. */
export const REMEDIATION_ORDER: readonly string[] = ['kagsr', 'afad', 'imo'];
/** The first windows of a day; a window whose answer fills the cap is halved. */
export const FIRST_WINDOW_MS = 6 * 3_600_000;
/** The first windows of a saturated day (SHLTR-151): one hour each, since the day is known to be dense (a one-day
 *  window filled the cap): 24 requests, about 27 s at 1.1 s apart, and still halved while a window fills the cap. */
export const SATURATED_FIRST_WINDOW_MS = 3_600_000;
/** The smallest window; one that still fills the cap leaves the day partial (recorded). */
export const MIN_WINDOW_MS = 5 * 60_000;
/** The requests one source is sent for one day at most; past it the day fails and is asked again. */
export const MAX_DAY_REQUESTS = 600;
const DAY_MS = 86_400_000;

/** Why a day is remediated: a source's backfill window filled its page cap (`saturated`, the default when absent),
 *  the live layer's start left the day empty for some sources (`seam`, 2026-06-28..07-03), or ComCat published or
 *  revised M4.5+ solutions of a frozen live-era day after it froze (`late_usgs`, SHLTR-150; APIs.md, Remediation
 *  editions). */
export type RemediationReason = 'saturated' | 'seam' | 'late_usgs';

export interface DayTask {
  provider: string;
  day: string;
  reason?: RemediationReason;
}

/** The days of `YYYY-MM-DD..YYYY-MM-DD` (both ends included; one day may be given alone), at most MAX_REFILL_DAYS. */
export const MAX_REFILL_DAYS = 31;
export function rangeDays(range: string): string[] {
  const m = /^(\d{4}-\d{2}-\d{2})(?:\.\.(\d{4}-\d{2}-\d{2}))?$/.exec(range.trim());
  const valid = (d: string): boolean => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(Date.parse(`${d}T00:00:00Z`)).toISOString().slice(0, 10) === d;
  if (!m || !valid(m[1]!) || (m[2] != null && !valid(m[2]))) throw new Error(`bad refill range "${range}": expected YYYY-MM-DD..YYYY-MM-DD`);
  const from = m[1]!;
  const to = m[2] ?? from;
  if (to < from) throw new Error(`bad refill range "${range}": it ends before it starts`);
  const days: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += DAY_MS) days.push(new Date(t).toISOString().slice(0, 10));
  if (days.length > MAX_REFILL_DAYS) throw new Error(`bad refill range "${range}": ${days.length} days, at most ${MAX_REFILL_DAYS}`);
  return days;
}

/**
 * Explicit refill tasks (the 2026-07 seam): every provider × every day of `range`, `reason: 'seam'`, those already in
 * the index (`done`: `provider:day` of its raw assets) skipped, by day then provider.
 */
export function refillTasks(range: string, providers: readonly string[], done: ReadonlySet<string>, reason: RemediationReason = 'seam'): DayTask[] {
  const days = rangeDays(range);
  const out: DayTask[] = [];
  for (const day of days) for (const provider of [...new Set(providers)].sort()) if (!done.has(`${provider}:${day}`)) out.push({ provider, day, reason });
  return out;
}

/** Tasks grouped per day, days ascending (a run builds one edition per day from all of the day's sources). */
export function tasksByDay(tasks: readonly DayTask[]): Map<string, DayTask[]> {
  const by = new Map<string, DayTask[]>();
  for (const t of tasks) (by.get(t.day) ?? by.set(t.day, []).get(t.day)!).push(t);
  return new Map([...by].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * The saturated days to remediate: every provider's `saturatedDays`, frozen days only (before `frozenBefore`), those
 * already in the index skipped, Kamchatka and Sındırgı first, then by day.
 */
export function remediationTasks(
  cursor: { providers: Record<string, { saturatedDays?: string[] }> },
  frozenBefore: string,
  done: ReadonlySet<string>,
  order: readonly string[] = REMEDIATION_ORDER,
): DayTask[] {
  const out = new Map<string, DayTask>();
  for (const [provider, c] of Object.entries(cursor.providers)) {
    for (const day of c.saturatedDays ?? []) {
      const key = `${provider}:${day}`;
      if (day < frozenBefore && !done.has(key)) out.set(key, { provider, day });
    }
  }
  const rank = (p: string): number => (order.includes(p) ? order.indexOf(p) : order.length);
  return [...out.values()].sort((a, b) => rank(a.provider) - rank(b.provider) || (a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : 0) || (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
}

export interface WindowLog {
  start: string;
  end: string;
  rows: number;
  /** The answer filled the cap and the window was halved (its rows were not kept). */
  split?: boolean;
  /** At the smallest window and still full: its rows are kept, the day is partial. */
  saturated?: boolean;
}

export interface DayFetch {
  ok: boolean;
  rows: RawObs[];
  windows: WindowLog[];
  requests: number;
  /** A window at MIN_WINDOW_MS still filled the cap: the day is better, not complete. */
  partial: boolean;
  error?: string;
}

/** One window's answer (providers.ts fetchProviderWindow's shape). */
export type WindowFetcher = (startMs: number, endMs: number) => Promise<{ obs: RawObs[]; status: { ok: boolean; error?: string; http_status?: number }; overflow: boolean }>;

/**
 * Ask the source for one UTC day in windows of FIRST_WINDOW_MS, halving every window whose answer fills the cap
 * (`overflow`) down to MIN_WINDOW_MS, one request at a time and at least `spacingMs` apart (the feed's 1 request/s per
 * host). Rows are kept from windows that did not overflow (and from saturated smallest windows), deduplicated by id,
 * and only those with an origin on the day. Any failed window fails the day: nothing half-kept. So does a request that
 * would start at or after `deadlineMs` (a time of `now`), or past `maxRequests` (MAX_DAY_REQUESTS).
 */
export async function fetchDayInWindows(
  day: string,
  fetchWindow: WindowFetcher,
  opts: { spacingMs: number; sleep?: (ms: number) => Promise<void>; now?: () => number; firstWindowMs?: number; minWindowMs?: number; deadlineMs?: number; maxRequests?: number },
): Promise<DayFetch> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const first = opts.firstWindowMs ?? FIRST_WINDOW_MS;
  const min = opts.minWindowMs ?? MIN_WINDOW_MS;
  const maxRequests = opts.maxRequests ?? MAX_DAY_REQUESTS;
  const dayStart = Date.parse(`${day}T00:00:00Z`);
  const todo: [number, number][] = [];
  for (let s = dayStart; s < dayStart + DAY_MS; s += first) todo.push([s, Math.min(s + first, dayStart + DAY_MS)]);
  const byId = new Map<string, RawObs>();
  const windows: WindowLog[] = [];
  let requests = 0;
  let partial = false;
  let lastAt = -Infinity;
  while (todo.length) {
    const [s, e] = todo.shift()!;
    const wait = lastAt + opts.spacingMs - now();
    if (wait > 0) await sleep(wait);
    const limit = requests >= maxRequests ? `request limit of ${maxRequests} reached` : opts.deadlineMs != null && now() >= opts.deadlineMs ? 'time limit reached' : null;
    if (limit) return { ok: false, rows: [], windows, requests, partial, error: `${new Date(s).toISOString()}..${new Date(e).toISOString()}: ${limit}` };
    const res = await fetchWindow(s, e);
    lastAt = now();
    requests++;
    const log: WindowLog = { start: new Date(s).toISOString(), end: new Date(e).toISOString(), rows: res.obs.length };
    // A window that can still narrow is split on an overflow, failed or not: an answer over the byte or record cap, or
    // refused with 400 or 413, says the window is too wide.
    const split = res.overflow && e - s > min;
    if (!res.status.ok && !split) {
      windows.push(log);
      return { ok: false, rows: [], windows, requests, partial, error: `${log.start}..${log.end}: ${res.status.error ?? `HTTP ${res.status.http_status ?? '?'}`}` };
    }
    if (split) {
      const mid = s + Math.max(min, Math.floor((e - s) / 2 / 60_000) * 60_000);
      todo.unshift([s, mid], [mid, e]);
      windows.push({ ...log, split: true });
      continue;
    }
    if (res.overflow) {
      partial = true;
      log.saturated = true;
    }
    windows.push(log);
    for (const o of res.obs) if (eventDayKey(o.eventTimeMs) === day) byId.set(`${o.provider}:${o.providerEventId}`, o);
  }
  const rows = [...byId.values()].sort(byIngestOrder);
  return { ok: true, rows, windows, requests, partial };
}

export interface EditionStats {
  /** Events the archived day held (all states, like a day partition). */
  archived_events: number;
  /** Events of the day after remediation (all states). */
  events: number;
  /** Live events before and after. */
  live_before: number;
  live_after: number;
  /** Rows fetched for the day (all remediated providers of the day). */
  rows: number;
  /** Fetched rows that changed something (a new event, a new row of an event, a revised row). */
  changed: number;
  /** Fetched rows the corrected day already held unchanged. */
  unchanged: number;
  /** Rows the ingest screen kept out (out of range or coordinate-less). */
  screened: number;
  /** Events on the day after that were on no context day before (new events). */
  new_events: number;
  /** Events of the archived day that are no longer live (folded into another, or emptied). */
  retired: number;
  /** Events of the archived day whose time is now on another day (AFAD rows 3 h early, re-read across midnight): kept
   *  in this edition, the day their archive gave them, so no event leaves the published days or appears in two. */
  off_day: number;
  /** Fetched rows that joined an event of a neighbouring archived day: that day is not re-published, so this edition
   *  does not carry them (the event itself stays published by its own archive). */
  neighbour_joins: number;
  /** AFAD rows of the context re-read at their real time first (PF-5e, as the correction did for unfrozen days). */
  afad_retimed: number;
  afad_moved_out: number;
  /** Folds of the corrected events into the events they belong to. */
  merged: number;
  /** Per provider: its rows on the day before and after. */
  provider_rows: Record<string, { before: number; after: number }>;
  /** A refreshed edition of the archive re-merge (src/remerge-archives.ts): the epoch and the edition it was merged
   *  from; the fetch fields are 0. */
  remerge?: { epoch: number; from_edition: number };
}

/**
 * The complete day after remediation, built on the archived day and its neighbours (context, so an event near
 * midnight is matched):
 *  1. the rows the archived DAY holds 3 h early (AFAD before 2026-10-01, PF-5e) are re-read at their real time and their
 *     events folded, exactly as the one-time correction did for the unfrozen days (Resolver.correctReport +
 *     foldAround), among the day's own events only — otherwise a re-asked AFAD day would hold both time bases;
 *  2. the fetched rows go through the ingest screen and backfill's Resolver (merge off: history never folds on ingest),
 *     against the day and its neighbours;
 *  3. the edition is the archived day's events (by feed id, whatever their time is now) plus the events this build
 *     minted, serialized exactly as a day partition (writeDayPartition: event time, feed id; nodeToFeature).
 *
 * The edition replaces ONE archived day while its neighbours stay as archived, so membership follows the archive, not
 * the corrected time: an event re-read across midnight stays in this edition (counted `off_day`), an event of a
 * neighbouring day never enters it, and no fold crosses into a neighbour. Otherwise an AFAD row stored at 22:00 for
 * 01:00 the next day would leave this edition and be in no published day, and the next day's rows stored before
 * midnight would be published twice (review of FEED-DQ-1, 2026-10-04: 12 events of 2025-07-30 left the day).
 */
export function buildDayEdition(input: {
  day: string;
  context: Map<string, EventNode[]>;
  rows: RawObs[];
  registry: ProviderConfig[];
  nowMs: number;
  ingestTime: string;
  seqMarker: number;
  /** The line format (dayPartitionText): EDITION_FORMAT for every edition built since 2026-11-08 (decision A4 of the
   *  2026-11-08 plan); the editions of 2026-10-04 were built without `review_status` (NO_PARTITION_FORMAT) and keep
   *  their bytes. */
  fmt: PartitionFormat;
  /** The re-merge epoch to merge the edition to (default config REMERGE_EPOCH; 0 = built as before). */
  remergeEpoch?: number;
  /** Step 1, the AFAD re-read (default true). A late_usgs edition passes false: it adds ComCat's rows to a frozen
   *  partition and moves nothing else; the partition's early AFAD rows are re-timed when its month is re-merged. */
  afadRetime?: boolean;
}): { text: string; nodes: EventNode[]; stats: EditionStats } {
  const map = new Map<string, EventNode>();
  for (const nodes of input.context.values()) for (const n of nodes) map.set(n.feedId, n);
  const onDay = (n: EventNode): boolean => eventDayKey(n.eventTimeMs) === input.day;
  const providerRows = (nodes: EventNode[]): Record<string, number> => {
    const c: Record<string, number> = {};
    for (const n of nodes) if (n.state === 'live') for (const r of n.provenance) c[r.provider] = (c[r.provider] ?? 0) + 1;
    return c;
  };
  const archived = input.context.get(input.day) ?? [];
  const archivedIds = new Set(archived.map((n) => n.feedId));
  const archivedReports = new Set(archived.flatMap((n) => n.provenance.map(reportKey)));
  const liveBefore = new Set(archived.filter((n) => n.state === 'live').map((n) => n.feedId));
  const contextIds = new Set(map.keys());
  const before = providerRows(archived);
  const priority = priorityMap(input.registry);
  const cfg = configMap(input.registry);

  // 1) The AFAD rows stored 3 h early, re-read and folded (the correction's step), on the archived day's events only:
  //    a neighbour's rows are published by its own archive, and a fold with a neighbour's event would leave one of the
  //    two copies there.
  const dayMap = new Map(archived.map((n) => [n.feedId, n]));
  const fixer = new Resolver(dayMap, priority, cfg, input.nowMs, { hotFloorMs: 0 });
  let afadRetimed = 0;
  let afadMovedOut = 0;
  const touched: string[] = [];
  for (const raw of input.afadRetime === false ? [] : afadCorrections(dayMap, 0)) {
    const entries = fixer.correctReport(raw, input.ingestTime);
    for (const e of entries) {
      touched.push(e.result.node.feedId);
      e.result.node.lastSeq = input.seqMarker;
    }
    if (!entries.length) continue;
    if (entries.some((e) => e.op === 'tombstone')) afadMovedOut++;
    else afadRetimed++;
  }
  const folds = fixer.foldAround(touched, input.ingestTime);
  for (const n of folds.survivors) n.lastSeq = input.seqMarker;
  for (const m of folds.merges) m.loser.lastSeq = input.seqMarker;
  // An AFAD row that left an event of other providers is in an event the correction minted: it joins the context.
  for (const [id, n] of dayMap) map.set(id, n);
  // In the edition: the archived day's events, and the events this build minted (from the day's fetched rows, or from
  // the day's own AFAD rows re-read above).
  const inEdition = (n: EventNode): boolean => archivedIds.has(n.feedId) || !contextIds.has(n.feedId);

  // 2) The fetched rows, through the ingest screen and backfill's Resolver.
  const resolver = new Resolver(map, priority, cfg, input.nowMs, { hotFloorMs: 0, merge: false });
  const tally = emptyTally();
  const zeroed: RawObs[] = [];
  const kept = screen(input.rows, tally, undefined, zeroed).sort(byIngestOrder);
  let changed = 0;
  let unchanged = 0;
  let neighbourJoins = 0;
  for (const raw of kept) {
    const r = resolver.ingest(raw, input.ingestTime);
    if (!r.changed) {
      unchanged++;
      continue;
    }
    changed++;
    if (!inEdition(r.node)) neighbourJoins++;
    r.node.lastSeq = input.seqMarker;
    if (r.node.firstSeenSeq < 0) r.node.firstSeenSeq = input.seqMarker;
  }
  for (const raw of zeroed) {
    const r = resolver.withdrawZeroed(raw, input.ingestTime);
    if (r?.changed) r.node.lastSeq = input.seqMarker;
  }

  // 2b) The re-merge (config REMERGE_EPOCH, src/remerge.ts, C7): the day's events in sliding windows, the day before as
  //     frozen context and the day after as pinned context (clones: neighbours are published by their own archive).
  const epoch = input.remergeEpoch ?? REMERGE_EPOCH;
  let remergeFolds = 0;
  if (epoch > 0) {
    const dayStart = Date.parse(`${input.day}T00:00:00Z`);
    const own = [...map.values()].filter(inEdition);
    const ownIds = new Set(own.map((n) => n.feedId));
    const ctx = [...map.values()].filter((n) => !ownIds.has(n.feedId)).map((n) => structuredClone(n));
    const res = remergeNodes({
      own,
      memberDay: new Map(own.map((n) => [n.feedId, input.day])),
      startMs: dayStart,
      endMs: dayStart + DAY_MS,
      older: ctx.filter((n) => n.eventTimeMs < dayStart),
      newer: ctx.filter((n) => n.eventTimeMs >= dayStart),
      anchored: new Set(),
      registry: input.registry,
      ingestTime: REMERGE_INGEST_TIME,
      epoch,
    });
    remergeFolds = res.merges.length;
  }

  // 3) The day.
  const nodes = [...map.values()].filter(inEdition).sort((a, b) => a.eventTimeMs - b.eventTimeMs || (a.feedId < b.feedId ? -1 : 1));
  const after = providerRows(nodes);
  const provider_rows: Record<string, { before: number; after: number }> = {};
  for (const p of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (input.rows.some((r) => r.provider === p) || (before[p] ?? 0) !== (after[p] ?? 0)) provider_rows[p] = { before: before[p] ?? 0, after: after[p] ?? 0 };
  }
  const stats: EditionStats = {
    archived_events: archived.length,
    events: nodes.length,
    live_before: liveBefore.size,
    live_after: nodes.filter((n) => n.state === 'live').length,
    rows: input.rows.length,
    changed,
    unchanged,
    screened: tally.bad_coords + tally.coordinateless,
    new_events: nodes.filter((n) => !contextIds.has(n.feedId)).length,
    retired: [...liveBefore].filter((id) => map.get(id)?.state !== 'live').length,
    off_day: archived.filter((n) => !onDay(n)).length,
    neighbour_joins: neighbourJoins,
    afad_retimed: afadRetimed,
    afad_moved_out: afadMovedOut,
    merged: folds.merges.length + remergeFolds,
    provider_rows,
    ...(epoch > 0 ? { remerge: { epoch, from_edition: 0 } } : {}),
  };
  return { text: dayPartitionText(nodes, input.day, input.fmt), nodes, stats };
}

const reportKey = (r: { provider: string; nativeId: string }): string => `${r.provider}:${r.nativeId}`;

/** The line format of the remediation editions built since 2026-11-08: `review_status` on every day (decision A4 of
 *  the 2026-11-08 plan: they are new assets, so no frozen bytes change), wherever the event's rows give one. */
export const EDITION_FORMAT: PartitionFormat = { version: 1, review_status_from: '0000-01-01' };

/**
 * What must hold for an edition before it is published: every event is on the day — or, given the ARCHIVED days it was
 * built on (`archive`, unchanged), was archived on the day or holds only reports the archived day held (an AFAD row
 * re-read across midnight); no report is in two live events; and no report the archived day did not hold live is live
 * in a neighbouring archived day (replacing the day by the edition must never publish one report twice). `repeated`:
 * reports the archive re-merge found in two live events before the merge and keeps so (src/remerge.ts repeatedLiveKeys).
 */
export function editionProblems(day: string, nodes: EventNode[], archive?: ReadonlyMap<string, readonly EventNode[]>, repeated?: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  const archivedDay = archive?.get(day) ?? [];
  const archivedIds = new Set(archivedDay.map((n) => n.feedId));
  const archivedReports = new Set(archivedDay.flatMap((n) => n.provenance.map(reportKey)));
  const archivedLive = new Set(archivedDay.filter((n) => n.state === 'live').flatMap((n) => n.provenance.map(reportKey)));
  const neighbourLive = new Map<string, string>();
  for (const [d, ns] of archive ?? []) {
    if (d === day) continue;
    for (const n of ns) if (n.state === 'live') for (const r of n.provenance) neighbourLive.set(reportKey(r), `${n.feedId} (${d})`);
  }
  const seen = new Map<string, string>();
  for (const n of nodes) {
    const nDay = eventDayKey(n.eventTimeMs);
    const belongs = nDay === day || (archive != null && (archivedIds.has(n.feedId) || n.provenance.every((r) => archivedReports.has(reportKey(r)))));
    if (!belongs) problems.push(`${n.feedId} is on ${nDay}, not ${day}`);
    if (n.state !== 'live') continue;
    for (const r of n.provenance) {
      const key = reportKey(r);
      const other = seen.get(key);
      if (other && other !== n.feedId && !repeated?.has(key)) problems.push(`${key} is in two live events (${other}, ${n.feedId})`);
      seen.set(key, n.feedId);
      const there = archivedLive.has(key) ? undefined : neighbourLive.get(key);
      if (there) problems.push(`${key} would be live twice: in ${n.feedId} here and in ${there}`);
    }
  }
  return problems;
}

/** The raw asset: a header line, then exactly the rows the source answered for the day (RawObs), one per line. */
export const RAW_REMEDIATION_KIND = 'earthquakes-feed/remediation-raw';
export interface RemediationRawHeader {
  kind: typeof RAW_REMEDIATION_KIND;
  version: 1;
  provider: string;
  day: string;
  fetched_at: string;
  rows: number;
  requests: number;
  partial: boolean;
  windows: WindowLog[];
}
export function rawText(h: RemediationRawHeader, rows: RawObs[]): string {
  return [JSON.stringify(h), ...rows.map((r) => JSON.stringify(r))].join('\n') + '\n';
}
export function parseRawText(text: string): { header: RemediationRawHeader; rows: RawObs[] } {
  const lines = text.split('\n').filter((l) => l.trim());
  const header = JSON.parse(lines[0] ?? '{}') as RemediationRawHeader;
  if (header.kind !== RAW_REMEDIATION_KIND) throw new Error('not a remediation raw asset');
  const rows = lines.slice(1).map((l) => JSON.parse(l) as RawObs);
  if (rows.length !== header.rows) throw new Error(`raw asset holds ${rows.length} rows, its header says ${header.rows}`);
  return { header, rows };
}

export const remediationTag = (day: string): string => `remediation-${day.slice(0, 4)}`;
export const rawAssetName = (provider: string, day: string, generation = 1): string => `raw-${provider}-${day}${generation > 1 ? `.g${generation}` : ''}.ndjson.gz`;
export const editionAssetName = (day: string, edition: number): string => `events-${day}.e${edition}.ndjson.gz`;

/** The first name of the form `make(n)` not in `names`, n from 1. Assets are never overwritten. */
export function nextFree(names: ReadonlySet<string>, make: (n: number) => string, from = 1): number {
  let n = from;
  while (names.has(make(n))) n++;
  return n;
}

export interface RawRef {
  provider: string;
  day: string;
  tag: string;
  asset: string;
  url: string;
  sha256: string;
  bytes: number;
  rows: number;
  requests: number;
  partial: boolean;
  fetched_at: string;
  /** Absent: `saturated` (the index of 2026-10-04). */
  reason?: RemediationReason;
}
/** A published asset a build read: an archive month, a remediation edition, or (`tag: "data"`, PARTITION_TAG) a frozen
 *  day partition of the data branch, with the sha256 of its bytes and its git blob. */
export interface AssetRef {
  tag: string;
  asset: string;
  sha256: string | null;
  /** A frozen day partition only: its git blob on the data branch. */
  blob?: string;
}
/** The `tag` of an AssetRef that names a frozen day partition of the data branch (`asset`: events/YYYY/MM/DD.ndjson). */
export const PARTITION_TAG = 'data';
export const partitionAsset = (day: string): string => `events/${day.slice(0, 4)}/${day.slice(5, 7)}/${day.slice(8, 10)}.ndjson`;
export interface EditionRef {
  day: string;
  edition: number;
  tag: string;
  asset: string;
  url: string;
  sha256: string;
  bytes: number;
  /** The day it is built on: its archive asset and that asset's sha256, or (`late_usgs`, a day not archived yet) its
   *  frozen partition on the data branch (`tag: "data"`, the file's sha256 and blob). */
  built_on: AssetRef;
  /** The raw assets it is built from. */
  built_from: string[];
  /** Absent: `saturated` (the index of 2026-10-04). */
  reason?: RemediationReason;
  /** What the day and its neighbours were read from, by day: the archive asset, or a neighbour's current edition
   *  (absent on the editions of 2026-10-04, which read archives only). */
  context?: Record<string, AssetRef>;
  stats: EditionStats;
  built_at: string;
  /** Withdrawn by scripts/remerge-rollback.ts: never current; the asset stays. */
  withdrawn?: { at: string; reason: string };
  /** late_usgs only: the day's earlier late_usgs editions this one replaced in the index (pruneLateUsgs). Their assets
   *  stay in the Release; their entries and those of their raw assets leave the index. */
  superseded?: string[];
  /** The sources' note: sources of the day's tasks that were not asked, and why (`retention`: the day is older than
   *  the source answers for, registry retentionDays, SHLTR-146). The edition does not hold their rows of the day beyond
   *  what the archive held. Absent: every source of the day's tasks was asked. */
  not_fetched?: NotFetched[];
}
/** A source of a day's tasks the run did not ask (SHLTR-146). */
export interface NotFetched {
  provider: string;
  reason: 'retention';
  /** The first whole day the source still answered for when the edition was built. */
  retained_from: string;
  note: string;
}
/** Whether a source is not asked for a day at all (src/retention.ts beyondRetention, bound to the run's clock and
 *  registry); the queue treats such a source-day as done, since nothing more can be fetched. */
export type SkipSource = (provider: string, day: string) => boolean;
const NO_SKIP: SkipSource = () => false;
/**
 * A queued refill: its days are remediated as soon as each is archived (a remediation edition supplements an archived
 * day only), by the scheduled run or any dispatch, and dropped from the range once done (every provider has a raw
 * asset of the day and the day's current edition is built from all of the day's raws).
 */
export interface RefillEntry {
  range: string;
  providers: string[];
  reason: RemediationReason;
  queued_at: string;
}
/** A day of the queue (or a saturated day) whose last run failed: the failed runs in a row, and when the last one was. */
export interface DayAttempt {
  failures: number;
  last: string;
}

export interface RemediationIndex {
  version: 1;
  raw: RawRef[];
  editions: EditionRef[];
  refill_queue?: RefillEntry[];
  /** By day; absent when no day's last run failed. */
  attempts?: Record<string, DayAttempt>;
}
export const emptyRemediationIndex = (): RemediationIndex => ({ version: 1, raw: [], editions: [], refill_queue: [] });
/** The current edition of a day: the highest one not withdrawn (scripts/remerge-rollback.ts). */
export const currentEdition = (idx: RemediationIndex, day: string): EditionRef | undefined =>
  idx.editions.filter((e) => e.day === day && !e.withdrawn).sort((a, b) => b.edition - a.edition)[0];
export function indexText(idx: RemediationIndex): string {
  const raw = [...idx.raw].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.provider < b.provider ? -1 : 1));
  const editions = [...idx.editions].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.edition - b.edition));
  const attempts = Object.entries(idx.attempts ?? {}).sort(([a], [b]) => (a < b ? -1 : 1));
  return JSON.stringify({ version: 1, raw, editions, refill_queue: idx.refill_queue ?? [], ...(attempts.length ? { attempts: Object.fromEntries(attempts) } : {}) }, null, 2) + '\n';
}

/** The days in the order a run takes them: first those whose last run did not fail, by day; then the failed ones, the one
 *  that failed longest ago first. */
export function dayOrder(days: readonly string[], attempts: Readonly<Record<string, DayAttempt>> = {}): string[] {
  const sort = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const failed = (d: string): number => ((attempts[d]?.failures ?? 0) > 0 ? 1 : 0);
  return [...days].sort((a, b) => failed(a) - failed(b) || sort(attempts[a]?.last ?? '', attempts[b]?.last ?? '') || sort(a, b));
}

/** After a day of the queue ran: a failed one is counted (dayOrder puts it behind), any other has no entry. */
export function recordAttempt(idx: RemediationIndex, day: string, failed: boolean, nowIso: string): void {
  if (failed) {
    (idx.attempts ??= {})[day] = { failures: (idx.attempts[day]?.failures ?? 0) + 1, last: nowIso };
    return;
  }
  delete idx.attempts?.[day];
  if (idx.attempts && !Object.keys(idx.attempts).length) delete idx.attempts;
}

/**
 * Keep one late_usgs entry per day (SHLTR-150): once `cur`, a new late_usgs edition, is in the index, the day's earlier
 * late_usgs editions (built on the frozen partition, not withdrawn) leave it, named in `cur.superseded`, and so do the
 * day's late_usgs raw assets no remaining edition is built from. Nothing reads them: the current edition is the day's
 * input (stats, remerge-archives, the next refresh, which compares with the raw `cur` is built from); a re-merge
 * refreshes only the current edition of an archived day, and its rollback falls back to that one, which stays. The
 * assets stay in the Release (immutable); remerge-archives counts the superseded names as indexed. Returns the asset
 * names that left the index.
 */
export function pruneLateUsgs(idx: RemediationIndex, cur: EditionRef): string[] {
  if (cur.reason !== 'late_usgs') return [];
  const older = idx.editions.filter((e) => e !== cur && e.day === cur.day && e.reason === 'late_usgs' && e.built_on.tag === PARTITION_TAG && !e.withdrawn && e.edition < cur.edition);
  if (!older.length) return [];
  const drop = new Set(older);
  idx.editions = idx.editions.filter((e) => !drop.has(e));
  cur.superseded = [...new Set([...(cur.superseded ?? []), ...older.flatMap((e) => [...(e.superseded ?? []), e.asset])])].sort();
  const used = new Set(idx.editions.filter((e) => e.day === cur.day).flatMap((e) => e.built_from));
  const rawsGone = idx.raw.filter((r) => r.day === cur.day && r.reason === 'late_usgs' && !used.has(r.asset));
  const goneRaw = new Set(rawsGone);
  idx.raw = idx.raw.filter((r) => !goneRaw.has(r));
  return [...older.map((e) => e.asset), ...rawsGone.map((r) => r.asset)];
}

/** Add a refill to the queue. Nothing is added when every day of the range is already done for these providers or
 *  queued for them with the same reason (a dispatch repeated after the queue shrank the range adds no second entry). */
export function enqueueRefill(idx: RemediationIndex, range: string, providers: readonly string[], reason: RemediationReason, nowIso: string): boolean {
  const days = rangeDays(range);
  const q = (idx.refill_queue ??= []);
  const ps = [...new Set(providers)].sort();
  const covers = (e: RefillEntry, day: string): boolean => e.reason === reason && ps.every((p) => e.providers.includes(p)) && rangeDays(e.range).includes(day);
  if (days.every((d) => queuedDayDone(idx, d, ps) || q.some((e) => covers(e, d)))) return false;
  q.push({ range, providers: ps, reason, queued_at: nowIso });
  return true;
}

/** The raw assets of a day the index lists, the newest per provider. */
export function dayRaws(idx: RemediationIndex, day: string): RawRef[] {
  const by = new Map<string, RawRef>();
  for (const r of idx.raw) if (r.day === day) {
    const had = by.get(r.provider);
    if (!had || r.fetched_at > had.fetched_at || (r.fetched_at === had.fetched_at && r.asset > had.asset)) by.set(r.provider, r);
  }
  return [...by.values()].sort((a, b) => (a.provider < b.provider ? -1 : 1));
}

/** The raws of the day its current edition is not built from (a run uploaded them but built no edition: another source
 *  of the day failed, or the run died between the uploads). */
export function unbuiltRaws(idx: RemediationIndex, day: string): RawRef[] {
  const cur = currentEdition(idx, day);
  const built = new Set(cur?.built_from ?? []);
  return dayRaws(idx, day).filter((r) => !built.has(r.asset));
}

/** A queued day is done when every provider of the entry has a raw asset of it and its current edition is built from
 *  all of the day's raws. A provider the run does not ask for the day (`skip`: beyond its retention) needs no raw; a
 *  day none of whose providers can be asked, and that has no raw, is done with no edition. */
const queuedDayDone = (idx: RemediationIndex, day: string, providers: readonly string[], skip: SkipSource = NO_SKIP): boolean => {
  const raws = dayRaws(idx, day);
  const have = new Set(raws.map((r) => r.provider));
  const need = providers.filter((p) => !skip(p, day));
  if (!need.every((p) => have.has(p))) return false;
  if (!raws.length) return need.length === 0;
  return currentEdition(idx, day) != null && unbuiltRaws(idx, day).length === 0;
};

/**
 * What the queue asks of this run: fetch tasks for its ARCHIVED days (providers without a raw of the day), the archived
 * days whose raws are all there but not yet in an edition, and the days still waiting for their month's archive. A
 * source-day `skip` names (beyond the source's retention) is still a task: remediateDay skips it and notes it in the
 * edition (`not_fetched`); it never keeps a day queued.
 */
export function queuePlan(idx: RemediationIndex, archivedDays: ReadonlySet<string>, skip: SkipSource = NO_SKIP): { tasks: DayTask[]; editionOnly: string[]; waiting: string[] } {
  const done = new Set(idx.raw.map((r) => `${r.provider}:${r.day}`));
  const tasks = new Map<string, DayTask>();
  const editionOnly = new Set<string>();
  const waiting = new Set<string>();
  for (const e of idx.refill_queue ?? []) {
    for (const t of refillTasks(e.range, e.providers, new Set(), e.reason)) {
      if (!archivedDays.has(t.day)) waiting.add(t.day);
      else if (!done.has(`${t.provider}:${t.day}`)) tasks.set(`${t.provider}:${t.day}`, t);
    }
    for (const day of rangeDays(e.range)) {
      if (archivedDays.has(day) && !queuedDayDone(idx, day, e.providers, skip) && e.providers.every((p) => skip(p, day) || done.has(`${p}:${day}`))) editionOnly.add(day);
    }
  }
  // A skipped source-day rides along only with a day this run builds (another source to fetch, or an edition to build),
  // so the edition notes it; alone it is no work at all (and never a second build of a finished day).
  const builds = new Set([...[...tasks.values()].filter((t) => !skip(t.provider, t.day)).map((t) => t.day), ...editionOnly]);
  for (const [k, t] of tasks) if (skip(t.provider, t.day) && !builds.has(t.day)) tasks.delete(k);
  const sort = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  return {
    tasks: [...tasks.values()].sort((a, b) => sort(a.day, b.day) || sort(a.provider, b.provider)),
    editionOnly: [...editionOnly].sort(sort),
    waiting: [...waiting].sort(sort),
  };
}

/**
 * The saturated days a run that is not queue-only takes (SHLTR-151): remediationTasks' source-days of an ARCHIVED day
 * that the source can still be asked for (a day older than its retention never gets a raw: backfill's saturatedReport
 * warns about it instead, and it must not take a run's slot every day); a frozen day whose month is not archived yet
 * waits (`waiting`: an edition is built on the archived day only). Edition-only: an archived saturated day whose sources
 * all have a raw but whose current edition is not built from every raw of the day (a run uploaded them and built no
 * edition: another source of the day failed, or the run died between the uploads); backfill's marker names such a day
 * until an edition holds its raw.
 */
export function saturatedPlan(
  cursor: { providers: Record<string, { saturatedDays?: string[] }> },
  frozenBefore: string,
  idx: RemediationIndex,
  archivedDays: ReadonlySet<string>,
  skip: SkipSource = NO_SKIP,
): { tasks: DayTask[]; editionOnly: string[]; waiting: string[] } {
  const done = new Set(idx.raw.map((r) => `${r.provider}:${r.day}`));
  const tasks: DayTask[] = [];
  const waiting = new Set<string>();
  for (const t of remediationTasks(cursor, frozenBefore, done)) {
    if (skip(t.provider, t.day)) continue;
    if (archivedDays.has(t.day)) tasks.push(t);
    else waiting.add(t.day);
  }
  const fetching = new Set(tasks.map((t) => t.day));
  const editionOnly = new Set<string>();
  for (const [provider, c] of Object.entries(cursor.providers)) {
    for (const day of c.saturatedDays ?? []) {
      if (day < frozenBefore && archivedDays.has(day) && !fetching.has(day) && done.has(`${provider}:${day}`) && unbuiltRaws(idx, day).length > 0) editionOnly.add(day);
    }
  }
  const sort = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  return { tasks, editionOnly: [...editionOnly].sort(sort), waiting: [...waiting].sort(sort) };
}

/** Drop the done days from the queue: each entry's range shrinks from both ends past its done days, and an entry with
 *  every day done leaves the queue. Returns the entries that left. */
export function pruneQueue(idx: RemediationIndex, skip: SkipSource = NO_SKIP): RefillEntry[] {
  const left: RefillEntry[] = [];
  const keep: RefillEntry[] = [];
  for (const e of idx.refill_queue ?? []) {
    const days = rangeDays(e.range);
    let a = 0;
    let b = days.length - 1;
    while (a <= b && queuedDayDone(idx, days[a]!, e.providers, skip)) a++;
    while (b >= a && queuedDayDone(idx, days[b]!, e.providers, skip)) b--;
    if (a > b) {
      left.push(e);
      continue;
    }
    const range = `${days[a]}..${days[b]}`;
    // The same refill twice (a queue written before enqueueRefill looked at the shrunk ranges): one entry, the first.
    if (keep.some((k) => k.range === range && k.reason === e.reason && k.providers.join(',') === e.providers.join(','))) continue;
    keep.push({ ...e, range });
  }
  idx.refill_queue = keep;
  return left;
}

/**
 * SHLTR-150: ComCat's late publications on the live era. ComCat (the `usgs` source) publishes many M4.5+ solutions only
 * after review, days or weeks after the origin (NEIC's reviewed solutions: 10–22 days in the sample of 2026-11-14), and
 * revises others across M4.5. The live run takes a late ComCat event only within 7 days of its origin (APIs.md, Late
 * publications) and a day freezes after LIVE_INDEX_DAYS, so a frozen live-era day keeps ComCat's set as it was then.
 * The archive roll tars the frozen partitions as they are, so nothing repairs them later.
 *
 * The refresh asks ComCat again, once a day, for every frozen day not archived yet within LATE_USGS_MAX_AGE_DAYS of
 * today (the day after it frozen too, so both neighbours are immutable context), and diffs ComCat's M4.5+ set against
 * the usgs rows the day holds (lateUsgsDiff). A day whose set changed gets a remediation edition with `reason:
 * "late_usgs"`, built like every edition (buildDayEdition: additive, the day's events by feed id plus the events the
 * build mints) but on the day's FROZEN PARTITION (built_on `tag: "data"`), with the whole-day ComCat answer as its raw
 * asset. An unchanged day publishes nothing. A dispatch can name an older range (the one-time catch-up of 2026-07..10).
 * An older day whose edition is built on a partition a backfill rewrote since is looked at too (staleLateUsgsDays).
 */
export const LATE_USGS_PROVIDER = 'usgs';
/** Days older than this settle (ComCat's late publications of 2026-09/10 arrived within about 22 days). */
export const LATE_USGS_MAX_AGE_DAYS = 45;
/** The magnitude the statistics count (M4.5+) and the revision that changes a day: |Δmag| ≥ 0.3. */
export const LATE_USGS_MIN_MAG = 4.5;
export const LATE_USGS_DMAG = 0.3;
/** What the scheduled run does: `plan` asks ComCat and diffs, publishes nothing (the report lists what an `on` run
 *  would build); `on` builds and publishes the editions; `off` skips the refresh. A one-line PR switches it. */
export type LateUsgsMode = 'off' | 'plan' | 'on';
export const LATE_USGS_SCHEDULED: LateUsgsMode = 'on';

const shiftDay = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/**
 * The days the refresh looks at, ascending within each part: frozen partitions on the data branch (`partitionDays`) that no archive
 * lists, whose next day is frozen too (before frozenBefore − 1) and on the branch or archived (a day derive has not
 * committed since it froze is missing context, not a gap: the day before it waits), and from `today − maxAgeDays` on,
 * then (after those, ascending) the `stale` days whatever their age — or, with `range` (a dispatch's catch-up, at most
 * MAX_REFILL_DAYS days), the range's days under the same rules. Never an unfrozen day (the live run's), never an
 * archived one.
 */
export function lateUsgsDays(o: {
  nowMs: number;
  frozenBefore: string;
  partitionDays: ReadonlySet<string>;
  archivedDays: ReadonlySet<string>;
  range?: string;
  maxAgeDays?: number;
  /** Days whose current late_usgs edition is built on other bytes than the partition now (staleLateUsgsDays): looked at
   *  whatever their age, so the edition is rebuilt on the rewritten partition before the archive roll. */
  stale?: Iterable<string>;
}): string[] {
  const last = shiftDay(o.frozenBefore, -2);
  const candidates = o.range ? rangeDays(o.range) : [];
  if (!o.range) {
    const first = shiftDay(eventDayKey(o.nowMs), -(o.maxAgeDays ?? LATE_USGS_MAX_AGE_DAYS));
    for (let d = first; d <= last; d = shiftDay(d, 1)) candidates.push(d);
  }
  // The next day is the edition's context (a frozen partition counts as the neighbour's archived day). From phase 2 a
  // frozen day reaches the data branch only with the first derive commit after it froze, so after a derive outage
  // across midnight the newest frozen days are not on the branch yet: a day whose next day is missing and not archived
  // waits (the window still holds it next run) unless a later day is on the branch, i.e. derive committed past it and
  // the missing day is a real gap (then the day is built as before, without that neighbour).
  let newest = '';
  for (const d of o.partitionDays) if (d > newest) newest = d;
  const nextReady = (d: string): boolean => {
    const n = shiftDay(d, 1);
    return o.partitionDays.has(n) || o.archivedDays.has(n) || n < newest;
  };
  const keep = (d: string): boolean => d <= last && o.partitionDays.has(d) && !o.archivedDays.has(d) && nextReady(d);
  const days = [...new Set(candidates)].filter(keep).sort();
  // The stale days after the window's: a run's cap (REMEDIATION_LATE_MAX_DAYS) and deadline go to the window first, so
  // a backlog of stale days never leaves the window's oldest day unchecked until it ages out of the window. A stale
  // day not reached is asked again by the next run (it stays stale until rebuilt).
  const inWindow = new Set(days);
  const stale = [...new Set(o.stale ?? [])].filter((d) => !inWindow.has(d) && keep(d)).sort();
  return [...days, ...stale];
}

/**
 * The days whose current edition is a late_usgs edition built on a frozen partition whose blob is not the partition's
 * blob on the data branch now (`blobs`, partitionBlobs). A backfill writes days below the live floor (about 45 days
 * back), exactly the days that just left the refresh window, so such a day's edition (the partition as it was plus
 * ComCat's rows) would shadow the backfilled rows, and remerge-archives would block the month at the archive roll
 * (the edition is built on neither the archived member nor a previous asset). The refresh rebuilds these days on the
 * current partition whatever their age (remediateDay's base_changed). A day without a partition now (archived, or
 * never written) is not stale here: the archive's own checks take over.
 */
export function staleLateUsgsDays(idx: RemediationIndex, blobs: ReadonlyMap<string, string>): string[] {
  const out = new Set<string>();
  for (const day of new Set(idx.editions.filter((e) => e.reason === 'late_usgs').map((e) => e.day))) {
    const cur = currentEdition(idx, day);
    if (!cur || cur.reason !== 'late_usgs' || cur.built_on.tag !== PARTITION_TAG || !cur.built_on.blob) continue;
    const now = blobs.get(day);
    if (now && now !== cur.built_on.blob) out.add(day);
  }
  return [...out].sort();
}

/** One ComCat solution as the diff sees it: its id, the ids ComCat lists for the event, its magnitude. */
export interface LateUsgsRow {
  id: string;
  ids: string[];
  mag: number | null;
}
const idsOf = (id: string, fields: Record<string, unknown> | null | undefined): string[] => {
  const raw = typeof fields?.['ids'] === 'string' ? (fields['ids'] as string) : '';
  return [...new Set([id, ...raw.split(',').map((x) => x.trim()).filter(Boolean)])];
};
/** The usgs rows of the live events of a day (a partition or an edition). */
export const lateUsgsRowsOfNodes = (nodes: readonly EventNode[]): LateUsgsRow[] =>
  nodes.filter((n) => n.state === 'live').flatMap((n) => n.provenance.filter((r) => r.provider === LATE_USGS_PROVIDER).map((r) => ({ id: r.nativeId, ids: idsOf(r.nativeId, r.fields), mag: r.mag })));
/** The usgs rows of a fetch or a raw asset. */
export const lateUsgsRowsOfRaw = (rows: readonly RawObs[]): LateUsgsRow[] =>
  rows.filter((r) => r.provider === LATE_USGS_PROVIDER).map((r) => ({ id: r.providerEventId, ids: idsOf(r.providerEventId, r.fields), mag: r.mag }));

export interface LateUsgsDiff {
  /** M4.5+ in ComCat's answer, by the rows the day holds and by the answer. */
  held: number;
  fresh: number;
  /** ComCat M4.5+ solutions the day holds no row of, or holds below M4.5. */
  added: string[];
  /** Solutions M4.5+ on both sides whose magnitude moved by LATE_USGS_DMAG or more. */
  revised: { id: string; from: number; to: number }[];
  /** M4.5+ rows of the day that ComCat now lists below M4.5. */
  lowered: { id: string; from: number; to: number | null }[];
  /** M4.5+ rows of the day ComCat no longer lists at all (deleted upstream, or no longer an earthquake): reported only.
   *  An edition never removes a row (buildDayEdition is additive), so they change nothing and trigger nothing. */
  gone: string[];
  /** The day's M4.5+ set changed (added, revised or lowered): build an edition. */
  changed: boolean;
}

const m45 = (r: LateUsgsRow, minMag: number): boolean => r.mag != null && r.mag >= minMag;
/** |a − b| ≥ step at 0.01 resolution (ComCat's magnitudes have at most two decimals; 4.6 − 4.3 is 0.2999… in floats). */
const movedBy = (a: number, b: number, step: number): boolean => Math.round(Math.abs(a - b) * 100) >= Math.round(step * 100);

/**
 * How ComCat's answer for a day (`fresh`, every magnitude) differs from the usgs rows the day holds (`held`), on M4.5+.
 * Rows are matched by id, or by any id ComCat lists for the event on either side (ComCat moves an event's preferred id
 * to the reviewing network's).
 */
export function lateUsgsDiff(held: readonly LateUsgsRow[], fresh: readonly LateUsgsRow[], o: { minMag?: number; dmag?: number } = {}): LateUsgsDiff {
  const minMag = o.minMag ?? LATE_USGS_MIN_MAG;
  const dmag = o.dmag ?? LATE_USGS_DMAG;
  const index = (rows: readonly LateUsgsRow[]): Map<string, LateUsgsRow> => {
    const by = new Map<string, LateUsgsRow>();
    for (const r of rows) by.set(r.id, r);
    for (const r of rows) for (const id of r.ids) if (!by.has(id)) by.set(id, r);
    return by;
  };
  const find = (by: Map<string, LateUsgsRow>, r: LateUsgsRow): LateUsgsRow | undefined => by.get(r.id) ?? r.ids.map((id) => by.get(id)).find((x) => x != null);
  const heldBy = index(held);
  const freshBy = index(fresh);
  const out: LateUsgsDiff = { held: held.filter((r) => m45(r, minMag)).length, fresh: fresh.filter((r) => m45(r, minMag)).length, added: [], revised: [], lowered: [], gone: [], changed: false };
  for (const f of fresh) {
    if (!m45(f, minMag)) continue;
    const h = find(heldBy, f);
    if (!h || !m45(h, minMag)) out.added.push(f.id);
    else if (movedBy(h.mag!, f.mag!, dmag)) out.revised.push({ id: f.id, from: h.mag!, to: f.mag! });
  }
  for (const h of held) {
    if (!m45(h, minMag)) continue;
    const f = find(freshBy, h);
    if (!f) out.gone.push(h.id);
    else if (!m45(f, minMag)) out.lowered.push({ id: h.id, from: h.mag!, to: f.mag });
  }
  for (const k of ['added', 'gone'] as const) out[k].sort();
  out.revised.sort((a, b) => (a.id < b.id ? -1 : 1));
  out.lowered.sort((a, b) => (a.id < b.id ? -1 : 1));
  out.changed = out.added.length > 0 || out.revised.length > 0 || out.lowered.length > 0;
  return out;
}

/**
 * What must hold for a late_usgs edition against the frozen partition it replaces (on top of editionProblems): every
 * event of the partition is in the edition (by feed id, any state), every report of the partition is in it, and every
 * report of another source that was live stays live. The edition only adds ComCat's rows and what follows from them;
 * a build that would drop or retire anything else is refused (the 2026-07 −34.5k-events class of incident).
 */
export function lateUsgsKeeps(base: readonly EventNode[], edition: readonly EventNode[]): string[] {
  const problems: string[] = [];
  const ids = new Set(edition.map((n) => n.feedId));
  const reports = new Set(edition.flatMap((n) => n.provenance.map(reportKey)));
  const liveReports = new Set(edition.filter((n) => n.state === 'live').flatMap((n) => n.provenance.map(reportKey)));
  for (const n of base) {
    if (!ids.has(n.feedId)) problems.push(`${n.feedId} of the partition is not in the edition`);
    for (const r of n.provenance) {
      const key = reportKey(r);
      if (!reports.has(key)) problems.push(`${key} of the partition is not in the edition`);
      else if (n.state === 'live' && r.provider !== LATE_USGS_PROVIDER && !liveReports.has(key)) problems.push(`${key} was live in the partition and is not live in the edition`);
    }
  }
  return problems;
}
