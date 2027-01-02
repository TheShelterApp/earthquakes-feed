import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { annotate, logLine } from './actions-log.js';
import { REPO } from './config.js';
import { parseGeneration, type Generation } from './event-map-store.js';
import { completeAsset, type ReleaseAsset } from './state-backup.js';
import { GC_MAX_WINDOW_DAYS, GENERATION_PATH, ghGet, githubSources, readMarkerWithGh, type FetchImpl, type GcSources, type MarkerRead } from './state-sources.js';
import { BATCH_MAX, GC_MAX_KEEP, backendFromEnv, type GcPage, type StateBackend } from './state-store.js';
import { VERSIONS_LOOKBACK_DAYS, VERSIONS_MARKER, githubVersionsIo, indexedManifests, parseVersionsMarker, recentKeys, type IndexEntry, type VersionsMarker } from './state-versions.js';

/**
 * The state store's garbage collection (state-gc.yml; storage phase 3, APIs.md "Repository size"). Every aggregate run
 * that changes an event-map day uploads a new blob (about 1.4 days a run, 0.3 MB each) and nothing in the store is ever
 * overwritten, so GC deletes the old blobs. It deletes a blob only when the copy of it is known to be in a published
 * Release (src/state-versions.ts makes the copies), and whatever it is not sure of it keeps.
 *
 * The keep set (planKeep), which no copy makes deletable:
 * - the current generation of `data` (read under the writer lock, which this job holds: no persist runs meanwhile, so
 *   no blob can be re-referenced between the read and the delete);
 * - the generation at the last data commit before each of the last GC_DAILY_DAYS UTC midnights (one restorable state
 *   a day for a month; state-backup.yml copies the same daily generations to Releases, for ever);
 * - every daily generation since the first day state-backup has not yet copied (its marker, the artifact state-backup):
 *   a stalled backup never loses its sources. Without a marker, with one that could not be read (BackupMarkerRead keeps
 *   the two apart), or with one that names no backed-up day (no generation yet, or the store off at its run), nothing is
 *   deleted. Only a marker of a scheduled or dispatched state-backup.yml run on this repository's main counts
 *   (scripts/lib/trusted-runs.mjs). A midnight of the window without a generation holds GC too: GitHub answers 404
 *   both for one that is not there and for one it does not show.
 *
 * Then, for every other blob (runGc):
 * 1. The store names its candidates: a dry run that lists the blobs older than GC_LIST_AGE_DAYS outside the keep set.
 * 2. Each is looked up in the manifests of the versions' copies (findCopies), which the newest trusted state-versions
 *    marker names by Release, sha256 and size. A manifest counts only from a published Release, when its bytes have that
 *    sha256 and every archive it names is in the Release, complete, with the digest and size the manifest says.
 * 3. A candidate in no such manifest joins the keep set and is named in this run's marker (`unverified_shas`); the next
 *    state-backup.yml run archives it, and it can go once that archive's Release is published.
 * 4. The deleting pass takes what is older than GC_MIN_AGE_DAYS, a day more than the listing's age and at most
 *    GC_LIST_TO_DELETE_MAX_MS after it: so everything it can select was a candidate, and is verified or kept. The names
 *    it returns are checked against the verified ones all the same.
 *
 * Nothing is deleted (a hold; the run completes and its marker says why) without a state-versions marker or with one
 * that cannot be read; while the copies' own restore check fails; when a manifest or an archive of a published Release is
 * not the one on record, or cannot be read;
 * when the store does not name its candidates (a Worker from before the `list` option) or leaves some out (`capped`); and
 * when the kept blobs are more than the store takes a call (GC_MAX_KEEP). A draft Release is no doubt but no copy
 * either: what only it holds is kept.
 *
 * The age is the bucket's `uploaded`: a PUT of the same bytes makes a blob young again (persist always PUTs a day whose
 * content changed, also back to an earlier one), and so does a copy of the whole bucket. The Worker deletes at most
 * GC_MAX_DELETES a listing page, and refuses (409) unless the current generation's blobs are in `keep` and exist. The
 * generations come from GitHub's API (commits?sha=data&until=, contents?ref=), not from a checkout: 31 days are about
 * 9,000 commits. A generation that cannot be parsed stops the run: `keep` is never computed from less than every
 * generation it needs. A run that stops between two pages leaves a consistent store; the next one starts again.
 *
 * Dry run: a dispatch's `dry_run` input (default true) goes through all of it and deletes nothing; the scheduled run
 * follows STATE_GC_SCHEDULED.
 *
 * Skipped (no call to the store, a hold): no generation on `data` yet or one that names no blob (before the first
 * persist, or an empty map), or a keep set outside the Worker's 1..10,000: the Worker would refuse the call (400), and
 * there is nothing to check the keep set against. The run still completes and writes its marker (`skipped`).
 *
 * The store off (FEED_STATE_BACKEND off or unset: a local run; state-gc.yml sets `worker` itself since storage phase 3b,
 * which removed phase 3a's kill switch): nothing is read or called; the run completes and writes its marker with
 * `off: true`. GC's brakes are STATE_GC_SCHEDULED and a disabled workflow (APIs.md, "Stopping GC").
 *
 *   GH_TOKEN=… FEED_STATE_BACKEND=worker STATE_GC_DRY_RUN=1 npx --no-install tsx src/state-gc.ts
 */

