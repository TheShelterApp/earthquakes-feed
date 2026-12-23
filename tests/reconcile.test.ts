import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { evaluateStatus } from '../scripts/alerts-watchdog.mjs';
import {
  EVALUATORS,
  HEALTH_DEAD_MS,
  HEALTH_FALLBACK_CRON,
  HEALTH_STALE_MS,
  P2_RED_MS,
  SCHEDULE_SKIP_MS,
  findingsDocument,
  makeFinding,
  utcText,
  type Board,
  type Evaluator,
  type Finding,
  type FindingsDocument,
  type RuleId,
  type Severity,
} from '../scripts/lib/findings.mjs';
import {
  BOARD_NUMBERS_FILE,
  LABEL_DEFS,
  LOG_MAX_EVENTS,
  MAX_BODY_CHARS,
  MAX_SILENCES,
  SELFTEST_CRON,
  BOT_LOGIN,
  annotation,
  lastReconciledMs,
  outageMarker,
  outageSaid,
  main,
  markdownText,
  parseArgs,
  parseBoardState,
  parseSilences,
  reconcile,
  renderBody,
  scheduleGate,
  type BoardState,
  type Entry,
  type FetchImpl,
  type ReconcileResult,
  type Silence,
} from '../scripts/reconcile.mjs';

// The single writer of the health boards (scripts/reconcile.mjs): the alerting plan of 2026-10-22, section 4 and Phase
// 1a item 5, with the owner's decisions of that day. Findings are hand-built with makeFinding/findingsDocument; health
// runs come every 15 min (:07/:22/:37/:52). Every run of the World below also checks that each body round-trips its
// state and stays under the size limit. Nothing here touches the network.

const SEC = 1_000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const T = (iso: string): number => Date.parse(iso);
const BOARD_IDS: Board[] = ['alerts', 'feed', 'platform'];
const REPO = 'TheShelterApp/earthquakes-feed';
const runUrl = (n: number): string => `https://github.com/${REPO}/actions/runs/${n}`;

type Findings = Partial<Record<Evaluator, Finding[] | null>>;
interface RunOpts {
  silences?: Silence[];
  eventName?: string;
  unjudged?: Partial<Record<Evaluator, string[]>>;
  generatedAtMs?: number;
  missing?: Partial<Record<Evaluator, string>>;
  /** HEALTH_MENTION as the wrapper resolved it (null or absent: no mention). */
  mention?: string | null;
  /** Why a HEALTH_MENTION that is set names no user (the wrapper's resolveMention warnings). */
  mentionError?: string | null;
  /** Whether the liveness check said an outage since the previous reconcile (absent: no, as in most replays; null: unknown). */
  livenessSaid?: boolean | null;
}

/** A sequence of health runs whose state lives only in the rendered bodies, as on GitHub. */
class World {
  bodies: Record<Board, string | null> = { alerts: null, feed: null, platform: null };
  comments: Array<{ board: Board; body: string; at: string }> = [];
  lastDocs: FindingsDocument[] = [];
  n = 1000;

  prev(): Record<Board, BoardState | null> {
    return { alerts: parseBoardState(this.bodies.alerts, 'alerts'), feed: parseBoardState(this.bodies.feed, 'feed'), platform: parseBoardState(this.bodies.platform, 'platform') };
  }

  apply(nowMs: number, docs: unknown[], opts: RunOpts = {}): ReconcileResult {
    this.n += 1;
    const r = reconcile(this.prev(), docs, nowMs, opts.silences ?? [], {
      runId: String(this.n),
      runUrl: runUrl(this.n),
      eventName: opts.eventName ?? 'workflow_dispatch',
      existing: BOARD_IDS.filter((b) => this.bodies[b] !== null),
      missing: opts.missing ?? {},
      mention: opts.mention ?? null,
      mentionError: opts.mentionError ?? null,
      livenessSaid: opts.livenessSaid === undefined ? false : opts.livenessSaid,
    });
    for (const b of BOARD_IDS) {
      const body = r.bodies[b];
      if (body === null) {
        assert.equal(r.state[b], null);
        assert.equal(this.bodies[b], null, `${b}: an existing board always gets a body`);
        continue;
      }
      assert.ok(body.length <= MAX_BODY_CHARS, `${b}: body of ${body.length} characters`);
      assert.deepEqual(parseBoardState(body, b), r.state[b], `${b}: the body round-trips its state`);
      this.bodies[b] = body;
    }
    assert.equal(new Set(r.comments.map((c) => c.board)).size, r.comments.length, 'at most one comment per board');
    for (const c of r.comments) this.comments.push({ ...c, at: utcText(nowMs) });
    return r;
  }

  docs(nowMs: number, findings: Findings, opts: RunOpts = {}): FindingsDocument[] {
    return EVALUATORS.filter((e) => findings[e] !== null).map((e) =>
      findingsDocument({ evaluator: e, generatedAtMs: opts.generatedAtMs ?? nowMs - 30 * SEC, findings: findings[e] ?? [], unjudged: opts.unjudged?.[e] ?? [] }),
    );
  }

  run(iso: string, findings: Findings = {}, opts: RunOpts = {}): ReconcileResult {
    const nowMs = T(iso);
    this.lastDocs = this.docs(nowMs, findings, opts);
    return this.apply(nowMs, this.lastDocs, opts);
  }

  state(b: Board): BoardState | null {
    return parseBoardState(this.bodies[b], b);
  }

  entry(key: string): Entry | undefined {
    for (const b of BOARD_IDS) {
      const e = this.state(b)?.entries[key];
      if (e) return e;
    }
    return undefined;
  }
}

/** ISO times every 15 min from `from` to `to`, both included. */
function every15(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = T(from); t <= T(to); t += 15 * MIN) out.push(new Date(t).toISOString());
  return out;
}

/** The comments of a run that mention someone (their first line starts with @). */
const mentioning = (r: ReconcileResult): string[] => r.comments.filter((c) => c.body.startsWith('@')).map((c) => c.body);

const f = (rule: RuleId, fields: { id?: string; severity?: Severity; sinceMs?: number | null; text?: string; members?: string[] }): Finding =>
  makeFinding(rule, { ...fields, text: fields.text ?? `${rule}${fields.id ? ` ${fields.id}` : ''} (${fields.severity ?? 'rule severity'})` });
const gfz = (severity: Severity, sinceMs: number, rule: RuleId = 'alerts:provider:fast'): Finding => f(rule, { id: 'gfz', severity, sinceMs, text: `gfz failing (timeout) since ${utcText(sinceMs)}` });
const tmd = (severity: Severity = 'P3', sinceMs: number | null = T('2026-10-21T07:50:00Z')): Finding =>
  f('feed:source:definite', { id: 'tmd', severity, sinceMs, members: ['fetch'], text: 'tmd fetch failing: unable to verify the first certificate' });

// ---------------------------------------------------------------------------------------------------------
// Replays of past incidents

test('2026-10-21 GEOFON: P4 samples, enters by 4 of 8 at 13:37 (one comment), P3 by line at 13:52, resolves silently at 16:22', () => {
  const w = new World();
  const since = T('2026-10-21T12:50:00Z');
  for (const iso of every15('2026-10-21T12:52:00Z', '2026-10-21T15:22:00Z')) {
    const nowMs = T(iso);
    const r = w.run(iso, { alerts: [gfz(nowMs - since >= 60 * MIN ? 'P3' : 'P4', since)] });
    assert.equal(r.exitCode, 0, iso);
    const e = w.entry('alerts:provider:gfz')!;
    if (nowMs < T('2026-10-21T13:37:00Z')) {
      assert.equal(e.open, false, iso);
      assert.equal(r.comments.length, 0, iso);
    } else if (iso === '2026-10-21T13:37:00.000Z') {
      assert.equal(e.open, true);
      assert.equal(e.enteredBy, 'ratio');
      assert.equal(e.episodeSinceMs, since);
      assert.equal(e.severity, 'P3');
      assert.equal(r.comments.length, 1);
      assert.equal(r.comments[0]!.board, 'alerts');
      assert.match(r.comments[0]!.body, /^\*\*P3 · `alerts:provider:gfz`\*\* EMSC or GFZ failing — gfz failing \(timeout\) since 2026-10-21 12:50Z \(since 2026-10-21 12:50Z, 47 min; entered on 4 of the last 8 runs\)/);
      assert.match(r.comments[0]!.body, /\n\nRun: https:\/\/github\.com\/TheShelterApp\/earthquakes-feed\/actions\/runs\/\d+$/);
      assert.deepEqual(r.labels.alerts, ['health-board', 'health:p3']);
      assert.ok(r.annotations.some((a) => a.startsWith('::warning title=P3 alerts%3Aprovider%3Agfz::')));
    } else {
      assert.equal(e.open, true, iso);
      assert.equal(e.rule, 'alerts:provider:fast');
      assert.equal(e.enteredBy, 'ratio', `${iso}: the line at 13:52 does not re-enter`);
      assert.equal(r.comments.length, 0, iso);
    }
  }
  for (const iso of every15('2026-10-21T15:37:00Z', '2026-10-21T16:22:00Z')) {
    const r = w.run(iso, {});
    assert.equal(r.exitCode, 0);
    assert.equal(r.comments.length, 0, `${iso}: leaving is silent`);
    assert.equal(w.entry('alerts:provider:gfz')?.open ?? false, iso !== '2026-10-21T16:22:00.000Z', `${iso}: 4 healthy runs after a ratio entry`);
  }
  assert.equal(w.comments.length, 1, 'exactly one comment for the whole incident');
  const log = w.state('alerts')!.log;
  assert.deepEqual(log.map((x) => `${utcText(x.ms)} ${x.event}`), ['2026-10-21 13:37Z open', '2026-10-21 13:37Z notify', '2026-10-21 16:22Z resolve']);
  assert.deepEqual(w.state('alerts')!.days['2026-10-21'], { red: 0, comments: 1, mentions: 0, would: 0 });

  // The scheduled run of 15:22:39 that duplicated the dispatched one (created 15:22:30) is skipped by the gate.
  const dispatchedRuns = [
    { created_at: '2026-10-21T15:22:30Z', status: 'in_progress', conclusion: null },
    { created_at: '2026-10-21T15:07:31Z', status: 'completed', conclusion: 'success' },
  ];
  const gate = scheduleGate({ eventName: 'schedule', schedule: HEALTH_FALLBACK_CRON, selftestInput: '', dispatchedRuns, nowMs: T('2026-10-21T15:22:39Z') });
  assert.equal(gate.run, false);
  assert.match(gate.reason, /created 9 s ago/);

  // A document older than the one applied changes nothing.
  const before = structuredClone(w.bodies);
  const stale = w.docs(T('2026-10-21T16:30:00Z'), { alerts: [gfz('P3', since)] }, { generatedAtMs: T('2026-10-21T16:00:00Z') });
  const r = w.apply(T('2026-10-21T16:30:00Z'), stale);
  assert.equal(r.replay, true);
  assert.deepEqual(w.bodies, before);
  assert.deepEqual(r.comments, []);
});

test('2026-10-16: two short GFZ streaks stay P4 samples (no entry, no comment) and are pruned after 8 clean runs', () => {
  const w = new World();
  w.run('2026-10-16T08:07:00Z', { alerts: [gfz('P4', T('2026-10-16T08:02:00Z'))] });
  w.run('2026-10-16T08:22:00Z', {});
  w.run('2026-10-16T08:37:00Z', { alerts: [gfz('P4', T('2026-10-16T08:25:00Z'))] });
  assert.equal(w.entry('alerts:provider:gfz')!.open, false);
  assert.equal(w.entry('alerts:provider:gfz')!.samples, '101');
  const clean = every15('2026-10-16T08:52:00Z', '2026-10-16T10:37:00Z');
  assert.equal(clean.length, 8);
  for (const [i, iso] of clean.entries()) {
    const r = w.run(iso, {});
    assert.equal(r.exitCode, 0);
    assert.equal(w.entry('alerts:provider:gfz') !== undefined, i < 7, `${iso}: a '1' is still in the last 8 samples`);
  }
  assert.equal(w.comments.length, 0);
  assert.deepEqual(w.state('alerts')!.log, [], 'no episode, no event');
});

test('2026-10-04..06 USGS: enters past 30 min, escalates exactly 2 h after its start, silent for 31.6 h, resolves after 2 healthy runs', () => {
  const w = new World();
  const S = T('2026-10-04T18:07:00Z');
  const usgs = (nowMs: number): Finding => f('alerts:provider:usgs', { severity: nowMs - S >= 30 * MIN ? 'P3' : 'P4', sinceMs: S, text: 'usgs ok:false: FDSN and the summary feed both fail' });
  for (const iso of every15('2026-10-04T18:22:00Z', '2026-10-06T01:37:00Z')) {
    const nowMs = T(iso);
    const r = w.run(iso, { alerts: [usgs(nowMs)] });
    assert.equal(r.exitCode, 0, `${iso}: one external agency never turns a run red`);
    const e = w.entry('alerts:provider:usgs')!;
    assert.equal(e.open, nowMs >= S + 30 * MIN, iso);
    if (iso === '2026-10-04T18:37:00.000Z') {
      assert.equal(r.comments.length, 1);
      assert.match(r.comments[0]!.body, /\*\*P3 · `alerts:provider:usgs`\*\* USGS failing — usgs ok:false/);
    } else if (iso === '2026-10-04T20:07:00.000Z') {
      assert.equal(e.escalated, true);
      assert.equal(r.comments.length, 1);
      assert.match(r.comments[0]!.body, /\*\*P3 · `alerts:provider:usgs`\*\* USGS failing — open for 2\.0 h: /);
    } else assert.equal(r.comments.length, 0, iso);
  }
  assert.equal(w.comments.length, 2, 'the entry and the escalation, nothing in the 31.6 h after');
  const a = w.run('2026-10-06T01:52:00Z', {});
  assert.equal(w.entry('alerts:provider:usgs')!.open, true, 'one healthy run is not enough');
  assert.equal(a.comments.length, 0);
  const b = w.run('2026-10-06T02:07:00Z', {});
  assert.equal(w.entry('alerts:provider:usgs'), undefined, 'resolved, and its samples cleared: nothing left to keep');
  assert.equal(w.state('alerts')!.log.at(-1)!.event, 'resolve');
  assert.equal(b.comments.length, 0, 'resolving is silent');
  assert.equal(w.state('alerts')!.days['2026-10-04']!.mentions, 0, 'a P3 never mentions');
});

test('2026-10-04 USGS with EMSC also failing: coverage:two is red for its first hour, then green with ::error::; it mutes usgs until it resolves', () => {
  const w = new World();
  const S = T('2026-10-04T18:07:00Z');
  const usgs = (nowMs: number): Finding => f('alerts:provider:usgs', { severity: nowMs - S >= 30 * MIN ? 'P3' : 'P4', sinceMs: S, text: 'usgs ok:false' });
  const cov = f('alerts:coverage:two', { severity: 'P2', sinceMs: S + 5 * MIN, members: ['usgs', 'emsc'], text: 'usgs and emsc failing together for 181 s' });
  const expectRed: Record<string, number> = { '18:22': 1, '18:37': 1, '18:52': 1, '19:07': 1, '19:22': 0, '19:37': 0 };
  for (const [hm, red] of Object.entries(expectRed)) {
    const iso = `2026-10-04T${hm}:00Z`;
    const r = w.run(iso, { alerts: hm === '19:37' ? [usgs(T(iso))] : [usgs(T(iso)), cov] });
    assert.equal(r.exitCode, red, `${hm}: P2 red during its first hour only`);
    assert.equal(r.comments.length, 0, `${hm}: a P2 has no comment and usgs is muted`);
    assert.ok(r.annotations.some((x) => x.startsWith('::error title=P2 alerts%3Acoverage%3Atwo::')), `${hm}: still an ::error::`);
    if (T(iso) >= S + 30 * MIN) assert.deepEqual(w.entry('alerts:provider:usgs')!.muted, { by: 'inhibited', note: 'inhibited by alerts:coverage:two' }, hm);
  }
  // 19:52: the second run without coverage:two resolves it; usgs is no longer muted and its entry comment goes out.
  const r = w.run('2026-10-04T19:52:00Z', { alerts: [usgs(T('2026-10-04T19:52:00Z'))] });
  assert.equal(w.entry('alerts:coverage:two')!, undefined);
  assert.equal(w.entry('alerts:provider:usgs')!.muted, null);
  assert.equal(r.comments.length, 1);
  assert.match(r.comments[0]!.body, /^\*\*P3 · `alerts:provider:usgs`\*\* USGS failing — usgs ok:false \(since 2026-10-04 18:07Z, 105 min\)/);
  assert.equal(w.state('alerts')!.days['2026-10-04']!.red, 4);
});

test('stale status.json: P1 and red, and every provider entry frozen (no counters, no resolve) even when a provider finding is present', () => {
  const w = new World();
  const cov = f('alerts:coverage:two', { severity: 'P2', members: ['emsc', 'gfz'], text: 'emsc and gfz failing together' });
  w.run('2026-10-21T10:07:00Z', { alerts: [gfz('P3', T('2026-10-21T08:50:00Z')), cov] });
  const gfzBefore = w.entry('alerts:provider:gfz')!;
  const covBefore = w.entry('alerts:coverage:two')!;
  assert.equal(gfzBefore.open && covBefore.open, true);
  const staleDoc = f('alerts:status:stale', { sinceMs: T('2026-10-21T10:15:00Z'), text: 'status.json is 420 s old' });
  for (const [iso, alerts] of [
    ['2026-10-21T10:22:00Z', [staleDoc]],
    ['2026-10-21T10:37:00Z', [staleDoc, gfz('P3', T('2026-10-21T08:50:00Z'))]],
  ] as const) {
    const r = w.run(iso, { alerts: [...alerts] }, { unjudged: { alerts: ['alerts:*'] } });
    assert.equal(r.exitCode, 1, iso);
    for (const [key, old] of [['alerts:provider:gfz', gfzBefore], ['alerts:coverage:two', covBefore]] as const) {
      const now = w.entry(key)!;
      assert.equal(now.open, true, `${iso} ${key}`);
      for (const field of ['seenRuns', 'absentRuns', 'samples', 'lastSeenMs', 'severity', 'text'] as const) assert.deepEqual(now[field], old[field], `${iso} ${key}.${field}`);
      assert.match(now.frozen ?? '', /not judged this run/);
    }
  }
  // The document is fresh again: the stale entry resolves, and on that same run the providers are judged again: absent,
  // so coverage:two (2 runs to resolve) is only held open by its resolve count and is no longer red.
  const back = w.run('2026-10-21T10:52:00Z', {});
  assert.equal(w.entry('alerts:status:stale'), undefined);
  assert.equal(back.exitCode, 0, 'nothing is present this run: no evidence, no red');
  for (const key of ['alerts:provider:gfz', 'alerts:coverage:two']) {
    assert.equal(w.entry(key)!.absentRuns, 1, key);
    assert.equal(w.entry(key)!.frozen, null, key);
    assert.equal(w.entry(key)!.open, true, key);
  }
  w.run('2026-10-21T11:07:00Z', {});
  assert.equal(w.entry('alerts:provider:gfz'), undefined, 'resolved after its 2 healthy runs');
  assert.equal(w.entry('alerts:coverage:two'), undefined);
});

test('a fresh status.json right after a stale one is judged on that run: a P1 it shows is red at once (not one run late)', () => {
  const w = new World();
  const stale = f('alerts:status:stale', { sinceMs: T('2026-10-21T10:00:00Z'), text: 'status.json is 420 s old' });
  assert.equal(w.run('2026-10-21T10:07:00Z', { alerts: [stale] }, { unjudged: { alerts: ['alerts:*'] } }).exitCode, 1);
  const all = f('alerts:coverage:all', { sinceMs: T('2026-10-21T10:15:00Z'), members: ['usgs', 'emsc', 'gfz'], text: 'usgs, emsc and gfz all failing together for 7 min' });
  const r = w.run('2026-10-21T10:22:00Z', { alerts: [all] });
  assert.equal(w.entry('alerts:status:stale'), undefined);
  assert.equal(w.entry('alerts:coverage:all')!.open, true);
  assert.equal(w.entry('alerts:coverage:all')!.frozen, null);
  assert.equal(r.exitCode, 1);
  assert.match(r.summary, /\*\*Run verdict: red\*\*: P1 `alerts:coverage:all`/);
  // A run that cannot read status.json freezes it (it cannot tell, so it stays red, even before the unreadable finding
  // confirms); the next fresh document without it resolves it.
  const back = w.run('2026-10-21T10:37:00Z', { alerts: [f('alerts:status:unreadable', { text: 'HTTP 522 after 3 attempt(s)' })] }, { unjudged: { alerts: ['alerts:*'] } });
  assert.match(w.entry('alerts:coverage:all')!.frozen ?? '', /not judged this run/);
  assert.equal(back.exitCode, 1);
  w.run('2026-10-21T10:52:00Z', { alerts: [] });
  assert.equal(w.entry('alerts:coverage:all'), undefined);
});

