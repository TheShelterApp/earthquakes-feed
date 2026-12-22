// Types for scripts/lib/trusted-runs.mjs (dependency-free JavaScript, so the health workflow runs it without `npm ci`).

/** schedule and workflow_dispatch: the events only this repository itself can start. */
export const TRUSTED_EVENTS: readonly string[];
export const PER_PAGE: number;
export const MAX_LISTING_PAGES: number;
export const MAX_RUNS: number;

/** An artifact of a trusted run. */
export interface TrustedArtifact {
  id: number;
  createdAtMs: number;
  runId: number;
}

/** What a search came to: a failed read, a search its bounds cut short, or a settled answer (found, or verified empty). */
export type TrustedArtifacts =
  | { ok: false; complete: false; artifacts: []; message: string }
  | { ok: true; complete: false; artifacts: TrustedArtifact[]; message: string }
  | { ok: true; complete: true; artifacts: TrustedArtifact[] };

/** GitHub's parsed JSON for an API path (`/repos/…`); throws when it cannot be read. */
export type GitHubGet = (path: string) => Promise<unknown>;

/** Whether a run belongs to this repository (not a fork's head) and was started by a schedule or a dispatch. */
export function ownRepoRun(run: unknown): boolean;
/** Whether a run is one of `workflows` on this repository's main, started by a schedule or a dispatch. */
export function trustedRun(run: unknown, workflows: readonly string[]): boolean;
/** Whether an artifact's listing entry names a run on this repository's main (no run information: false). */
export function trustedArtifact(artifact: unknown): boolean;
/** The newest `n` (default 1) artifacts named `name` of trusted runs of `workflows`; `sinceMs` bounds the search by runs,
 *  which `listingOnly` leaves out. */
export function findTrustedArtifacts(opts: {
  get: GitHubGet;
  repo: string;
  name: string;
  workflows: readonly string[];
  n?: number;
  sinceMs?: number;
  maxRuns?: number;
  listingOnly?: boolean;
}): Promise<TrustedArtifacts>;
