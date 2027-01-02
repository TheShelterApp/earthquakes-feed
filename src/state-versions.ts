import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { constants as zlibConstants, gunzipSync, zstdCompressSync } from 'node:zlib';
import { markdownText } from '../scripts/lib/findings.mjs';
import { LOG_LINE_CHARS, annotate, logSafe } from './actions-log.js';
import { REPO } from './config.js';
import { gzipDay, parseGeneration, type Generation } from './event-map-store.js';
import { ghApiJson, ghRetry } from './gh.js';
import { BACKUP_COMPANIONS, backupMembers, completeAsset, dayAssets, decompressBackup, githubBackupIo, readTar, releaseTag, writeTar, type BackupIo, type ReleaseAsset } from './state-backup.js';
import { GENERATION_PATH, readMarkerWithGh, type MarkerRead, type MarkerSpec } from './state-sources.js';
import { BATCH_CONCURRENCY, StateStoreError, backendFromEnv, casKey, getBlobs, isSha256Hex, planBatches, sha256Hex, type StateBackend, type StateBudget } from './state-store.js';

/**
 * Every version of the state between the midnights, copied to GitHub Releases for ever (the second step of
 * state-backup.yml; APIs.md "Repository size"). state-backup.ts copies one state a day; the feed writes a new blob for
 * every event-map day a run changes, some 500 a day. This step copies each of them once: nothing is deleted, here or in
 * the store.
 *
 * A day's versions. Day D runs from the data commit the previous day ended at (its manifest's `to_commit`) to the last
 * data commit before 00:00 UTC of D+1, by ancestry and not by date, so the days tile the branch without a gap: a commit
 * pushed late belongs to the next day. Of that range, every commit that changed generation.json is read (GraphQL, its
 * text with it), and a version is each (event day, blob) a generation names that its predecessor did not, once a day
 * per blob, with the commit, the time and the head_seq that named it. The first day (VERSIONS_FIRST_DAY) has no
 * predecessor: everything its first generation names is a version.
 *
 * The archive of a day. The blobs are read from the store, decompressed and packed by event day into one ustar,
 * compressed with zstd over a 128 MB window: consecutive versions of an event day differ by a few lines, so a day of
 * 86 MB of gzip blobs is about 2 MB. A member holds the NDJSON, and the blob is gzipDay of it, byte for byte; a blob
 * for which that does not hold is stored as its gzip bytes. Before the upload the compressed bytes are unpacked again
 * and every member is checked against the generation's entry and against its blob's address. A blob the store no longer
 * has is recorded in the manifest (`missing`) and does not stop the day; any other failed read seals nothing.
 *
 * Assets, in the draft Release `state-versions-YYYY-MM-a|b|c` (days 1-10, 11-20, 21-end; published once the period is
 * over and every day of it is sealed): `versions-D.p<N>.tar.zst`, one part unless the NDJSON passes
 * VERSIONS_PART_MAX_BYTES, then `versions-D.manifest.json`, last. Never --clobber: a name that exists is followed by
 * `.g2` before the extension, and every upload is checked against GitHub's sha256 digest and size of the asset.
 *
 * What counts as copied is only what the index of the newest trusted marker names (the artifact `state-versions`, of a
 * scheduled or dispatched state-backup.yml run on main): each sealed day's manifest by Release, name, sha256 and size.
 * A manifest the index does not name is ignored, and its day is built again under the next free name. The marker is
 * rewritten after every sealed day, so a run that is cut short keeps what it sealed. A marker that cannot be read stops
 * the step: it is never taken for none, which starts again at the first day.
 *
 * Strays: blobs GC finds that no manifest names (its marker's `unverified_shas`: a blob uploaded by a run whose commit
 * never landed, say) are archived the same way once the days are caught up, as `strays-<date>`.
 *
 * Restore check: the assets of the newest day a run sealed are downloaded again, and the state of the day's middle
 * commit is put together from them and the day's state-backup (restoreBlobs, what scripts/state-restore.ts --at does).
 * A day whose check fails stays in the marker (`restore_failed`) until its check passes: each run checks one of them
 * again beside the day it sealed, and `restore_check` shows a failed one for as long as there is any.
 *
 * Budget: a day is about 550 Class B operations and 50 Worker requests. Before each day the store's own counters are
 * read, and no day starts above VERSIONS_BUDGET_SHARE of a daily ceiling or VERSIONS_REQUESTS_STOP requests.
 *
 *   GH_TOKEN=… FEED_STATE_BACKEND=worker npx --no-install tsx src/state-versions.ts
 */

/** The first UTC day with a generation on `data` (storage phase 3a). */
export const VERSIONS_FIRST_DAY = '2026-11-16';
export const VERSIONS_MAX_DAYS_PER_RUN = 12;
/** No new day starts after this (the step's timeout-minutes is 45). */
export const VERSIONS_RUN_BUDGET_MS = 30 * 60_000;
/** Of any daily ceiling of GET /v1/budget; the store refuses background work at 0.6 of it. */
export const VERSIONS_BUDGET_SHARE = 0.4;
/** Of the Worker's requests a day (feed:state-budget's line is 10,000). */
export const VERSIONS_REQUESTS_STOP = 7_000;
/** NDJSON bytes a part (a member larger than that alone). */
export const VERSIONS_PART_MAX_BYTES = 1 << 30;
/** 2^27 bytes, the largest window a plain `zstd -d` accepts. */
export const VERSIONS_WINDOW_LOG = 27;
export const VERSIONS_ZSTD_LEVEL = 19;
/** A 5-minute feed makes 288; above this the range is not a day's. */
export const VERSIONS_MAX_COMMITS_PER_DAY = 1_000;
/** How far back the manifests are searched for a stray. */
export const VERSIONS_LOOKBACK_DAYS = 120;
/** How far back a restore searches them: an event day stays in the map for 46 days. */
export const RESTORE_LOOKBACK_DAYS = 60;
export const STRAYS_MAX_PER_RUN = 2_000;
/** A day's missing blobs count in the marker's `missing_blobs` for this many days (feed:state-versions). */
export const MISSING_REPORT_DAYS = 7;
/** Commits a GraphQL page. GitHub ends a query after about 10 s and a page of 50 was measured at 3 to 12 s, so a page
 *  that fails is asked again smaller. */
export const HISTORY_PAGE_SIZES = [50, 25, 10, 10] as const;
/** A stray's NDJSON size is not known before it is read: above this it is stored as its gzip bytes. */
const STRAY_MAX_BYTES = 64 * 1024 * 1024;

export const VERSIONS_MARKER: MarkerSpec = { artifact: 'state-versions', file: 'state-versions.json', workflows: ['state-backup.yml'], retentionDays: 90 };
const GC_MARKER: MarkerSpec = { artifact: 'state-gc', file: 'state-gc.json', workflows: ['state-gc.yml'], retentionDays: 7 };

const DAY_MS = 86_400_000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const dayKey = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const addDays = (day: string, n: number): string => dayKey(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS);
const isDay = (v: unknown): v is string => typeof v === 'string' && DAY_RE.test(v) && !Number.isNaN(Date.parse(v));
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// ---------------------------------------------------------------------------------------------------------------------
// The generations of a day

/** A data commit that changed generation.json, with the document as of it. */
export interface GenerationCommit {
  oid: string;
  /** Its committer date. */
  at: string;
  text: string;
}
/** One page of the commits that changed generation.json, newest first, from `to` back. */
export type HistoryReader = (to: string, after: string | null, first: number) => Promise<{ commits: GenerationCommit[]; next: string | null }>;

