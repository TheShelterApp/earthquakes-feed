// Types for scripts/moderation-alarm.mjs (dependency-free JavaScript run by moderation-alarm.yml). Only the tests import it.
export const FLAG_URL: string;
export const USER_AGENT: string;
export const ATTEMPTS: number;
export const RETRY_DELAYS_MS: ReadonlyArray<number>;
export const TIMEOUT_MS: number;
export const MAX_BODY_CHARS: number;
export const FAILURES: Readonly<Record<'notConfigured' | 'tokenMalformed' | 'unauthorized' | 'forbidden' | 'notFound' | 'unavailable' | 'network' | 'timeout' | 'unreadable', string>>;

export type Answer = { status: number; body?: string } | { error: 'network' | 'timeout' };
export function classify(answer: unknown): { verdict: 'ok' | 'waiting' } | { failure: string; transient: boolean };
export function check(opts: {
  fetchImpl: (url: string, init: any) => Promise<{ status: number; text(): Promise<string> }>;
  token: string;
  sleep?: (ms: number) => Promise<void>;
}): Promise<{ verdict?: 'ok' | 'waiting'; failure?: string; transient?: boolean; attempts: number }>;
export function parseArgs(argv: string[]): { file: string | null };
export function main(opts?: {
  argv?: string[];
  env?: Record<string, string | undefined>;
  fetchImpl?: (url: string, init: any) => Promise<{ status: number; text(): Promise<string> }>;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  summaryPath?: string;
}): Promise<number>;
