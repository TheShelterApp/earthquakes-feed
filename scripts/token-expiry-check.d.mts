// Types for scripts/token-expiry-check.mjs (dependency-free JavaScript, so aggregate.yml runs it without `npm ci`).

/** Whether a time is in one of the day's four check windows. */
export function dueNow(nowMs: number): boolean;
export function parseArgs(argv: string[]): { markerPath: string };
export function main(opts?: {
  argv?: string[];
  env?: Record<string, string | undefined>;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  writeFile?: (path: string, data: string) => void;
}): Promise<number>;
