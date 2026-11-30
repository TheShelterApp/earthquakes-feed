import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ATTEMPTS, FAILURES, FLAG_URL, MAX_BODY_CHARS, USER_AGENT, check, classify, main } from '../scripts/moderation-alarm.mjs';

// Server move 2, section 2.6: scripts/moderation-alarm.mjs, moderation-alarm.yml. Nothing here touches the network.

const fixture = (name: string): string => fileURLToPath(new URL(`./fixtures/moderation-alarm/${name}`, import.meta.url));
const TOKEN = 'T0KEN-abcdefghijklmnopqrstuvwxyz0123456789';
const SECRET_BODY = 'BODYSECRET';
type Res = { status: number; text(): Promise<string> };
const res = (status: number, body = ''): Res => ({ status, text: async () => body });
const noSleep = async (): Promise<void> => {};

/** A fetch that answers from a script, one entry per call; an Error entry is thrown. */
const scripted = (answers: Array<Res | Error>) => {
  const calls: Array<{ url: string; init: any }> = [];
  const fetchImpl = async (url: string, init: any): Promise<Res> => {
    calls.push({ url, init });
    const a = answers[Math.min(calls.length - 1, answers.length - 1)]!;
    if (a instanceof Error) throw a;
    return a;
  };
  return { fetchImpl, calls };
};
const named = (name: string): Error => Object.assign(new Error(`${name} with ${TOKEN} inside`), { name });
const run = async (env: Record<string, string>, answers: Array<Res | Error> = [res(200, '{"waiting":false}')]) => {
  const { fetchImpl, calls } = scripted(answers);
  const lines: string[] = [];
  const code = await main({ argv: [], env, fetchImpl, sleep: noSleep, log: (l) => lines.push(l), summaryPath: undefined });
  return { code, lines, calls };
};

test('moderation alarm: classify reads {"waiting": boolean} and nothing looser', () => {
  assert.deepEqual(classify({ status: 200, body: '{"waiting":false}' }), { verdict: 'ok' });
  assert.deepEqual(classify({ status: 200, body: '{"waiting":true}' }), { verdict: 'waiting' });
  for (const body of ['', 'null', '[]', '{}', '{"waiting":"true"}', '{"waiting":1}', '{"waiting":null}', '<html></html>', '{"waiting":true', 'x'.repeat(MAX_BODY_CHARS + 1)]) {
    assert.deepEqual(classify({ status: 200, body }), { failure: FAILURES.unreadable, transient: false }, body.slice(0, 20));
  }
  assert.deepEqual(classify({ status: 200 }), { failure: FAILURES.unreadable, transient: false });
});

test('moderation alarm: every refusal has its name; only the transient ones are marked transient', () => {
  assert.deepEqual(classify({ status: 401 }), { failure: FAILURES.unauthorized, transient: false });
  assert.deepEqual(classify({ status: 404 }), { failure: FAILURES.notFound, transient: false });
  assert.deepEqual(classify({ status: 403 }), { failure: FAILURES.forbidden, transient: false });
  assert.match(FAILURES.forbidden, /Browser Integrity Check/);
  assert.deepEqual(classify({ status: 503 }), { failure: FAILURES.unavailable, transient: true });
  assert.deepEqual(classify({ error: 'network' }), { failure: FAILURES.network, transient: true });
  assert.deepEqual(classify({ error: 'timeout' }), { failure: FAILURES.timeout, transient: true });
  for (const s of [429, 500, 502, 504]) assert.equal((classify({ status: s }) as any).transient, true, String(s));
  for (const s of [301, 302, 400, 410, 418]) {
    const r = classify({ status: s }) as any;
    assert.equal(r.transient, false, String(s));
    assert.match(r.failure, new RegExp(`^${s}: unexpected`));
  }
});

test('moderation alarm: ok passes and waiting fails the run; the log is the one word', async () => {
  const ok = await run({ MODERATION_FLAG_TOKEN: TOKEN });
  assert.equal(ok.code, 0);
  assert.deepEqual(ok.lines, ['ok']);
  const waiting = await run({ MODERATION_FLAG_TOKEN: TOKEN }, [res(200, '{"waiting":true}')]);
  assert.equal(waiting.code, 1);
  assert.deepEqual(waiting.lines, ['waiting', '::error title=moderation alarm::waiting']);
});

test('moderation alarm: the request is a GET to the production route, token in the header only, no redirect followed', async () => {
  const r = await run({ MODERATION_FLAG_TOKEN: TOKEN });
  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0]!.url, FLAG_URL);
  assert.equal(FLAG_URL, 'https://api.theshelter.app/v1/ops/moderation-flag');
  const init = r.calls[0]!.init;
  assert.equal(init.method, 'GET');
  assert.equal(init.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(init.headers['user-agent'], USER_AGENT);
  assert.doesNotMatch(USER_AGENT, /theshelter|nick|@/i, 'generic');
  assert.equal(init.redirect, 'manual');
  assert.ok(init.signal instanceof AbortSignal);
  assert.equal(init.body, undefined);
  assert.doesNotMatch(FLAG_URL, /\?/);
});