test('status.json unreadable: P4 (green) on the first run, P2 (red) on the second, resolved on the third', () => {
  const w = new World();
  const unreadable = f('alerts:status:unreadable', { text: 'cannot read status.json: HTTP 522 after 3 attempt(s)' });
  const r1 = w.run('2026-10-21T10:07:00Z', { alerts: [unreadable] }, { unjudged: { alerts: ['alerts:*'] } });
  assert.equal(r1.exitCode, 0);
  assert.equal(w.entry('alerts:status:unreadable')!.pending, 'confirming 1/2');
  const r2 = w.run('2026-10-21T10:22:00Z', { alerts: [unreadable] }, { unjudged: { alerts: ['alerts:*'] } });
  assert.equal(r2.exitCode, 1);
  assert.equal(r2.comments.length, 0);
  const r3 = w.run('2026-10-21T10:37:00Z', {});
  assert.equal(r3.exitCode, 0);
  assert.equal(w.entry('alerts:status:unreadable'), undefined);
});

test('overlapping runs and reruns: the same or older documents leave state, bodies and comments unchanged, and a P1 stays red', () => {
  const w = new World();
  const degraded = f('alerts:degraded', { text: 'the degradation ladder is active (level 2)' });
  const first = w.run('2026-10-21T10:07:00Z', { alerts: [degraded], feed: [tmd()] });
  assert.equal(first.exitCode, 1);
  assert.equal(first.comments.length, 1, 'the tmd entry');
  const bodies = structuredClone(w.bodies);
  const states = w.prev();
  for (const [label, nowMs, docs] of [
    ['the same documents', T('2026-10-21T10:12:00Z'), w.lastDocs],
    ['older documents', T('2026-10-21T10:14:00Z'), w.docs(T('2026-10-21T09:52:00Z'), { alerts: [], feed: [] })],
  ] as const) {
    const r = w.apply(nowMs, [...docs]);
    assert.equal(r.replay, true, label);
    assert.deepEqual(r.state, states, label);
    assert.deepEqual(w.bodies, bodies, label);
    assert.deepEqual(r.comments, [], label);
    assert.deepEqual(r.create, [], label);
    assert.equal(r.exitCode, 1, `${label}: the P1 stays red`);
    assert.match(r.summary, /already applied/);
  }
  // One stale evaluator next to fresh ones: its keys are frozen, the others are judged.
  const mixed = w.apply(T('2026-10-21T10:22:00Z'), [...w.docs(T('2026-10-21T10:22:00Z'), { alerts: null, feed: [], platform: [] }), w.lastDocs[0]!]);
  assert.equal(mixed.replay, false);
  assert.equal(w.entry('alerts:degraded')!.open, true);
  assert.match(w.entry('alerts:degraded')!.frozen ?? '', /alerts findings are stale/);
  assert.equal(w.entry('feed:source:tmd'), undefined, 'judged absent: resolved');
});

test('confirmation and the red hour: unreachable is P4 then P2; stale is P2 at once, red at +0..+45 and green with ::error:: at +60', () => {
  const w = new World();
  const unreachable = f('feed:freshness:unreachable', { members: ['v2'], text: 'v2/manifest.json unreachable after 4 tries' });
  const r1 = w.run('2026-10-19T02:52:00Z', { feed: [unreachable] });
  assert.equal(r1.exitCode, 0);
  assert.equal(w.entry('feed:freshness')!.open, false);
  const r2 = w.run('2026-10-19T03:07:00Z', { feed: [unreachable] });
  assert.equal(r2.exitCode, 1);
  assert.equal(w.entry('feed:freshness')!.severity, 'P2');

  const v = new World();
  const stale = f('feed:freshness', { sinceMs: T('2026-10-20T09:40:00Z'), text: 'the v2 manifest is 41 min old (contract 30 min)' });
  for (const [i, iso] of every15('2026-10-20T10:07:00Z', '2026-10-20T11:22:00Z').entries()) {
    const r = v.run(iso, { feed: [stale] });
    assert.equal(r.exitCode, i < 4 ? 1 : 0, `+${i * 15} min`);
    assert.ok(r.annotations.some((a) => a.startsWith('::error title=P2 feed%3Afreshness::')), `+${i * 15} min`);
    assert.equal(v.entry('feed:freshness')!.open, true);
    assert.equal(r.comments.length, 0);
  }
  assert.equal(P2_RED_MS, HOUR);
});

test('config v65/v66 replay: the gap holds 24 h, then a P3 entry; the age keeps it open; the rises to P2 (red 1 h) and P1 (red every run) are silent', () => {
  const w = new World();
  const gap = f('config:bundle:gap', { severity: 'P3', members: ['gap'], text: 'the data copy serves v65 while config.theshelter.app serves v66' });
  const age = (severity: Severity): Finding => f('config:bundle:age', { severity, sinceMs: T('2026-10-22T20:39:00Z'), members: ['age', 'gap'], text: `config bundle copy v65 is old (${severity})` });
  const steps: Array<[string, Finding, { exit: number; comment: RegExp | null; open: boolean }]> = [
    ['2026-10-19T11:07:00Z', gap, { exit: 0, comment: null, open: false }],
    ['2026-10-19T23:07:00Z', gap, { exit: 0, comment: null, open: false }],
    ['2026-10-20T11:07:00Z', gap, { exit: 0, comment: /^\*\*P3 · `config:bundle`\*\* config partial publish — the data copy serves v65/, open: true }],
    ['2026-10-21T11:07:00Z', gap, { exit: 0, comment: null, open: true }],
    ['2026-10-22T20:40:00Z', age('P3'), { exit: 0, comment: null, open: true }],
    ['2026-10-27T20:40:00Z', age('P2'), { exit: 1, comment: null, open: true }],
    ['2026-10-27T20:55:00Z', age('P2'), { exit: 1, comment: null, open: true }],
    ['2026-10-27T21:10:00Z', age('P2'), { exit: 1, comment: null, open: true }],
    ['2026-10-27T21:25:00Z', age('P2'), { exit: 1, comment: null, open: true }],
    ['2026-10-27T21:40:00Z', age('P2'), { exit: 0, comment: null, open: true }],
    ['2026-11-11T20:40:00Z', age('P1'), { exit: 1, comment: null, open: true }],
    ['2026-11-11T20:55:00Z', age('P1'), { exit: 1, comment: null, open: true }],
  ];
  for (const [iso, finding, want] of steps) {
    const r = w.run(iso, { platform: [finding] });
    const e = w.entry('config:bundle')!;
    assert.equal(r.exitCode, want.exit, iso);
    assert.equal(e.open, want.open, iso);
    if (want.comment) {
      assert.equal(r.comments.length, 1, iso);
      assert.match(r.comments[0]!.body, want.comment, iso);
    } else assert.equal(r.comments.length, 0, iso);
    if (iso === '2026-10-19T23:07:00Z') assert.equal(e.pending, 'holding 12.0 h of 24.0 h');
    if (iso === '2026-10-22T20:40:00Z') assert.deepEqual(e.members, ['age', 'gap']);
  }
  assert.deepEqual(w.state('platform')!.entries['config:bundle']!.rule, 'config:bundle:age');
  // A rise lands at P1 or P2: without HEALTH_MENTION the red run is the alarm, never a comment on the public board.
  assert.equal(w.entry('config:bundle')!.notified, 'P1');
  assert.equal(w.comments.length, 1, 'the P3 entry comment only');
});

test('inhibition: an open feed:freshness mutes a new feed source until it resolves; the gateway gfz entry mutes feed:source:geofon', () => {
  const w = new World();
  const stale = f('feed:freshness', { text: 'the v1 manifest is 35 min old' });
  const r1 = w.run('2026-10-21T10:07:00Z', { feed: [stale, tmd()] });
  assert.equal(w.entry('feed:source:tmd')!.open, true);
  assert.deepEqual(w.entry('feed:source:tmd')!.muted, { by: 'inhibited', note: 'inhibited by feed:freshness' });
  assert.equal(r1.comments.length, 0);
  assert.equal(r1.exitCode, 1, 'the freshness P2');
  const r2 = w.run('2026-10-21T10:22:00Z', { feed: [tmd()] });
  assert.equal(w.entry('feed:freshness'), undefined);
  assert.equal(r2.comments.length, 1);
  assert.match(r2.comments[0]!.body, /`feed:source:tmd`/);

  const g = new World();
  const geofon = f('feed:source:core', { id: 'geofon', severity: 'P3', sinceMs: T('2026-10-21T11:00:00Z'), members: ['fetch'], text: 'geofon fetch failing for 3.1 h' });
  const r = g.run('2026-10-21T14:07:00Z', { alerts: [gfz('P3', T('2026-10-21T12:50:00Z'))], feed: [geofon] });
  assert.deepEqual(g.entry('feed:source:geofon')!.muted, { by: 'inhibited', note: 'inhibited by alerts:provider:gfz' });
  assert.deepEqual(r.comments.map((c) => c.board), ['alerts']);
  // A gfz finding below its line (P4, entry not open) inhibits nothing.
  const h = new World();
  const r3 = h.run('2026-10-21T14:07:00Z', { alerts: [gfz('P4', T('2026-10-21T13:50:00Z'))], feed: [geofon] });
  assert.equal(h.entry('feed:source:geofon')!.muted, null);
  assert.deepEqual(r3.comments.map((c) => c.board), ['feed']);
});

test('silences: parseSilences, a silenced key gets no comment, a rise lifts it, an expired one posts the pending comment, red is untouched', () => {
  const now = T('2026-10-21T12:00:00Z');
  const parsed = parseSilences(' feed:source:tmd=2026-10-30,known TMD chain; alerts:provider:*=2026-10-21T18:00Z,maintenance, planned;bad;x:y=2026-02-30,z;*=2026-10-30,all;feed:size=2026-10-01,old;', now);
  assert.deepEqual(parsed.silences, [
    { pattern: 'feed:source:tmd', untilMs: T('2026-10-31T00:00:00Z'), reason: 'known TMD chain', spec: 'feed:source:tmd=2026-10-30,known TMD chain' },
    { pattern: 'alerts:provider:*', untilMs: T('2026-10-21T18:00:00Z'), reason: 'maintenance, planned', spec: 'alerts:provider:*=2026-10-21T18:00Z,maintenance, planned' },
  ]);
  assert.equal(parsed.errors.length, 4);
  assert.match(parsed.errors[0]!, /"bad": not key=until,reason/);
  assert.match(parsed.errors[1]!, /until must be YYYY-MM-DD/);
  assert.match(parsed.errors[2]!, /not \* alone/);
  assert.match(parsed.errors[3]!, /expired at 2026-10-02 00:00Z/);
  const many = parseSilences(Array.from({ length: MAX_SILENCES + 2 }, (_, i) => `walks:history:s${i}=2026-12-01`).join(';'), now);
  assert.equal(many.silences.length, MAX_SILENCES);
  assert.equal(many.errors.length, 2);
  assert.deepEqual(parseSilences(undefined, now), { silences: [], errors: [] });

  // A silenced key: no comment, muted, and the comment is due once the silence expires.
  const w = new World();
  const short = parseSilences('feed:source:tmd=2026-10-21T12:30Z,chain known', now).silences;
  const r1 = w.run('2026-10-21T12:07:00Z', { feed: [tmd()] }, { silences: short });
  assert.equal(r1.comments.length, 0);
  assert.equal(w.entry('feed:source:tmd')!.muted?.by, 'silenced');
  assert.match(w.entry('feed:source:tmd')!.muted!.note, /silenced until 2026-10-21 12:30Z: chain known/);
  assert.equal(w.run('2026-10-21T12:22:00Z', { feed: [tmd()] }, { silences: short }).comments.length, 0);
  const r3 = w.run('2026-10-21T12:37:00Z', { feed: [tmd()] }, { silences: short });
  assert.equal(r3.comments.length, 1, 'the expired silence posts the pending entry comment');
  assert.equal(w.entry('feed:source:tmd')!.muted, null);

  // A rise above the silenced severity lifts the silence; a silence never stops red.
  const v = new World();
  const all = parseSilences('config:bundle=2026-11-30,owner knows;feed:freshness=2026-11-30,owner knows', now).silences;
  const age = (severity: Severity): Finding => f('config:bundle:age', { severity, text: `the config copy is old (${severity})` });
  const a = v.run('2026-10-22T20:40:00Z', { platform: [age('P3')] }, { silences: all });
  assert.equal(a.comments.length, 0);
  assert.deepEqual(v.entry('config:bundle')!.silence, { spec: 'config:bundle=2026-11-30,owner knows', severity: 'P3' });
  const b = v.run('2026-10-27T20:40:00Z', { platform: [age('P2')], feed: [f('feed:freshness', { text: 'v1 manifest 40 min old' })] }, { silences: all });
  assert.equal(v.entry('config:bundle')!.muted, null, 'lifted by the rise');
  // It was never announced while silenced, so the P2 is announced like a new one: without HEALTH_MENTION, by the red
  // run alone, not a comment.
  assert.equal(b.comments.length, 0);
  assert.equal(v.entry('config:bundle')!.notified, 'P2');
  assert.equal(v.entry('feed:freshness')!.muted?.by, 'silenced');
  assert.equal(b.exitCode, 1, 'silences never stop red');
  const c = v.run('2026-11-11T20:40:00Z', { platform: [age('P1')] }, { silences: all });
  assert.equal(c.comments.length, 0, 'a later rise is silent too: the red run announces it');
  assert.equal(c.exitCode, 1);
  assert.equal(v.entry('config:bundle')!.notified, 'P1');
});