/** The scheduled run's mode: 'delete', or 'dry-run' (everything listed and looked up, nothing deleted). Setting it back
 *  to 'dry-run' is GC's brake by commit; `gh workflow disable state-gc.yml` is the one that works at once. */
export const STATE_GC_SCHEDULED: 'dry-run' | 'delete' = 'delete';
/** A blob older than this is named and looked up in the copies (the Worker's lowest age). */
export const GC_LIST_AGE_DAYS = 14;
/** A blob older than this is deleted, once verified: the days every version stays in the store. */
export const GC_MIN_AGE_DAYS = 15;
/** Blobs the listing names a page: a page's keys, so that it leaves none out. */
export const GC_LIST_MAX = 1_000;
export const GC_MAX_DELETES = 600;
/** No page is deleted later than this after the listing began. It has to stay below the day between the two ages. */
export const GC_LIST_TO_DELETE_MAX_MS = 6 * 3_600_000;
/** Unverified blobs the marker names (the next copy run archives as many at most, STRAYS_MAX_PER_RUN). */
export const GC_MARKER_MAX_UNVERIFIED = 2_000;
export const GC_DAILY_DAYS = 31;
/** At most this many listing pages a run (1,000 keys each): the bucket held 24,165 objects on 2027-01-01, before the
 *  first deletions, and about 8,000 are expected at GC's age. */
export const GC_MAX_PAGES = 100;

const DAY_MS = 86_400_000;
const dayKey = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const addDays = (day: string, n: number): string => dayKey(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS);
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export interface KeepPlan {
  keep: string[];
  current: string[];
  /** The first UTC midnight whose generation is kept. */
  windowFrom: string;
  /** Per midnight: the commit and how many blobs its generation names (0: no generation then). */
  boundaries: { day: string; commit: string | null; blobs: number }[];
  /** Why nothing may be deleted this run (the run is then a dry run), or null. */
  holdReason: string | null;
}

const blobsOf = (g: Generation): string[] => Object.values(g.days).map((e) => e.blob);