export const HISTORY_QUERY = `query($owner: String!, $name: String!, $to: GitObjectID!, $after: String, $first: Int!) {
  repository(owner: $owner, name: $name) {
    object(oid: $to) {
      ... on Commit {
        history(first: $first, after: $after, path: "${GENERATION_PATH}") {
          pageInfo { hasNextPage endCursor }
          nodes { oid committedDate file(path: "${GENERATION_PATH}") { object { ... on Blob { oid byteSize isTruncated text } } } }
        }
      }
    }
  }
}`;

/** HISTORY_QUERY's answer, checked: no error beside the data, every document whole (its git object id is that of the
 *  text). Throws otherwise. */
export function parseHistoryPage(body: unknown): { commits: GenerationCommit[]; next: string | null } {
  const b = body as { errors?: { message?: string }[]; data?: { repository?: { object?: { history?: { pageInfo?: { hasNextPage?: unknown; endCursor?: unknown }; nodes?: unknown } } } } };
  if (Array.isArray(b?.errors) && b.errors.length) throw new Error(`GraphQL: ${b.errors.map((e) => e?.message ?? 'error').join('; ').slice(0, 300)}`);
  const h = b?.data?.repository?.object?.history;
  if (!h || !Array.isArray(h.nodes) || typeof h.pageInfo?.hasNextPage !== 'boolean') throw new Error('GraphQL: no commit history in the answer');
  const commits = h.nodes.map((n: unknown): GenerationCommit => {
    const c = n as { oid?: unknown; committedDate?: unknown; file?: { object?: { oid?: unknown; byteSize?: unknown; isTruncated?: unknown; text?: unknown } } | null };
    if (typeof c?.oid !== 'string' || !COMMIT_RE.test(c.oid) || typeof c.committedDate !== 'string' || Number.isNaN(Date.parse(c.committedDate))) throw new Error('GraphQL: a commit without id or date');
    const o = c.file?.object;
    if (typeof o?.text !== 'string' || o.isTruncated !== false) throw new Error(`GraphQL: commit ${c.oid} has no whole ${GENERATION_PATH}`);
    const bytes = Buffer.from(o.text, 'utf8');
    if (createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') !== o.oid) throw new Error(`GraphQL: ${GENERATION_PATH} of commit ${c.oid} is not the git object ${String(o.oid)}`);
    return { oid: c.oid, at: new Date(c.committedDate).toISOString().replace('.000Z', 'Z'), text: o.text };
  });
  if (h.pageInfo.hasNextPage && typeof h.pageInfo.endCursor !== 'string') throw new Error('GraphQL: a next page without its cursor');
  return { commits, next: h.pageInfo.hasNextPage ? (h.pageInfo.endCursor as string) : null };
}

export interface GenerationRef {
  commit: string;
  /** sha256 of the document's bytes. */
  sha256: string;
}

/**
 * The commits that changed generation.json after `baseline` up to `to`, oldest first, and the baseline's document. The
 * walk ends at the baseline's commit, whose document must be the one recorded; without a baseline at the branch's first
 * generation. A page that fails is asked again smaller (HISTORY_PAGE_SIZES).
 */
export async function generationsOf(
  read: HistoryReader,
  to: string,
  baseline: GenerationRef | null,
  opts: { max?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<{ commits: GenerationCommit[]; baselineText: string | null }> {
  const max = opts.max ?? VERSIONS_MAX_COMMITS_PER_DAY;
  const sleep = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const commits: GenerationCommit[] = [];
  let after: string | null = null;
  let size = 0;
  for (;;) {
    let page: Awaited<ReturnType<HistoryReader>>;
    for (;;) {
      try {
        page = await read(to, after, HISTORY_PAGE_SIZES[size]!);
        break;
      } catch (e) {
        if (++size >= HISTORY_PAGE_SIZES.length) throw e;
        await sleep(size * 3_000);
      }
    }
    for (const c of page.commits) {
      if (baseline && c.oid === baseline.commit) {
        if (sha256Hex(c.text) !== baseline.sha256) throw new Error(`the generation at ${c.oid} is not the one the previous day's manifest recorded (sha256 ${baseline.sha256})`);
        return { commits: commits.reverse(), baselineText: c.text };
      }
      commits.push(c);
      if (commits.length > max) throw new Error(`more than ${max} generation commits before ${to}${baseline ? ` without reaching ${baseline.commit}, where the previous day ended` : ''}`);
    }
    if (!page.next) {
      if (baseline) throw new Error(`the history of ${to} does not hold ${baseline.commit}, where the previous day ended: was the data branch rewritten?`);
      return { commits: commits.reverse(), baselineText: null };
    }
    after = page.next;
  }
}

/** A version as the manifest lists it. */
export interface VersionRow {
  /** The store's address: sha256 of the gzip bytes. */
  blob: string;
  blob_bytes: number | null;
  /** sha256, size and lines of the NDJSON (null: a stray that could not be decompressed). */
  sha256: string | null;
  bytes: number | null;
  nodes: number | null;
  /** The event day, the commit that first named the blob that day, its time and head_seq (null for a stray). */
  event_day: string | null;
  commit: string | null;
  at: string | null;
  head_seq: number | null;
  /** A stray: the GC run that named it. */
  source?: { gc_run: number };
  /** Where it is: the part's number, the member's name, and whether that holds the NDJSON or the gzip bytes. */
  part?: number;
  member?: string;
  stored?: 'ndjson' | 'gzip';
  /** The store no longer had it. */
  missing?: true;
}

/** Every blob the generations of a day newly name (module comment), and where `parent` is not the predecessor. */
export function versionsOf(commits: readonly GenerationCommit[], baselineText: string | null): { rows: VersionRow[]; chainBreaks: { commit: string; parent: string | null; predecessor: string }[] } {
  const rows: VersionRow[] = [];
  const chainBreaks: { commit: string; parent: string | null; predecessor: string }[] = [];
  const seen = new Set<string>();
  let prevText = baselineText;
  let prev: Generation['days'] = baselineText == null ? {} : parseGeneration(baselineText).days;
  for (const c of commits) {
    const g = parseGeneration(c.text);
    if (prevText != null) {
      const predecessor = sha256Hex(prevText);
      if (g.parent !== predecessor) chainBreaks.push({ commit: c.oid, parent: g.parent, predecessor });
    }
    for (const day of Object.keys(g.days).sort()) {
      const e = g.days[day]!;
      if (prev[day]?.blob === e.blob || seen.has(e.blob)) continue;
      seen.add(e.blob);
      rows.push({ blob: e.blob, blob_bytes: e.blob_bytes, sha256: e.sha256, bytes: e.bytes, nodes: e.nodes, event_day: day, commit: c.oid, at: c.at, head_seq: g.head_seq });
    }
    prevText = c.text;
    prev = g.days;
  }
  return { rows, chainBreaks };
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading the blobs

/** The blobs of `want` (address → stored size, null when unknown), and those the store no longer has. Only a batch the
 *  store answers as missing is asked again, one blob at a time; any other failure throws. */
export async function readVersions(backend: StateBackend, want: ReadonlyMap<string, number | null>): Promise<{ blobs: Map<string, Buffer>; missing: Set<string> }> {
  const sizes = new Map([...want].filter((x): x is [string, number] => x[1] != null));
  const batches = planBatches(want.keys(), sizes);
  const blobs = new Map<string, Buffer>();
  const missing = new Set<string>();
  const isMissing = (e: unknown): boolean => e instanceof StateStoreError && e.kind === 'missing';
  let next = 0;
  let failed = false;
  const fetchInto = async (shas: readonly string[]): Promise<void> => {
    for (const [k, v] of await getBlobs(backend, shas, { sizes })) blobs.set(k, v);
  };
  const worker = async (): Promise<void> => {
    while (!failed && next < batches.length) {
      const batch = batches[next++]!;
      try {
        await fetchInto(batch).catch(async (e) => {
          if (!isMissing(e)) throw e;
          for (const h of batch) {
            await fetchInto([h]).catch((one) => {
              if (!isMissing(one)) throw one;
              missing.add(h);
            });
          }
        });
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  };
  const settled = await Promise.allSettled(Array.from({ length: Math.min(BATCH_CONCURRENCY, batches.length) }, worker));
  for (const s of settled) if (s.status === 'rejected') throw s.reason;
  return { blobs, missing };
}

// ---------------------------------------------------------------------------------------------------------------------
// Packing

export const compressVersions = (tar: Buffer): Buffer =>
  zstdCompressSync(tar, {
    params: {
      [zlibConstants.ZSTD_c_compressionLevel]: VERSIONS_ZSTD_LEVEL,
      [zlibConstants.ZSTD_c_enableLongDistanceMatching]: 1,
      [zlibConstants.ZSTD_c_windowLog]: VERSIONS_WINDOW_LOG,
    },
  });

/** A blob's NDJSON, when gzipDay of it is the blob and it is what the row says (null otherwise). */
function ndjsonOf(row: VersionRow, gz: Buffer): Buffer | null {
  let text: Buffer;
  try {
    text = gunzipSync(gz, { maxOutputLength: Math.max(1, row.bytes ?? STRAY_MAX_BYTES) });
  } catch {
    return null;
  }
  if (row.bytes != null && text.length !== row.bytes) return null;
  if (row.sha256 != null && sha256Hex(text) !== row.sha256) return null;
  return sha256Hex(gzipDay(text)) === row.blob ? text : null;
}

/** The rows of each part: by event day, then by their order in the day, at most `max` bytes of NDJSON a part. */
export function planParts(rows: readonly VersionRow[], size: (r: VersionRow) => number, max: number = VERSIONS_PART_MAX_BYTES): VersionRow[][] {
  const order = new Map(rows.map((r, i) => [r, i]));
  const key = (r: VersionRow): string => r.event_day ?? 'stray';
  const sorted = [...rows].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : order.get(a)! - order.get(b)!));
  const out: VersionRow[][] = [];
  let bytes = 0;
  for (const r of sorted) {
    const n = size(r);
    if (!out.length || bytes + n > max) {
      out.push([]);
      bytes = 0;
    }
    out.at(-1)!.push(r);
    bytes += n;
  }
  return out;
}

/** One part's archive; fills in each row's `part`, `member` and `stored` (and a stray's NDJSON figures). */
export function packPart(part: number, rows: readonly VersionRow[], orderOf: (r: VersionRow) => number, blobs: ReadonlyMap<string, Buffer>): Buffer {
  const members = new Map<string, Uint8Array>();
  for (const r of rows) {
    const gz = blobs.get(r.blob);
    if (!gz) throw new Error(`versions: blob ${r.blob} was not read`);
    const text = ndjsonOf(r, gz);
    r.blob_bytes ??= gz.length;
    r.part = part;
    if (text) {
      r.sha256 ??= sha256Hex(text);
      r.bytes ??= text.length;
      r.nodes ??= text.reduce((n, b) => n + (b === 0x0a ? 1 : 0), 0);
      r.stored = 'ndjson';
      r.member = `v/${r.event_day ?? 'stray'}/${String(orderOf(r)).padStart(5, '0')}-${r.blob}`;
      members.set(r.member, text);
    } else {
      r.stored = 'gzip';
      r.member = casKey(r.blob);
      members.set(r.member, gz);
    }
  }
  return compressVersions(writeTar(members));
}

/** The blob a member holds, checked against its row: the NDJSON by its own sha256, the blob by its address. */
export function blobOfMember(row: VersionRow, member: Buffer, builtNode: string): Buffer {
  if (row.stored === 'gzip') {
    if (sha256Hex(member) !== row.blob) throw new Error(`versions: member ${row.member} is not blob ${row.blob}`);
    return member;
  }
  if (member.length !== row.bytes || sha256Hex(member) !== row.sha256) throw new Error(`versions: member ${row.member} does not match its sha256 ${row.sha256}`);
  const gz = gzipDay(member);
  if (sha256Hex(gz) !== row.blob) {
    throw new Error(`versions: the NDJSON of blob ${row.blob} is intact (sha256 ${row.sha256}), but Node ${process.version} (zlib ${process.versions.zlib}) compresses it to other bytes: use Node ${builtNode}, which built the archive`);
  }
  return gz;
}

/** Check a part from its compressed bytes: exactly the members of `rows`, each giving its blob (blobOfMember). */
export function verifyPart(zst: Buffer, rows: readonly VersionRow[]): void {
  const members = readTar(decompressBackup(zst));
  if (members.size !== rows.length) throw new Error(`versions: the archive holds ${members.size} member(s), expected ${rows.length}`);
  for (const r of rows) {
    const m = members.get(r.member!);
    if (!m) throw new Error(`versions: ${r.member} is not in the archive`);
    const gz = blobOfMember(r, m, process.version);
    if (gz.length !== r.blob_bytes) throw new Error(`versions: blob ${r.blob} has ${gz.length} bytes, the generation says ${r.blob_bytes}`);
    members.delete(r.member!);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Names, manifests, the marker

/** The Release of a day: `state-versions-YYYY-MM-a` (days 1-10), `-b` (11-20), `-c` (21 to the month's end). */
export function versionsTag(day: string): string {
  const d = Number(day.slice(8));
  return `state-versions-${day.slice(0, 7)}-${d <= 10 ? 'a' : d <= 20 ? 'b' : 'c'}`;
}
const TAG_RE = /^state-versions-(\d{4}-\d{2})-([abc])$/;

/** The last day of a period Release. */
export function periodEnd(tag: string): string {
  const m = TAG_RE.exec(tag);
  if (!m) throw new Error(`not a versions Release: ${tag}`);
  if (m[2] !== 'c') return `${m[1]}-${m[2] === 'a' ? '10' : '20'}`;
  return dayKey(Date.UTC(Number(m[1]!.slice(0, 4)), Number(m[1]!.slice(5)), 0));
}

/** The first free name of `<base><ext>`, `<base>.g2<ext>`, … after every one in use, complete or not. */
export function nextAssetName(assets: readonly ReleaseAsset[], base: string, ext: string): string {
  let n = 0;
  for (const a of assets) {
    if (!a.name.startsWith(base) || !a.name.endsWith(ext)) continue;
    const mid = a.name.slice(base.length, a.name.length - ext.length);
    if (mid === '') n = Math.max(n, 1);
    else if (/^\.g\d+$/.test(mid)) n = Math.max(n, Number(mid.slice(2)));
  }
  return n === 0 ? `${base}${ext}` : `${base}.g${n + 1}${ext}`;
}

export interface VersionsPart {
  name: string;
  bytes: number;
  sha256: string;
  members: number;
}
/** versions-D.manifest.json and strays-<date>.manifest.json. */
export interface VersionsManifest {
  format: 1;
  kind: 'state-versions' | 'state-versions-strays';
  /** The day, or the date the strays were archived. */
  day: string;
  repo: string;
  prev?: { day: string; manifest_sha256: string } | null;
  from_commit?: string | null;
  to_commit?: string;
  to_generation?: GenerationRef;
  /** Commits of the day that changed generation.json. */
  commits?: number;
  chain_breaks?: { commit: string; parent: string | null; predecessor: string }[];
  built: { run_id: string | null; at: string; node: string; zlib: string; zstd_level: number; window_log: number };
  parts: VersionsPart[];
  blobs: VersionRow[];
}

/** Read a manifest; throws on anything a restore or the next day could not rely on. */
export function parseVersionsManifest(text: string): VersionsManifest {
  const bad = (why: string): never => {
    throw new Error(`versions manifest: ${why}`);
  };
  const m = JSON.parse(text) as VersionsManifest;
  if (!isObject(m) || m.format !== 1 || (m.kind !== 'state-versions' && m.kind !== 'state-versions-strays') || !isDay(m.day)) return bad('format, kind or day');
  if (!isObject(m.built) || typeof m.built.node !== 'string') bad('built');
  if (!Array.isArray(m.parts) || m.parts.some((p) => !isObject(p) || typeof p.name !== 'string' || !isCount(p.bytes) || !isSha256Hex(p.sha256))) bad('parts');
  if (!Array.isArray(m.blobs)) bad('blobs');
  for (const r of m.blobs) {
    if (!isObject(r) || !isSha256Hex(r.blob)) bad('a row without its blob');
    if (r.missing) continue;
    if (!isCount(r.part) || !m.parts[r.part - 1] || typeof r.member !== 'string' || (r.stored !== 'gzip' && !(r.stored === 'ndjson' && isSha256Hex(r.sha256) && isCount(r.bytes)))) bad(`the row of ${r.blob}`);
  }
  if (m.kind === 'state-versions') {
    if (typeof m.to_commit !== 'string' || !COMMIT_RE.test(m.to_commit)) bad('to_commit');
    const g = m.to_generation;
    if (!isObject(g) || typeof g.commit !== 'string' || !COMMIT_RE.test(g.commit) || !isSha256Hex(g.sha256)) bad('to_generation');
  }
  return m;
}

export interface IndexEntry {
  tag: string;
  name: string;
  sha256: string;
  bytes: number;
}
export interface RestoreCheck {
  day: string;
  commit: string;
  ok: boolean;
  /** Blobs put together and checked, and those a manifest records as missing from the store. */
  blobs: number;
  missing: number;
  error?: string;
}
export interface VersionsMarker {
  /** The run ended without a failure (false in a marker written on the way). */
  ok: boolean;
  at: string;
  run_id: string | null;
  first_day: string;
  /** The newest sealed day: every day from first_day to it is in the index. */
  through: string | null;
  /** Days that are over and not sealed yet. */
  pending_days: number;
  /** The days this run sealed. */
  sealed: string[];
  /** Blobs the store no longer had, in the days of the last MISSING_REPORT_DAYS, and per day since the first. */
  missing_blobs: number;
  missing: Record<string, number>;
  strays: { gc_run: number; named: number; archived: number; missing: number; left: number } | null;
  /** The first of `restore_failed`, else the newest check made: what feed:state-versions and GC read. */
  restore_check: RestoreCheck | null;
  /** Every day whose check failed and has not passed since, the next one to be checked first. */
  restore_failed: RestoreCheck[];
  /** Releases known to be published. */
  published: string[];
  publish_failed: { tag: string; error: string }[];
  /** What stopped the run, or null. */
  failed: string | null;
  /** The manifest of every day ever sealed (`<day>`) and of the strays (`strays-<date>`). */
  index: Record<string, IndexEntry>;
}

const INDEX_KEY = /^(strays-)?(\d{4}-\d{2}-\d{2})$/;

/** What a run carries on from a marker; throws on one whose index does not hold every day up to `through`. */
export function parseVersionsMarker(m: object): VersionsMarker {
  const v = m as Partial<VersionsMarker>;
  if (!isDay(v.first_day)) throw new Error('its first_day is not a day');
  if (!(v.through === null || isDay(v.through))) throw new Error('its through is not a day');
  if (!isObject(v.index)) throw new Error('it has no index');
  for (const [key, e] of Object.entries(v.index) as [string, unknown][]) {
    const k = INDEX_KEY.exec(key);
    if (!k || !isDay(k[2]) || !isObject(e) || e.tag !== versionsTag(k[2]) || typeof e.name !== 'string' || !/^(versions|strays)-\d{4}-\d{2}-\d{2}\.manifest(\.g\d+)?\.json$/.test(e.name) || !isSha256Hex(e.sha256) || !isCount(e.bytes)) {
      throw new Error(`its index entry ${key.slice(0, 40)} is not readable`);
    }
  }
  const days = Object.keys(v.index).filter(isDay).sort();
  let expect = v.first_day;
  for (const d of days) {
    if (d !== expect) throw new Error(`its index has no ${expect}`);
    expect = addDays(expect, 1);
  }
  if ((days.at(-1) ?? null) !== v.through) throw new Error(`its index ends at ${days.at(-1) ?? 'no day'}, through is ${v.through}`);
  const missing: Record<string, number> = {};
  for (const [d, n] of Object.entries(isObject(v.missing) ? v.missing : {})) if (isDay(d) && isCount(n)) missing[d] = n;
  const asCheck = (c: unknown): RestoreCheck | null =>
    isObject(c) && isDay(c.day) && typeof c.commit === 'string' && COMMIT_RE.test(c.commit) && typeof c.ok === 'boolean' ? (c as unknown as RestoreCheck) : null;
  const check = asCheck(v.restore_check);
  const failing = (Array.isArray(v.restore_failed) ? v.restore_failed : []).map(asCheck).filter((c): c is RestoreCheck => c != null && !c.ok);
  // A marker from before `restore_failed` names its failed day in restore_check alone.
  if (check && !check.ok && !failing.some((f) => f.day === check.day)) failing.unshift(check);
  return {
    ok: v.ok === true,
    at: typeof v.at === 'string' ? v.at : '',
    run_id: typeof v.run_id === 'string' ? v.run_id : null,
    first_day: v.first_day,
    through: v.through,
    pending_days: isCount(v.pending_days) ? v.pending_days : 0,
    sealed: Array.isArray(v.sealed) ? v.sealed.filter(isDay) : [],
    missing_blobs: isCount(v.missing_blobs) ? v.missing_blobs : 0,
    missing,
    strays: null,
    restore_check: check,
    restore_failed: failing,
    published: Array.isArray(v.published) ? v.published.filter((t): t is string => typeof t === 'string' && TAG_RE.test(t)) : [],
    publish_failed: [],
    failed: null,
    index: v.index as Record<string, IndexEntry>,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Restoring from the Releases

export interface ArchiveSource {
  /** The Release's assets, or null when there is no Release `tag`. */
  assets(tag: string): ReleaseAsset[] | null;
  download(tag: string, name: string): Buffer;
}
export interface FoundManifest {
  tag: string;
  manifest: VersionsManifest;
}
/** The manifests of a day, the one to prefer first. */
export type ManifestsOf = (day: string) => FoundManifest[];

/** The keys of the index (days and strays) of the last VERSIONS_LOOKBACK_DAYS, the newest first. */
export function recentKeys(index: Readonly<Record<string, IndexEntry>>, today: string): string[] {
  const from = addDays(today, -VERSIONS_LOOKBACK_DAYS);
  return Object.keys(index)
    .filter((k) => k.slice(-10) >= from)
    .sort((a, b) => (a.slice(-10) < b.slice(-10) ? 1 : -1));
}

/** The manifests the index names, each checked against it. */
export function indexedManifests(src: Pick<ArchiveSource, 'download'>, index: Readonly<Record<string, IndexEntry>>): (key: string) => FoundManifest[] {
  const held = new Map<string, FoundManifest[]>();
  return (key) => {
    const e = index[key];
    if (!e) return [];
    if (!held.has(key)) {
      const bytes = src.download(e.tag, e.name);
      if (bytes.length !== e.bytes || sha256Hex(bytes) !== e.sha256) throw new Error(`${e.tag}/${e.name} is not the manifest the index names (sha256 ${e.sha256})`);
      held.set(key, [{ tag: e.tag, manifest: parseVersionsManifest(bytes.toString('utf8')) }]);
    }
    return held.get(key)!;
  };
}

const MANIFEST_RE = /^(versions|strays)-(\d{4}-\d{2}-\d{2})\.manifest(?:\.g(\d+))?\.json$/;

/** Every manifest of a Release, without an index: what a restore by hand goes by (each blob is checked against its
 *  address whatever the manifest says). The newest day first, of a day the latest build first. */
export function listedManifests(src: ArchiveSource, tag: string): { day: string; stray: boolean; name: string }[] {
  return (src.assets(tag) ?? [])
    .filter(completeAsset)
    .map((a) => ({ a, m: MANIFEST_RE.exec(a.name) }))
    .filter((x): x is { a: ReleaseAsset; m: RegExpExecArray } => x.m != null)
    .map(({ a, m }) => ({ day: m[2]!, stray: m[1] === 'strays', gen: m[3] ? Number(m[3]) : 1, name: a.name }))
    .sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : b.gen - a.gen))
    .map(({ day, stray, name }) => ({ day, stray, name }));
}

/** The blobs of `want` a manifest holds, each checked (blobOfMember), from its parts. */
export function blobsFromManifest(src: ArchiveSource, { tag, manifest }: FoundManifest, want: ReadonlySet<string>): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const rows = manifest.blobs.filter((r) => !r.missing && want.has(r.blob));
  for (const part of [...new Set(rows.map((r) => r.part!))].sort((a, b) => a - b)) {
    const p = manifest.parts[part - 1]!;
    const zst = src.download(tag, p.name);
    if (zst.length !== p.bytes || sha256Hex(zst) !== p.sha256) throw new Error(`${tag}/${p.name} is not the archive its manifest names (sha256 ${p.sha256})`);
    const members = readTar(decompressBackup(zst));
    for (const r of rows) {
      if (r.part !== part) continue;
      const m = members.get(r.member!);
      if (!m) throw new Error(`${tag}/${p.name} has no member ${r.member}`);
      out.set(r.blob, blobOfMember(r, m, manifest.built.node));
    }
  }
  return out;
}

/**
 * The blobs `want` of a state of UTC day `day`, from the Releases alone: first the day's own backup (state-D, the state
 * at its 00:00), then the versions, from the day after (a commit pushed late) back RESTORE_LOOKBACK_DAYS. A backup or a
 * day's versions that cannot be read are passed over. `missing` are those found only as gone from the store when their
 * day was copied; any other blob that is in none of them throws.
 */
export function restoreBlobs(src: ArchiveSource, want: ReadonlySet<string>, day: string, manifestsOf: ManifestsOf, log: (l: string) => void = () => {}): { blobs: Map<string, Buffer>; missing: string[] } {
  const blobs = new Map<string, Buffer>();
  const gone = new Set<string>();
  let failure: string | null = null;
  const left = (): Set<string> => new Set([...want].filter((b) => !blobs.has(b)));
  const daily = dayAssets(src.assets(releaseTag(day)) ?? [], day).complete;
  if (daily) {
    try {
      const members = readTar(decompressBackup(src.download(releaseTag(day), daily.name)));
      for (const b of want) {
        const m = members.get(casKey(b));
        if (m && sha256Hex(m) === b) blobs.set(b, m);
      }
      log(`${blobs.size} of ${want.size} blob(s) from ${releaseTag(day)}/${daily.name}`);
    } catch (e) {
      // The versions may hold all of them.
      failure = `${releaseTag(day)}/${daily.name} could not be read: ${logSafe(errMsg(e))}`;
      log(failure);
    }
  }
  for (let d = addDays(day, 1), n = 0; n <= RESTORE_LOOKBACK_DAYS + 1 && blobs.size < want.size; d = addDays(d, -1), n++) {
    for (const found of manifestsOf(d)) {
      const need = left();
      for (const r of found.manifest.blobs) if (r.missing && need.has(r.blob)) gone.add(r.blob);
      try {
        const got = blobsFromManifest(src, found, need);
        for (const [k, v] of got) blobs.set(k, v);
        if (got.size) log(`${got.size} blob(s) from the versions of ${d}`);
      } catch (e) {
        // Another build of the day, or another day, may hold them too.
        failure ??= errMsg(e);
        log(`the versions of ${d} could not be read: ${logSafe(errMsg(e))}`);
      }
    }
  }
  const absent = [...left()];
  const lost = absent.filter((b) => !gone.has(b));
  if (lost.length) throw new Error(`${lost.length} of ${want.size} blob(s) could not be read from any Release (a day's versions are copied once it is over): ${lost.slice(0, 5).join(', ')}${lost.length > 5 ? ', …' : ''}${failure ? `; ${failure}` : ''}`);
  return { blobs, missing: absent };
}

/** Put the state of a commit together from the Releases (restoreBlobs) and check every day of its generation. */
export function checkRestore(src: ArchiveSource, at: { day: string; commit: string; text: string }, manifestsOf: ManifestsOf, log?: (l: string) => void): RestoreCheck {
  const res: RestoreCheck = { day: at.day, commit: at.commit, ok: false, blobs: 0, missing: 0 };
  try {
    const entries = Object.entries(parseGeneration(at.text).days);
    const r = restoreBlobs(src, new Set(entries.map(([, e]) => e.blob)), at.day, manifestsOf, log);
    for (const [day, e] of entries) {
      const gz = r.blobs.get(e.blob);
      if (!gz) continue;
      if (gz.length !== e.blob_bytes || sha256Hex(gz) !== e.blob || sha256Hex(gunzipSync(gz)) !== e.sha256) throw new Error(`${day} does not match the generation of ${at.commit}`);
      res.blobs++;
    }
    res.missing = r.missing.length;
    res.ok = true;
  } catch (e) {
    res.error = logSafe(errMsg(e));
  }
  return res;
}

/** `--at`'s minute (or second) in UTC as an instant; throws on anything else. */
export function parseInstant(raw: string | null): string {
  const ms = raw != null && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?Z$/.test(raw) ? Date.parse(raw) : NaN;
  if (Number.isNaN(ms)) throw new Error(`not a UTC time like 2026-11-20T14:35Z: ${String(raw).slice(0, 40)}`);
  return new Date(ms).toISOString().replace('.000Z', 'Z');
}

/** `src` with each Release listed once. */
function listedOnce(src: ArchiveSource): ArchiveSource {
  const held = new Map<string, ReleaseAsset[] | null>();
  return {
    assets(tag) {
      if (!held.has(tag)) held.set(tag, src.assets(tag));
      return held.get(tag)!;
    },
    download: (tag, name) => src.download(tag, name),
  };
}

const readManifest = (src: ArchiveSource, tag: string, name: string): FoundManifest => ({ tag, manifest: parseVersionsManifest(src.download(tag, name).toString('utf8')) });

/**
 * The state at the last data commit at or before a time, or of a commit, as the members of a daily backup
 * (backupMembers, which verifyBackup checks): the generation and the cursors from git, the blobs from the Releases
 * (restoreBlobs). Throws when a blob cannot be had.
 */
export async function membersAt(
  io: Pick<VersionsIo, 'commitBefore' | 'commitTime' | 'fileAt' | 'assets' | 'download'>,
  which: { at: string } | { commit: string },
  log: (l: string) => void = () => {},
): Promise<Map<string, Buffer>> {
  const commit = 'commit' in which ? which.commit : await io.commitBefore(new Date(Date.parse(which.at) + 1000).toISOString());
  const text = commit ? await io.fileAt(commit, GENERATION_PATH) : null;
  if (!commit || !text) throw new Error(`no data commit with a ${GENERATION_PATH} ${'commit' in which ? which.commit : `at or before ${which.at}`}`);
  const time = await io.commitTime(commit);
  log(`data commit ${commit} of ${time}`);
  const companions = new Map<string, Buffer>();
  for (const p of BACKUP_COMPANIONS) {
    const b = await io.fileAt(commit, p);
    if (b) companions.set(p, b);
  }
  const src = listedOnce(io);
  const manifestsOf: ManifestsOf = (day) => listedManifests(src, versionsTag(day)).filter((x) => x.day === day && !x.stray).map((x) => readManifest(src, versionsTag(day), x.name));
  const generation = text.toString('utf8');
  const r = restoreBlobs(src, new Set(Object.values(parseGeneration(generation).days).map((e) => e.blob)), dayKey(Date.parse(time)), manifestsOf, log);
  if (r.missing.length) throw new Error(`${r.missing.length} blob(s) of ${commit} were gone from the store when their day was copied: ${r.missing.slice(0, 5).join(', ')}`);
  return new Map([...backupMembers(commit, generation, companions, r.blobs)].map(([k, v]) => [k, Buffer.from(v.buffer, v.byteOffset, v.byteLength)]));
}

/** One blob by its address, from the versions and the strays of every day, the newest first. */
export function restoreBlob(source: ArchiveSource, blob: string, nowMs: number, firstDay: string = VERSIONS_FIRST_DAY): { bytes: Buffer; where: string } {
  const src = listedOnce(source);
  const tags = new Set<string>();
  for (let day = dayKey(nowMs); day >= firstDay; day = addDays(day, -1)) tags.add(versionsTag(day));
  let gone: string | null = null;
  for (const tag of tags) {
    for (const { name } of listedManifests(src, tag)) {
      const found = readManifest(src, tag, name);
      const row = found.manifest.blobs.find((r) => r.blob === blob);
      if (!row) continue;
      if (row.missing) gone ??= found.manifest.day;
      else return { bytes: blobsFromManifest(src, found, new Set([blob])).get(blob)!, where: `${tag}/${found.manifest.parts[row.part! - 1]!.name}, member ${row.member}` };
    }
  }
  throw new Error(gone ? `blob ${blob} was gone from the store when ${gone} was copied` : `blob ${blob} is in no versions Release`);
}

// ---------------------------------------------------------------------------------------------------------------------
// The run

export interface VersionsIo extends BackupIo, ArchiveSource {
  history: HistoryReader;
  /** A commit's committer date; throws when there is no such commit. */
  commitTime(commit: string): Promise<string>;
}

const NOTES =
  'Every version of the earthquakes-feed state between the daily copies (state-YYYY-MM): versions-YYYY-MM-DD.p1.tar.zst holds the NDJSON of each event-map day a commit of that UTC day changed, versions-YYYY-MM-DD.manifest.json says which commit named which version. Format and restore: APIs.md, Repository size.';

/** Why no further day may be copied today, or null. The stored bytes are no daily ceiling and never refuse a read. */
export function budgetStop(b: StateBudget | null): string | null {
  if (!b) return null;
  for (const k of ['class_a', 'class_b', 'bytes_written'] as const) {
    const share = b.used[k] / b.ceilings[k];
    if (share >= VERSIONS_BUDGET_SHARE) return `the store is at ${Math.round(share * 100)} % of today's ${k} (this job stops at ${VERSIONS_BUDGET_SHARE * 100} %)`;
  }
  return b.used.requests >= VERSIONS_REQUESTS_STOP ? `the store served ${b.used.requests} requests today (this job stops at ${VERSIONS_REQUESTS_STOP})` : null;
}

/** Upload `bytes` as the next free `<base><ext>` of the Release, created as a draft when it does not exist, and check
 *  what GitHub holds. Returns the name. */
function uploadChecked(io: VersionsIo, workDir: string, tag: string, base: string, ext: string, bytes: Buffer): string {
  const assets = io.assets(tag);
  if (assets == null) io.createDraft(tag, NOTES);
  const name = nextAssetName(assets ?? [], base, ext);
  const file = join(workDir, name);
  writeFileSync(file, bytes);
  try {
    io.upload(tag, file);
  } finally {
    rmSync(file, { force: true });
  }
  const up = (io.assets(tag) ?? []).find((a) => a.name === name);
  const want = `sha256:${sha256Hex(bytes)}`;
  if (!up || !completeAsset(up) || up.digest !== want || up.size !== bytes.length) {
    throw new Error(`the uploaded ${name} reads back as ${up ? `${up.state}, ${up.size} bytes, ${up.digest}` : 'absent'}, expected ${bytes.length} bytes, ${want}`);
  }
  return name;
}

/** Read, pack, verify and upload `rows` as `<prefix>.p<N>.tar.zst`, then the manifest. With `skipEmpty`, nothing is
 *  uploaded when the store holds none of them. */
async function archive(
  io: VersionsIo,
  backend: StateBackend,
  a: { tag: string; prefix: string; rows: VersionRow[]; workDir: string; partMax?: number; manifest: (parts: VersionsPart[], rows: VersionRow[]) => VersionsManifest; skipEmpty?: boolean },
): Promise<{ entry: IndexEntry; manifest: VersionsManifest; missing: number } | { entry: null; missing: number }> {
  const { blobs, missing } = await readVersions(backend, new Map(a.rows.map((r) => [r.blob, r.blob_bytes])));
  for (const r of a.rows) if (missing.has(r.blob)) r.missing = true;
  const held = a.rows.filter((r) => !r.missing);
  if (!held.length && a.skipEmpty) return { entry: null, missing: missing.size };
  const order = new Map(a.rows.map((r, i) => [r, i]));
  // gzip's last four bytes are the decompressed size (only to plan the parts: every byte is checked after packing).
  const size = (r: VersionRow): number => r.bytes ?? Math.min(STRAY_MAX_BYTES, blobs.get(r.blob)!.length >= 4 ? blobs.get(r.blob)!.readUInt32LE(blobs.get(r.blob)!.length - 4) : 0);
  const parts: VersionsPart[] = [];
  for (const rows of planParts(held, size, a.partMax)) {
    const n = parts.length + 1;
    const zst = packPart(n, rows, (r) => order.get(r)!, blobs);
    for (const r of rows) blobs.delete(r.blob);
    verifyPart(zst, rows);
    parts.push({ name: uploadChecked(io, a.workDir, a.tag, `${a.prefix}.p${n}`, '.tar.zst', zst), bytes: zst.length, sha256: sha256Hex(zst), members: rows.length });
  }
  const manifest = a.manifest(parts, a.rows);
  const text = `${JSON.stringify(manifest)}\n`;
  parseVersionsManifest(text);
  const bytes = Buffer.from(text);
  const name = uploadChecked(io, a.workDir, a.tag, `${a.prefix}.manifest`, '.json', bytes);
  return { entry: { tag: a.tag, name, sha256: sha256Hex(bytes), bytes: bytes.length }, manifest, missing: missing.size };
}

export interface RunVersionsOptions {
  now: () => number;
  workDir: string;
  previous: MarkerRead<VersionsMarker>;
  /** The blobs the newest GC marker names as in no manifest. */
  strays?: () => Promise<MarkerRead<string[]>>;
  /** Called with the marker at the start, after every sealed day and at the end. */
  onMarker?: (m: VersionsMarker) => void;
  runId?: string | null;
  repo?: string;
  firstDay?: string;
  partMax?: number;
  log?: (l: string) => void;
}

/** Copy every day that is over and not in the previous marker's index, oldest first (module comment). Throws without a
 *  marker only when the previous one could not be read. */
export async function runVersions(io: VersionsIo, backend: StateBackend, opts: RunVersionsOptions): Promise<VersionsMarker> {
  const log = opts.log ?? (() => {});
  const { previous } = opts;
  if (previous.status === 'unreadable') throw new Error(`the previous state-versions marker could not be read (${previous.message}): nothing is copied, what is sealed is not known`);
  const startMs = opts.now();
  const today = dayKey(startMs);
  const yesterday = addDays(today, -1);
  const prior = previous.status === 'found' ? previous.marker : null;
  const firstDay = prior?.first_day ?? opts.firstDay ?? VERSIONS_FIRST_DAY;
  const repo = opts.repo ?? REPO;
  const built = (): VersionsManifest['built'] => ({ run_id: opts.runId ?? null, at: new Date(opts.now()).toISOString(), node: process.version, zlib: process.versions.zlib, zstd_level: VERSIONS_ZSTD_LEVEL, window_log: VERSIONS_WINDOW_LOG });
  const m: VersionsMarker = {
    ok: false,
    at: '',
    run_id: opts.runId ?? null,
    first_day: firstDay,
    through: prior?.through ?? null,
    pending_days: 0,
    sealed: [],
    missing_blobs: 0,
    missing: { ...prior?.missing },
    strays: null,
    restore_check: prior?.restore_check ?? null,
    restore_failed: [...(prior?.restore_failed ?? [])],
    published: [...(prior?.published ?? [])],
    publish_failed: [],
    failed: null,
    index: { ...prior?.index },
  };
  const nextDay = (): string => (m.through ? addDays(m.through, 1) : firstDay);
  const write = (ok: boolean): void => {
    m.ok = ok;
    m.at = new Date(opts.now()).toISOString();
    m.pending_days = Math.max(0, Math.round((Date.parse(yesterday) - Date.parse(nextDay())) / DAY_MS) + 1);
    const from = addDays(m.through ?? firstDay, -MISSING_REPORT_DAYS);
    m.missing_blobs = Object.entries(m.missing).reduce((n, [d, k]) => n + (d > from ? k : 0), 0);
    opts.onMarker?.(structuredClone(m));
  };
  const fail = (what: string, e: unknown): void => {
    m.failed = logSafe(`${what}: ${errMsg(e)}`);
    log(annotate('error', m.failed, 'State versions'));
  };
  const stop = async (): Promise<string | null> => {
    if (opts.now() - startMs >= VERSIONS_RUN_BUDGET_MS) return `${VERSIONS_RUN_BUDGET_MS / 60_000} minutes are over`;
    return budgetStop(await backend.budget());
  };
  // A run without a new day still writes the marker: its artifact is kept 90 days, and the index lives there only.
  write(false);

  const manifestOf = indexedManifests(io, m.index);
  /** Where the previous sealed day ended. */
  let prev: { day: string; sha256: string; manifest: VersionsManifest } | null = null;
  let middle: { day: string; commit: string; text: string } | null = null;
  while (nextDay() <= yesterday && m.sealed.length < VERSIONS_MAX_DAYS_PER_RUN) {
    const day = nextDay();
    try {
      const why = await stop();
      if (why) {
        log(`state versions: no further day this run: ${why}`);
        break;
      }
      const t0 = opts.now();
      if (!prev && m.through) prev = { day: m.through, sha256: m.index[m.through]!.sha256, manifest: manifestOf(m.through)[0]!.manifest };
      const to = await io.commitBefore(`${addDays(day, 1)}T00:00:00Z`);
      if (!to) throw new Error('the data branch has no commit before the end of the day');
      const baseline = prev?.manifest.to_generation ?? null;
      const { commits, baselineText } = await generationsOf(io.history, to, baseline);
      const last = commits.at(-1);
      const toGeneration = last ? { commit: last.oid, sha256: sha256Hex(last.text) } : baseline;
      if (!toGeneration) throw new Error(`the data branch has no ${GENERATION_PATH} by the end of the day`);
      const { rows, chainBreaks } = versionsOf(commits, baselineText);
      const sealed = await archive(io, backend, {
        tag: versionsTag(day),
        prefix: `versions-${day}`,
        rows,
        workDir: opts.workDir,
        partMax: opts.partMax,
        manifest: (parts, blobs) => ({
          format: 1,
          kind: 'state-versions',
          day,
          repo,
          prev: prev ? { day: prev.day, manifest_sha256: prev.sha256 } : null,
          from_commit: prev?.manifest.to_commit ?? null,
          to_commit: to,
          to_generation: toGeneration,
          commits: commits.length,
          chain_breaks: chainBreaks,
          built: built(),
          parts,
          blobs,
        }),
      });
      if (!sealed.entry) throw new Error('no manifest was written');
      m.index[day] = sealed.entry;
      m.through = day;
      m.sealed.push(day);
      if (sealed.missing) m.missing[day] = sealed.missing;
      prev = { day, sha256: sealed.entry.sha256, manifest: sealed.manifest };
      const mid = commits[Math.floor(commits.length / 2)];
      if (mid) middle = { day, commit: mid.oid, text: mid.text };
      write(false);
      const bytes = sealed.manifest.parts.reduce((n, p) => n + p.bytes, 0);
      log(
        `state versions ${day}: ${commits.length} generation(s), ${rows.length} version(s), ${(rows.reduce((n, r) => n + (r.blob_bytes ?? 0), 0) / 1e6).toFixed(1)} MB in the store, ` +
          `${(bytes / 1e6).toFixed(2)} MB in ${sealed.manifest.parts.length} part(s)${sealed.missing ? `, ${sealed.missing} MISSING from the store` : ''}${chainBreaks.length ? `, ${chainBreaks.length} break(s) in the parent chain` : ''}, ${((opts.now() - t0) / 1000).toFixed(0)} s`,
      );
      if (sealed.missing) log(annotate('warning', `${day}: ${sealed.missing} version(s) were no longer in the store and are recorded as missing`, 'State versions'));
    } catch (e) {
      // The days after it start where it ends, so none is tried; the next run begins with it again.
      fail(day, e);
      break;
    }
  }

  const caughtUp = nextDay() > yesterday;
  if (!m.failed && caughtUp && opts.strays) {
    try {
      await archiveStrays(opts.strays);
    } catch (e) {
      fail('strays', e);
    }
  }

  // The restore check: the newest day this run sealed, and one of the days whose check has not passed (restore_failed).
  const checked = (at: { day: string; commit: string; text: string }): RestoreCheck => {
    const r = checkRestore(io, at, indexedManifests(io, m.index), log);
    log(r.ok ? `state versions: the state of ${r.commit.slice(0, 12)} (${r.day}) restored from the Releases, ${r.blobs} blob(s)${r.missing ? `, ${r.missing} recorded as missing` : ''}` : annotate('error', `the state of ${r.commit} (${r.day}) could not be restored from the Releases: ${r.error}`, 'State versions'));
    return r;
  };
  let newest: RestoreCheck | null = null;
  try {
    if (middle) newest = checked(middle);
  } catch (e) {
    fail('restore check', e);
  }
  const due = m.restore_failed[0];
  let again: RestoreCheck | null = null;
  try {
    const text = due ? await io.fileAt(due.commit, GENERATION_PATH) : null;
    if (due && text) again = checked({ day: due.day, commit: due.commit, text: text.toString('utf8') });
  } catch (e) {
    fail('restore check', e);
  }
  // A day that has not passed goes to the back, so the next run checks another first.
  if (due) m.restore_failed = [...m.restore_failed.slice(1), ...(again?.ok ? [] : [again ?? due])];
  if (newest && !newest.ok) m.restore_failed.push(newest);
  const open = m.restore_failed[0];
  m.restore_check = open ?? newest ?? again ?? m.restore_check;
  if (open) m.failed ??= logSafe(`restore check of ${open.day}: ${open.error}`);

  // Publish each period that is over and sealed to its end (best effort; the next run tries again).
  for (const tag of [...new Set(Object.values(m.index).map((e) => e.tag))].sort()) {
    if (m.published.includes(tag) || !m.through || periodEnd(tag) > m.through) continue;
    try {
      const draft = io.isDraft(tag);
      if (draft === true) {
        io.publish(tag);
        log(`state versions: ${tag} is complete and published`);
      }
      if (draft !== null) m.published.push(tag);
    } catch (e) {
      const error = logSafe(errMsg(e), 300);
      m.publish_failed.push({ tag, error });
      log(annotate('warning', `${tag} could not be published (it stays a draft; the next run tries again): ${error}`, 'State versions'));
    }
  }
  write(m.failed == null);
  return m;

  /** Archive the blobs GC names that no manifest of the last VERSIONS_LOOKBACK_DAYS holds (at most one archive a date). */
  async function archiveStrays(read: () => Promise<MarkerRead<string[]>>): Promise<void> {
    const gc = await read();
    if (gc.status === 'unreadable') {
      log(annotate('warning', `the newest GC marker could not be read, so its strays wait for the next run: ${gc.message}`, 'State versions'));
      return;
    }
    const key = `strays-${today}`;
    if (gc.status === 'none' || !gc.marker.length || m.index[key]) return;
    const left = new Set(gc.marker);
    for (const k of recentKeys(m.index, today)) {
      if (!left.size) break;
      for (const r of manifestOf(k)[0]!.manifest.blobs) if (!r.missing) left.delete(r.blob);
    }
    if (!left.size) return;
    const why = await stop();
    if (why) {
      log(`state versions: ${left.size} stray(s) wait for the next run: ${why}`);
      return;
    }
    const take = [...left].sort().slice(0, STRAYS_MAX_PER_RUN);
    const r = await archive(io, backend, {
      tag: versionsTag(today),
      prefix: key,
      rows: take.map((blob) => ({ blob, blob_bytes: null, sha256: null, bytes: null, nodes: null, event_day: null, commit: null, at: null, head_seq: null, source: { gc_run: gc.runId } })),
      workDir: opts.workDir,
      partMax: opts.partMax,
      skipEmpty: true,
      manifest: (parts, blobs) => ({ format: 1, kind: 'state-versions-strays', day: today, repo, built: built(), parts, blobs }),
    });
    if (r.entry) m.index[key] = r.entry;
    m.strays = { gc_run: gc.runId, named: gc.marker.length, archived: take.length - r.missing, missing: r.missing, left: left.size - take.length };
    write(false);
    log(`state versions: ${m.strays.archived} stray(s) of GC run ${gc.runId} archived as ${key}${r.missing ? `, ${r.missing} no longer in the store` : ''}${m.strays.left ? `, ${m.strays.left} left for the next run` : ''}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// GitHub and the command line

type FetchImpl = typeof globalThis.fetch;

/** VersionsIo over GitHub: githubBackupIo, the generation history through GraphQL, and asset downloads (gh, which finds
 *  a draft's assets for a token that may write). */
export function githubVersionsIo(token: string, repo: string = REPO, fetchImpl: FetchImpl = globalThis.fetch): VersionsIo {
  const [owner, name] = repo.split('/');
  return {
    ...githubBackupIo(token, repo),
    async history(to, after, first) {
      const res = await fetchImpl('https://api.github.com/graphql', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'user-agent': 'earthquakes-feed-state-versions' },
        body: JSON.stringify({ query: HISTORY_QUERY, variables: { owner, name, to, after, first } }),
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) throw new Error(`GraphQL: HTTP ${res.status}`);
      return parseHistoryPage(await res.json());
    },
    async commitTime(commit) {
      const c = (await ghApiJson(`/repos/${repo}/commits/${commit}`)) as { commit?: { committer?: { date?: unknown } } };
      if (typeof c.commit?.committer?.date !== 'string') throw new Error(`commit ${commit} has no date`);
      return c.commit.committer.date;
    },
    download(tag, asset) {
      const dir = mkdtempSync(join(tmpdir(), 'state-versions-asset-'));
      try {
        const file = join(dir, 'asset');
        // gh does not write over a file: what a failed attempt left is removed before the next one.
        ghRetry(['release', 'download', tag, '-R', repo, '-p', asset, '-O', file], 5, () => rmSync(file, { force: true }));
        return readFileSync(file);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

/** The marker file, written under a temporary name and renamed over the one before: a run cut short in the middle of a
 *  write leaves the last whole marker for the upload. */
export function writeVersionsMarker(dir: string, marker: VersionsMarker): void {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, VERSIONS_MARKER.file);
  writeFileSync(`${file}.tmp`, `${JSON.stringify(marker, null, 1)}\n`);
  renameSync(`${file}.tmp`, file);
}

/** A run's summary as the log's line and as the job summary's markdown, what failed as one bounded line in each. */
export function versionsSummary(m: VersionsMarker, peakGb: number): { line: string; markdown: string } {
  const text = (failed: string): string =>
    `sealed ${m.sealed.length} day(s)${m.sealed.length ? ` (${m.sealed[0]} … ${m.sealed.at(-1)})` : ''}; through ${m.through ?? 'none'}, ${m.pending_days} day(s) pending` +
    `${m.missing_blobs ? `; ${m.missing_blobs} version(s) MISSING from the store` : ''}${failed ? `; FAILED ${failed}` : ''}; peak memory ${peakGb.toFixed(1)} GB`;
  return {
    line: logSafe(`state versions: ${text(m.failed ? logSafe(m.failed) : '')}`, LOG_LINE_CHARS),
    markdown: `### State versions\n\n${text(m.failed ? markdownText(logSafe(m.failed)) : '')}\n`,
  };
}

/** The `unverified_shas` of a GC marker (absent: none). */
export function straysOfGcMarker(m: object): string[] {
  const v = (m as { unverified_shas?: unknown }).unverified_shas;
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every(isSha256Hex)) throw new Error('its unverified_shas is not a list of sha256');
  return [...new Set(v)];
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const backend = backendFromEnv(env);
  if (!backend) {
    // No marker: one without the index would hide the newest that has it.
    console.log('state versions: the state store is off (FEED_STATE_BACKEND off): nothing copied');
    return 0;
  }
  const token = env.GH_TOKEN;
  if (!token) {
    console.error(annotate('error', 'state versions: GH_TOKEN must be set'));
    return 3;
  }
  const workDir = mkdtempSync(join(tmpdir(), 'state-versions-'));
  try {
    const out = env.STATE_VERSIONS_MARKER_DIR;
    const m = await runVersions(githubVersionsIo(token), backend, {
      now: Date.now,
      workDir,
      previous: await readMarkerWithGh(VERSIONS_MARKER, parseVersionsMarker),
      strays: () => readMarkerWithGh(GC_MARKER, straysOfGcMarker),
      runId: env.GITHUB_RUN_ID ?? null,
      log: (l) => console.log(l),
      onMarker: (marker) => {
        if (out) writeVersionsMarker(out, marker);
      },
    });
    const summary = versionsSummary(m, process.resourceUsage().maxRSS / 1e6);
    console.log(summary.line);
    if (env.GITHUB_STEP_SUMMARY) writeFileSync(env.GITHUB_STEP_SUMMARY, summary.markdown, { flag: 'a' });
    return m.failed ? 1 : 0;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      console.error(annotate('error', `state versions: ${errMsg(e)}`));
      process.exitCode = 1;
    },
  );
}
