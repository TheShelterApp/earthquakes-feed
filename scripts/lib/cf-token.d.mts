// Types for scripts/lib/cf-token.mjs (dependency-free JavaScript, so the workflows run it without `npm ci`).

import type { Finding } from './findings.mjs';

export type TokenId = 'api' | 'analytics';
/** What Cloudflare said of a token: its status and the whole days it has left (null: no expiry set). */
export interface TokenState {
  status: string;
  daysLeft: number | null;
}
export type Verified = ({ ok: true } & TokenState) | { ok: false; message: string };

export interface VerifyOptions {
  token: string;
  /** The account of an account-owned token; blank: only the user endpoint is asked. */
  accountId?: string;
  nowMs: number;
  /** scripts/alerts-watchdog.mjs fetchJson. */
  fetchJson: (url: string, opts?: Record<string, any>) => Promise<any>;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
}

export const CF_API: string;
export const TOKENS: Readonly<Record<TokenId, Readonly<{ secret: string; use: string }>>>;
export const MARKER_SCHEMA: 'cf-token-expiry/1';
export const MARKER_NAME: string;
export function tokenKey(id: TokenId): string;
export function verifyToken(opts: VerifyOptions): Promise<Verified>;
export function judgeToken(id: TokenId, state: TokenState): Finding | null;
export function readMarker(json: unknown): TokenState | null;
export function describeToken(state: TokenState): string;
export function checkToken(id: TokenId, opts: VerifyOptions): Promise<{ findings: Finding[]; unjudged: string[]; notes: string[]; summary: string }>;