/** The keep set (module comment). Throws when the current generation is missing or any generation is unreadable. */
export async function planKeep(src: GcSources, nowMs: number): Promise<KeepPlan> {
  const today = dayKey(nowMs);
  const currentText = await src.generationAt('data');
  if (currentText == null) {
    // Before the first persist: nothing to collect against, nothing read further (a skip, its marker written).
    return { keep: [], current: [], windowFrom: today, boundaries: [], holdReason: `the data branch has no ${GENERATION_PATH} yet (before the first persist): GC is skipped` };
  }
  const current = [...new Set(blobsOf(parseGeneration(currentText)))].sort();
  const read = await src.backupMarker();
  let holdReason: string | null = null;
  let windowFrom = addDays(today, -GC_DAILY_DAYS);
  if (read.status === 'none') holdReason = 'there is no state-backup marker: nothing is deleted until a backup has completed';
  else if (read.status === 'unreadable') holdReason = `the state-backup marker could not be read (${read.message}): nothing is deleted until the backup is known`;
  else if (!read.marker.newest && !read.marker.first_missing) {
    holdReason = 'the newest state-backup marker names no backed-up day (no generation yet, or the store off at its run): nothing is deleted until a backup has copied one';
  } else {
    const firstUnbacked = read.marker.first_missing ?? (read.marker.newest ? addDays(read.marker.newest, 1) : null);
    if (firstUnbacked && firstUnbacked < windowFrom) windowFrom = firstUnbacked;
  }
  const oldest = addDays(today, -GC_MAX_WINDOW_DAYS);
  if (windowFrom < oldest) {
    holdReason = `the state backup is behind since ${windowFrom}, more than ${GC_MAX_WINDOW_DAYS} days: nothing is deleted until it catches up`;
    windowFrom = oldest;
  }
  const keep = new Set(current);
  const boundaries: KeepPlan['boundaries'] = [];
  const without: string[] = [];
  for (let day = windowFrom; day <= today; day = addDays(day, 1)) {
    const commit = await src.commitBefore(`${day}T00:00:00Z`);
    const text = commit ? await src.generationAt(commit) : null;
    if (text == null) without.push(day);
    const blobs = text == null ? [] : blobsOf(parseGeneration(text));
    for (const b of blobs) keep.add(b);
    boundaries.push({ day, commit, blobs: blobs.length });
  }
  if (without.length) {
    holdReason ??= `${without.length} of ${boundaries.length} UTC midnight(s) from ${windowFrom} have no ${GENERATION_PATH} (the first: ${without[0]}): nothing is deleted until every midnight has one`;
  }
  const sorted = [...keep].sort();
  const skip = gcSkipReason({ keep: sorted, current });
  if (skip) holdReason ??= `${skip}: GC is skipped`;
  return { keep: sorted, current, windowFrom, boundaries, holdReason };
}

// ---------------------------------------------------------------------------------------------------------------------
// One pass over the bucket

const COUNTS = ['listed', 'deleted', 'bytesDeleted', 'wouldDelete', 'bytesWouldDelete', 'kept', 'young', 'capped', 'foreign'] as const;

/** The counts of a pass (GcPage has what each is). */
export type GcPass = { dryRun: boolean; minAgeDays: number; pages: number } & Record<(typeof COUNTS)[number], number>;

/** One line of counts (a page's or a pass's). */
export function gcCounts(r: Pick<GcPage, 'dryRun' | (typeof COUNTS)[number]>): string {
  const mb = (b: number): string => (b / 1e6).toFixed(1);
  const action = r.dryRun ? `selected ${r.wouldDelete} (${mb(r.bytesWouldDelete)} MB)` : `deleted ${r.deleted} (${mb(r.bytesDeleted)} MB)`;
  return `listed ${r.listed}, ${action}, kept ${r.kept} (in keep), ${r.young} young, ${r.capped} capped, ${r.foreign} foreign`;
}

/**
 * Page through the bucket. The Worker checks at most BATCH_MAX `current` blobs a call, so the current generation goes
 * out in chunks: every chunk but the last in a dry-run call (it lists a page and deletes nothing), the last with the
 * first real page; later pages send none (cursor set). `onPage` sees each page before the next is asked for, `stop` is
 * asked before each and ends the pass by naming a reason.
 */
