import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findTrustedArtifacts } from '../scripts/lib/trusted-runs.mjs';
import { REPO } from './config.js';
import { ghApiJson, ghRetryNet } from './gh.js';

/**
 * What the state store's daily jobs (src/state-gc.ts, src/state-backup.ts, src/state-versions.ts) read from GitHub: the
 * generations on the data branch, and the markers the jobs leave for each other as workflow artifacts.
 */

export const GENERATION_PATH = 'knowledge/index/generation.json';
/** A backup stalled further back than this stops deletion (and the GitHub reads it would take) until it catches up. */
export const GC_MAX_WINDOW_DAYS = 120;

const DAY_MS = 86_400_000;

/** state-backup.yml's marker as GC reads it. */
export interface BackupMarker {
  /** The newest day whose state (the generation at its 00:00 UTC) is in a Release, or null. */
  newest: string | null;
  /** The oldest day of the backup's window whose state is not in a Release yet, or null when none is missing. */
  first_missing: string | null;
}

/** What a look for that marker came to: found; settled that there is none; or not known (a failed read, or a search cut
 *  short by its bounds). `unreadable` is never taken for `none`, nor for a marker without a missing day. */
export type BackupMarkerRead = { status: 'found'; marker: BackupMarker } | { status: 'none' } | { status: 'unreadable'; message: string };

export interface GcSources {
  /** The last `data` commit before `iso` (exclusive), or null when there is none. */
  commitBefore(iso: string): Promise<string | null>;
  /** generation.json at a ref, or null when the ref has none. */
  generationAt(ref: string): Promise<string | null>;
  /** state-backup's newest marker. */
  backupMarker(): Promise<BackupMarkerRead>;
}

export type FetchImpl = typeof globalThis.fetch;

/** GET from GitHub's API with GH_TOKEN (3 attempts on 5xx, 429 and network errors); null on a 404. */
export async function ghGet(path: string, token: string, accept: string, fetchImpl: FetchImpl): Promise<Response | null> {
  let last = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) await new Promise((r) => setTimeout(r, attempt * 2_000));
    try {
      const res = await fetchImpl(`https://api.github.com${path}`, {
        headers: { authorization: `Bearer ${token}`, accept, 'x-github-api-version': '2022-11-28', 'user-agent': 'earthquakes-feed-state-gc' },
        signal: AbortSignal.timeout(30_000),
      });
      if (res.status === 404) return null;
      if (res.ok) return res;
      last = `HTTP ${res.status}`;
      if (res.status < 500 && res.status !== 429) break;
    } catch (e) {
      last = (e as Error).message;
    }
  }
  throw new Error(`GitHub ${path}: ${last}`);
}

/** state-backup.yml: the artifact its marker is, and the days GitHub keeps it. */
export const BACKUP_MARKER_ARTIFACT = 'state-backup';
export const BACKUP_MARKER_RETENTION_DAYS = 90;

/** A marker a workflow leaves for later runs: its artifact, the JSON file in it, who may have written it. */
export interface MarkerSpec {
  artifact: string;
  file: string;
  /** Only an artifact of a scheduled or dispatched run of these workflow files on main counts. */
  workflows: readonly string[];
  /** The days GitHub keeps the artifact: how far back the search looks. */
  retentionDays: number;
}

export interface MarkerGh {
  /** GitHub's parsed JSON for an API path; throws when it cannot be read. */
  json(path: string): Promise<unknown>;
  /** The marker file of the run's artifact. */
  download(runId: number): string;
}

const ghMarker = (repo: string, spec: MarkerSpec): MarkerGh => ({
  json: ghApiJson,
  download: (runId) => {
    const dir = mkdtempSync(join(tmpdir(), `${spec.artifact}-marker-`));
    try {
      ghRetryNet(['run', 'download', String(runId), '-R', repo, '-n', spec.artifact, '-D', dir]);
      return readFileSync(join(dir, spec.file), 'utf8');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
});

/** What a look for a marker came to (as BackupMarkerRead), with the run that wrote it. */
export type MarkerRead<T> = { status: 'found'; marker: T; runId: number } | { status: 'none' } | { status: 'unreadable'; message: string };

/** The newest marker of a trusted run (scripts/lib/trusted-runs.mjs), as `parse` reads it (it throws on a document that
 *  is none). Never throws: whatever stops the read, a search its bounds cut short included, is `unreadable`, and `none`
 *  is only a search that settled it. */
export async function readMarkerWithGh<T>(spec: MarkerSpec, parse: (m: object) => T, repo: string = REPO, io: MarkerGh = ghMarker(repo, spec), nowMs: number = Date.now()): Promise<MarkerRead<T>> {
  const search = await findTrustedArtifacts({
    get: (path) => io.json(path),
    repo,
    name: spec.artifact,
    workflows: spec.workflows,
    sinceMs: nowMs - spec.retentionDays * DAY_MS,
  });
  const [newest] = search.artifacts;
  if (!newest) return search.complete ? { status: 'none' } : { status: 'unreadable', message: search.message };
  try {
    const m = JSON.parse(io.download(newest.runId)) as unknown;
    if (typeof m !== 'object' || m === null || Array.isArray(m)) throw new Error('it is not a JSON object');
    return { status: 'found', marker: parse(m), runId: newest.runId };
  } catch (e) {
    return { status: 'unreadable', message: `the marker of run ${newest.runId}: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}` };
  }
}

/** A day of the marker, or null where it names none. A value that is no day makes the marker unreadable. */
function markerDay(marker: object, key: keyof BackupMarker): string | null {
  const v = (marker as Partial<Record<keyof BackupMarker, unknown>>)[key] ?? null;
  if (v !== null && (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v)))) throw new Error(`its ${key} is not a day`);
  return v;
}

const BACKUP_MARKER: MarkerSpec = { artifact: BACKUP_MARKER_ARTIFACT, file: 'state-backup.json', workflows: ['state-backup.yml'], retentionDays: BACKUP_MARKER_RETENTION_DAYS };

/** The newest state-backup marker (readMarkerWithGh). */
export async function readBackupMarkerWithGh(repo: string = REPO, io: MarkerGh = ghMarker(repo, BACKUP_MARKER), nowMs: number = Date.now()): Promise<BackupMarkerRead> {
  const read = await readMarkerWithGh(BACKUP_MARKER, (m) => ({ newest: markerDay(m, 'newest'), first_missing: markerDay(m, 'first_missing') }), repo, io, nowMs);
  return read.status === 'found' ? { status: 'found', marker: read.marker } : read;
}

export function githubSources(token: string, repo: string = REPO, fetchImpl: FetchImpl = globalThis.fetch): GcSources {
  return {
    async commitBefore(iso) {
      const until = new Date(Date.parse(iso) - 1000).toISOString().replace(/\.000Z$/, 'Z');
      const res = await ghGet(`/repos/${repo}/commits?sha=data&until=${encodeURIComponent(until)}&per_page=1`, token, 'application/vnd.github+json', fetchImpl);
      const list = res ? ((await res.json()) as { sha?: string }[]) : [];
      return list[0]?.sha ?? null;
    },
    async generationAt(ref) {
      const res = await ghGet(`/repos/${repo}/contents/${GENERATION_PATH}?ref=${encodeURIComponent(ref)}`, token, 'application/vnd.github.raw+json', fetchImpl);
      return res ? await res.text() : null;
    },
    async backupMarker() {
      return readBackupMarkerWithGh(repo);
    },
  };
}