test('shadow rules: the canary, provider-silent, latency and feed:systemic log would-notify once, never a comment, a red run or a ping', () => {
  const w = new World();
  const shadow = (): Findings => ({
    alerts: [
      f('alerts:canary', { sinceMs: T('2026-10-21T09:45:00Z'), text: 'USGS us7000abcd M4.6 is 20 min old; lastEvent 3.0 h old' }),
      f('alerts:provider-silent', { id: 'gfz', severity: 'P3', text: 'gfz watermark 13.0 h old' }),
    ],
    feed: [f('feed:systemic', { severity: 'P2', members: ['usgs', 'emsc'], text: 'usgs and emsc failing for 31 min' })],
  });
  for (const iso of ['2026-10-21T10:07:00Z', '2026-10-21T10:22:00Z']) {
    const r = w.run(iso, shadow());
    assert.equal(r.exitCode, 0);
    assert.deepEqual(r.comments, []);
    assert.deepEqual(r.labels.feed, ['health-board', 'health:ok']);
    assert.ok(r.annotations.some((a) => a.startsWith('::notice title=P4 alerts%3Acanary::')));
    assert.ok(r.annotations.some((a) => a.startsWith('::notice title=P2 feed%3Asystemic::')));
  }
  const would = BOARD_IDS.flatMap((b) => w.state(b)?.log ?? []).filter((x) => x.event === 'would-notify').map((x) => x.key).sort();
  assert.deepEqual(would, ['alerts:canary', 'alerts:provider-silent:gfz', 'feed:systemic']);
  assert.equal(w.state('alerts')!.days['2026-10-21']!.would, 2);
  assert.match(w.bodies.feed!, /### Shadow rules \(log only\)\n\n\| Sev \| Key \| Since \| Condition \|\n\|---\|---\|---\|---\|\n\| P2 \| `feed:systemic` \|/);
  w.run('2026-10-21T10:37:00Z', {});
  assert.deepEqual(w.state('feed')!.log.map((x) => x.event), ['open', 'would-notify'], 'feed:systemic resolves only after 30 min below its lines');
  w.run('2026-10-21T10:52:00Z', {});
  assert.deepEqual(w.state('feed')!.log.map((x) => x.event), ['open', 'would-notify', 'would-resolve']);
  assert.deepEqual(w.state('alerts')!.log.map((x) => `${x.key} ${x.event}`), [
    'alerts:canary open',
    'alerts:provider-silent:gfz open',
    'alerts:provider-silent:gfz would-notify',
    'alerts:canary would-notify',
    'alerts:canary would-resolve',
    'alerts:provider-silent:gfz would-resolve',
  ]);

  // latency: a P4 sample per run over the line; would-notify on the 4th of 8.
  const v = new World();
  const slow = f('alerts:latency', { id: 'emsc', severity: 'P4', text: 'emsc latency 3400 ms' });
  for (const [i, iso] of every15('2026-10-21T10:07:00Z', '2026-10-21T10:52:00Z').entries()) {
    const r = v.run(iso, { alerts: [slow] });
    assert.equal(v.entry('alerts:latency:emsc')!.open, i === 3, iso);
    assert.equal(r.exitCode, 0);
  }
  assert.deepEqual(v.state('alerts')!.log.map((x) => x.event), ['open', 'would-notify']);
});

test('never red: one external agency at P1 and the watcher stay green', () => {
  const w = new World();
  const r = w.run('2026-10-21T10:07:00Z', { alerts: [f('alerts:provider:usgs', { severity: 'P1', sinceMs: T('2026-10-21T09:30:00Z'), text: 'hand-built P1' })] });
  assert.equal(w.entry('alerts:provider:usgs')!.open, true);
  assert.equal(r.exitCode, 0);
  const watcher = f('watcher', { id: 'cf-usage', severity: 'P1', text: 'the analytics token was refused' });
  w.run('2026-10-21T10:22:00Z', { alerts: [watcher] });
  const r2 = w.run('2026-10-21T10:37:00Z', { alerts: [watcher] });
  assert.equal(w.entry('watcher:cf-usage')!.open, true);
  assert.equal(r2.exitCode, 0);
  assert.deepEqual(r2.labels.platform, ['health-board', 'health:p1'], 'the label still shows it');
});

test('a missing evaluator: watcher:evaluator:<e> confirms over 2 runs, its entries freeze, health-watchdog fails on dispatched runs only', () => {
  const w = new World();
  w.run('2026-10-21T10:07:00Z', { feed: [tmd()] });
  assert.equal(w.entry('feed:source:tmd')!.open, true);
  const r1 = w.run('2026-10-21T10:22:00Z', { feed: null }, { missing: { feed: 'feed.json is unreadable: Unexpected end of JSON input' } });
  const watcher = w.entry('watcher:evaluator:feed')!;
  assert.equal(watcher.open, false);
  assert.equal(watcher.pending, 'confirming 1/2');
  assert.equal(watcher.evaluator, null);
  assert.match(watcher.text, /the feed evaluator produced no findings this run \(feed\.json is unreadable: Unexpected end of JSON input\)/);
  const t1 = w.entry('feed:source:tmd')!;
  assert.equal(t1.absentRuns, 0, 'frozen: not counted as absent');
  assert.match(t1.frozen ?? '', /the feed findings are missing/);
  assert.equal(r1.exitCode, 0);
  const r2 = w.run('2026-10-21T10:37:00Z', { feed: null }, { eventName: 'schedule' });
  assert.equal(w.entry('watcher:evaluator:feed')!.open, true);
  assert.deepEqual(r2.comments.map((c) => c.board), ['platform']);
  assert.match(r2.comments[0]!.body, /\*\*P3 · `watcher:evaluator:feed`\*\* watcher fault — /);
  assert.equal(r2.exitCode, 0, 'the watcher is never red');
  w.run('2026-10-21T10:52:00Z', { feed: [] });
  assert.equal(w.entry('watcher:evaluator:feed'), undefined, 'resolved');
  assert.equal(w.entry('feed:source:tmd'), undefined, 'judged again: absent, resolved');
  // An invalid document counts as missing too.
  const v = new World();
  const bad = { ...findingsDocument({ evaluator: 'feed', generatedAtMs: T('2026-10-21T10:06:30Z'), findings: [] }), findings: [{ key: 'feed:size' }] };
  const rv = v.apply(T('2026-10-21T10:07:00Z'), [...v.docs(T('2026-10-21T10:07:00Z'), { feed: null }), bad]);
  assert.match(v.entry('watcher:evaluator:feed')!.text, /invalid findings document: finding 0 \(feed:size\)/);
  assert.equal(rv.evaluators.feed.state, 'missing');
});

test('the selftest: red, no board row, and without HEALTH_MENTION no comment', () => {
  const s = new World();
  const st = s.run('2026-11-01T09:17:00Z', { alerts: [f('alerts:selftest', { text: 'forced by the selftest: this run must be red' })] });
  assert.equal(st.exitCode, 1);
  assert.deepEqual(st.comments, [], 'no mention configured: the red run alone (as before 2026-11-19)');
  for (const b of BOARD_IDS) assert.deepEqual(st.state[b]!.entries, {}, `${b}: no board row`);
  assert.equal(s.state('alerts')!.lastSelftestMs, T('2026-11-01T09:17:00Z'), 'recorded, on every board');
  assert.equal(s.state('platform')!.lastSelftestMs, T('2026-11-01T09:17:00Z'));
  assert.match(s.bodies.alerts!, /Last selftest \(the forced P1 that proves the red run\): 2026-11-01 09:17Z\./);
  assert.ok(st.annotations.includes('::error title=P1 alerts%3Aselftest::forced by the selftest: this run must be red'));
  assert.match(st.summary, /\*\*Run verdict: red\*\*: the selftest/);
});

// --- GitHub Mobile mentions (owner decision 2026-11-19: Healthchecks.io dropped): with HEALTH_MENTION, a P1/P2 that
// opens, rises or escalates is announced by a board comment whose first line @mentions the owner ---

const ME = { mention: 'nickaroot' };

test('mentions: a P1/P2 that opens gets one mentioning comment per transition; a P3 in the same run shares it unmentioned', () => {
  const w = new World();
  const r = w.run('2026-10-21T10:07:00Z', { alerts: [f('alerts:degraded', { text: 'ladder active' }), f('alerts:provider:usgs', { sinceMs: T('2026-10-21T09:30:00Z'), text: 'usgs ok:false' })], platform: [f('platform:api', { text: 'api down: HTTP 522' })] }, ME);
  assert.equal(r.exitCode, 1, 'a mention changes no verdict');
  assert.deepEqual(r.comments.map((c) => [c.board, c.mention]), [['alerts', true], ['platform', true]]);
  const [alerts, platform] = r.comments.map((c) => c.body.split('\n\n'));
  // The first line is what GitHub Mobile shows: the owner, the severity, the key; only the P1/P2 is in it.
  assert.equal(alerts![0], '@nickaroot P1 `alerts:degraded` opened');
  assert.match(alerts![1]!, /^\*\*P1 · `alerts:degraded`\*\* degradation ladder active — ladder active \(since 2026-10-21 10:07Z, 0 s\)$/);
  assert.match(alerts![2]!, /^\*\*P3 · `alerts:provider:usgs`\*\* /);
  assert.match(alerts![3]!, /^Run: https:\/\/github\.com\/TheShelterApp\/earthquakes-feed\/actions\/runs\/\d+$/);
  assert.equal(platform![0], '@nickaroot P2 `platform:api` opened');
  assert.deepEqual(r.comments[0]!.keys.map((k) => [k.key, k.notified, k.mentioned]), [['alerts:degraded', null, false], ['alerts:provider:usgs', null, false]]);
  assert.equal(w.entry('alerts:degraded')!.mentioned, true);
  assert.equal(w.entry('alerts:provider:usgs')!.mentioned, false, 'a P3 is never a push');
  assert.deepEqual(w.state('alerts')!.days['2026-10-21'], { red: 1, comments: 1, mentions: 1, would: 0 });
  assert.deepEqual(w.state('alerts')!.log.filter((x) => x.event === 'mention' || x.event === 'notify').map((x) => `${x.key} ${x.event}`), ['alerts:degraded mention', 'alerts:provider:usgs notify']);
  assert.match(r.summary, /\*\*Comments:\*\* alerts \(2 item\(s\), mentions the owner\), platform \(1 item\(s\), mentions the owner\)/);
  // Still open on the next runs: nothing new, no second push (one mention per key per transition, not per run).
  for (const iso of every15('2026-10-21T10:22:00Z', '2026-10-21T11:22:00Z')) {
    const again = w.run(iso, { alerts: [f('alerts:degraded', { text: 'ladder active' })], platform: [f('platform:api', { text: 'api down: HTTP 522' })] }, ME);
    assert.deepEqual(again.comments, [], iso);
  }
});

test('mentions: a rise into P1/P2 and a P2 promoted to P1 mention again; each later run is quiet', () => {
  const w = new World();
  const age = (severity: Severity): Finding => f('config:bundle:age', { severity, text: `the config copy is old (${severity})` });
  const p3 = w.run('2026-10-22T20:40:00Z', { platform: [age('P3')] }, ME);
  assert.equal(p3.comments.length, 1);
  assert.equal(p3.comments[0]!.mention, false, 'the P3 entry: an ordinary comment');
  assert.ok(!p3.comments[0]!.body.includes('@nickaroot'));
  const p2 = w.run('2026-10-27T20:40:00Z', { platform: [age('P2')] }, { ...ME, livenessSaid: true });
  assert.deepEqual(p2.comments.map((c) => c.body.split('\n\n')[0]), ['@nickaroot P2 `config:bundle` rose from P3']);
  assert.match(p2.comments[0]!.body, /\*\*P2 · `config:bundle`\*\* config bundle old — rose from P3: the config copy is old \(P2\) \(since 2026-10-22 20:40Z, 5\.0 d\)/);
  // Five days without a run in this replay (the liveness check said so): the same comment says health runs again.
  assert.match(p2.comments[0]!.body, /\n\n\*\*Health runs again\*\* — /);
  assert.deepEqual(w.run('2026-10-27T20:55:00Z', { platform: [age('P2')] }, ME).comments, []);
  const p1 = w.run('2026-11-11T20:40:00Z', { platform: [age('P1')] }, ME);
  assert.equal(p1.comments[0]!.body.split('\n\n')[0], '@nickaroot P1 `config:bundle` rose from P2');
  assert.deepEqual(w.run('2026-11-11T20:55:00Z', { platform: [age('P1')] }, ME).comments, []);

  // status.json unreadable: P2 on its second run (mentioned), P1 after 60 min open (mentioned once more).
  const v = new World();
  const unreadable = f('alerts:status:unreadable', { text: 'status.json: HTTP 522 after 3 tries' });
  const pushes: string[] = [];
  for (const iso of every15('2026-10-21T10:07:00Z', '2026-10-21T11:52:00Z')) for (const c of v.run(iso, { alerts: [unreadable] }, ME).comments) pushes.push(`${iso.slice(11, 16)} ${c.body.split('\n\n')[0]}`);
  assert.deepEqual(pushes, ['10:22 @nickaroot P2 `alerts:status:unreadable` opened', '11:22 @nickaroot P1 `alerts:status:unreadable` rose from P2']);
});

test('mentions: an escalation while P1/P2 mentions; a P2 already past its line on entry gets one item and one push', () => {
  const w = new World();
  const since = T('2026-10-09T02:01:00Z');
  const open = w.run('2026-10-09T04:07:00Z', { feed: [tmd('P2', since)] }, ME);
  assert.equal(open.comments[0]!.body.split('\n\n')[0], '@nickaroot P2 `feed:source:tmd` opened');
  assert.equal(open.exitCode, 0, 'one external source is never red, but a P2 still pushes');
  const esc = w.run('2026-10-10T02:07:00Z', { feed: [tmd('P2', since)] }, ME);
  assert.equal(esc.comments[0]!.body.split('\n\n')[0], '@nickaroot P2 `feed:source:tmd` open past 24.0 h');
  assert.match(esc.comments[0]!.body, /\*\*P2 · `feed:source:tmd`\*\* feed source failing with a definite error — open for 24\.1 h: /);
  assert.deepEqual(w.run('2026-10-10T02:22:00Z', { feed: [tmd('P2', since)] }, ME).comments, [], 'escalates once');

  const v = new World();
  const late = v.run('2026-10-10T10:07:00Z', { feed: [tmd('P2', since)] }, ME);
  const lines = late.comments[0]!.body.split('\n\n');
  assert.deepEqual([lines[0], lines.length], ['@nickaroot P2 `feed:source:tmd` opened', 3]);
  assert.match(lines[1]!, /; past its 24\.0 h escalation line$/);
});

test('mentions: a mentioned P1/P2 that resolves gets one item without a mention; an unmentioned one resolves silently', () => {
  const w = new World();
  w.run('2026-10-21T10:07:00Z', { alerts: [f('alerts:policy', { text: 'fallback policy' })] }, ME);
  const done = w.run('2026-10-21T10:22:00Z', {}, ME);
  assert.equal(done.comments.length, 1);
  assert.equal(done.comments[0]!.mention, false);
  assert.match(done.comments[0]!.body, /^\*\*Resolved · `alerts:policy`\*\* compiled fallback policy — the P1 is over after 15 min \(since 2026-10-21 10:07Z\)\n\nRun: /);
  assert.ok(!done.comments[0]!.body.includes('@'));
  assert.deepEqual(w.state('alerts')!.days['2026-10-21'], { red: 1, comments: 2, mentions: 1, would: 0 });
  assert.equal(w.entry('alerts:policy'), undefined);
  // A new episode is mentioned again, and resolves with an item again.
  assert.equal(w.run('2026-10-21T11:07:00Z', { alerts: [f('alerts:policy', { text: 'fallback policy' })] }, ME).comments[0]!.body.split('\n\n')[0], '@nickaroot P1 `alerts:policy` opened');
  assert.match(w.run('2026-10-21T11:22:00Z', {}, ME).comments[0]!.body, /^\*\*Resolved · `alerts:policy`\*\*/);

  // Opened without HEALTH_MENTION, it was never mentioned: setting the variable later announces nothing about it.
  const v = new World();
  v.run('2026-10-21T10:07:00Z', { alerts: [f('alerts:policy', { text: 'fallback policy' })] });
  assert.deepEqual(v.run('2026-10-21T10:22:00Z', { alerts: [f('alerts:policy', { text: 'fallback policy' })] }, ME).comments, []);
  assert.deepEqual(v.run('2026-10-21T10:37:00Z', {}, ME).comments, [], 'never mentioned: resolves silently');

  // A silence in force when it resolves holds the item back (a silence mutes every comment of the key).
  const s = new World();
  s.run('2026-10-21T10:07:00Z', { alerts: [f('alerts:policy', { text: 'fallback policy' })] }, ME);
  const silences = parseSilences('alerts:policy=2026-10-22,known', T('2026-10-21T10:10:00Z')).silences;
  assert.deepEqual(s.run('2026-10-21T10:22:00Z', {}, { ...ME, silences }).comments, []);
});

test('mentions: a silence holds the push back until it ends; a shadow P2 and a frozen row never mention', () => {
  const now = T('2026-10-21T10:00:00Z');
  const w = new World();
  const short = parseSilences('platform:api=2026-10-21T10:30Z,deploy in progress', now).silences;
  const api = f('platform:api', { text: 'api down: HTTP 522' });
  assert.deepEqual(w.run('2026-10-21T10:07:00Z', { platform: [api] }, { ...ME, silences: short }).comments, []);
  assert.equal(w.entry('platform:api')!.muted?.by, 'silenced');
  assert.equal(w.entry('platform:api')!.notified, null, 'still due');
  assert.deepEqual(w.run('2026-10-21T10:22:00Z', { platform: [api] }, { ...ME, silences: short }).comments, []);
  const after = w.run('2026-10-21T10:37:00Z', { platform: [api] }, { ...ME, silences: short });
  assert.equal(after.comments[0]!.body.split('\n\n')[0], '@nickaroot P2 `platform:api` opened', 'the silence ended');

  const v = new World();
  for (const iso of ['2026-10-21T10:07:00Z', '2026-10-21T10:22:00Z']) {
    const r = v.run(iso, { feed: [f('feed:systemic', { severity: 'P2', members: ['usgs', 'emsc'], text: 'usgs and emsc failing for 31 min' })] }, ME);
    assert.deepEqual(r.comments, [], `${iso}: a shadow rule only logs would-notify`);
  }

  // A P1 that opens while its evaluator is missing cannot be judged: frozen rows announce nothing.
  const x = new World();
  x.run('2026-10-21T10:07:00Z', { alerts: [f('alerts:degraded', { text: 'ladder active' })] });
  const frozen = x.run('2026-10-21T10:22:00Z', { alerts: null }, ME);
  assert.ok(frozen.comments.every((c) => !c.body.includes('alerts:degraded')));
});

test('mentions: the selftest mentions on the alert-pipeline board (it proves the push path), once per selftest run', () => {
  const s = new World();
  const st = s.run('2026-11-01T09:17:00Z', { alerts: [f('alerts:selftest', { text: 'forced by the selftest: this run must be red' })] }, ME);
  assert.equal(st.exitCode, 1);
  assert.deepEqual(st.comments.map((c) => [c.board, c.mention, c.keys]), [['alerts', true, []]]);
  const lines = st.comments[0]!.body.split('\n\n');
  assert.equal(lines[0], '@nickaroot P1 `alerts:selftest` (the selftest)');
  assert.match(lines[1]!, /^\*\*P1 · `alerts:selftest`\*\* selftest — forced by the selftest: this run must be red: this comment proves the push path, and the red run the email; nothing to do$/);
  for (const b of BOARD_IDS) assert.deepEqual(st.state[b]!.entries, {}, `${b}: still no board row`);
  assert.equal(s.state('alerts')!.days['2026-11-01']!.mentions, 1);
  // A rerun of the same documents is a replay: no second comment.
  assert.deepEqual(s.apply(T('2026-11-01T09:20:00Z'), s.lastDocs, ME).comments, []);
});

test('mentions: a HEALTH_MENTION that is set but names no user is watcher:mention (a P3 on its second run); the selftest says the push is not proven', () => {
  const bad = { mentionError: 'HEALTH_MENTION "nickar00t" is no GitHub account: no one is mentioned' };
  const w = new World();
  const first = w.run('2026-10-21T10:07:00Z', {}, bad);
  assert.deepEqual(first.comments, [], 'P4 on its first run (a watcher confirms on two)');
  assert.equal(w.entry('watcher:mention')!.severity, 'P4');
  const second = w.run('2026-10-21T10:22:00Z', {}, bad);
  assert.equal(second.exitCode, 0, 'a watcher fault is never red');
  assert.deepEqual(second.comments.map((c) => [c.board, c.mention]), [['platform', false]]);
  assert.match(second.comments[0]!.body, /^\*\*P3 · `watcher:mention`\*\* watcher fault — HEALTH_MENTION "nickar00t" is no GitHub account: no one is mentioned; the P1\/P2 transitions, the selftest and the liveness check push nothing to GitHub Mobile until HEALTH_MENTION is the owner's user login \(or deleted\)/);
  // Fixed (or deleted): it resolves like any watcher fault.
  for (const iso of ['2026-10-21T10:37:00Z', '2026-10-21T10:52:00Z', '2026-10-21T11:07:00Z', '2026-10-21T11:22:00Z']) w.run(iso, {}, ME);
  assert.notEqual(w.entry('watcher:mention')?.open, true, 'resolved');
  // Unset is no fault.
  const u = new World();
  u.run('2026-10-21T10:07:00Z', {});
  u.run('2026-10-21T10:22:00Z', {});
  assert.equal(u.entry('watcher:mention'), undefined);

  const st = new World().run('2026-11-01T09:17:00Z', { alerts: [f('alerts:selftest', { text: 'forced by the selftest: this run must be red' })] }, bad);
  assert.equal(st.exitCode, 1);
  assert.deepEqual(st.comments, [], 'nothing to push to');
  assert.ok(st.annotations.includes('::error title=Selftest push not proven::the selftest mentions no one, so the GitHub Mobile push path is NOT proven: HEALTH_MENTION "nickar00t" is no GitHub account: no one is mentioned'));
  assert.ok(!new World().run('2026-11-01T09:17:00Z', { alerts: [f('alerts:selftest', { text: 'forced' })] }, ME).annotations.some((a) => a.includes('Selftest push not proven')));
});

test('liveness: a previous reconcile over 45 min old is a warning; "Health runs again" answers the liveness check\'s outage comment, mentioned or not', () => {
  const w = new World();
  w.run('2026-10-21T10:07:00Z', {}, ME);
  const ok = w.run('2026-10-21T10:52:00Z', {}, ME);
  assert.ok(!ok.annotations.some((a) => a.includes('Health liveness')), '45 min exactly is not over the line');
  const late = w.run('2026-10-21T11:38:00Z', {}, ME);
  assert.ok(late.annotations.includes('::warning title=Health liveness::the previous health run reconciled at 2026-10-21 10:52Z, 46 min before this one (over 45 min: health missed its dispatches)'));
  assert.match(late.summary, /\*\*Liveness:\*\* the previous health run reconciled at 2026-10-21 10:52Z, 46 min/);
  assert.deepEqual(late.comments, [], 'under 90 min: no comment');
  const dead = w.run('2026-10-21T13:38:00Z', {}, { ...ME, livenessSaid: true });
  assert.deepEqual(dead.comments.map((c) => [c.board, c.mention]), [['platform', false]]);
  assert.match(dead.comments[0]!.body, /^\*\*Health runs again\*\* — the previous health run reconciled at 2026-10-21 11:38Z, 2\.0 h before this one \(the liveness line is 90 min\)/);
  assert.ok(!dead.comments[0]!.body.includes('@'));
  assert.equal(HEALTH_DEAD_MS, 2 * HEALTH_STALE_MS);
  // Without HEALTH_MENTION the outage comment still went out (unmentioned), so it is answered too.
  const v = new World();
  v.run('2026-10-21T10:07:00Z', {});
  const plain = v.run('2026-10-21T13:07:00Z', {}, { livenessSaid: true });
  assert.deepEqual(plain.comments.map((c) => c.board), ['platform']);
  assert.ok(plain.annotations.some((a) => a.startsWith('::warning title=Health liveness::')));
  // No outage comment (the check was silenced, health.yml was off on purpose, or it never got that far): no answer.
  const u = new World();
  u.run('2026-10-21T10:07:00Z', {}, ME);
  assert.deepEqual(u.run('2026-10-21T13:07:00Z', {}, { ...ME, livenessSaid: false }).comments, []);
  // The comments could not be read (null): the gap alone, over 90 min.
  const n = new World();
  n.run('2026-10-21T10:07:00Z', {});
  assert.deepEqual(n.run('2026-10-21T11:30:00Z', {}, { livenessSaid: null }).comments, [], '83 min: under the line');
  assert.deepEqual(n.run('2026-10-21T13:07:00Z', {}, { livenessSaid: null }).comments.map((c) => c.board), ['platform']);
  // The first run of all has no previous run to measure.
  assert.ok(!new World().run('2026-10-21T10:07:00Z', {}, ME).annotations.some((a) => a.includes('Health liveness')));
});

test('outageSaid / lastReconciledMs: the bot\'s outage marker since the last reconcile; the boards\' newest updatedMs', () => {
  const since = T('2026-10-21T10:00:00Z');
  const bot = { login: BOT_LOGIN };
  const said = (c: unknown): boolean => outageSaid([c], since);
  assert.equal(outageMarker(T('2026-10-21T10:00:00Z')), `<!-- health-liveness v1 outage=${T('2026-10-21T10:00:00Z')} -->`);
  assert.equal(outageMarker('5 --> x'), '<!-- health-liveness v1 outage=5x -->', 'nothing can close the marker early');
  assert.equal(said({ body: `x\n\n${outageMarker(since)}`, user: bot, created_at: '2026-10-21T11:31:00Z' }), true);
  assert.equal(said({ body: `x\n\n${outageMarker(12)}`, user: bot }), true, 'any outage marker since the last reconcile is this outage');
  assert.equal(said({ body: `x\n\n${outageMarker(since)}`, user: { login: 'someone' } }), false, 'a copy by a person does not count');
  assert.equal(said({ body: `x\n\n${outageMarker(1)}`, user: bot, created_at: '2026-10-21T09:59:00Z' }), false, 'an earlier outage, answered before the last reconcile');
  assert.equal(said({ body: 'health is down', user: bot }), false, 'no marker');
  assert.equal(outageSaid(null, since), false);
  assert.equal(lastReconciledMs({ alerts: { updatedMs: 5 }, feed: null, platform: { updatedMs: 9 } }), 9);
  assert.equal(lastReconciledMs([{ updatedMs: null }, null]), null);
  assert.equal(lastReconciledMs(null as never), null);
});

test('body: round trip, escaping of untrusted text, a broken marker, and 42 open sources plus 300 log events under the limit', () => {
  const w = new World();
  const nasty = 'x --> y | z @user #12 <img src=x> `tick`';
  const r = w.run('2026-10-21T10:07:00Z', { feed: [f('feed:source:definite', { id: 'tmd', sinceMs: T('2026-10-21T07:50:00Z'), members: ['fetch'], text: nasty })] });
  const body = w.bodies.feed!;
  assert.equal(body.indexOf('-->'), body.lastIndexOf('-->'), 'only the marker ends a comment');
  assert.ok(body.trimEnd().endsWith(' -->'));
  assert.match(body, /x --&gt; y \\\| z @​user #​12 &lt;img src=x&gt; tick/);
  assert.match(r.comments[0]!.body, /x --&gt; y \\\| z @​user #​12 &lt;img src=x&gt; tick/);
  assert.equal(w.entry('feed:source:tmd')!.text, 'x --> y | z @user #12 <img src=x> tick', 'the state keeps the text (only backticks stripped)');
  assert.equal(markdownText('a|b@c#1<d>'), 'a\\|b@​c#​1&lt;d&gt;');
  assert.equal(markdownText('#x stays'), '#x stays');

  const state = w.state('feed')!;
  assert.deepEqual(parseBoardState(renderBody('feed', state), 'feed'), state);
  assert.equal(parseBoardState(body, 'alerts'), null, 'a wrong board');
  assert.equal(parseBoardState(body.replace('"v":1', '"v":2'), 'feed'), null, 'a wrong version');
  assert.equal(parseBoardState(body.replace(/ -->\n$/, '\n'), 'feed'), null, 'an unterminated marker');
  assert.equal(parseBoardState(body.replace('{"v":1', '{"v":1,,'), 'feed'), null, 'broken JSON');
  assert.equal(parseBoardState('no marker here', 'feed'), null);
  assert.equal(parseBoardState(null), null);
  // A hand edit that breaks one entry drops only that entry.
  const edited = parseBoardState(body.replace('"rule":"feed:source:definite"', '"rule":"no-such-rule"'), 'feed')!;
  assert.deepEqual(Object.keys(edited.entries), []);

  // 42 open sources with long texts, plus a full state log: the body still fits and every row stays.
  const ids = Array.from({ length: 42 }, (_, i) => `source${String(i).padStart(2, '0')}`);
  const big = ids.map((id) => f('feed:source', { id, members: ['fetch', 'silent'], sinceMs: T('2026-10-20T10:00:00Z'), text: `${id} fetch failing: ${'a long upstream error message '.repeat(12)}` }));
  const v = new World();
  v.run('2026-10-21T10:07:00Z', { feed: big });
  const prev = v.prev();
  prev.feed!.log = Array.from({ length: LOG_MAX_EVENTS }, (_, i) => ({ ms: T('2026-10-21T10:07:00Z') - (LOG_MAX_EVENTS - i) * MIN, key: ids[i % 42]!, event: 'notify' as const, severity: 'P3' as const }));
  v.bodies.feed = renderBody('feed', prev.feed!);
  const out = v.run('2026-10-21T10:22:00Z', { feed: big });
  assert.ok(renderBody('feed', prev.feed!).length > MAX_BODY_CHARS, 'unshrunk, it would not fit');
  assert.ok(out.bodies.feed!.length <= MAX_BODY_CHARS, `${out.bodies.feed!.length}`);
  assert.equal(Object.values(out.state.feed!.entries).filter((e) => e.open).length, 42);
  assert.ok(out.state.feed!.log.length < LOG_MAX_EVENTS, 'the oldest state log events went first');
  assert.match(out.bodies.feed!, /\d+ event\(s\) are kept in the state only\.|older event\(s\) are kept in the state only\./);
});

test('labels follow the worst open severity; the 7-day counts and the log drop what is older than 7 days', () => {
  const w = new World();
  assert.deepEqual(w.run('2026-10-21T10:07:00Z', { feed: [tmd()] }).labels.feed, ['health-board', 'health:p3']);
  assert.deepEqual(w.run('2026-10-21T10:22:00Z', { feed: [tmd(), f('feed:freshness', { text: 'stale' })] }).labels.feed, ['health-board', 'health:p2']);
  const r = w.run('2026-10-21T10:37:00Z', { alerts: [f('alerts:policy', { text: 'fallback policy' })] });
  assert.deepEqual(r.labels, { alerts: ['health-board', 'health:p1'], feed: ['health-board', 'health:ok'], platform: ['health-board', 'health:ok'] });

  const prev = w.prev();
  prev.feed!.days = { '2026-10-10': { red: 9, comments: 9, mentions: 9, would: 9 }, '2026-10-15': { red: 1, comments: 2, mentions: 3, would: 4 }, ...prev.feed!.days };
  prev.feed!.log = [{ ms: T('2026-10-14T10:00:00Z'), key: 'feed:source:old', event: 'open', severity: 'P3' }, ...prev.feed!.log];
  w.bodies.feed = renderBody('feed', prev.feed!);
  w.run('2026-10-21T10:52:00Z', {});
  const days = w.state('feed')!.days;
  assert.deepEqual(Object.keys(days), ['2026-10-15', '2026-10-21']);
  assert.ok(w.state('feed')!.log.every((x) => x.ms >= T('2026-10-14T10:52:00Z')));
  // Today: the freshness P2 was red once, tmd got its comment, nothing mentioned (no HEALTH_MENTION); plus 10-15.
  assert.match(w.bodies.feed!, /\| Day \(UTC\) \| Red runs \| Comments \| Mentions \| Shadow would-notify \|/);
  assert.match(w.bodies.feed!, /\| 2026-10-21 \| 1 \| 1 \| 0 \| 0 \|\n\| 2026-10-15 \| 1 \| 2 \| 3 \| 4 \|\n\| \*\*7 days\*\* \| 2 \| 3 \| 3 \| 4 \|/);
  assert.ok(!w.bodies.feed!.includes('2026-10-10'));
  assert.ok(!w.bodies.feed!.includes('feed:source:old'));
  assert.match(w.bodies.feed!, /Mentions count the comments that mentioned HEALTH_MENTION/);
  // A state written before 2026-11-19 (Healthchecks' transitions, checks and pings) reads as zero mentions.
  const old = JSON.parse(JSON.stringify(prev.feed)) as Record<string, unknown>;
  old['pings'] = 'skipped';
  old['checks'] = { 'gh-feed': 'fail' };
  old['days'] = { '2026-10-20': { red: 1, comments: 2, transitions: 3, would: 0 } };
  const parsed = parseBoardState(`x\n<!-- health-state v1 ${JSON.stringify(old)} -->\n`, 'feed')!;
  assert.deepEqual(parsed.days, { '2026-10-20': { red: 1, comments: 2, mentions: 0, would: 0 } });
  assert.ok(!('checks' in parsed) && !('pings' in parsed));
});

test('scheduleGate: the fallback cron skips within 20 min of a dispatched run (whatever its status, unless cancelled or skipped); everything else runs', () => {
  const now = T('2026-10-21T15:25:00Z');
  const gate = (o: Partial<Parameters<typeof scheduleGate>[0]>): ReturnType<typeof scheduleGate> =>
    scheduleGate({ eventName: 'schedule', schedule: HEALTH_FALLBACK_CRON, selftestInput: '', dispatchedRuns: [], nowMs: now, ...o });
  const run = (agoMs: number, status = 'in_progress', conclusion: string | null = null): { created_at: string; status: string; conclusion: string | null } => ({ created_at: new Date(now - agoMs).toISOString(), status, conclusion });
  assert.equal(gate({ dispatchedRuns: [run(9 * SEC)] }).run, false);
  assert.equal(gate({ dispatchedRuns: [run(9 * SEC, 'queued')] }).run, false);
  assert.equal(gate({ dispatchedRuns: [run(9 * SEC, 'completed', 'failure')] }).run, false, 'a red run judged');
  assert.equal(gate({ dispatchedRuns: [run(21 * MIN)] }).run, true);
  assert.equal(gate({ dispatchedRuns: [run(SCHEDULE_SKIP_MS - SEC), { created_at: 'garbage' }] }).run, false);
  assert.equal(gate({ dispatchedRuns: null }).run, true);
  assert.equal(gate({ dispatchedRuns: [] }).run, true);
  assert.equal(gate({ eventName: 'workflow_dispatch', dispatchedRuns: [run(0)] }).run, true);
  // A dispatched run that judged nothing does not stand in for the fallback: a pending run that a newer arrival in the
  // `health` concurrency group cancelled (the fallback itself, or the next dispatch), or one that was skipped.
  const cancelled = gate({ dispatchedRuns: [run(3 * MIN, 'completed', 'cancelled'), run(9 * MIN, 'completed', 'skipped'), run(25 * MIN, 'completed', 'success')] });
  assert.equal(cancelled.run, true);
  assert.match(cancelled.reason, /no workflow_dispatch health run \(not cancelled or skipped\) created in the last 20 min/);
  assert.equal(gate({ dispatchedRuns: [run(3 * MIN, 'completed', 'cancelled'), run(12 * MIN, 'completed', 'success')] }).run, false, 'an earlier one that judged still counts');
  assert.deepEqual(gate({ eventName: 'schedule', schedule: SELFTEST_CRON }), { run: true, selftest: true, reason: `schedule '${SELFTEST_CRON}'` });
  assert.equal(gate({ eventName: 'workflow_dispatch', selftestInput: 'true' }).selftest, true);
  assert.equal(gate({ eventName: 'workflow_dispatch', selftestInput: true }).selftest, true);
  assert.equal(gate({ eventName: 'workflow_dispatch', selftestInput: 'false' }).selftest, false);
  assert.equal(SELFTEST_CRON, '17 9 1 * *');
});

test('markdownText: character references, HTML, links, images, mentions, references and addresses stay plain text', () => {
  const Z = '\u200b';
  assert.equal(markdownText('&#64;user &#x40;user &lt;img&gt; &amp;'), '&amp;#64;user &amp;#x40;user &amp;lt;img&amp;gt; &amp;amp;'.replaceAll('#6', `#${Z}6`));
  assert.equal(markdownText('see gh-12, GH-3 and gh-x'), `see gh-${Z}12, GH-${Z}3 and gh-x`);
  assert.equal(markdownText('GitHub.com/o/r/pull/1'), `GitHub.com${Z}/o/r/pull/${Z}1`);
  for (const t of ['o/r/issues/1', 'o/r/pull/1', 'o/r/discussions/1', '/issues/38', '/PULL/154', 'github.com/o/r/pull/1', 'https://github.com/o/r/issues/1', '/pull/1/issues/2']) {
    assert.doesNotMatch(markdownText(t), /\/(issues|pull|discussions)\/\d/i, t);
  }
  assert.equal(markdownText('o/r/issues/12 /PULL/3'), `o/r/issues/${Z}12 /PULL/${Z}3`);
  assert.equal(markdownText('events/2026/12/24.ndjson'), 'events/2026/12/24.ndjson', 'another path with numbers stays as it is');
  assert.equal(markdownText('GHSA-abcd-2345-wxyz, cve-2026-1234'), `GHSA-${Z}abcd-2345-wxyz, cve-${Z}2026-1234`);
  assert.equal(markdownText('[a](x) ![b](y)'), '&#91;a&#93;(x) !&#91;b&#93;(y)');
  assert.equal(markdownText('\\[a] \\| b'), '&#92;&#91;a&#93; &#92;\\| b', 'a backslash of the text escapes nothing, neither ours');
  // The break stands before the slashes and before the dot, so no host name follows a scheme or a "www.".
  assert.equal(markdownText('https://a.example/b HTTPS://C.example http://d.example'), `https:${Z}//a.example/b HTTPS:${Z}//C.example http:${Z}//d.example`);
  assert.equal(markdownText('www.a.example WWW.b.example www'), `www${Z}.a.example WWW${Z}.b.example www`);
  assert.equal(markdownText('a\nb\r\n# c'), 'a b # c');
  for (const t of ['https://github.com/o/r/issues/1', 'x@y.example', '[www.x.example](HTTP://x.example)']) {
    assert.doesNotMatch(markdownText(t), /:\/\/|www\.|@[^\u200b]|github\.com[^\u200b]|[[\]]/i, t);
  }
});

test('boards: a text of 2,000 ampersands fits; the links of the run are written as they are', () => {
  const w = new World();
  const r = w.run('2026-10-21T10:07:00Z', {
    feed: [f('feed:source:definite', { id: 'tmd', sinceMs: T('2026-10-21T07:50:00Z'), members: ['fetch'], text: `${'&'.repeat(2_000)} https://a.example` })],
  });
  assert.ok(w.bodies.feed!.length <= MAX_BODY_CHARS);
  assert.match(w.bodies.feed!, /&amp;&amp;&amp;/);
  assert.ok(w.bodies.feed!.includes(`by run ${runUrl(w.n)}.`));
  assert.ok(r.comments[0]!.body.endsWith(`Run: ${runUrl(w.n)}`), r.comments[0]!.body.slice(-200));
});

test('small helpers: annotation, parseArgs', () => {
  assert.equal(annotation('warning', 'P3 a:b, c', 'line\n100%'), '::warning title=P3 a%3Ab%2C c::line%0A100%25');
  assert.equal(annotation('error', null, 'boards unreadable'), '::error::boards unreadable');
  assert.deepEqual(parseArgs(['--findings-dir', 'findings', '--dry-run']), { gate: false, findingsDir: 'findings', dryRun: true });
  assert.deepEqual(parseArgs(['--gate']), { gate: true, findingsDir: null, dryRun: false });
  assert.throws(() => parseArgs([]), /one of --gate or --findings-dir/);
  assert.throws(() => parseArgs(['--findings-dir']), /needs a value/);
  assert.throws(() => parseArgs(['--gate', '--findings-dir', 'x']), /exclude each other/);
  assert.throws(() => parseArgs(['--nope']), /unknown argument/);
});

test('duplicate findings of one key: the worst severity wins and the members merge', () => {
  const w = new World();
  w.run('2026-10-21T10:07:00Z', {
    alerts: [
      f('alerts:coverage:two', { severity: 'P4', members: ['usgs'], text: 'two failing, under 180 s' }),
      f('alerts:coverage:two', { severity: 'P2', members: ['emsc'], text: 'two failing, 200 s' }),
    ],
  });
  const e = w.entry('alerts:coverage:two')!;
  assert.equal(e.severity, 'P2');
  assert.equal(e.text, 'two failing, 200 s');
  assert.deepEqual(e.members, ['usgs', 'emsc']);
});

// ---------------------------------------------------------------------------------------------------------
// The review fixes of 2026-10-22 (logic review, incident replay, workflow review)

test('a resolved entry starts its samples afresh: one blip after a resolve re-opens nothing and posts nothing', () => {
  // The 2026-10-21 GEOFON replay (a ratio entry, resolved after 4 healthy runs) plus one P4 blip at 16:37.
  const w = new World();
  const since = T('2026-10-21T12:50:00Z');
  for (const iso of every15('2026-10-21T12:52:00Z', '2026-10-21T15:22:00Z')) w.run(iso, { alerts: [gfz(T(iso) - since >= 60 * MIN ? 'P3' : 'P4', since)] });
  for (const iso of every15('2026-10-21T15:37:00Z', '2026-10-21T16:22:00Z')) w.run(iso, {});
  assert.equal(w.entry('alerts:provider:gfz'), undefined, 'resolved: no sample is kept');
  const blip = w.run('2026-10-21T16:37:00Z', { alerts: [gfz('P4', T('2026-10-21T16:36:30Z'))] });
  assert.equal(w.entry('alerts:provider:gfz')!.open, false);
  assert.equal(w.entry('alerts:provider:gfz')!.samples, '1');
  assert.deepEqual(blip.comments, []);
  assert.equal(w.comments.length, 1, 'the one entry comment of the incident');

  // A line entry (USGS 30 min): 6 runs present, resolved after 2 healthy runs, then one blip (was 6 of the last 8).
  const v = new World();
  const S = T('2026-10-05T03:00:00Z');
  const usgs = (nowMs: number, sinceMs = S): Finding => f('alerts:provider:usgs', { severity: nowMs - sinceMs >= 30 * MIN ? 'P3' : 'P4', sinceMs, text: 'usgs ok:false' });
  for (const iso of every15('2026-10-05T03:07:00Z', '2026-10-05T04:22:00Z')) v.run(iso, { alerts: [usgs(T(iso))] });
  v.run('2026-10-05T04:37:00Z', {});
  v.run('2026-10-05T04:52:00Z', {});
  assert.equal(v.entry('alerts:provider:usgs'), undefined);
  const again = v.run('2026-10-05T05:07:00Z', { alerts: [usgs(T('2026-10-05T05:07:00Z'), T('2026-10-05T05:06:00Z'))] });
  assert.equal(v.entry('alerts:provider:usgs')!.open, false);
  assert.deepEqual(again.comments, []);
});

test('the episode start: a streak after a day of blips enters with its own start (no escalation in the same run); one past its line on entry gets one item', () => {
  // GFZ blips once every 90 min for a day (the logic review's t1 case 3), then a real 60-min streak.
  const w = new World();
  every15('2026-10-20T00:07:00Z', '2026-10-20T23:52:00Z').forEach((iso, i) => {
    w.run(iso, i % 6 === 0 ? { alerts: [gfz('P4', T(iso) - 30 * SEC)] } : {});
  });
  const s0 = T('2026-10-21T00:00:00Z');
  for (const iso of every15('2026-10-21T00:07:00Z', '2026-10-21T01:07:00Z')) {
    const r = w.run(iso, { alerts: [gfz(T(iso) - s0 >= 60 * MIN ? 'P3' : 'P4', s0)] });
    const e = w.entry('alerts:provider:gfz')!;
    if (r.comments.length === 0) continue;
    assert.equal(r.comments[0]!.body.split('\n\n').length, 2, `${iso}: one item and the run line`);
    assert.equal(e.escalated, false, iso);
    assert.ok(e.episodeSinceMs! >= T('2026-10-20T22:00:00Z'), `${iso}: dated by this streak and the window's samples, not ${utcText(e.episodeSinceMs)}`);
  }
  assert.equal(w.comments.length, 1);

  // The first run after the rollout finds USGS failing for 6 h: past its 2 h line on entry, so one item says both.
  const v = new World();
  const r = v.run('2026-10-21T10:07:00Z', { alerts: [f('alerts:provider:usgs', { sinceMs: T('2026-10-21T04:07:00Z'), text: 'usgs ok:false: FDSN and the summary feed both fail' })] });
  assert.equal(r.comments.length, 1);
  const items = r.comments[0]!.body.split('\n\n');
  assert.equal(items.length, 2, 'one item');
  assert.equal(items[0], '**P3 · `alerts:provider:usgs`** USGS failing — usgs ok:false: FDSN and the summary feed both fail (since 2026-10-21 04:07Z, 6.0 h); past its 2.0 h escalation line');
  assert.deepEqual(r.comments[0]!.keys, [{ key: 'alerts:provider:usgs', notified: null, escalationNotified: false, mentioned: false }]);
  assert.equal(v.run('2026-10-21T10:22:00Z', { alerts: [f('alerts:provider:usgs', { sinceMs: T('2026-10-21T04:07:00Z'), text: 'usgs ok:false' })] }).comments.length, 0);
});

test('a finding whose start is unknown (sinceMs null) is held for its rule\'s line from the first run that saw it, which dates its episode', () => {
  const w = new World();
  const never = (): Finding => f('feed:source:definite', { id: 'newsrc', sinceMs: null, members: ['fetch'], text: 'newsrc fetch failing, never fetched successfully (HTTP 404)' });
  const first = T('2026-10-22T10:07:00Z');
  for (const iso of every15('2026-10-22T10:07:00Z', '2026-10-22T11:52:00Z')) {
    const r = w.run(iso, { feed: [never()] });
    assert.equal(w.entry('feed:source:newsrc')!.open, false, iso);
    assert.deepEqual(r.comments, [], iso);
  }
  assert.equal(w.entry('feed:source:newsrc')!.pending, 'holding 105 min of 2.0 h (its start is unknown)');
  const r = w.run('2026-10-22T12:07:00Z', { feed: [never()] });
  const e = w.entry('feed:source:newsrc')!;
  assert.equal(e.open, true);
  assert.equal(e.episodeSinceMs, first);
  assert.match(r.comments[0]!.body, /\(since 2026-10-22 10:07Z, 2\.0 h\)$/m);
  // Escalation at 24 h counted from that first sighting.
  assert.equal(w.run('2026-10-23T09:52:00Z', { feed: [never()] }).comments.length, 0);
  const esc = w.run('2026-10-23T10:07:00Z', { feed: [never()] });
  assert.match(esc.comments[0]!.body, /— open for 24\.0 h: /);
});

test('red only on evidence: a P2 held open only by its resolve count is not red; a frozen one is', () => {
  const w = new World();
  const cov = f('alerts:coverage:two', { sinceMs: T('2026-10-21T10:00:00Z'), members: ['emsc', 'gfz'], text: 'emsc and gfz failing together for 7 min' });
  assert.equal(w.run('2026-10-21T10:07:00Z', { alerts: [cov] }).exitCode, 1);
  const after = w.run('2026-10-21T10:22:00Z', { alerts: [] });
  assert.equal(w.entry('alerts:coverage:two')!.open, true, 'one healthy run of 2');
  assert.equal(after.exitCode, 0, 'the outage is over: no red email about it');
  assert.ok(after.annotations.some((a) => a.startsWith('::error title=P2 alerts%3Acoverage%3Atwo::')), 'still an open row');
  w.run('2026-10-21T10:37:00Z', { alerts: [] });
  assert.equal(w.entry('alerts:coverage:two'), undefined);
  assert.equal(w.state('alerts')!.days['2026-10-21']!.red, 1);
  // Back on the next run (still inside its first hour) it is red again; frozen (the alerts job failed) it stays red.
  const v = new World();
  v.run('2026-10-21T10:07:00Z', { alerts: [cov] });
  assert.equal(v.run('2026-10-21T10:22:00Z', { alerts: null }).exitCode, 1, 'frozen: cannot tell');
});

test('inhibition holds a comment back only while the child\'s own finding is present: one that cleared under its parent never comments', () => {
  // A feed outage with the gateway backstop failing too; on the recovery run both conditions are gone.
  const w = new World();
  const fresh = f('feed:freshness', { sinceMs: T('2026-10-21T10:00:00Z'), text: 'the v2 manifest is 45 min old' });
  const backstop = f('alerts:provider:feed', { sinceMs: T('2026-10-21T09:35:00Z'), text: 'the gateway feed backstop is failing' });
  for (const iso of every15('2026-10-21T10:07:00Z', '2026-10-21T11:07:00Z')) {
    w.run(iso, { feed: [fresh], alerts: [backstop] });
    assert.equal(w.entry('alerts:provider:feed')!.muted?.by, 'inhibited', iso);
  }
  const recovery = w.run('2026-10-21T11:22:00Z', {});
  assert.equal(w.entry('alerts:provider:feed')!.open, true, 'held open by its 2-run resolve');
  assert.equal(w.entry('alerts:provider:feed')!.muted, null);
  assert.deepEqual(recovery.comments, []);
  w.run('2026-10-21T11:37:00Z', {});
  assert.equal(w.entry('alerts:provider:feed'), undefined);
  assert.equal(w.comments.length, 0, 'never a comment for a muted child that cleared');

  // The backstop still failing once the parent resolved: its delayed comment goes out on that run.
  const v = new World();
  v.run('2026-10-21T10:07:00Z', { feed: [fresh], alerts: [backstop] });
  const r = v.run('2026-10-21T10:22:00Z', { alerts: [backstop] });
  assert.match(r.comments[0]!.body, /`alerts:provider:feed`/);

  // A silence that ends while its key is absent (held open by its resolve count) still posts, as before.
  const s = new World();
  const now = T('2026-10-21T10:00:00Z');
  const silences = parseSilences('alerts:provider:feed=2026-10-21T10:30Z,backstop maintenance', now).silences;
  s.run('2026-10-21T10:07:00Z', { alerts: [backstop] }, { silences });
  s.run('2026-10-21T10:22:00Z', { alerts: [backstop] }, { silences });
  const ended = s.run('2026-10-21T10:37:00Z', {}, { silences });
  assert.match(ended.comments[0]!.body, /`alerts:provider:feed`/);
});

test('escalation only on a run where the finding is present: a recovering entry neither escalates nor fails gh-aging', () => {
  // USGS down 18:00-19:55 (the logic review's t3): at 20:07 it is absent, its row open for 1 of 2 healthy runs.
  const w = new World();
  const S = T('2026-10-04T18:00:00Z');
  const usgs = (nowMs: number): Finding => f('alerts:provider:usgs', { severity: nowMs - S >= 30 * MIN ? 'P3' : 'P4', sinceMs: S, text: 'usgs down' });
  for (const iso of every15('2026-10-04T18:07:00Z', '2026-10-04T19:52:00Z')) w.run(iso, { alerts: [usgs(T(iso))] });
  const r = w.run('2026-10-04T20:07:00Z', {});
  assert.equal(w.entry('alerts:provider:usgs')!.open, true);
  assert.equal(w.entry('alerts:provider:usgs')!.escalated, false);
  assert.deepEqual(r.comments, []);
  // Back at 20:22 (present again, 2.4 h into the episode): it escalates now.
  const back = w.run('2026-10-04T20:22:00Z', { alerts: [usgs(T('2026-10-04T20:22:00Z'))] });
  assert.match(back.comments[0]!.body, /— open for 2\.3 h: /);
});

test('only an entry open after this run\'s holds inhibits: a pending first sample shown as P4 mutes nothing', () => {
  const w = new World();
  const unreachable = f('feed:freshness:unreachable', { members: ['v2'], text: 'v2/manifest.json unreachable after 4 tries' });
  const r = w.run('2026-10-21T10:07:00Z', { feed: [unreachable, tmd()] });
  assert.equal(w.entry('feed:freshness')!.pending, 'confirming 1/2');
  assert.equal(w.entry('feed:source:tmd')!.muted, null);
  assert.match(r.comments[0]!.body, /`feed:source:tmd`/);
  // Confirmed on the second run, it inhibits (a new source entering then is muted).
  w.run('2026-10-21T10:22:00Z', { feed: [unreachable, tmd(), f('feed:source:definite', { id: 'kagsr', sinceMs: T('2026-10-21T08:00:00Z'), text: 'kagsr HTTP 404' })] });
  assert.deepEqual(w.entry('feed:source:kagsr')!.muted, { by: 'inhibited', note: 'inhibited by feed:freshness' });
});

test('an announced escalation stays announced through a mute: the unmute comments nothing new', () => {
  const w = new World();
  const S = T('2026-10-04T18:07:00Z');
  const usgs = (nowMs: number): Finding => f('alerts:provider:usgs', { severity: nowMs - S >= 30 * MIN ? 'P3' : 'P4', sinceMs: S, text: 'usgs ok:false' });
  const cov = f('alerts:coverage:two', { sinceMs: T('2026-10-04T20:15:00Z'), members: ['usgs', 'emsc'], text: 'usgs and emsc failing together' });
  for (const iso of every15('2026-10-04T18:22:00Z', '2026-10-04T20:07:00Z')) w.run(iso, { alerts: [usgs(T(iso))] });
  assert.equal(w.entry('alerts:provider:usgs')!.escalationNotified, true);
  for (const iso of every15('2026-10-04T20:22:00Z', '2026-10-04T21:52:00Z')) {
    const muted = T(iso) <= T('2026-10-04T21:07:00Z');
    const r = w.run(iso, { alerts: muted ? [usgs(T(iso)), cov] : [usgs(T(iso))] });
    assert.ok(r.comments.every((c) => !c.body.includes('`alerts:provider:usgs`')), iso);
    if (T(iso) <= T('2026-10-04T21:22:00Z')) assert.equal(w.entry('alerts:provider:usgs')!.muted?.by, 'inhibited', iso);
  }
  assert.equal(w.entry('alerts:provider:usgs')!.muted, null);
  assert.equal(w.entry('alerts:provider:usgs')!.escalationNotified, true);
});

test('samples and confirmations go by time: a run within 10 min of the last shares its slot; a confirming run comes 10 min after the first', () => {
  // An extra dispatch at 12:54 adds no sample: 4 of 8 is reached at 13:37, as without it (not at 13:22).
  const w = new World();
  const since = T('2026-10-21T12:50:00Z');
  for (const iso of ['2026-10-21T12:52:00Z', '2026-10-21T12:54:00Z', '2026-10-21T13:07:00Z', '2026-10-21T13:22:00Z']) w.run(iso, { alerts: [gfz('P4', since)] });
  assert.equal(w.entry('alerts:provider:gfz')!.samples, '111');
  assert.equal(w.entry('alerts:provider:gfz')!.open, false);
  w.run('2026-10-21T13:37:00Z', { alerts: [gfz('P4', since)] });
  assert.equal(w.entry('alerts:provider:gfz')!.open, true);
  // A slot is present when either run in it saw the key, dated by the run that saw it.
  const v = new World();
  v.run('2026-10-21T12:52:00Z', { alerts: [gfz('P4', since)] });
  v.run('2026-10-21T13:07:00Z', {});
  v.run('2026-10-21T13:11:00Z', { alerts: [gfz('P4', since)] });
  assert.equal(v.entry('alerts:provider:gfz')!.samples, '11');
  assert.deepEqual(v.entry('alerts:provider:gfz')!.sampleMs, [T('2026-10-21T12:52:00Z'), T('2026-10-21T13:11:00Z')]);

  // A rerun 2 min later does not confirm a 2-run rule: status.json unreadable stays P4 (green) until 10:22.
  const u = new World();
  const unreadable = f('alerts:status:unreadable', { text: 'cannot read status.json: HTTP 522 after 3 attempt(s)' });
  assert.equal(u.run('2026-10-21T10:07:00Z', { alerts: [unreadable] }, { unjudged: { alerts: ['alerts:*'] } }).exitCode, 0);
  const quick = u.run('2026-10-21T10:09:00Z', { alerts: [unreadable] }, { unjudged: { alerts: ['alerts:*'] } });
  assert.equal(quick.exitCode, 0);
  assert.equal(u.entry('alerts:status:unreadable')!.pending, 'confirming 1/2');
  assert.equal(u.run('2026-10-21T10:22:00Z', { alerts: [unreadable] }, { unjudged: { alerts: ['alerts:*'] } }).exitCode, 1);
});

test('selftest tracking: recorded on the boards; 35 days without one (boards older than that) opens watcher:selftest-overdue with one comment', () => {
  const w = new World();
  w.run('2026-10-01T10:07:00Z', {});
  assert.equal(w.state('alerts')!.lastSelftestMs, null);
  w.run('2026-11-05T10:07:00Z', {});
  assert.equal(w.entry('watcher:selftest-overdue'), undefined, '35 days exactly is not over the line');
  w.run('2026-11-05T10:22:00Z', {});
  assert.equal(w.entry('watcher:selftest-overdue')!.pending, 'confirming 1/2');
  assert.match(w.entry('watcher:selftest-overdue')!.text, /^no selftest since the boards were created at 2026-10-01 10:07Z \(35\.0 d; line 35\.0 d\): GitHub may have dropped the monthly selftest cron/);
  const r = w.run('2026-11-05T10:37:00Z', {});
  assert.equal(r.exitCode, 0, 'a watcher fault is never red');
  assert.match(r.comments[0]!.body, /^\*\*P3 · `watcher:selftest-overdue`\*\* watcher fault — /);
  assert.equal(w.run('2026-11-05T10:52:00Z', {}).comments.length, 0, 'one comment');
  // A selftest run (red, as designed) records itself and resolves the row.
  const st = w.run('2026-11-05T11:07:00Z', { alerts: [f('alerts:selftest', { text: 'forced by the selftest' })] });
  assert.equal(st.exitCode, 1);
  assert.equal(w.entry('watcher:selftest-overdue'), undefined);
  assert.equal(w.state('feed')!.lastSelftestMs, T('2026-11-05T11:07:00Z'));
  // 35 days after it, overdue again.
  w.run('2026-12-10T11:22:00Z', {});
  assert.match(w.entry('watcher:selftest-overdue')!.text, /^the last selftest ran at 2026-11-05 11:07Z/);
  // At rollout nothing is overdue, whatever the clock says.
  const v = new World();
  v.run('2027-06-01T10:07:00Z', {});
  v.run('2027-06-01T10:22:00Z', {});
  assert.equal(v.entry('watcher:selftest-overdue'), undefined);
});

test('promotion: status.json unreadable for 60 min becomes P1 (red on every run, gh-detect) while every other alerts:* key stays frozen', () => {
  const w = new World();
  const unreadable = f('alerts:status:unreadable', { text: 'cannot read status.json: HTTP 404 after 3 attempt(s)' });
  const run = (iso: string): ReconcileResult => w.run(iso, { alerts: [unreadable] }, { unjudged: { alerts: ['alerts:*'] } });
  run('2026-10-21T10:07:00Z');
  const want: Record<string, [Severity, number]> = {
    '10:22': ['P2', 1],
    '10:37': ['P2', 1],
    '11:07': ['P2', 1],
    '11:22': ['P1', 1],
    '11:37': ['P1', 1],
    '13:37': ['P1', 1],
  };
  for (const [hm, [sev, exit]] of Object.entries(want)) {
    const r = run(`2026-10-21T${hm}:00Z`);
    assert.equal(w.entry('alerts:status:unreadable')!.severity, sev, hm);
    assert.equal(r.exitCode, exit, hm);
    // Without HEALTH_MENTION the promotion is silent: the red run tells the owner, the board gets no P1 comment.
    assert.deepEqual(r.comments, [], hm);
  }
  assert.equal(w.run('2026-10-21T13:52:00Z', { alerts: [] }).exitCode, 0);
  assert.equal(w.entry('alerts:status:unreadable'), undefined);
});

test('a P1/P2 held open by a P4 sample below its line is not red and fails no check, and stays one episode', () => {
  // The verify replay's N5c: usgs, emsc and gfz down 10:00-10:20, then only usgs and gfz until 12:30. coverage:all stays
  // open on its P4 samples (it resolves once two providers are ok), but all three are no longer down.
  const w = new World();
  const S = T('2026-10-22T10:00:00Z');
  const all = f('alerts:coverage:all', { sinceMs: S, members: ['usgs', 'emsc', 'gfz'], text: 'all three direct providers have been failing together for 7 min' });
  const below = f('alerts:coverage:all', { severity: 'P4', sinceMs: S, members: ['usgs', 'gfz'], text: '2 of the 3 direct providers are failing (usgs, gfz): below the all-three line' });
  const r1 = w.run('2026-10-22T10:07:00Z', { alerts: [all] });
  assert.equal(r1.exitCode, 1);
  for (const iso of every15('2026-10-22T10:22:00Z', '2026-10-22T12:22:00Z')) {
    const r = w.run(iso, { alerts: [below] });
    assert.equal(r.exitCode, 0, iso);
    assert.deepEqual([w.entry('alerts:coverage:all')!.open, w.entry('alerts:coverage:all')!.severity], [true, 'P1'], `${iso}: open until it resolves`);
  }
  assert.match(w.bodies.alerts!, /below its line this run: not red, open until it resolves/);
  // All three down again: red at once, in the same episode (one open event).
  const again = w.run('2026-10-22T12:37:00Z', { alerts: [all] });
  assert.equal(again.exitCode, 1);
  w.run('2026-10-22T12:52:00Z', {});
  assert.equal(w.entry('alerts:coverage:all'), undefined);
  assert.equal(w.state('alerts')!.log.filter((x) => x.key === 'alerts:coverage:all' && x.event === 'open').length, 1);
  assert.equal(w.comments.length, 0);

  // A P2 in its P4 band (the budget projected between 0.65 and 0.75) is green inside its first hour too.
  const v = new World();
  const budget = (severity: Severity): Finding => f('alerts:budget', { severity, members: ['doRowsWritten'], text: `rows written projected (${severity})` });
  assert.equal(v.run('2026-10-22T10:07:00Z', { alerts: [budget('P2')] }).exitCode, 1);
  const band = v.run('2026-10-22T10:22:00Z', { alerts: [budget('P4')] });
  assert.equal(band.exitCode, 0);
  assert.equal(v.run('2026-10-22T10:37:00Z', { alerts: [budget('P2')] }).exitCode, 1, 'over the line again inside its first hour');
});

test('resolving goes by time too: an absent run within 10 min of the previous sample adds no healthy run', () => {
  // The verify replay's t5 A: USGS down from 08:00; a 3-min recovery seen by the 10:07 run and by a second dispatch 40 s
  // later. The episode goes on, and its 2 h escalation comes at 10:22 (it was resolved, then re-entered at 10:52).
  const w = new World();
  const S = T('2026-10-22T08:00:00Z');
  const usgs = (iso: string, since = S): Finding => f('alerts:provider:usgs', { severity: T(iso) - since >= 30 * MIN ? 'P3' : 'P4', sinceMs: since, text: 'usgs down' });
  for (const iso of every15('2026-10-22T08:07:00Z', '2026-10-22T09:52:00Z')) w.run(iso, { alerts: [usgs(iso)] });
  w.run('2026-10-22T10:07:00Z', {});
  w.run('2026-10-22T10:07:40Z', {});
  assert.deepEqual([w.entry('alerts:provider:usgs')!.open, w.entry('alerts:provider:usgs')!.absentRuns], [true, 1], 'one healthy slot of the 2 it needs');
  const back = w.run('2026-10-22T10:22:00Z', { alerts: [usgs('2026-10-22T10:22:00Z', T('2026-10-22T10:09:00Z'))] });
  assert.match(back.comments[0]!.body, /^\*\*P3 · `alerts:provider:usgs`\*\* USGS failing — open for 2\.3 h: usgs down \(since 2026-10-22 08:00Z, 2\.3 h\)/);
  assert.equal(w.comments.length, 2, 'the entry and its escalation, nothing else');

  // A P2 open since 10:07: the runs at 10:37 and 10:38 are one healthy slot, so it resolves at 10:52, not at 10:38.
  const v = new World();
  const cov = f('alerts:coverage:two', { sinceMs: T('2026-10-22T10:03:00Z'), members: ['emsc', 'gfz'], text: 'emsc and gfz failing together' });
  v.run('2026-10-22T10:07:00Z', { alerts: [cov] });
  v.run('2026-10-22T10:22:00Z', { alerts: [cov] });
  v.run('2026-10-22T10:37:00Z', {});
  v.run('2026-10-22T10:38:00Z', {});
  assert.equal(v.entry('alerts:coverage:two')!.open, true);
  v.run('2026-10-22T10:52:00Z', {});
  assert.equal(v.entry('alerts:coverage:two'), undefined);
});

test('a direct provider the gateway stopped polling is on the board, and with the others failing it is the P1 on every run', () => {
  // The logic review's case: gfz missing from detector.providers while usgs, emsc and the feed backstop fail. It used
  // to freeze every coverage row and give a P2 red for one hour, then green for good with nothing on any board.
  const doc = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'alerts-status', 'healthy.json'), 'utf8')) as Record<string, any>;
  const at = (nowMs: number, failing: boolean): Record<string, any> => {
    const d = structuredClone(doc);
    const delta = nowMs - 15 * SEC - (d.generatedAtMs as number);
    d.generatedAtMs += delta;
    d.detector.providers = d.detector.providers.filter((p: { id: string }) => p.id !== 'gfz');
    for (const p of d.detector.providers) {
      if (!failing) continue;
      Object.assign(p, { ok: false, consecutiveFailures: 40, lastError: 'timeout', failingSinceMs: T('2026-10-22T19:40:00Z') });
    }
    return d;
  };
  const w = new World();
  const runs = every15('2026-10-22T19:52:00Z', '2026-10-22T22:52:00Z');
  for (const iso of runs) {
    const v = evaluateStatus(at(T(iso), true), { nowMs: T(iso), canary: null });
    const r = w.run(iso, { alerts: v.findings }, { unjudged: { alerts: v.unjudged } });
    assert.equal(r.exitCode, 1, iso);
    assert.match(r.summary, /P1 `alerts:coverage:all`/, iso);
  }
  const gfz = w.entry('alerts:provider:gfz')!;
  assert.deepEqual([gfz.open, gfz.rule, gfz.severity], [true, 'alerts:provider:unlisted', 'P3']);
  assert.deepEqual(gfz.muted, { by: 'inhibited', note: 'inhibited by alerts:coverage:all' }, 'one notice per group');
  assert.match(w.bodies.alerts!, /`alerts:provider:gfz` \|[^\n]*direct provider not polled/);
  // The providers back, gfz still not polled: its own P3 row comments once the coverage rows have resolved.
  for (const iso of every15('2026-10-22T23:07:00Z', '2026-10-22T23:52:00Z')) {
    const v = evaluateStatus(at(T(iso), false), { nowMs: T(iso), canary: null });
    const r = w.run(iso, { alerts: v.findings }, { unjudged: { alerts: v.unjudged } });
    assert.equal(r.exitCode, 0, iso);
  }
  assert.equal(w.entry('alerts:coverage:all'), undefined);
  assert.deepEqual(w.comments.map((c) => `${c.at} ${c.body.split(' — ')[0]}`), [
    '2026-10-22 20:22Z **P3 · `alerts:provider:feed`** gateway feed backstop failing',
    '2026-10-22 23:22Z **P3 · `alerts:provider:gfz`** direct provider not polled',
  ]);
});

test('body: 100 open rows still fit (the marker leaves out derived and blank fields; the tables shrink last), and round-trip', () => {
  const ids = Array.from({ length: 100 }, (_, i) => `src${String(i).padStart(3, '0')}`);
  const many = ids.map((id) => f('feed:source', { id, members: ['fetch'], sinceMs: T('2026-10-20T00:00:00Z'), text: `${id}: fetch failing for 34.1 h, error: ${'upstream connect error or disconnect/reset before headers '.repeat(4)}` }));
  const w = new World();
  for (const iso of every15('2026-10-21T10:07:00Z', '2026-10-21T11:52:00Z')) w.run(iso, { feed: many });
  const st = w.state('feed')!;
  assert.equal(Object.values(st.entries).filter((e) => e.open && e.notified === 'P3').length, 100, 'every row and its memory kept');
  assert.match(w.bodies.feed!, /\n\d+ more row\(s\) are kept in the state only \(the run's job summary lists them\)\./);
  const entries = w.bodies.feed!.slice(w.bodies.feed!.lastIndexOf('"entries":'));
  assert.ok(!entries.includes('"board":') && !entries.includes('"class":') && !entries.includes('"frozen":null'), 'no derived or blank field');
});

// ---------------------------------------------------------------------------------------------------------
// The I/O wrapper against a fake GitHub

interface FakeIssue {
  number: number;
  title: string;
  body: string;
  state: 'open' | 'closed';
  locked: boolean;
  pinned: boolean;
  labels: string[];
  node_id: string;
  pull_request?: { url: string };
  comments: string[];
  /** REST's user.login; the bot when absent. */
  author?: string;
}
interface Call {
  method: string;
  url: string;
  body: unknown;
}
interface FakeRun {
  created_at: string;
  status?: string;
  conclusion?: string | null;
}

class FakeGitHub {
  issues: FakeIssue[] = [];
  calls: Call[] = [];
  labels = new Set<string>(LABEL_DEFS.map((l) => l.name));
  listStatus: number[] = [];
  /** The label listing leaves these issues out (2026-10-22: it missed three boards created 8 minutes earlier). */
  labelListingMisses = new Set<number>();
  /** The status of the next GET of one issue, one per try (then 200 or 404). */
  issueStatus: number[] = [];
  /** GraphQL's label listing answers without these issues. */
  graphqlListingMisses = new Set<number>();
  patchStatus = 200;
  /** GET /users/{login}: the accounts GitHub knows, by lower-case login. */
  accounts: Record<string, { login: string; type: string }> = { nickaroot: { login: 'nickaroot', type: 'User' }, theshelterapp: { login: 'TheShelterApp', type: 'Organization' } };
  userStatus = 200;
  /** The status of the next comment POSTs, one per try (then 201). */
  commentStatus: number[] = [];
  /** Whether GITHUB_TOKEN may comment on a locked issue is unverified: 0 accepts it, 403 or 422 refuses it as locked. */
  lockedRejectsComments: 0 | 403 | 422 = 0;
  /** The same for editing a locked issue's body. */
  lockedRejectsPatch: 0 | 403 | 422 = 0;
  /** GitHub drops the labels of a new issue silently for a token without push access. */
  dropLabelsOnCreate = false;
  labelsStatus = 200;
  lockStatus = 204;
  graphqlStatus = 200;
  dispatched: FakeRun[] = [];
  runsStatus = 200;
  /** GET /issues/N/comments?since=: the status (the comments are the bot's, without created_at). */
  commentsListStatus = 200;
  nextNumber = 100;

  board(title: string): FakeIssue | undefined {
    return this.issues.find((i) => i.title === title && !i.pull_request);
  }

  fetchImpl: FetchImpl = async (url, init) => {
    const method = init?.method ?? 'GET';
    let body: unknown = init?.body ?? null;
    if (url.startsWith('https://api.github.com') && typeof body === 'string') body = JSON.parse(body);
    this.calls.push({ method, url, body });
    const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
    const rest = (i: FakeIssue): unknown => ({ number: i.number, title: i.title, body: i.body, state: i.state, locked: i.locked, labels: i.labels.map((name) => ({ name })), node_id: i.node_id, user: { login: i.author ?? 'github-actions[bot]' }, ...(i.pull_request ? { pull_request: i.pull_request } : {}) });
    const user = /^https:\/\/api\.github\.com\/users\/([^/?]+)$/.exec(url);
    if (method === 'GET' && user) {
      const status = this.userStatus;
      if (status !== 200) return json({ message: status === 404 ? 'Not Found' : 'boom' }, status);
      const known = this.accounts[decodeURIComponent(user[1]!).toLowerCase()];
      return known ? json(known) : json({ message: 'Not Found' }, 404);
    }
    const path = url.replace('https://api.github.com', '');
    const b = body as Record<string, unknown> | null;
    if (method === 'GET' && path === `/repos/${REPO}/issues?labels=health-board&state=all&per_page=100`) {
      const status = this.listStatus.shift() ?? 200;
      if (status !== 200) return json({ message: 'boom' }, status);
      return json(this.issues.filter((i) => i.labels.includes('health-board') && !this.labelListingMisses.has(i.number)).map(rest));
    }

    if (method === 'GET' && path.startsWith(`/repos/${REPO}/actions/workflows/health.yml/runs?event=workflow_dispatch`)) {
      if (this.runsStatus !== 200) return json({ message: 'boom' }, this.runsStatus);
      return json({ workflow_runs: this.dispatched.map((r, i) => ({ id: i, event: 'workflow_dispatch', status: 'completed', conclusion: 'success', ...r })) });
    }
    if (method === 'POST' && path === `/repos/${REPO}/issues`) {
      const labels = (b!['labels'] as string[]) ?? [];
      if (labels.some((l) => !this.labels.has(l))) return json({ message: 'Validation Failed' }, 422);
      const issue: FakeIssue = { number: this.nextNumber++, title: String(b!['title']), body: String(b!['body']), state: 'open', locked: false, pinned: false, labels: this.dropLabelsOnCreate ? [] : labels, node_id: `I_${this.nextNumber}`, comments: [] };
      this.issues.push(issue);
      return json({ number: issue.number, node_id: issue.node_id, labels: issue.labels.map((name) => ({ name })) }, 201);
    }
    if (method === 'POST' && path === `/repos/${REPO}/labels`) {
      const name = String(b!['name']);
      if (this.labels.has(name)) return json({ message: 'already_exists' }, 422);
      this.labels.add(name);
      return json({ name }, 201);
    }
    if (method === 'POST' && path === '/graphql') {
      if (this.graphqlStatus !== 200) return json({ message: 'Resource not accessible by integration' }, this.graphqlStatus);
      const query = String(b!['query']);
      const vars = b!['variables'] as { issueId?: string; ids?: string[]; label?: string };
      if (query.includes('issues(first: 50')) {
        const nodes = this.issues
          .filter((i) => !i.pull_request && i.labels.includes(String(vars.label)) && !this.graphqlListingMisses.has(i.number))
          .sort((x, y) => x.number - y.number)
          .map((i) => ({ id: i.node_id, number: i.number, title: i.title, body: i.body, state: i.state.toUpperCase(), locked: i.locked, isPinned: i.pinned, labels: { nodes: i.labels.map((name) => ({ name })) } }));
        return json({ data: { repository: { issues: { nodes } } } });
      }
      if (query.includes('unpinIssue')) {
        const issue = this.issues.find((i) => i.node_id === vars.issueId);
        if (issue) issue.pinned = false;
        return json({ data: { unpinIssue: { issue: { number: issue?.number ?? null } } } });
      }
      if (query.includes('pinIssue')) {
        const issue = this.issues.find((i) => i.node_id === vars.issueId);
        if (issue) issue.pinned = true;
        return json({ data: { pinIssue: { issue: { number: issue?.number ?? null } } } });
      }
      return json({ data: { nodes: (vars.ids ?? []).map((id) => this.issues.find((i) => i.node_id === id)).map((i) => (i ? { id: i.node_id, number: i.number, isPinned: i.pinned, locked: i.locked } : null)) } });
    }
    const listing = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments\?since=[^&]+&per_page=100$/.exec(path);
    if (method === 'GET' && listing) {
      const i = this.issues.find((x) => x.number === Number(listing[1]));
      if (this.commentsListStatus !== 200 || !i) return json({ message: 'boom' }, i ? this.commentsListStatus : 404);
      return json(i.comments.map((c) => ({ body: c, user: { login: 'github-actions[bot]' } })));
    }
    const m = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)(\/[a-z]+)?$/.exec(path);
    const issue = m ? this.issues.find((i) => i.number === Number(m[1])) : undefined;
    if (method === 'GET' && m && !m[2]) {
      const status = this.issueStatus.shift() ?? (issue ? 200 : 404);
      return status === 200 && issue ? json(rest(issue)) : json({ message: status === 404 ? 'Not Found' : 'boom' }, status);
    }
    if (m && issue) {
      if (method === 'PATCH' && !m[2]) {
        if (this.patchStatus !== 200) return json({ message: 'boom' }, this.patchStatus);
        if (this.lockedRejectsPatch !== 0 && issue.locked) return json({ message: 'Issue is locked' }, this.lockedRejectsPatch);
        if (typeof b?.['body'] === 'string') issue.body = b['body'];
        if (typeof b?.['title'] === 'string') issue.title = b['title'];
        if (b?.['state'] === 'open' || b?.['state'] === 'closed') issue.state = b['state'];
        return json({ number: issue.number });
      }
      if (method === 'PUT' && m[2] === '/lock') {
        if (this.lockStatus !== 204) return json({ message: 'boom' }, this.lockStatus);
        issue.locked = true;
        return new Response(null, { status: 204 });
      }
      if (method === 'DELETE' && m[2] === '/lock') {
        issue.locked = false;
        return new Response(null, { status: 204 });
      }
      if (method === 'PUT' && m[2] === '/labels') {
        if (this.labelsStatus !== 200) return json({ message: 'boom' }, this.labelsStatus);
        issue.labels = [...(b!['labels'] as string[])];
        return json(issue.labels.map((name) => ({ name })));
      }
      if (method === 'POST' && m[2] === '/comments') {
        const status = this.commentStatus.shift();
        if (status !== undefined && status !== 201) return json({ message: 'boom' }, status);
        if (this.lockedRejectsComments !== 0 && issue.locked) return json({ message: 'Unable to create comment because issue is locked.' }, this.lockedRejectsComments);
        issue.comments.push(String(b!['body']));
        return json({ id: 1 }, 201);
      }
    }
    return json({ message: 'Not Found' }, 404);
  };

  /** Every call that changes something (GraphQL queries are reads). */
  writes(): Call[] {
    return this.calls.filter((c) => c.method !== 'GET' && !isGraphqlQuery(c));
  }
}

const isBoardListing = (c: Call): boolean => String((c.body as { query?: string } | null)?.query ?? '').includes('issues(first: 50');
const isGraphqlQuery = (c: Call): boolean => c.url.endsWith('/graphql') && String((c.body as { query?: string } | null)?.query ?? '').startsWith('query');

const callText = (c: Call): string => `${c.method} ${c.url.replace('https://api.github.com', '')}`;

const ENV = { GH_TOKEN: 't', GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: '42', GITHUB_SERVER_URL: 'https://github.com', GITHUB_EVENT_NAME: 'workflow_dispatch' };

/** An in-memory findings directory. */
function findingsDir(docs: FindingsDocument[], extra: Record<string, string> = {}): { readDir: (p: string) => string[]; readFile: (p: string) => string } {
  const files = new Map<string, string>();
  for (const d of docs) files.set(`findings/${d.evaluator}.json`, JSON.stringify(d));
  for (const [k, v] of Object.entries(extra)) files.set(`findings/${k}`, v);
  return {
    readDir: (p) => {
      if (p !== 'findings') throw new Error(`ENOENT: ${p}`);
      return [...files.keys()].map((k) => k.slice('findings/'.length));
    },
    readFile: (p) => {
      const v = files.get(p);
      if (v === undefined) throw new Error(`ENOENT: ${p}`);
      return v;
    },
  };
}

/** The findings directory plus scripts/health-boards.json (null: the file is missing). */
function withNumbers(dir: ReturnType<typeof findingsDir>, numbers: string | null): ReturnType<typeof findingsDir> {
  return {
    ...dir,
    readFile: (p) => {
      if (p !== BOARD_NUMBERS_FILE) return dir.readFile(p);
      if (numbers === null) throw new Error(`ENOENT: ${p}`);
      return numbers;
    },
  };
}
const NUMBERS = JSON.stringify({ alerts: 100, feed: 101, platform: 102 });
/** Every board still to be made: the file of a first run. */
const TO_MAKE = JSON.stringify({ alerts: null, feed: null, platform: null });

const docsAt = (nowMs: number, findings: Findings): FindingsDocument[] => new World().docs(nowMs, findings);

async function runMain(gh: FakeGitHub, nowMs: number, findings: Findings, opts: { env?: Record<string, string>; argv?: string[]; extra?: Record<string, string>; numbers?: string | null } = {}): Promise<{ code: number; lines: string[]; sleeps: number[]; summary: string[] }> {
  const lines: string[] = [];
  const sleeps: number[] = [];
  const summary: string[] = [];
  const code = await main({
    argv: opts.argv ?? ['--findings-dir', 'findings'],
    env: { ...ENV, GITHUB_STEP_SUMMARY: '/summary', ...(opts.env ?? {}) },
    fetchImpl: gh.fetchImpl,
    now: () => nowMs,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    log: (l) => lines.push(l),
    appendFile: (_p, s) => summary.push(s),
    ...withNumbers(findingsDir(docsAt(nowMs, findings), opts.extra), opts.numbers === undefined ? TO_MAKE : opts.numbers),
  });
  return { code, lines, sleeps, summary };
}

test('main: the first run creates all three boards, the labels first, each pinned and locked; a comment goes before its body; only a deleted board is created again', async () => {
  const gh = new FakeGitHub();
  gh.labels = new Set();
  const first = await runMain(gh, T('2026-10-21T10:07:00Z'), {});
  assert.equal(first.code, 0);
  assert.deepEqual(gh.writes().map(callText), [
    ...LABEL_DEFS.map(() => `POST /repos/${REPO}/labels`),
    ...[100, 101, 102].flatMap((n) => [`POST /repos/${REPO}/issues`, 'POST /graphql', `PUT /repos/${REPO}/issues/${n}/lock`]),
  ]);
  assert.deepEqual([...gh.labels].sort(), LABEL_DEFS.map((l) => l.name).sort());
  assert.deepEqual(
    gh.issues.map((i) => [i.number, i.title, i.locked, i.pinned, i.labels.join(' '), i.comments.length]),
    [
      [100, '[health] alert pipeline', true, true, 'health-board health:ok', 0],
      [101, '[health] feed', true, true, 'health-board health:ok', 0],
      [102, '[health] platform', true, true, 'health-board health:ok', 0],
    ],
  );
  assert.equal(parseBoardState(gh.issues[0]!.body, 'alerts')!.createdMs, T('2026-10-21T10:07:00Z'));
  assert.ok(first.lines.includes('reconcile: no mention (HEALTH_MENTION unset or invalid): P1/P2 rows are silent'));
  assert.ok(first.summary.join('').includes('**Run verdict: green.**'));

  // A P3 entry: its comment first, then the bodies (and the new label); no board is created by a finding.
  gh.calls = [];
  const second = await runMain(gh, T('2026-10-21T10:22:00Z'), { feed: [tmd()] });
  assert.equal(second.code, 0);
  assert.deepEqual(gh.writes().map(callText), [
    `POST /repos/${REPO}/issues/101/comments`,
    `PATCH /repos/${REPO}/issues/100`,
    `PATCH /repos/${REPO}/issues/101`,
    `PUT /repos/${REPO}/issues/101/labels`,
    `PATCH /repos/${REPO}/issues/102`,
  ]);
  const board = gh.board('[health] feed')!;
  assert.deepEqual(board.labels, ['health-board', 'health:p3']);
  assert.equal(board.comments.length, 1);
  assert.match(board.comments[0]!, /Run: https:\/\/github\.com\/TheShelterApp\/earthquakes-feed\/actions\/runs\/42$/);
  assert.equal(parseBoardState(board.body, 'feed')!.entries['feed:source:tmd']!.notified, 'P3');

  // A board deleted by hand comes back on the next run, whatever that run judges.
  gh.issues = gh.issues.filter((i) => i.number !== 102);
  gh.calls = [];
  await runMain(gh, T('2026-10-21T10:37:00Z'), { feed: [tmd()] });
  assert.equal(gh.calls.filter((c) => callText(c) === `POST /repos/${REPO}/issues`).length, 1);
  assert.equal(gh.board('[health] platform')!.number, 103);
  assert.equal(gh.issues.length, 3);
});

test('main: duplicates use the lowest number and retire the others; a closed board with an open entry reopens; an unlocked board is locked again', async () => {
  const dup = new FakeGitHub();
  const seed = (number: number, state: 'open' | 'closed', body = ''): FakeIssue => ({ number, title: '[health] feed', body, state, locked: true, pinned: true, labels: ['health-board', 'health:ok', 'documentation'], node_id: `I_${number}`, comments: [] });
  dup.issues.push(seed(7, 'open'), seed(3, 'closed'), { ...seed(5, 'open'), title: '[health] feed', pull_request: { url: 'x' } });
  const out = await runMain(dup, T('2026-10-21T10:07:00Z'), { feed: [tmd()] });
  const patch = dup.calls.find((c) => c.method === 'PATCH')!;
  assert.match(patch.url, /\/issues\/3$/);
  assert.equal((patch.body as { state?: string }).state, 'open', 'reopened: it has an open entry');
  assert.equal(dup.issues.find((i) => i.number === 3)!.state, 'open');
  assert.deepEqual(dup.issues.find((i) => i.number === 3)!.labels, ['health-board', 'health:p3', 'documentation'], 'a hand-added label stays');
  assert.equal(dup.issues.find((i) => i.number === 3)!.comments.length, 1);
  assert.ok(out.lines.some((l) => l === '::warning title=Health reconcile::2 issues are titled "[health] feed" (#3, #7): #3 is the board, the others are retired'));
  const retired = dup.issues.find((i) => i.number === 7)!;
  assert.deepEqual([retired.title, retired.state, retired.labels, retired.locked], ['[health] feed (duplicate of #3)', 'closed', ['documentation'], true]);
  assert.equal(retired.comments.length, 0);
  assert.ok(out.lines.includes('retired the duplicate board #7 (the board is #3)'));
  assert.deepEqual(dup.issues.filter((i) => !i.title.startsWith('[health] feed')).map((i) => i.title), ['[health] alert pipeline', '[health] platform'], 'the two missing boards');

  const un = new FakeGitHub();
  un.issues.push({ ...seed(9, 'closed'), locked: false });
  await runMain(un, T('2026-10-21T10:07:00Z'), {});
  assert.equal(un.issues[0]!.locked, true);
  assert.equal(un.issues[0]!.state, 'closed', 'no open entry: it stays closed');
  assert.ok(parseBoardState(un.issues[0]!.body, 'feed'), 'the body was rewritten with a state marker');
});

test('main: numbered boards are read by number (2026-10-22: the label listing missed them and each run made another set)', async () => {
  const gh = new FakeGitHub();
  await runMain(gh, T('2026-10-22T15:52:00Z'), {});
  assert.deepEqual(gh.issues.map((i) => i.number), [100, 101, 102]);
  for (const misses of [gh.labelListingMisses, gh.graphqlListingMisses]) for (const n of [100, 101, 102]) misses.add(n);
  gh.calls = [];
  const run = await runMain(gh, T('2026-10-22T16:00:00Z'), {}, { numbers: NUMBERS });
  assert.equal(run.code, 0);
  assert.deepEqual(gh.writes().map(callText), [100, 101, 102].map((n) => `PATCH /repos/${REPO}/issues/${n}`), 'no second set');
  assert.deepEqual(gh.calls.filter((c) => c.method === 'GET').slice(0, 3).map(callText), [100, 101, 102].map((n) => `GET /repos/${REPO}/issues/${n}`));
  // Both listings failing only skips the search for duplicates.
  gh.listStatus = [500, 500, 500];
  gh.graphqlStatus = 502;
  const blind = await runMain(gh, T('2026-10-22T16:07:00Z'), {}, { numbers: NUMBERS });
  assert.equal(blind.code, 0);
  assert.ok(blind.lines.some((l) => l.startsWith("::warning title=Health reconcile::the boards' listings failed (the label listing: HTTP 500")));
  assert.equal(gh.issues.length, 3);
  // Without the file the same listings would have made a second set; that is why the numbers are kept.
  gh.graphqlStatus = 200;
  await runMain(gh, T('2026-10-22T16:22:00Z'), {});
  assert.equal(gh.issues.length, 6);
});

test('main: a numbered board that is gone, or is another issue, or a broken numbers file: exit 3 and nothing written, never a new board', async () => {
  const gh = new FakeGitHub();
  await runMain(gh, T('2026-10-22T15:52:00Z'), {});
  gh.issues = gh.issues.filter((i) => i.number !== 101);
  gh.calls = [];
  const gone = await runMain(gh, T('2026-10-22T16:07:00Z'), {}, { numbers: NUMBERS });
  assert.equal(gone.code, 3);
  assert.deepEqual(gh.writes(), []);
  assert.ok(gone.lines.some((l) => l.startsWith('::error::boards unreadable (board #101 "[health] feed" (scripts/health-boards.json) is gone: restore it, or put the number of its replacement there)')));
  const other = await runMain(gh, T('2026-10-22T16:22:00Z'), {}, { numbers: JSON.stringify({ alerts: 100, feed: 102, platform: 102 }) });
  assert.equal(other.code, 3);
  assert.ok(other.lines.some((l) => l.includes('issue #102 (scripts/health-boards.json) is not the board "[health] feed"')));
  for (const bad of [null, '{', '[]', '{}', JSON.stringify({ alerts: 100, feed: 'x', platform: 102 }), JSON.stringify({ alerts: 100, feed: -1, platform: 102 }), JSON.stringify({ alerts: 100, feed: 101 }), JSON.stringify({ alert: 100, alerts: 100, feed: 101, platform: 102 })]) {
    const run = await runMain(gh, T('2026-10-22T16:37:00Z'), {}, { numbers: bad });
    assert.equal(run.code, 3, String(bad));
    assert.ok(run.lines.some((l) => l.startsWith('::error::boards unreadable (scripts/health-boards.json')), String(bad));
  }
  gh.issueStatus = [502, 502, 502];
  assert.equal((await runMain(gh, T('2026-10-22T16:52:00Z'), {}, { numbers: NUMBERS })).code, 3, 'a numbered board that cannot be read');
  assert.deepEqual(gh.writes(), []);
});

test('main: without a number, a board is created only when both label listings answered without it; a listing failing then writes nothing (exit 3)', async () => {
  const gh = new FakeGitHub();
  gh.graphqlStatus = 502;
  const blind = await runMain(gh, T('2026-10-22T15:52:00Z'), {});
  assert.equal(blind.code, 3);
  assert.deepEqual(gh.writes(), []);
  assert.ok(blind.lines.some((l) => l.startsWith('::error::boards unreadable ("[health] alert pipeline" has no number in scripts/health-boards.json and a listing failed (GraphQL')));
  gh.graphqlStatus = 200;
  gh.listStatus = [500, 500, 500];
  assert.equal((await runMain(gh, T('2026-10-22T16:07:00Z'), {})).code, 3, 'the REST listing failing alone is enough');
  assert.deepEqual(gh.writes(), []);
  const made = await runMain(gh, T('2026-10-22T16:22:00Z'), {});
  assert.equal(made.code, 0);
  assert.deepEqual(gh.issues.map((i) => i.title), ['[health] alert pipeline', '[health] feed', '[health] platform']);
  // One listing missing a board the other lists finds it (and asks for its number).
  gh.labelListingMisses.add(101);
  const found = await runMain(gh, T('2026-10-22T16:37:00Z'), {});
  assert.equal(gh.issues.length, 3);
  assert.ok(found.lines.some((l) => l === '::warning title=Health reconcile::board "[health] feed" is #101: put that number in scripts/health-boards.json'));
});

test('main: the 2026-10-22 sets (#100-#102 numbered, a selftest set, a third set): the duplicates are retired once; the boards continue from the newest state with the first createdMs and the selftest', async () => {
  const gh = new FakeGitHub();
  await runMain(gh, T('2026-10-22T15:52:00Z'), {});
  const sets = [
    { at: '2026-10-22T16:00:00Z', first: 103, alerts: [f('alerts:selftest', { text: 'forced by the selftest: this run must be red' })] },
    { at: '2026-10-22T16:07:00Z', first: 106, alerts: [] },
  ];
  for (const set of sets) {
    const other = new FakeGitHub();
    other.nextNumber = set.first;
    await runMain(other, T(set.at), { alerts: set.alerts });
    gh.issues.push(...other.issues.map((i) => ({ ...i, pinned: false })));
  }
  gh.issues[0]!.pinned = true;
  gh.issues[3]!.pinned = true;
  gh.calls = [];
  const merged = await runMain(gh, T('2026-10-22T16:22:00Z'), {}, { numbers: NUMBERS });
  assert.equal(merged.code, 0);
  const alerts = parseBoardState(gh.issues[0]!.body, 'alerts')!;
  assert.equal(alerts.lastSelftestMs, T('2026-10-22T16:00:00Z'), 'the selftest of the second set');
  assert.equal(alerts.createdMs, T('2026-10-22T15:52:00Z'), 'the first set');
  assert.deepEqual(
    gh.issues.map((i) => [i.number, i.title, i.state, i.labels.join(' '), i.pinned]),
    [
      [100, '[health] alert pipeline', 'open', 'health-board health:ok', true],
      [101, '[health] feed', 'open', 'health-board health:ok', true],
      [102, '[health] platform', 'open', 'health-board health:ok', true],
      [103, '[health] alert pipeline (duplicate of #100)', 'closed', '', false],
      [104, '[health] feed (duplicate of #101)', 'closed', '', false],
      [105, '[health] platform (duplicate of #102)', 'closed', '', false],
      [106, '[health] alert pipeline (duplicate of #100)', 'closed', '', false],
      [107, '[health] feed (duplicate of #101)', 'closed', '', false],
      [108, '[health] platform (duplicate of #102)', 'closed', '', false],
    ],
  );
  assert.equal(gh.calls.filter((c) => callText(c) === `POST /repos/${REPO}/issues`).length, 0);
  assert.equal(gh.issues.reduce((n, i) => n + i.comments.length, 0), 0, 'retiring comments nowhere');
  gh.calls = [];
  const after = await runMain(gh, T('2026-10-22T16:37:00Z'), {}, { numbers: NUMBERS });
  assert.ok(!after.lines.some((l) => l.includes('duplicate')), 'retired once');
  assert.deepEqual(gh.writes().map(callText), [100, 101, 102].map((n) => `PATCH /repos/${REPO}/issues/${n}`));

  // Nothing is retired on a run whose bodies could not be saved; the next run does it.
  const pin = new FakeGitHub();
  await runMain(pin, T('2026-10-22T15:52:00Z'), {});
  pin.issues.push({ ...pin.issues[1]!, number: 9, node_id: 'I_9', pinned: false, comments: [] });
  pin.patchStatus = 500;
  assert.equal((await runMain(pin, T('2026-10-22T16:07:00Z'), {}, { numbers: NUMBERS })).code, 3);
  assert.equal(pin.issues.find((i) => i.number === 9)!.state, 'open');
  pin.patchStatus = 200;
  const ok = await runMain(pin, T('2026-10-22T16:22:00Z'), {}, { numbers: NUMBERS });
  assert.ok(ok.lines.includes('retired the duplicate board #9 (the board is #101)'));
  assert.equal(pin.issues.find((i) => i.number === 9)!.title, '[health] feed (duplicate of #101)');
});

test('main: unreadable boards, or GH_TOKEN unset, write nothing, comment nothing and exit 3, naming the P1/P2 findings present', async () => {
  const gh = new FakeGitHub();
  gh.listStatus = [502, 502, 502];
  const p3 = await runMain(gh, T('2026-10-21T10:07:00Z'), { feed: [tmd()] }, { env: { HEALTH_MENTION: 'nickaroot' } });
  assert.equal(p3.code, 3, 'alerting itself is broken: the prior state is unknown');
  assert.deepEqual(p3.sleeps, [2_000, 5_000]);
  assert.deepEqual(gh.writes(), []);
  assert.ok(p3.lines.some((l) => l.startsWith('::error::boards unreadable ("[health] alert pipeline" has no number in scripts/health-boards.json and a listing failed (the label listing: HTTP 502')));
  gh.listStatus = [500, 500, 500];
  const urgent = await runMain(gh, T('2026-10-21T10:22:00Z'), { alerts: [f('alerts:policy', { text: 'fallback policy' })], platform: [f('platform:api', { text: 'api down' })] });
  assert.equal(urgent.code, 3);
  assert.match(urgent.summary.join(''), /the run is red \(exit 3: alerting itself is broken\); P1\/P2 findings present this run: P1 `alerts:policy`, P2 `platform:api`\./);
  assert.ok(urgent.lines.some((l) => l.startsWith('::error title=P2 platform%3Aapi::api down')));
  gh.listStatus = [403];
  assert.equal((await runMain(gh, T('2026-10-21T10:37:00Z'), { alerts: [f('alerts:canary', { text: 'canary' })] })).code, 3);

  const unset = await runMain(new FakeGitHub(), T('2026-10-21T10:07:00Z'), {}, { env: { GH_TOKEN: '' } });
  assert.equal(unset.code, 3);
  assert.ok(unset.lines.some((l) => l.includes('boards unreadable (GH_TOKEN or GITHUB_REPOSITORY unset (misconfigured))')));
});

test('main: a body that cannot be saved after its retries exits 3; its comment went out first, so the next run may repeat it, never lose it', async () => {
  const w = new FakeGitHub();
  await runMain(w, T('2026-10-21T10:07:00Z'), { feed: [tmd()] });
  assert.equal(w.board('[health] feed')!.comments.length, 1);
  w.patchStatus = 500;
  w.calls = [];
  const kagsr = f('feed:source:definite', { id: 'kagsr', sinceMs: T('2026-10-21T08:15:00Z'), members: ['fetch'], text: 'kagsr HTTP 404 for 2.1 h' });
  const out = await runMain(w, T('2026-10-21T10:22:00Z'), { feed: [tmd(), kagsr] });
  assert.equal(out.code, 3);
  assert.equal(w.calls.filter((c) => callText(c) === `PATCH /repos/${REPO}/issues/101`).length, 3, 'retried on 5xx');
  assert.equal(w.board('[health] feed')!.comments.length, 2, 'the kagsr comment went out before the body');
  assert.ok(out.lines.some((l) => l.startsWith('::error title=Health reconcile::cannot update board #101: HTTP 500')));
  assert.ok(out.lines.includes('reconcile: the run is red (a board could not be written)'));
  w.patchStatus = 200;
  const again = await runMain(w, T('2026-10-21T10:37:00Z'), { feed: [tmd(), kagsr] });
  assert.equal(again.code, 0);
  assert.equal(w.board('[health] feed')!.comments.length, 3, 'the saved state never recorded it: posted again');
  assert.equal(parseBoardState(w.board('[health] feed')!.body, 'feed')!.entries['feed:source:kagsr']!.notified, 'P3');
});

test('main: a comment that still fails after 3 tries is an ::error::, rolled back so the next run posts it again (watcher:reconcile); failing on two runs in a row exits 3', async () => {
  const gh = new FakeGitHub();
  await runMain(gh, T('2026-10-21T10:07:00Z'), {});
  gh.commentStatus = [502, 502, 502];
  gh.calls = [];
  const r1 = await runMain(gh, T('2026-10-21T10:22:00Z'), { feed: [tmd()] });
  assert.equal(r1.code, 0, 'a comment is not the board state: the run keeps its verdict');
  const order = gh.writes().map(callText);
  assert.deepEqual(order.slice(0, 3), Array(3).fill(`POST /repos/${REPO}/issues/101/comments`));
  assert.deepEqual(r1.sleeps, [2_000, 5_000]);
  assert.ok(order.indexOf(`PATCH /repos/${REPO}/issues/101`) > 2, 'the body after the comment');
  assert.ok(r1.lines.some((l) => l.startsWith('::error title=Health reconcile::cannot comment on board "[health] feed": HTTP 502') && l.includes('feed:source:tmd rolled back')));
  const feed = parseBoardState(gh.board('[health] feed')!.body, 'feed')!;
  assert.equal(feed.entries['feed:source:tmd']!.open, true);
  assert.equal(feed.entries['feed:source:tmd']!.notified, null, 'rolled back');
  assert.equal(feed.entries['feed:source:tmd']!.retryComment, true);
  assert.equal(feed.days['2026-10-21']!.comments, 0);
  assert.deepEqual(feed.log.map((x) => x.event), ['open'], 'the notify event is taken back');
  assert.deepEqual(parseBoardState(gh.board('[health] platform')!.body, 'platform')!.faults, [{ ms: T('2026-10-21T10:22:00Z'), text: '"[health] feed": HTTP 502: {"message":"boom"}' }]);

  // It fails again on the next run: watcher:reconcile is seen once (P4), the failure is recorded again, and the run is
  // red (exit 3): watcher:reconcile's own comment could not reach anyone either.
  gh.commentStatus = [502, 502, 502];
  const r2 = await runMain(gh, T('2026-10-21T10:37:00Z'), { feed: [tmd()] });
  assert.equal(r2.code, 3);
  assert.ok(r2.lines.some((l) => l.startsWith('::error title=Health reconcile::board comments failed on two runs in a row (1 on the last run, 1 on this one)')));
  assert.ok(r2.lines.includes('reconcile: the run is red (board comments failed on two runs in a row)'));
  const watcher = parseBoardState(gh.board('[health] platform')!.body, 'platform')!.entries['watcher:reconcile']!;
  assert.equal(watcher.pending, 'confirming 1/2');
  assert.match(watcher.text, /^the last health run could not post a board comment \(rolled back, so this run posts it again\): "\[health\] feed": HTTP 502/);
  assert.equal(gh.board('[health] feed')!.comments.length, 0);

  // Comments work again: the tmd entry comment goes out, and watcher:reconcile (2 runs in a row) opens with its own.
  const r3 = await runMain(gh, T('2026-10-21T10:52:00Z'), { feed: [tmd()] });
  assert.equal(r3.code, 0, 'the watcher is never red');
  assert.equal(gh.board('[health] feed')!.comments.length, 1);
  assert.match(gh.board('[health] feed')!.comments[0]!, /^\*\*P3 · `feed:source:tmd`\*\*/);
  assert.match(gh.board('[health] platform')!.comments[0]!, /^\*\*P3 · `watcher:reconcile`\*\* watcher fault — /);
  const after = parseBoardState(gh.board('[health] platform')!.body, 'platform')!;
  assert.deepEqual(after.faults, []);
  assert.equal(parseBoardState(gh.board('[health] feed')!.body, 'feed')!.entries['feed:source:tmd']!.retryComment, false);
  // The next run without a failure resolves it.
  await runMain(gh, T('2026-10-21T11:07:00Z'), { feed: [tmd()] });
  assert.equal(parseBoardState(gh.board('[health] platform')!.body, 'platform')!.entries['watcher:reconcile'], undefined);
});

test('main: a board locked against the bot\'s comment (403, or a 422 that says so) is unlocked, commented and locked again', async () => {
  for (const status of [403, 422] as const) {
    const gh = new FakeGitHub();
    gh.lockedRejectsComments = status;
    await runMain(gh, T('2026-10-21T10:07:00Z'), {});
    gh.calls = [];
    const r = await runMain(gh, T('2026-10-21T10:22:00Z'), { feed: [tmd()] });
    assert.equal(r.code, 0, `${status}`);
    assert.deepEqual(gh.writes().slice(0, 4).map(callText), [
      `POST /repos/${REPO}/issues/101/comments`,
      `DELETE /repos/${REPO}/issues/101/lock`,
      `POST /repos/${REPO}/issues/101/comments`,
      `PUT /repos/${REPO}/issues/101/lock`,
    ], `${status}`);
    const board = gh.board('[health] feed')!;
    assert.equal(board.comments.length, 1, `${status}`);
    assert.equal(board.locked, true, `${status}`);
    assert.equal(parseBoardState(board.body, 'feed')!.entries['feed:source:tmd']!.notified, 'P3', `${status}`);
  }
  // GitHub accepts the comment on a locked board: no unlock at all.
  const ok = new FakeGitHub();
  await runMain(ok, T('2026-10-21T10:07:00Z'), {});
  ok.calls = [];
  await runMain(ok, T('2026-10-21T10:22:00Z'), { feed: [tmd()] });
  assert.equal(ok.calls.filter((c) => c.method === 'DELETE').length, 0);
  assert.equal(ok.board('[health] feed')!.comments.length, 1);
  // The relock fails: a warning (the run stays green), and the next run locks the board again.
  const gh = new FakeGitHub();
  gh.lockedRejectsComments = 403;
  await runMain(gh, T('2026-10-21T10:07:00Z'), {});
  gh.lockStatus = 500;
  const r = await runMain(gh, T('2026-10-21T10:22:00Z'), { feed: [tmd()] });
  assert.equal(r.code, 0);
  assert.equal(gh.board('[health] feed')!.comments.length, 1);
  assert.ok(r.lines.some((l) => l.startsWith('::warning title=Health reconcile::cannot lock board #101 again (unlocked to comment): HTTP 500')));
  assert.equal(gh.board('[health] feed')!.locked, false);
  gh.lockStatus = 204;
  const next = await runMain(gh, T('2026-10-21T10:37:00Z'), { feed: [tmd()] });
  assert.ok(next.lines.includes('re-locked board #101'));
  assert.equal(gh.board('[health] feed')!.locked, true);
});

test('main: a board locked against an edit of its body is unlocked, saved and locked again', async () => {
  for (const status of [403, 422] as const) {
    const gh = new FakeGitHub();
    await runMain(gh, T('2026-10-21T10:07:00Z'), {});
    gh.lockedRejectsPatch = status;
    gh.calls = [];
    const r = await runMain(gh, T('2026-10-21T10:22:00Z'), { feed: [tmd()] });
    assert.equal(r.code, 0, `${status}`);
    const feed = gh.writes().map(callText).filter((c) => c.includes('/issues/101'));
    assert.deepEqual(feed.slice(0, 5), [
      `POST /repos/${REPO}/issues/101/comments`,
      `PATCH /repos/${REPO}/issues/101`,
      `DELETE /repos/${REPO}/issues/101/lock`,
      `PATCH /repos/${REPO}/issues/101`,
      `PUT /repos/${REPO}/issues/101/lock`,
    ], `${status}`);
    assert.ok(r.lines.some((l) => l.startsWith('board #101 refused the write (save its body) while locked (HTTP')), `${status}`);
    const board = gh.board('[health] feed')!;
    assert.equal(board.locked, true, `${status}`);
    assert.equal(parseBoardState(board.body, 'feed')!.entries['feed:source:tmd']!.notified, 'P3', `${status}: saved`);
  }
});

test('main: labels GitHub dropped from a new board are set again; when that fails too the run exits 3 instead of creating boards on every run', async () => {
  const gh = new FakeGitHub();
  gh.dropLabelsOnCreate = true;
  assert.equal((await runMain(gh, T('2026-10-21T10:07:00Z'), {})).code, 0);
  assert.deepEqual(gh.issues.map((i) => i.labels.join(' ')), Array(3).fill('health-board health:ok'));
  await runMain(gh, T('2026-10-21T10:22:00Z'), {});
  assert.equal(gh.issues.length, 3, 'found again by their label: no duplicate');

  const bad = new FakeGitHub();
  bad.dropLabelsOnCreate = true;
  bad.labelsStatus = 500;
  const r = await runMain(bad, T('2026-10-21T10:07:00Z'), {});
  assert.equal(r.code, 3);
  assert.ok(r.lines.some((l) => l.startsWith('::error title=Health reconcile::cannot label the new board #100 health-board: HTTP 500')));
});

test('main: a board whose body cannot fit even shrunk is neither written nor commented on, so its comment never repeats; the run exits 3', async () => {
  const gh = new FakeGitHub();
  await runMain(gh, T('2026-10-21T10:07:00Z'), {});
  const sources = Array.from({ length: 150 }, (_, i) => f('feed:source', { id: `src${String(i).padStart(3, '0')}`, members: ['fetch'], sinceMs: T('2026-10-20T00:00:00Z'), text: `src${i} fetch failing for 34 h` }));
  for (const iso of ['2026-10-21T10:22:00Z', '2026-10-21T10:37:00Z']) {
    gh.calls = [];
    const r = await runMain(gh, T(iso), { feed: sources, alerts: [f('alerts:policy', { text: 'fallback policy' })] });
    assert.equal(r.code, 3, iso);
    assert.ok(r.lines.some((l) => /^::error title=Health reconcile::the body of "\[health\] feed" is \d+ characters even shrunk/.test(l)), iso);
    assert.deepEqual(gh.writes().map(callText).filter((c) => c.includes('/issues/101')), [], `${iso}: nothing written to the feed board`);
    assert.ok(gh.writes().some((c) => callText(c) === `PATCH /repos/${REPO}/issues/100`), `${iso}: the other boards are saved`);
  }
  assert.equal(gh.board('[health] feed')!.comments.length, 0);
});

test('main: once a day the boards\' pins and locks are checked through GraphQL and restored; a failure there is a warning only', async () => {
  const gh = new FakeGitHub();
  await runMain(gh, T('2026-10-21T10:07:00Z'), {});
  gh.issues[0]!.pinned = false;
  gh.calls = [];
  await runMain(gh, T('2026-10-21T10:22:00Z'), {});
  assert.equal(gh.calls.filter((c) => c.url.endsWith('/graphql') && !isBoardListing(c)).length, 0, 'at most once a day');
  assert.equal(gh.issues[0]!.pinned, false);
  gh.calls = [];
  const day = await runMain(gh, T('2026-10-22T10:08:00Z'), {});
  const graphql = gh.calls.filter((c) => c.url.endsWith('/graphql') && !isBoardListing(c)).map((c) => (c.body as { query: string; variables: unknown }));
  assert.equal(graphql.length, 2);
  assert.deepEqual(graphql[0]!.variables, { ids: gh.issues.map((i) => i.node_id) });
  assert.deepEqual(graphql[1]!.variables, { issueId: gh.issues[0]!.node_id });
  assert.equal(gh.issues[0]!.pinned, true);
  assert.ok(day.lines.includes('pinned board #100 again'));
  assert.equal(parseBoardState(gh.issues[1]!.body, 'feed')!.pinsCheckedMs, T('2026-10-22T10:08:00Z'));
  // GraphQL refused (GITHUB_TOKEN without the right): a warning, never red; checked again a day later.
  gh.graphqlStatus = 403;
  const refused = await runMain(gh, T('2026-10-23T10:08:00Z'), { alerts: [f('alerts:policy', { text: 'fallback policy' })] });
  assert.equal(refused.code, 1, 'the P1, nothing else');
  assert.ok(refused.lines.some((l) => l.startsWith("::warning title=Health reconcile::cannot check the boards' pins: HTTP 403")));
  const quiet = await runMain(gh, T('2026-10-23T10:22:00Z'), {});
  assert.equal(quiet.code, 0);
  assert.equal(parseBoardState(gh.issues[0]!.body, 'alerts')!.pinsCheckedMs, T('2026-10-23T10:08:00Z'));
});

test('main: HEALTH_MENTION is checked against the API (a user, not an organization or an unknown login); the P1 comment mentions it as the bot', async () => {
  const gh = new FakeGitHub();
  const nums = { numbers: NUMBERS };
  await runMain(gh, T('2026-10-21T09:52:00Z'), {}, { numbers: TO_MAKE });
  const unset = await runMain(gh, T('2026-10-21T10:07:00Z'), { alerts: [f('alerts:degraded', { text: 'ladder active' })] }, nums);
  assert.equal(unset.code, 1);
  assert.deepEqual(gh.board('[health] alert pipeline')!.comments, [], 'unset: the P1 is silent, as before');
  assert.equal(gh.calls.filter((c) => c.url.includes('/users/')).length, 0, 'unset: no lookup');

  // An organization, a team, a list, an unknown login: a warning, no lookup for what is not one login, no mention.
  for (const [value, warning, lookup] of [
    ['TheShelterApp', /HEALTH_MENTION "TheShelterApp" is a GitHub Organization, not a user: no one is mentioned/, true],
    ['TheShelterApp/owners', /HEALTH_MENTION "TheShelterApp\/owners" is not one GitHub login/, false],
    ['nickaroot,someone', /is not one GitHub login/, false],
    ['nobody-here', /HEALTH_MENTION "nobody-here" is no GitHub account: no one is mentioned/, true],
  ] as const) {
    const fresh = new FakeGitHub();
    await runMain(fresh, T('2026-10-21T09:52:00Z'), {}, { numbers: TO_MAKE });
    fresh.calls = [];
    const out = await runMain(fresh, T('2026-10-21T10:07:00Z'), { alerts: [f('alerts:degraded', { text: 'ladder active' })] }, { ...nums, env: { HEALTH_MENTION: value } });
    assert.equal(out.code, 1, value);
    assert.ok(out.lines.some((l) => l.startsWith('::warning title=Health reconcile::') && warning.test(l)), `${value}: ${out.lines.join('\n')}`);
    assert.equal(fresh.calls.some((c) => c.url.includes('/users/')), lookup, value);
    assert.deepEqual(fresh.board('[health] alert pipeline')!.comments, [], value);
    // Set, yet no user: watcher:mention (its P4 sample on this first run), with the warning as its text.
    const platform = parseBoardState(fresh.board('[health] platform')!.body, 'platform')!;
    assert.match(platform.entries['watcher:mention']!.text, warning, value);
  }

  // A user: the comment's first line mentions the login GitHub returns, posted with GITHUB_TOKEN (GH_TOKEN), never a PAT.
  const user = new FakeGitHub();
  await runMain(user, T('2026-10-21T09:52:00Z'), {}, { numbers: TO_MAKE });
  const sent = await runMain(user, T('2026-10-21T10:07:00Z'), { alerts: [f('alerts:degraded', { text: 'ladder active' })] }, { ...nums, env: { HEALTH_MENTION: '@NickARoot' } });
  assert.equal(sent.code, 1, 'a mention never changes the verdict');
  const [comment] = user.board('[health] alert pipeline')!.comments;
  assert.match(comment!, /^@nickaroot P1 `alerts:degraded` opened\n\n\*\*P1 · `alerts:degraded`\*\* degradation ladder active — ladder active \(since /);
  assert.match(comment!, /\n\nRun: https:\/\/github\.com\/TheShelterApp\/earthquakes-feed\/actions\/runs\/42$/);
  assert.ok(sent.lines.includes('reconcile: P1/P2 transitions mention @nickaroot'));
  assert.match(sent.summary.join(''), /\*\*Mention \(P1\/P2, GitHub Mobile\):\*\* @nickaroot/);
  assert.match(sent.summary.join(''), /\*\*Comments:\*\* alerts \(1 item\(s\), mentions the owner\)/);
  const state = parseBoardState(user.board('[health] alert pipeline')!.body, 'alerts')!;
  assert.equal(state.entries['alerts:degraded']!.mentioned, true);
  assert.equal(state.days['2026-10-21']!.mentions, 1);
  // The next run: nothing new to say, so no second push.
  user.calls = [];
  await runMain(user, T('2026-10-21T10:22:00Z'), { alerts: [f('alerts:degraded', { text: 'ladder active' })] }, { ...nums, env: { HEALTH_MENTION: 'nickaroot' } });
  assert.equal(user.board('[health] alert pipeline')!.comments.length, 1);
  assert.equal(user.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/comments')).length, 0);

  // A lookup that fails otherwise keeps the login (a P1 push lost to an API hiccup costs more), with a warning.
  const flaky = new FakeGitHub();
  await runMain(flaky, T('2026-10-21T09:52:00Z'), {}, { numbers: TO_MAKE });
  flaky.userStatus = 502;
  const kept = await runMain(flaky, T('2026-10-21T10:07:00Z'), { alerts: [f('alerts:policy', { text: 'fallback policy' })] }, { ...nums, env: { HEALTH_MENTION: 'nickaroot' } });
  assert.ok(kept.lines.some((l) => /cannot check that HEALTH_MENTION "nickaroot" is a user \(HTTP 502/.test(l)));
  assert.equal(parseBoardState(flaky.board('[health] platform')!.body, 'platform')!.entries['watcher:mention'], undefined, 'a hiccup is no watcher fault');
  assert.match(flaky.board('[health] alert pipeline')!.comments[0]!, /^@nickaroot P1 `alerts:policy` opened/);

  // A failed post rolls the mention back: the next run mentions again.
  const down = new FakeGitHub();
  await runMain(down, T('2026-10-21T09:52:00Z'), {}, { numbers: TO_MAKE });
  down.commentStatus = [500, 500, 500];
  const lost = await runMain(down, T('2026-10-21T10:07:00Z'), { alerts: [f('alerts:policy', { text: 'fallback policy' })] }, { ...nums, env: { HEALTH_MENTION: 'nickaroot' } });
  assert.equal(lost.code, 1);
  const rolled = parseBoardState(down.board('[health] alert pipeline')!.body, 'alerts')!;
  assert.deepEqual([rolled.entries['alerts:policy']!.notified, rolled.entries['alerts:policy']!.mentioned, rolled.entries['alerts:policy']!.retryComment], [null, false, true]);
  assert.equal(rolled.days['2026-10-21']!.mentions, 0);
  assert.ok(!rolled.log.some((x) => x.event === 'mention'));
  await runMain(down, T('2026-10-21T10:22:00Z'), { alerts: [f('alerts:policy', { text: 'fallback policy' })] }, { ...nums, env: { HEALTH_MENTION: 'nickaroot' } });
  assert.match(down.board('[health] alert pipeline')!.comments[0]!, /^@nickaroot P1 `alerts:policy` opened/);
});

test('main: after a gap over 90 min, "Health runs again" only when the platform board has the liveness check\'s outage comment since the last reconcile', async () => {
  const nums = { numbers: NUMBERS };
  const setup = async (): Promise<FakeGitHub> => {
    const gh = new FakeGitHub();
    await runMain(gh, T('2026-10-21T09:52:00Z'), {}, { numbers: TO_MAKE });
    await runMain(gh, T('2026-10-21T10:07:00Z'), {}, nums);
    gh.calls = [];
    return gh;
  };
  const listings = (gh: FakeGitHub): string[] => gh.calls.filter((c) => c.method === 'GET' && c.url.includes('/comments?since=')).map(callText);

  const quiet = await setup();
  const q = await runMain(quiet, T('2026-10-21T12:07:00Z'), {}, nums);
  assert.equal(q.code, 0);
  assert.deepEqual(listings(quiet), [`GET /repos/${REPO}/issues/102/comments?since=${encodeURIComponent('2026-10-21T10:07:00.000Z')}&per_page=100`]);
  assert.deepEqual(quiet.board('[health] platform')!.comments, [], 'no outage was said: nothing to answer');
  assert.ok(q.lines.some((l) => l.startsWith('::warning title=Health liveness::')));

  const said = await setup();
  said.board('[health] platform')!.comments.push(`health is down: ...\n\n${outageMarker(T('2026-10-21T10:07:00Z'))}`);
  await runMain(said, T('2026-10-21T12:07:00Z'), {}, nums);
  assert.match(said.board('[health] platform')!.comments[1]!, /^\*\*Health runs again\*\* — the previous health run reconciled at 2026-10-21 10:07Z, 2\.0 h before this one/);

  const unread = await setup();
  unread.commentsListStatus = 502;
  const u = await runMain(unread, T('2026-10-21T12:07:00Z'), {}, nums);
  assert.ok(u.lines.some((l) => l.startsWith("::warning title=Health reconcile::cannot read board #102's comments (HTTP 502")));
  assert.match(unread.board('[health] platform')!.comments[0]!, /^\*\*Health runs again\*\*/, 'unreadable: by the gap alone');

  // Under the line: no lookup at all.
  const near = await setup();
  await runMain(near, T('2026-10-21T11:07:00Z'), {}, nums);
  assert.deepEqual(listings(near), []);
});

test('main: an unreadable findings file or no directory marks evaluators missing; --dry-run writes nothing', async () => {
  const gh = new FakeGitHub();
  const now = T('2026-10-21T10:07:00Z');
  const lines: string[] = [];
  const dir = findingsDir(docsAt(now, { feed: null }), { 'feed.json': '{"schema":' });
  await main({ argv: ['--findings-dir', 'findings'], env: ENV, fetchImpl: gh.fetchImpl, now: () => now, sleep: async () => {}, log: (l) => lines.push(l), appendFile: () => {}, ...withNumbers(dir, TO_MAKE) });
  const state = parseBoardState(gh.board('[health] platform')!.body, 'platform')!;
  assert.match(state.entries['watcher:evaluator:feed']!.text, /feed\.json is unreadable: /);

  const none = new FakeGitHub();
  await main({ argv: ['--findings-dir', 'nowhere'], env: ENV, fetchImpl: none.fetchImpl, now: () => now, sleep: async () => {}, log: () => {}, appendFile: () => {}, ...withNumbers(findingsDir([]), TO_MAKE) });
  const st = parseBoardState(none.board('[health] platform')!.body, 'platform')!;
  assert.deepEqual(Object.keys(st.entries), ['watcher:evaluator:alerts', 'watcher:evaluator:feed', 'watcher:evaluator:platform']);

  const dry = new FakeGitHub();
  const out = await runMain(dry, now, { feed: [tmd()] }, { argv: ['--findings-dir', 'findings', '--dry-run'], env: { HEALTH_MENTION: 'nickaroot' } });
  assert.equal(out.code, 0);
  assert.deepEqual(dry.writes(), []);
  assert.ok(out.lines.some((l) => l.startsWith('----- new board "[health] feed"')));
  assert.ok(out.lines.some((l) => l.startsWith('----- comment on "[health] feed" -----')));
  // Without a token a dry run starts from empty boards; a real run treats it as unreadable boards.
  const local = await runMain(new FakeGitHub(), now, { feed: [tmd()] }, { argv: ['--findings-dir', 'findings', '--dry-run'], env: { GH_TOKEN: '' } });
  assert.equal(local.code, 0);
  const real = await runMain(new FakeGitHub(), now, { alerts: [f('alerts:policy', { text: 'fallback' })] }, { env: { GH_TOKEN: '' } });
  assert.equal(real.code, 3);
  assert.equal(await main({ argv: ['--bogus'], env: ENV, log: () => {} }), 3);
});

test('main --gate: writes run= and selftest= to GITHUB_OUTPUT; skips the fallback cron after a dispatched run; any API error runs', async () => {
  const now = T('2026-10-21T15:22:39Z');
  const gate = async (gh: FakeGitHub, env: Record<string, string>): Promise<{ code: number; out: string[]; summary: string[] }> => {
    const out: string[] = [];
    const summary: string[] = [];
    const code = await main({
      argv: ['--gate'],
      env: { GH_TOKEN: 't', GITHUB_REPOSITORY: REPO, GITHUB_OUTPUT: '/out', GITHUB_STEP_SUMMARY: '/sum', ...env },
      fetchImpl: gh.fetchImpl,
      now: () => now,
      sleep: async () => {},
      log: () => {},
      appendFile: (p, s) => (p === '/out' ? out : summary).push(s),
    });
    return { code, out, summary };
  };
  const gh = new FakeGitHub();
  gh.dispatched = [{ created_at: '2026-10-21T15:22:30Z', status: 'in_progress', conclusion: null }];
  const skip = await gate(gh, { EVENT: 'schedule', SCHEDULE: HEALTH_FALLBACK_CRON });
  assert.deepEqual(skip, { code: 0, out: ['run=false\nselftest=0\n'], summary: [skip.summary[0]!] });
  assert.match(skip.summary[0]!, /Skipped: a workflow_dispatch health run was created 9 s ago/);
  gh.dispatched = [{ created_at: '2026-10-21T15:22:30Z', status: 'completed', conclusion: 'cancelled' }];
  assert.deepEqual((await gate(gh, { EVENT: 'schedule', SCHEDULE: HEALTH_FALLBACK_CRON })).out, ['run=true\nselftest=0\n'], 'a cancelled run does not count');
  gh.runsStatus = 500;
  assert.deepEqual((await gate(gh, { EVENT: 'schedule', SCHEDULE: HEALTH_FALLBACK_CRON })).out, ['run=true\nselftest=0\n']);
  const calls = gh.calls.length;
  assert.deepEqual((await gate(gh, { EVENT: 'workflow_dispatch', SELFTEST_INPUT: 'true' })).out, ['run=true\nselftest=1\n']);
  assert.equal(gh.calls.length, calls, 'no API call for a dispatched run');
  assert.deepEqual((await gate(gh, { EVENT: 'schedule', SCHEDULE: SELFTEST_CRON })).out, ['run=true\nselftest=1\n']);
});

test('the P2 red hour is measured from when the entry first became P2, across a frozen stretch', () => {
  const w = new World();
  const api = f('platform:api', { text: 'api.theshelter.app/v1/health is DOWN: HTTP 522 after 3 attempt(s)' });
  assert.equal(w.run('2026-10-21T10:07:00Z', { platform: [api] }).exitCode, 1);
  assert.equal(w.run('2026-10-21T10:22:00Z', { platform: null }).exitCode, 1, 'frozen, still within the hour');
  assert.equal(w.run('2026-10-21T11:07:00Z', { platform: null }).exitCode, 0, 'frozen, past the hour');
  assert.equal(w.entry('platform:api')!.open, true);
  assert.equal(w.entry('platform:api')!.redSinceMs, T('2026-10-21T10:07:00Z'));
});

test('time escalation counts from the episode start: a TMD certificate failure since 02:01 escalates 24 h later', () => {
  const w = new World();
  const since = T('2026-10-09T02:01:00Z');
  const r = w.run('2026-10-09T04:07:00Z', { feed: [tmd('P3', since)] });
  assert.equal(r.comments.length, 1);
  assert.match(r.comments[0]!.body, /since 2026-10-09 02:01Z, 2\.1 h\)/);
  assert.equal(w.run('2026-10-10T01:52:00Z', { feed: [tmd('P3', since)] }).comments.length, 0);
  const esc = w.run('2026-10-10T02:07:00Z', { feed: [tmd('P3', since)] });
  assert.equal(esc.comments.length, 1);
  assert.match(esc.comments[0]!.body, /— open for 24\.1 h: /);
  assert.equal(esc.exitCode, 0);
  assert.equal(w.run('2026-10-10T02:22:00Z', { feed: [tmd('P3', since)] }).comments.length, 0, 'escalates once');
});

test('the copies on every board: the last applied document is the max per evaluator', () => {
  const now = T('2026-10-21T10:07:00Z');
  const base = (board: Board, updatedMs: number, evaluators: BoardState['evaluators']): BoardState => ({
    v: 1,
    board,
    createdMs: updatedMs - 2 * HOUR,
    updatedMs,
    runId: '1',
    runUrl: null,
    evaluators,
    lastSelftestMs: null,
    pinsCheckedMs: updatedMs - HOUR,
    faults: [],
    entries: {},
    log: [],
    days: {},
  });
  const prev = {
    alerts: base('alerts', now - 30 * MIN, { alerts: now - 40 * MIN }),
    feed: base('feed', now - 15 * MIN, { alerts: now - 20 * MIN, feed: now - 20 * MIN }),
    platform: null,
  };
  const docs = new World().docs(now, {}, { generatedAtMs: now - 25 * MIN });
  const r = reconcile(prev, docs, now, [], { eventName: 'workflow_dispatch' });
  assert.equal(r.evaluators.alerts.state, 'stale', 'older than the max (the feed board copy)');
  assert.equal(r.evaluators.feed.state, 'stale');
  assert.equal(r.evaluators.platform.state, 'fresh');
  assert.equal(r.replay, false);
  assert.deepEqual(Object.keys(r.state.feed!.evaluators), ['alerts', 'feed', 'platform'], 'in evaluator order');
  assert.equal(r.state.feed!.evaluators.platform, now - 25 * MIN);
  assert.ok(!r.annotations.some((a) => a.includes('Health liveness')), 'the newest board was written 15 min ago: no gap');
});

// ---------------------------------------------------------------------------------------------------------
// The feed's own Cloudflare tokens (platform:cf-token-expiry:<token>), a rule that lists its P4

const tokenRow = (severity: Severity, text: string): Finding => f('platform:cf-token-expiry', { id: 'api', severity, sinceMs: null, text });
const TOKEN_KEY = 'platform:cf-token-expiry:api';

test('token expiry: no expiry set is a P4 row without a comment; a P2 and a P1 are announced, and a P4 after them is quiet', () => {
  const w = new World();
  const unset = tokenRow('P4', 'CF_API_TOKEN (the Pages deploy): no expiry set');
  for (const iso of every15('2026-10-21T08:07:00Z', '2026-10-21T08:37:00Z')) {
    const r = w.run(iso, { feed: [unset] }, ME);
    assert.deepEqual([w.entry(TOKEN_KEY)!.open, w.entry(TOKEN_KEY)!.severity, r.exitCode, r.comments.length], [true, 'P4', 0, 0], iso);
    assert.deepEqual(r.labels.platform, ['health-board', 'health:ok'], iso);
    assert.ok(r.annotations.every((a) => !/^::(error|warning)/.test(a)), r.annotations.join('\n'));
  }
  assert.match(w.bodies.platform!, /platform:cf-token-expiry:api/);
  assert.match(w.bodies.platform!, /no expiry set/);

  const due = tokenRow('P2', 'CF_API_TOKEN (the Pages deploy) expires in 21 day(s)');
  const first = w.run('2026-10-21T08:52:00Z', { feed: [due] }, ME);
  assert.equal(mentioning(first).length, 1);
  assert.match(first.comments[0]!.body, /\*\*P2 · `platform:cf-token-expiry:api`\*\* Cloudflare token expiring — .*expires in 21 day\(s\)/);
  assert.equal(first.exitCode, 1, 'a new P2 is red for its first hour');
  assert.deepEqual(first.labels.platform, ['health-board', 'health:p2']);
  assert.equal(w.run('2026-10-21T09:07:00Z', { feed: [due] }, ME).comments.length, 0);
  assert.equal(w.run('2026-10-21T10:07:00Z', { feed: [due] }, ME).exitCode, 0, 'green after the first hour');

  const urgent = w.run('2026-10-21T11:07:00Z', { feed: [tokenRow('P1', 'CF_API_TOKEN (the Pages deploy) expires in 7 day(s)')] }, ME);
  assert.deepEqual([urgent.exitCode, mentioning(urgent).length], [1, 1]);
  assert.equal(w.entry(TOKEN_KEY)!.episodeSinceMs, T('2026-10-21T08:52:00Z'), 'the episode starts where the row crossed the line');

  // A token without an expiry in its place: the row is listed again and the run is green.
  const replaced = w.run('2026-10-21T11:22:00Z', { feed: [unset] }, ME);
  assert.deepEqual([w.entry(TOKEN_KEY)!.open, w.entry(TOKEN_KEY)!.severity, replaced.exitCode, mentioning(replaced).length], [true, 'P4', 0, 0]);
  assert.deepEqual(replaced.labels.platform, ['health-board', 'health:ok']);
  assert.match(replaced.comments[0]!.body, /^\*\*Resolved · `platform:cf-token-expiry:api`\*\* .*the P1 is over/);
  assert.equal(w.entry(TOKEN_KEY)!.episodeSinceMs, T('2026-10-21T11:22:00Z'));
  assert.equal(w.run('2026-10-21T11:37:00Z', { feed: [unset] }, ME).comments.length, 0);
});

test('token expiry: a row that cannot be judged stays; a token that is in order again resolves it', () => {
  const w = new World();
  w.run('2026-10-21T08:07:00Z', { feed: [tokenRow('P4', 'no expiry set')] });
  for (const iso of every15('2026-10-21T08:22:00Z', '2026-10-21T09:22:00Z')) w.run(iso, {}, { unjudged: { feed: [TOKEN_KEY] } });
  assert.equal(w.entry(TOKEN_KEY)!.open, true);
  for (const iso of every15('2026-10-21T09:37:00Z', '2026-10-21T10:37:00Z')) w.run(iso, {});
  assert.notEqual(w.entry(TOKEN_KEY)?.open, true);
  assert.equal(w.comments.length, 0);
});

test('token expiry marker: with none on record it is held 24 h from the first run that saw it; an older one is a row on the second run', () => {
  const none = f('watcher:cf-token-marker', { sinceMs: null, text: 'no expiry marker of CF_API_TOKEN on record' });
  const w = new World();
  for (const iso of ['2026-10-20T08:07:00Z', '2026-10-20T08:22:00Z', '2026-10-21T07:52:00Z']) {
    const r = w.run(iso, { feed: [none] });
    assert.deepEqual([w.entry('watcher:cf-token-marker')?.open ?? false, r.comments.length, r.exitCode], [false, 0, 0], iso);
  }
  const late = w.run('2026-10-21T08:22:00Z', { feed: [none] });
  assert.deepEqual([w.entry('watcher:cf-token-marker')!.open, late.comments.length, late.exitCode], [true, 1, 0]);

  const stale = new World();
  const old = f('watcher:cf-token-marker', { sinceMs: T('2026-10-21T08:00:00Z'), text: 'the newest expiry marker of CF_API_TOKEN is 25 h old' });
  stale.run('2026-10-21T09:07:00Z', { feed: [old] });
  assert.equal(stale.entry('watcher:cf-token-marker')?.open ?? false, false, 'one run confirms nothing');
  const second = stale.run('2026-10-21T09:22:00Z', { feed: [old] });
  assert.deepEqual([stale.entry('watcher:cf-token-marker')!.open, second.comments.length, second.exitCode], [true, 1, 0]);
});
