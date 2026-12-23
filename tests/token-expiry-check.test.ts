import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchJson } from '../scripts/alerts-watchdog.mjs';
import { judgeToken, readMarker, verifyToken, type VerifyOptions } from '../scripts/lib/cf-token.mjs';
import { RULES } from '../scripts/lib/findings.mjs';
import { dueNow, main, parseArgs } from '../scripts/token-expiry-check.mjs';

// The expiry of the feed's own Cloudflare tokens: scripts/token-expiry-check.mjs (aggregate.yml writes the marker that
// health reads) and scripts/lib/cf-token.mjs. A stubbed tokens/verify and an injected clock; nothing touches the network.

const DAY = 86_400_000;
const NOW = Date.parse('2026-10-21T06:05:00Z');
const TOKEN = 'cf-test-token-value';
const ACCOUNT = 'acct123';
const ACCOUNT_URL = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/tokens/verify`;
const USER_URL = 'https://api.cloudflare.com/client/v4/user/tokens/verify';

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const verified = (result: Record<string, unknown>) => json({ success: true, errors: [], result: { id: 'f0', status: 'active', ...result } });
const inDays = (days: number) => new Date(NOW + days * DAY).toISOString();

type Route = () => Response | Promise<Response>;
function stub(routes: Record<string, Route>) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    const r = routes[url];
    if (!r) throw new Error(`unexpected fetch ${url}`);
    return r();
  };
  return { fetchImpl, calls };
}
const noSleep = async (): Promise<void> => {};

async function run(routes: Record<string, Route>, o: { now?: number; env?: Record<string, string>; argv?: string[] } = {}) {
  const s = stub(routes);
  const lines: string[] = [];
  const written: Record<string, string> = {};
  const code = await main({
    argv: o.argv ?? ['--marker', 'out/cf-token-expiry.json'],
    env: o.env ?? { CF_API_TOKEN: TOKEN, CF_ACCOUNT_ID: ACCOUNT },
    fetchImpl: s.fetchImpl,
    now: () => o.now ?? NOW,
    sleep: noSleep,
    log: (l) => void lines.push(l),
    writeFile: (p, d) => void (written[p] = d),
  });
  const everything = [...lines, ...Object.values(written)].join('\n');
  assert.ok(!everything.includes(TOKEN) && !everything.includes(ACCOUNT), everything);
  const marker = written['out/cf-token-expiry.json'];
  return { code, out: lines.join('\n'), calls: s.calls, marker: marker === undefined ? undefined : (JSON.parse(marker) as Record<string, unknown>) };
}

test('the marker holds the secret\'s name, the status and the days left, never the value', async () => {
  const r = await run({ [ACCOUNT_URL]: () => verified({ expires_on: inDays(41.5) }) });
  assert.equal(r.code, 0);
  assert.deepEqual(r.marker, { schema: 'cf-token-expiry/1', token: 'CF_API_TOKEN', status: 'active', days_left: 41 });
  assert.deepEqual(r.calls.map((c) => c.url), [ACCOUNT_URL]);
  assert.equal(new Headers(r.calls[0]!.init?.headers).get('authorization'), `Bearer ${TOKEN}`);
  assert.equal(r.calls[0]!.init?.redirect, 'error');
  assert.equal(r.out, 'token expiry: CF_API_TOKEN active, 41 days left');
  assert.deepEqual(readMarker(r.marker), { status: 'active', daysLeft: 41 });

  const unset = await run({ [ACCOUNT_URL]: () => verified({}) });
  assert.equal(unset.marker!.days_left, null);
  assert.equal(unset.out, 'token expiry: CF_API_TOKEN active, no expiry set');
});

test('the lines: 22 days no finding, 21 days P2, 7 days P1; expired or not active P1; no expiry P4', () => {
  const judged = (daysLeft: number | null, status = 'active') => judgeToken('api', { status, daysLeft })?.severity ?? null;
  assert.deepEqual([22, 21, 8, 7, 0, -3].map((d) => judged(d)), [null, 'P2', 'P2', 'P1', 'P1', 'P1']);
  assert.equal(judged(null), 'P4');
  assert.equal(judged(300, 'disabled'), 'P1');
  assert.equal(judged(null, 'expired'), 'P1');
  assert.match(judgeToken('api', { status: 'active', daysLeft: null })!.text, /^CF_API_TOKEN \(the Pages deploy\): no expiry set/);
  assert.match(judgeToken('api', { status: 'active', daysLeft: -3 })!.text, /has expired/);
  assert.equal(judgeToken('analytics', { status: 'active', daysLeft: 5 })!.key, 'platform:cf-token-expiry:analytics');
});

test('a token the account endpoint refuses is asked about as a user token', async () => {
  const r = await run({ [ACCOUNT_URL]: () => json({ success: false }, 401), [USER_URL]: () => verified({ expires_on: inDays(10) }) });
  assert.equal(r.marker!.days_left, 10);
  assert.deepEqual(r.calls.map((c) => c.url), [ACCOUNT_URL, USER_URL]);
  const noAccount = await run({ [USER_URL]: () => verified({ expires_on: inDays(10) }) }, { env: { CF_API_TOKEN: TOKEN } });
  assert.deepEqual(noAccount.calls.map((c) => c.url), [USER_URL]);
});

test('no answer, no marker: a warning that repeats nothing Cloudflare or fetch said', async () => {
  const cases: Array<[string, Route]> = [
    ['answered HTTP 401', () => json({ errors: [{ message: `bad ${TOKEN}` }] }, 401)],
    ['answered HTTP 503', () => json({}, 503)],
    ['could not be reached', () => Promise.reject(new TypeError(`Headers.append: "Bearer ${TOKEN}" is an invalid header value`))],
    ['did not answer with JSON', () => new Response('<html>', { status: 200 })],
    ['is not the expected one', () => json({ success: false, errors: [{ message: TOKEN }] })],
    ['is not the expected one', () => verified({ status: `no ${TOKEN}` })],
    ['is not a date', () => verified({ expires_on: TOKEN })],
  ];
  for (const [what, route] of cases) {
    const r = await run({ [ACCOUNT_URL]: route, [USER_URL]: route });
    assert.deepEqual([r.code, r.marker], [0, undefined], what);
    assert.match(r.out, /^::warning title=Token expiry check::CF_API_TOKEN: /, what);
    assert.ok(r.out.includes(what), `${what}: ${r.out}`);
  }
  const unset = await run({}, { env: { CF_ACCOUNT_ID: ACCOUNT } });
  assert.deepEqual([unset.code, unset.marker, unset.calls.length], [0, undefined, 0]);
  assert.match(unset.out, /CF_API_TOKEN is not set/);
});

test('it asks four times a day: the first 20 minutes of 00, 06, 12 and 18 UTC', async () => {
  const at = (time: string) => dueNow(Date.parse(`2026-10-21T${time}Z`));
  assert.deepEqual(['00:00:00', '06:19:59', '12:05:00', '18:10:00'].map(at), [true, true, true, true]);
  assert.deepEqual(['06:20:00', '05:59:59', '07:05:00', '23:59:00'].map(at), [false, false, false, false]);
  const idle = await run({}, { now: Date.parse('2026-10-21T07:05:00Z') });
  assert.deepEqual([idle.code, idle.marker, idle.calls.length], [0, undefined, 0]);
  // Several windows a day fit inside the age line, so one missed window does not raise the watcher.
  const { everyHours, maxAgeMs } = RULES['platform:cf-token-expiry'].limits as { everyHours: number; maxAgeMs: number };
  assert.ok(everyHours * 3_600_000 * 2 < maxAgeMs);
});

test('a bad argument or an unwritable marker exits 3', async () => {
  assert.throws(() => parseArgs([]), /usage/);
  assert.throws(() => parseArgs(['--marker']), /usage/);
  assert.equal((await run({}, { argv: ['--nope', 'x'] })).code, 3);
  const lines: string[] = [];
  const code = await main({
    argv: ['--marker', 'x.json'],
    env: { CF_API_TOKEN: TOKEN },
    fetchImpl: stub({ [USER_URL]: () => verified({}) }).fetchImpl,
    now: () => NOW,
    log: (l) => void lines.push(l),
    writeFile: () => {
      throw new Error('EACCES');
    },
  });
  assert.equal(code, 3);
  assert.match(lines.join('\n'), /could not be written: EACCES/);
});

test('verifyToken never throws and floors the days left', async () => {
  const opts = (route: Route): VerifyOptions => ({ token: TOKEN, accountId: ACCOUNT, nowMs: NOW, fetchJson, fetchImpl: stub({ [ACCOUNT_URL]: route }).fetchImpl, sleep: noSleep });
  assert.deepEqual(await verifyToken(opts(() => verified({ expires_on: inDays(21.99) }))), { ok: true, status: 'active', daysLeft: 21 });
  assert.deepEqual(await verifyToken(opts(() => verified({ expires_on: inDays(-0.5) }))), { ok: true, status: 'active', daysLeft: -1 });
});
