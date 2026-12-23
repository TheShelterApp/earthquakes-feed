// The expiry of the feed's own Cloudflare API tokens (the repository secrets CF_API_TOKEN and CF_ANALYTICS_TOKEN):
// asking Cloudflare about a token with that token, and judging the answer as the health finding
// platform:cf-token-expiry:<id> (the lines are in RULES). Cloudflare gives a token's date only to someone who holds it,
// so the feed checks its own.
//
// Used by scripts/token-expiry-check.mjs (aggregate.yml: CF_API_TOKEN, into a marker), scripts/feed-health.mjs (judges
// that marker) and scripts/alerts-watchdog.mjs (CF_ANALYTICS_TOKEN, directly). The caller brings the fetch helper.
// No message from here carries a token, an account id or anything Cloudflare or fetch said: a status or the kind of
// failure only, as the logs and the boards are public.
//
// Dependency-free (Node >= 22). Types: cf-token.d.mts.

import { makeFinding, RULES } from './findings.mjs';

export const CF_API = 'https://api.cloudflare.com/client/v4';
/** The repository secrets checked, by the id in their finding's key. */
export const TOKENS = Object.freeze({
  api: Object.freeze({ secret: 'CF_API_TOKEN', use: 'the Pages deploy' }),
  analytics: Object.freeze({ secret: 'CF_ANALYTICS_TOKEN', use: 'the account usage checks' }),
});
/** The schema of the marker aggregate.yml uploads, and its file in the artifact (without `.json`). */
export const MARKER_SCHEMA = 'cf-token-expiry/1';
export const MARKER_NAME = 'cf-token-expiry';

const DAY_MS = 86_400_000;
const STATUS_RE = /^[a-z_]{1,20}$/;
const VERIFY_FETCH = Object.freeze({ attempts: 2, backoffMs: [1_000], timeoutMs: 10_000 });

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The finding key of a token id. */
export const tokenKey = (id) => `${RULES['platform:cf-token-expiry'].keyPrefix}${id}`;

/**
 * GET tokens/verify with `token`: {status, daysLeft} (whole days left, null when the token has no expiry), or what kind
 * of failure it was. An account-owned token is verified under its account; a token that endpoint refuses is asked
 * about as a user's own token. Never throws.
 */
export async function verifyToken({ token, accountId, nowMs, fetchJson, fetchImpl, sleep }) {
  const paths = [...(accountId ? [`/accounts/${encodeURIComponent(accountId)}/tokens/verify`] : []), '/user/tokens/verify'];
  let message = 'tokens/verify was not asked';
  for (const path of paths) {
    const init = { headers: { authorization: `Bearer ${token}`, accept: 'application/json' }, redirect: 'error' };
    const r = await fetchJson(`${CF_API}${path}`, { init, fetchImpl, sleep, ...VERIFY_FETCH });
    if (!r.ok) {
      message = r.kind === 'http' ? `tokens/verify answered HTTP ${r.status}` : r.kind === 'parse' ? 'tokens/verify did not answer with JSON' : 'tokens/verify could not be reached';
      if (r.kind === 'http' && [400, 401, 403].includes(r.status)) continue;
      break;
    }
    const result = isObject(r.json) && r.json.success === true && isObject(r.json.result) ? r.json.result : null;
    if (result === null || typeof result.status !== 'string' || !STATUS_RE.test(result.status)) return { ok: false, message: 'the answer of tokens/verify is not the expected one' };
    if (result.expires_on === undefined || result.expires_on === null) return { ok: true, status: result.status, daysLeft: null };
    const expiresMs = typeof result.expires_on === 'string' ? Date.parse(result.expires_on) : NaN;
    if (!Number.isFinite(expiresMs)) return { ok: false, message: 'tokens/verify gave an expires_on that is not a date' };
    return { ok: true, status: result.status, daysLeft: Math.floor((expiresMs - nowMs) / DAY_MS) };
  }
  return { ok: false, message };
}

/**
 * platform:cf-token-expiry:<id> of one token: P1 when it is not active or has urgentDays or less, P2 at warnDays or
 * less, P4 'no expiry set' without an expiry, else null. `daysLeft` is whole days, negative once expired.
 */
export function judgeToken(id, { status, daysLeft }) {
  const { warnDays, urgentDays } = RULES['platform:cf-token-expiry'].limits;
  const { secret, use } = TOKENS[id];
  const name = `${secret} (${use})`;
  const renew = 'create a new token, verify it, put it into the repository secret, then delete the old one';
  const finding = (severity, text) => makeFinding('platform:cf-token-expiry', { id, severity, text });
  if (status !== 'active') return finding('P1', `Cloudflare reports ${name} as ${status}: ${renew}`);
  if (daysLeft === null) return finding('P4', `${name}: no expiry set; give it one when the token is next replaced`);
  if (daysLeft > warnDays) return null;
  const when = daysLeft < 0 ? 'has expired' : daysLeft === 0 ? 'expires in under a day' : `expires in ${daysLeft} day(s)`;
  return finding(daysLeft <= urgentDays ? 'P1' : 'P2', `${name} ${when}: ${renew} (P2 at ${warnDays} days or less, P1 at ${urgentDays} or less)`);
}

/** The marker of CF_API_TOKEN as aggregate.yml wrote it: {status, daysLeft}; null for anything else. */
export function readMarker(json) {
  if (!isObject(json) || json.schema !== MARKER_SCHEMA || json.token !== TOKENS.api.secret) return null;
  if (typeof json.status !== 'string' || !STATUS_RE.test(json.status)) return null;
  if (json.days_left !== null && !Number.isInteger(json.days_left)) return null;
  return { status: json.status, daysLeft: json.days_left };
}

/** "active, 41 days left" / "active, no expiry set", for a log line. */
export const describeToken = ({ status, daysLeft }) => `${status}, ${daysLeft === null ? 'no expiry set' : `${daysLeft} days left`}`;

/**
 * Ask and judge in one go, for a caller that holds the token: its finding, or, when Cloudflare did not say, the key
 * unjudged and a watcher finding.
 */
export async function checkToken(id, opts) {
  const { secret } = TOKENS[id];
  const v = await verifyToken(opts);
  if (!v.ok) {
    const text = `${secret}: its expiry could not be checked (${v.message}), so ${tokenKey(id)} is not judged this run`;
    return { findings: [makeFinding('watcher', { id: `${MARKER_NAME}-${id}`, text })], unjudged: [tokenKey(id)], notes: [], summary: `${secret} not checked (${v.message})` };
  }
  const f = judgeToken(id, v);
  return { findings: f ? [f] : [], unjudged: [], notes: [], summary: `${secret} ${describeToken(v)}` };
}