test('moderation alarm: each named failure fails by name and prints no token, body or error text', async () => {
  const cases: Array<[string, Array<Res | Error>, string]> = [
    ['401', [res(401, SECRET_BODY)], FAILURES.unauthorized],
    ['404', [res(404, SECRET_BODY)], FAILURES.notFound],
    ['403', [res(403, SECRET_BODY)], FAILURES.forbidden],
    ['503', [res(503, SECRET_BODY)], FAILURES.unavailable],
    ['network', [named('TypeError')], FAILURES.network],
    ['timeout', [named('TimeoutError')], FAILURES.timeout],
    ['abort', [named('AbortError')], FAILURES.timeout],
    ['unreadable', [res(200, `${SECRET_BODY} not json`)], FAILURES.unreadable],
    ['wrong type', [res(200, '{"waiting":"yes"}')], FAILURES.unreadable],
  ];
  for (const [label, answers, name] of cases) {
    const r = await run({ MODERATION_FLAG_TOKEN: TOKEN }, answers);
    assert.equal(r.code, 3, label);
    assert.deepEqual(r.lines, [name, `::error title=moderation alarm::${name}`], label);
    const out = r.lines.join('\n');
    assert.ok(!out.includes(TOKEN) && !out.includes(SECRET_BODY), label);
  }
});

test('moderation alarm: transient failures are tried again, bounded; permanent ones are not', async () => {
  const slept: number[] = [];
  const sleep = async (ms: number): Promise<void> => { slept.push(ms); };
  // 503, network error, then ok: the third attempt answers.
  let s = scripted([res(503), named('TypeError'), res(200, '{"waiting":false}')]);
  let r = await check({ fetchImpl: s.fetchImpl, token: TOKEN, sleep });
  assert.equal(r.verdict, 'ok');
  assert.equal(r.attempts, 3);
  assert.equal(slept.length, 2);
  // Always 503: exactly ATTEMPTS requests, then the name.
  s = scripted([res(503)]);
  r = await check({ fetchImpl: s.fetchImpl, token: TOKEN, sleep: noSleep });
  assert.equal(s.calls.length, ATTEMPTS);
  assert.equal(r.failure, FAILURES.unavailable);
  // A timeout is transient too.
  s = scripted([named('TimeoutError'), res(200, '{"waiting":true}')]);
  assert.equal((await check({ fetchImpl: s.fetchImpl, token: TOKEN, sleep: noSleep })).verdict, 'waiting');
  // 401, 403, 404 and an unreadable 200 are asked once.
  for (const a of [res(401), res(403), res(404), res(200, 'nope'), res(302)]) {
    s = scripted([a]);
    await check({ fetchImpl: s.fetchImpl, token: TOKEN, sleep: noSleep });
    assert.equal(s.calls.length, 1, String(a.status));
  }
});

test('moderation alarm: no token. A scheduled run is green with a visible warning, a manual run is red', async () => {
  const dir = await import('node:fs').then((fs) => fs.mkdtempSync(`${process.env.TMPDIR ?? '/tmp'}/modalarm-`));
  const summary = `${dir}/summary.md`;
  const { fetchImpl, calls } = scripted([res(200, '{"waiting":false}')]);
  const lines: string[] = [];
  const code = await main({ argv: [], env: { GITHUB_EVENT_NAME: 'schedule' }, fetchImpl, log: (l) => lines.push(l), summaryPath: summary });
  assert.equal(code, 0);
  assert.equal(calls.length, 0, 'nothing is requested without a token');
  assert.ok(lines.some((l) => l.startsWith('::warning title=moderation alarm not configured::')));
  assert.match(readFileSync(summary, 'utf8'), /not configured/);
  // An empty secret (the workflow passes '' for a missing one) is the same as none.
  assert.equal((await run({ GITHUB_EVENT_NAME: 'schedule', MODERATION_FLAG_TOKEN: '' })).code, 0);
  // A manual run, or no event name at all: red, by name.
  for (const env of [{ GITHUB_EVENT_NAME: 'workflow_dispatch' }, {} as Record<string, string>]) {
    const r = await run(env);
    assert.equal(r.code, 3);
    assert.equal(r.calls.length, 0);
    assert.match(r.lines[0]!, /^not configured: MODERATION_FLAG_TOKEN is not set/);
  }
  // The repository variable turns the scheduled case red too (an empty variable, as the workflow passes, does not).
  assert.equal((await run({ GITHUB_EVENT_NAME: 'schedule', MODERATION_ALARM_REQUIRED: 'true' })).code, 3);
  assert.equal((await run({ GITHUB_EVENT_NAME: 'schedule', MODERATION_ALARM_REQUIRED: '' })).code, 0);
  // A token that is present is used whatever the event.
  assert.equal((await run({ GITHUB_EVENT_NAME: 'schedule', MODERATION_FLAG_TOKEN: TOKEN })).code, 0);
});

