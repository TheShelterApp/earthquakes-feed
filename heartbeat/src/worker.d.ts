// Types for heartbeat/src/worker.js (plain JavaScript, deployed as it is by wrangler). Only the tests import it from
// TypeScript.

/** The dispatch ledger's RPC surface (the DispatchLedger Durable Object in index.js, ledger.js). */
export interface LedgerStub {
  claim(workflow: string, minute: number): Promise<'claimed' | 'duplicate' | 'stale'>;
  release(workflow: string, minute: number): Promise<void>;
}
export interface LedgerNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): LedgerStub;
}
export interface Env {
  GH_PAT: string;
  DISPATCH_LEDGER: LedgerNamespace;
}

/** The daily dispatches: [UTC hour, minute, workflow]. */
export const DAILY: readonly (readonly [number, number, string])[];
/** The workflow file to dispatch at a UTC minute (0-59) of a UTC hour (0-23), or null. */
export function workflowFor(minute: number, hour: number): string | null;
/** The `inputs` of that workflow's dispatch, or null for none. */
export function inputsFor(workflow: string): Record<string, string> | null;
/** The intended UTC minute of an activation, in epoch minutes. */
export function minuteOf(scheduledTime: number): number;
/** The name of the one ledger object. */
export const LEDGER_NAME: string;
/** Minutes without a finished run after which a workflow's runs count as held. */
export const HELD_AFTER_MINUTES: Readonly<Record<'aggregate.yml' | 'health.yml', number>>;
/** The states GitHub lists unfinished runs under, in the order they are read. */
export const UNFINISHED_STATUSES: readonly string[];
/** The events that start a pull request's own copy of the workflows. */
export const PULL_REQUEST_EVENTS: readonly string[];
/** Runs cancelled per tick at most. */
export const MAX_CANCELS: number;
/** While the feed's own runs are held, cancel unfinished pull request runs of other repositories. Never throws. */
export function releaseHeldGroups(env: Pick<Env, 'GH_PAT'>, nowMs: number): Promise<void>;
/** One cron activation: claim, dispatch, release on failure; an aggregate one then runs releaseHeldGroups. */
export function tick(scheduledTime: number, env: Env): Promise<void>;

declare const worker: {
  scheduled(event: { scheduledTime: number }, env: Env, ctx?: { waitUntil(p: Promise<unknown>): void }): Promise<void>;
  fetch(): Promise<Response>;
};
export default worker;