async function pass(
  backend: StateBackend,
  set: { keep: string[]; current: string[] },
  req: { dryRun: boolean; minAgeDays: number; maxDeletes: number },
  on: { onPage: (p: GcPage) => void; stop?: () => string | null; log: (l: string) => void },
): Promise<{ counts: GcPass; stopped: string | null }> {
  const counts: GcPass = { dryRun: req.dryRun, minAgeDays: req.minAgeDays, pages: 0, listed: 0, deleted: 0, bytesDeleted: 0, wouldDelete: 0, bytesWouldDelete: 0, kept: 0, young: 0, capped: 0, foreign: 0 };
  const chunks: string[][] = [];
  for (let i = 0; i < set.current.length; i += BATCH_MAX) chunks.push(set.current.slice(i, i + BATCH_MAX));
  const base = { keep: set.keep, minAgeDays: req.minAgeDays, maxDeletes: req.maxDeletes, list: true };
  for (const chunk of chunks.slice(0, -1)) await backend.gc({ ...base, current: chunk, cursor: null, dryRun: true });
  let cursor: string | null = null;
  do {
    if (counts.pages >= GC_MAX_PAGES) throw new Error(`state GC: more than ${GC_MAX_PAGES} listing pages: stopping (is the bucket growing unbounded?)`);
    const stopped = on.stop?.() ?? null;
    if (stopped) return { counts, stopped };
    const page: GcPage = await backend.gc({ ...base, current: counts.pages === 0 ? (chunks.at(-1) ?? []) : [], cursor, dryRun: req.dryRun });
    counts.pages++;
    for (const k of COUNTS) counts[k] += page[k];
    on.log(`state GC ${req.minAgeDays} days, page ${counts.pages}: ${gcCounts(page)}`);
    on.onPage(page);
    cursor = page.cursor;
  } while (cursor);
  return { counts, stopped: null };
}

// ---------------------------------------------------------------------------------------------------------------------
// The copies

/** The Releases that hold the versions' copies, as GC reads them. */
export interface GcArchive {
  /** state-versions' newest marker. */
  versionsMarker(): Promise<MarkerRead<VersionsMarker>>;
  /** The assets of the published Release `tag`; null when there is none or it is a draft. */
  publishedAssets(tag: string): Promise<ReleaseAsset[] | null>;
  download(tag: string, name: string): Buffer;
}

/** Throws unless `name` is among the Release's assets, complete, with this sha256 and size. */
function checkAsset(tag: string, assets: readonly ReleaseAsset[], want: { name: string; sha256: string; bytes: number }): void {
  const a = assets.find((x) => x.name === want.name);
  if (!a) throw new Error(`the published Release ${tag} has no ${want.name}`);
  if (!completeAsset(a) || a.digest !== `sha256:${want.sha256}` || a.size !== want.bytes) {
    throw new Error(`${tag}/${want.name} is ${a.state}, ${a.size} bytes, ${a.digest}, on record as ${want.bytes} bytes, sha256:${want.sha256}`);
  }
}

/**
 * Where each of `candidates` is copied (`<Release>/<archive>`), from the manifests `index` names, the newest first over
 * VERSIONS_LOOKBACK_DAYS, until every one is found. A manifest of a Release that is not published is passed over, and a
 * row whose blob was missing from the store is no copy. Throws when a published Release does not hold a manifest as the
 * index names it, or an archive as the manifest does: then no copy is taken for granted.
 */
export async function findCopies(archive: GcArchive, index: Readonly<Record<string, IndexEntry>>, candidates: Iterable<string>, today: string): Promise<Map<string, string>> {
  const copies = new Map<string, string>();
  const left = new Set(candidates);
  const releases = new Map<string, ReleaseAsset[] | null>();
  const manifestsOf = indexedManifests(archive, index);
  for (const key of recentKeys(index, today)) {
    if (!left.size) break;
    const e = index[key]!;
    if (!releases.has(e.tag)) releases.set(e.tag, await archive.publishedAssets(e.tag));
    const assets = releases.get(e.tag);
    if (!assets) continue;
    checkAsset(e.tag, assets, e);
    const { manifest } = manifestsOf(key)[0]!;
    for (const p of manifest.parts) checkAsset(e.tag, assets, p);
    for (const r of manifest.blobs) if (!r.missing && left.delete(r.blob)) copies.set(r.blob, `${e.tag}/${manifest.parts[r.part! - 1]!.name}`);
  }
  return copies;
}

// ---------------------------------------------------------------------------------------------------------------------
// The run