test('moderation alarm: a malformed token fails by name without a request and without echoing it', async () => {
  for (const bad of ['short', `${TOKEN}\n`, `${TOKEN} x`, 'x'.repeat(257)]) {
    const r = await run({ MODERATION_FLAG_TOKEN: bad });
    assert.equal(r.code, 3);
    assert.equal(r.calls.length, 0);
    assert.deepEqual(r.lines, [FAILURES.tokenMalformed, `::error title=moderation alarm::${FAILURES.tokenMalformed}`]);
  }
});

test('moderation alarm: main --file judges the fixtures offline', async () => {
  const expect: Array<[string, number, string]> = [
    ['ok.json', 0, 'ok'],
    ['waiting.json', 1, 'waiting'],
    ['unreadable.json', 3, FAILURES.unreadable],
    ['wrong-type.json', 3, FAILURES.unreadable],
    ['forbidden.json', 3, FAILURES.forbidden],
  ];
  for (const [file, code, first] of expect) {
    const lines: string[] = [];
    assert.equal(await main({ argv: ['--file', fixture(file)], env: {}, log: (l) => lines.push(l), summaryPath: undefined }), code, file);
    assert.equal(lines[0], first, file);
    assert.doesNotMatch(lines.join('\n'), /challenge|Attention/, 'the fixture body is never echoed');
  }
  const bad: string[] = [];
  assert.equal(await main({ argv: ['--file', fixture('missing.json')], env: {}, log: (l) => bad.push(l), summaryPath: undefined }), 3);
  assert.equal(await main({ argv: ['--nope'], env: {}, log: () => {}, summaryPath: undefined }), 3);
  assert.equal(await main({ argv: ['--file'], env: {}, log: () => {}, summaryPath: undefined }), 3);
});

test('moderation alarm: the summary holds the verdict word only', async () => {
  const fs = await import('node:fs');
  const dir = fs.mkdtempSync(`${process.env.TMPDIR ?? '/tmp'}/modalarm-`);
  for (const [answer, word] of [[res(200, '{"waiting":false}'), 'ok'], [res(200, '{"waiting":true}'), 'waiting']] as const) {
    const path = `${dir}/${word}.md`;
    await main({ argv: [], env: { MODERATION_FLAG_TOKEN: TOKEN }, fetchImpl: scripted([answer]).fetchImpl, log: () => {}, summaryPath: path });
    assert.equal(fs.readFileSync(path, 'utf8'), `## Moderation alarm\n\n${word}\n`);
  }
});

test('moderation alarm workflow: one secret, read-only, an hourly cron off the hour, pinned, fork-guarded, timeout', () => {
  const yml = readFileSync(fileURLToPath(new URL('../.github/workflows/moderation-alarm.yml', import.meta.url)), 'utf8');
  assert.deepEqual([...new Set([...yml.matchAll(/secrets\.(\w+)/g)].map((m) => m[1]))], ['MODERATION_FLAG_TOKEN']);
  assert.deepEqual([...new Set([...yml.matchAll(/vars\.(\w+)/g)].map((m) => m[1]))], ['MODERATION_ALARM_REQUIRED']);
  const crons = [...yml.matchAll(/^\s+- cron: '(.+)'/gm)].map((m) => m[1]!);
  assert.equal(crons.length, 1);
  assert.match(crons[0]!, /^([1-9]|[1-5]\d) \* \* \* \*$/, 'hourly, not at minute 0');
  assert.doesNotMatch(yml, /(: write|environment:|continue-on-error)/);
  assert.match(yml, /workflow_dispatch:/);
  assert.match(yml, /^permissions:\n {2}contents: read\n/m);
  assert.match(yml, /if: github\.repository == 'TheShelterApp\/earthquakes-feed'/);
  assert.match(yml, /timeout-minutes: \d+/);
  assert.match(yml, /runs-on: ubuntu-24\.04/);
  for (const m of yml.matchAll(/uses: (\S+)/g)) assert.match(m[1]!, /@[0-9a-f]{40}$/, m[1]);
  assert.doesNotMatch(yml.replace(/^\s*#.*$/gm, ''), /reconcile|health|gh issue|issues: write/);
});
