import { appendFileSync, readFileSync } from 'node:fs';
import { annotate, errorLine, logSafe } from './actions-log.js';
import { STATE_WRITE_BURST_BYTES, STATE_WRITE_DAY_BYTES, dataPaths } from './config.js';
import { backendFromEnv, type StateBudget } from './state-store.js';

/**
 * The state store's write pace (config STATE_WRITE_DAY_BYTES). persist uploads a whole event-map day for every day a run
 * changed, so one limit on the bytes written in a day, over the whole store, covers every path that can change one.
 * The store's own ledger counts them (GET /v1/budget), the uploads of failed runs included.
 *
 * aggregate.yml's first hydrate (`event-map-store.ts hydrate --pace`) compares the ledger with the line. At or above it
 * the step writes `hold=true` to GITHUB_OUTPUT, and the Aggregate step (env FEED_STATE_HOLD) returns before it loads or
 * fetches anything: persist finds every day as the generation has it, the commit step has nothing to commit, and derive
 * publishes the data as it stands. A dispatched run with a `recover` input is not held. Nothing is stored: the next run
 * compares again. What the check found goes into the hydrate step's marker (`pace`), from which health sees a feed that
 * waits.
 *
 * Fail open: without the counters (no budget, a failed read, an answer the client does not take) no run waits, and
 * neither does one whose UTC day is not the ledger's (around 00:00 the count is another day's); the Worker's ceilings
 * stay the hard stop.
 */

const DAY_MS = 86_400_000;

export interface Pace {
  hold: boolean;
  /** Bytes written to the store today, or null when the answer holds no count. */
  written: number | null;
  /** The bytes at which a run starting at this instant waits. */
  line: number;
  /** The ledger's day, when it is not the runner's: its count is then not compared. */
  otherDay?: string;
}

/** The hydrate marker's `pace`: whether the run waits, and for a wait the count, the line and the start of the last run
 *  that ingested, when status.json names it. */
export interface PaceRecord {
  hold: boolean;
  written?: number;
  line?: number;
  since?: string;
}

export function paceOf(budget: StateBudget | null | undefined, nowMs: number): Pace {
  const share = (nowMs % DAY_MS) / DAY_MS;
  const line = Math.floor(STATE_WRITE_BURST_BYTES + (STATE_WRITE_DAY_BYTES - STATE_WRITE_BURST_BYTES) * share);
  const written: unknown = budget?.used?.bytes_written;
  if (typeof written !== 'number' || !Number.isFinite(written)) return { hold: false, written: null, line };
  if (budget!.day !== new Date(nowMs).toISOString().slice(0, 10)) return { hold: false, written: null, line, otherDay: logSafe(budget!.day, 20) };
  return { hold: written >= line, written, line };
}

/** The budget read's bounds, inside the hydrate step's 3 minutes: 2 attempts of at most 10 s, 20 s in all, the OIDC
 *  token request included. */
const READ_POLICY = { attempts: 2, timeoutMs: 10_000, retryBudgetMs: 5_000 } as const;
const READ_DEADLINE_MS = 20_000;
const TITLE = 'State write pace';

const mb = (n: number): string => `${(n / 1e6).toFixed(1)} MB`;

/** status.json's `generated`, which a waiting run leaves: the ingest time of the last run that wrote it. */
function lastIngest(root: string): string | undefined {
  try {
    const { generated } = JSON.parse(readFileSync(dataPaths(root).status, 'utf8')) as { generated?: unknown };
    return typeof generated === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(generated) ? generated : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The pace check of one run on the data checkout `root`: reads the ledger once, and on hold writes `hold=true` to
 * GITHUB_OUTPUT with a warning. Returns the words for the step's summary and the marker's record. Never throws.
 */
export async function checkPace(root: string, env: NodeJS.ProcessEnv = process.env, log: (line: string) => void = console.log): Promise<{ words: string; pace: PaceRecord }> {
  const goes = (words: string): { words: string; pace: PaceRecord } => ({ words, pace: { hold: false } });
  const skipped = (why: string): { words: string; pace: PaceRecord } => {
    log(annotate('notice', `not applied, the run goes on: ${why}`, TITLE));
    return goes(`write pace not applied (${why})`);
  };
  try {
    const backend = backendFromEnv(env, { policy: { ...READ_POLICY, deadlineMs: Date.now() + READ_DEADLINE_MS } });
    const budget = backend ? await backend.budget() : null;
    const pace = paceOf(budget, Date.now());
    if (pace.otherDay != null) return skipped(`the store counts ${pace.otherDay}, not the runner's UTC day`);
    if (pace.written == null) return skipped('the store reports no counters');
    const words = `written today ${mb(pace.written)}, line ${mb(pace.line)}`;
    if (!pace.hold) return goes(words);
    // The Aggregate step does not hold a dispatched recovery, so this run ingests.
    if (env.FEED_RECOVER?.trim()) return goes(`${words}: a dispatched recovery is not held`);
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, 'hold=true\n');
    log(annotate('warning', `${words}: this run ingests nothing, unless it was dispatched to recover (state/README.md, Write pace)`, TITLE));
    const since = lastIngest(root);
    return { words: `${words}: the run waits`, pace: { hold: true, written: pace.written, line: pace.line, ...(since ? { since } : {}) } };
  } catch (e) {
    return skipped(errorLine(e, 200));
  }
}