export interface GcResult {
  /** Nothing may be deleted: asked for, or held before the deleting pass began. */
  dryRun: boolean;
  /** Why nothing (or, past GC_LIST_TO_DELETE_MAX_MS, nothing more) may be deleted this run, or null. */
  hold: string | null;
  /** Why no call was made (gcSkipReason), or null. */
  skipped: string | null;
  /** The listing at GC_LIST_AGE_DAYS, and the pass at GC_MIN_AGE_DAYS (null: held, or no candidate verified). */
  listing: GcPass | null;
  deleting: GcPass | null;
  /** What the listing selected. */
  candidates: number;
  /** Candidates with a copy and without; null when the copies were not looked up to the end. */
  verified: number | null;
  unverified: number | null;
  /** The newest day copied, as the state-versions marker says. */
  versionsThrough: string | null;
  /** Every candidate the store named, in order, with its copy's place: null when it has none, absent when not known. */
  named: { blob: string; copy?: string | null }[];
}

/** Why `plan` cannot go to the store at all (module comment), or null. */
export function gcSkipReason(plan: Pick<KeepPlan, 'keep' | 'current'>): string | null {
  if (plan.current.length === 0) return 'the current generation names no blob: nothing to check the keep set against';
  if (plan.keep.length > GC_MAX_KEEP) return `the keep set holds ${plan.keep.length} blobs, over the store's ${GC_MAX_KEEP} a call`;
  return null;
}

/** List, look up, delete (module comment). */
export async function runGc(
  backend: StateBackend,
  plan: Pick<KeepPlan, 'keep' | 'current' | 'holdReason'>,
  archive: GcArchive,
  opts: { dryRun: boolean; now?: () => number; log?: (l: string) => void; /** A higher age than GC_MIN_AGE_DAYS (the rehearsal). */ minAgeDays?: number },
): Promise<GcResult> {
  const log = opts.log ?? (() => {});
  const now = opts.now ?? Date.now;
  const minAgeDays = Math.max(GC_MIN_AGE_DAYS, opts.minAgeDays ?? 0);
  const out: GcResult = { dryRun: opts.dryRun || plan.holdReason != null, hold: plan.holdReason, skipped: gcSkipReason(plan), listing: null, deleting: null, candidates: 0, verified: null, unverified: null, versionsThrough: null, named: [] };
  const hold = (why: string): GcResult => {
    out.hold ??= why;
    out.dryRun = true;
    return out;
  };
  if (out.skipped) {
    log(`state GC skipped: ${out.skipped}`);
    return hold(`${out.skipped}: GC is skipped`);
  }

  const listedAt = now();
  const names = new Set<string>();
  let unnamed = 0;
  const { counts: listing } = await pass(backend, plan, { dryRun: true, minAgeDays: GC_LIST_AGE_DAYS, maxDeletes: GC_LIST_MAX }, {
    log,
    onPage: (p) => {
      if (p.shas) for (const s of p.shas) names.add(s);
      else unnamed += p.wouldDelete;
    },
  });
  out.listing = listing;
  out.candidates = listing.wouldDelete;
  out.named = [...names].sort().map((blob) => ({ blob }));
  if (unnamed) return hold(`the store does not name what it would delete (${unnamed} blob(s); a state Worker from before the \`list\` option): nothing is deleted until the Worker is deployed`);
  if (listing.capped) return hold(`the listing left out ${listing.capped} blob(s) over its cap: nothing is deleted without all of them named`);

  const marker = await archive.versionsMarker();
  if (marker.status === 'none') return hold('there is no state-versions marker: nothing is deleted until the versions are copied to Releases');
  if (marker.status === 'unreadable') return hold(`the state-versions marker could not be read (${marker.message}): nothing is deleted until it is known what is copied`);
  out.versionsThrough = marker.marker.through;
  const check = marker.marker.restore_check;
  if (check && !check.ok) return hold(`the state of ${check.day} could not be put together from the copies (${check.error ?? 'no reason given'}): nothing is deleted until the restore check passes`);
  let copies: Map<string, string>;
  try {
    copies = await findCopies(archive, marker.marker.index, names, dayKey(listedAt));
  } catch (e) {
    return hold(`the copies of the versions could not be verified: ${errMsg(e)}: nothing is deleted`);
  }
  out.named = out.named.map(({ blob }) => ({ blob, copy: copies.get(blob) ?? null }));
  out.verified = copies.size;
  out.unverified = names.size - copies.size;
  const keep = [...new Set([...plan.keep, ...[...names].filter((s) => !copies.has(s))])].sort();
  if (keep.length > GC_MAX_KEEP) return hold(`${out.unverified} blob(s) without a verified copy and the keep set's ${plan.keep.length} are over the store's ${GC_MAX_KEEP} a call: nothing is deleted`);
  if (out.hold || !copies.size) return out;

  const { counts, stopped } = await pass(backend, { keep, current: plan.current }, { dryRun: opts.dryRun, minAgeDays, maxDeletes: GC_MAX_DELETES }, {
    log,
    stop: () => (now() - listedAt > GC_LIST_TO_DELETE_MAX_MS ? `more than ${GC_LIST_TO_DELETE_MAX_MS / 3_600_000} h since the listing: nothing more is deleted this run` : null),
    onPage: (p) => {
      if (!p.shas && p.wouldDelete) throw new Error(`state GC: the store no longer names what it ${p.dryRun ? 'selects' : 'deleted'} (${p.wouldDelete} blob(s) on this page)`);
      const outside = (p.shas ?? []).filter((s) => !copies.has(s));
      if (outside.length) throw new Error(`state GC: the store ${p.dryRun ? 'selected' : 'DELETED'} ${outside.length} blob(s) without a verified copy: ${outside.slice(0, 20).join(', ')}${outside.length > 20 ? ', …' : ''}`);
    },
  });
  out.deleting = counts;
  out.hold = stopped;
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// GitHub

/** GcArchive over GitHub with a token that may only read: GitHub shows it no draft. */
export function githubGcArchive(token: string, repo: string = REPO, fetchImpl: FetchImpl = globalThis.fetch): GcArchive {
  const get = async (path: string): Promise<unknown> => (await ghGet(path, token, 'application/vnd.github+json', fetchImpl))?.json() ?? null;
  const io = githubVersionsIo(token, repo, fetchImpl);
  return {
    versionsMarker: () => readMarkerWithGh(VERSIONS_MARKER, parseVersionsMarker, repo),
    async publishedAssets(tag) {
      const r = (await get(`/repos/${repo}/releases/tags/${tag}`)) as { id?: unknown; draft?: unknown } | null;
      if (!r || r.draft !== false) return null;
      const out: ReleaseAsset[] = [];
      for (let page = 1; ; page++) {
        const list = (await get(`/repos/${repo}/releases/${Number(r.id)}/assets?per_page=100&page=${page}`)) as Partial<ReleaseAsset>[] | null;
        if (!Array.isArray(list)) throw new Error(`the assets of ${tag} could not be listed`);
        for (const a of list) out.push({ name: String(a.name), size: Number(a.size), state: String(a.state), digest: typeof a.digest === 'string' ? a.digest : null });
        if (list.length < 100) return out;
      }
    },
    download: (tag, name) => io.download(tag, name),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The command line

/** STATE_GC_DRY_RUN: '1' a dry run, '' a deleting dispatch, 'scheduled' the scheduled run (STATE_GC_SCHEDULED). */
export function dryRunOf(raw: string | undefined): boolean {
  const v = (raw ?? '').trim();
  if (v === 'scheduled') return STATE_GC_SCHEDULED !== 'delete';
  return v !== '' && v !== '0' && v !== 'false';
}

/** The marker `state-gc.json`: what health (feed:state-gc) and the copies' next run (straysOfGcMarker) read. */
export function gcMarker(r: GcResult, plan: KeepPlan, at: { nowMs: number; runId: string | undefined }): Record<string, unknown> {
  return {
    ok: true,
    at: new Date(at.nowMs).toISOString(),
    run_id: at.runId,
    dry_run: r.dryRun,
    hold: r.hold,
    skipped: r.skipped,
    window_from: plan.windowFrom,
    keep: plan.keep.length,
    candidates: r.candidates,
    verified: r.verified,
    unverified: r.unverified,
    unverified_shas: r.named.filter((x) => x.copy === null).slice(0, GC_MARKER_MAX_UNVERIFIED).map((x) => x.blob),
    versions_through: r.versionsThrough,
    deleted: r.deleting?.deleted ?? 0,
    listing: r.listing,
    deleting: r.deleting,
  };
}

/** Every candidate of a run: its blob, the verdict (`unknown`: the run was held before the copies were looked up), and
 *  the archive that holds it. */
export function candidatesTsv(named: GcResult['named']): string {
  return ['blob\tverdict\tasset', ...named.map(({ blob, copy }) => `${blob}\t${copy ? 'verified' : copy === null ? 'unverified' : 'unknown'}\t${copy ?? ''}`)].join('\n') + '\n';
}

/** `deps`: GitHub's side (the tests pass their own). */
export async function main(env: NodeJS.ProcessEnv = process.env, deps: { sources?: GcSources; archive?: GcArchive } = {}): Promise<number> {
  const token = env.GH_TOKEN;
  if (!token) {
    console.error(annotate('error', 'state GC: GH_TOKEN is not set'));
    return 3;
  }
  const out = env.STATE_GC_MARKER_DIR;
  const write = (name: string, text: string): void => {
    if (!out) return;
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, name), text);
  };
  const backend = backendFromEnv(env);
  const nowMs = Date.now();
  if (!backend) {
    // The store is off (FEED_STATE_BACKEND off or unset): a completed run that did nothing.
    const summary = 'the state store is off (FEED_STATE_BACKEND off): nothing collected';
    console.log(`state GC: ${summary}`);
    write('state-gc.json', `${JSON.stringify({ ok: true, off: true, at: new Date(nowMs).toISOString(), run_id: env.GITHUB_RUN_ID, skipped: summary }, null, 2)}\n`);
    return 0;
  }
  const plan = await planKeep(deps.sources ?? githubSources(token), nowMs);
  const dryRun = dryRunOf(env.STATE_GC_DRY_RUN);
  const withGen = plan.boundaries.filter((b) => b.blobs > 0);
  console.log(
    `state GC: keep ${plan.keep.length} blob(s): the current generation (${plan.current.length}) and the generations at ${withGen.length} of ${plan.boundaries.length} UTC midnight(s) from ${plan.windowFrom}; ` +
      `candidates from ${GC_LIST_AGE_DAYS} days, deleted from ${GC_MIN_AGE_DAYS} days with a verified copy, at most ${GC_MAX_DELETES} a page${dryRun ? ', DRY RUN' : ''} (${backend.label})`,
  );
  const r = await runGc(backend, plan, deps.archive ?? githubGcArchive(token), { dryRun, log: logLine });
  if (r.hold) console.log(annotate('warning', r.hold, 'State GC'));
  const found = r.verified == null ? 'their copies not looked up' : `${r.verified} with a verified copy, ${r.unverified} without (kept${r.unverified ? ', named in the marker' : ''})`;
  const summary =
    `${r.candidates} candidate(s) older than ${GC_LIST_AGE_DAYS} days outside the keep set, ${found}; versions copied through ${r.versionsThrough ?? 'unknown'}; ` +
    (r.deleting ? `${r.deleting.pages} page(s) at ${GC_MIN_AGE_DAYS} days: ${gcCounts(r.deleting)}` : 'nothing deleted') +
    (r.hold ? `; HELD: ${r.hold}` : '');
  console.log(`state GC: ${summary}`);
  write('state-gc.json', `${JSON.stringify(gcMarker(r, plan, { nowMs, runId: env.GITHUB_RUN_ID }), null, 2)}\n`);
  write('state-gc-candidates.tsv', candidatesTsv(r.named));
  if (env.GITHUB_STEP_SUMMARY) {
    try {
      writeFileSync(env.GITHUB_STEP_SUMMARY, `### State GC${r.dryRun ? ' (dry run)' : ''}\n\n${summary}; window from ${plan.windowFrom}\n`, { flag: 'a' });
    } catch {
      /* the summary is a convenience */
    }
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      console.error(annotate('error', `state GC: ${e instanceof Error ? e.message : String(e)}`));
      process.exitCode = 1;
    },
  );
}
