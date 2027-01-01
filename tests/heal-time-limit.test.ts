import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { HEAL_TIME_LIMIT_MS, LIVE_RESOLVER_OPTIONS, dataPaths } from '../src/config.js';
import { type HealPosition, Resolver } from '../src/dedup.js';
import { readHealPosition, runFeedSideSteps } from '../src/heal.js';
import { LogBuffer, observationToRaw } from '../src/oplog.js';
import { configMap, loadRegistry, priorityMap } from '../src/providers.js';
import type { EventNode, Observation, RawObs } from '../src/types.js';

// The regular heal stops at a time limit and goes on in the next run, and the live Resolver reads its neighbours from the
// time index (LIVE_RESOLVER_OPTIONS).

const here = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));
const registry = loadRegistry(here('../providers/registry.json'));
const prio = priorityMap(registry);
const cfg = configMap(registry);
const NOW = Date.parse('2026-12-20T00:00:00Z');
const DAY = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();
const obs = (provider: string, id: string, over: Partial<RawObs> = {}): RawObs => ({
  provider, providerEventId: id, eventTimeMs: NOW - DAY, providerUpdatedMs: null, status: 'automatic', lat: 10, lon: 120, depth: 10, mag: 4.6, magType: 'mb',
  place: 'test', knownAliasIds: [], fields: {}, ...over,
});

/** `n` small events of one 0.2 degree cell, evenly over the two days that end a day before NOW. */
const cellRows = (n: number): RawObs[] =>
  Array.from({ length: n }, (_, i) =>
    obs('afad', `a${String(i).padStart(5, '0')}`, {
      eventTimeMs: NOW - 3 * DAY + i * Math.floor((2 * DAY) / n), lat: 38.41 + ((i * 7919) % 1000) / 10_000, lon: 27.01 + ((i * 104_729) % 1000) / 10_000, mag: 1 + (i % 10) / 10,
    }),
  );

/** The event map of `rows`, one event each, as an earlier run left it. */
function eventsOf(rows: readonly RawObs[]): Map<string, EventNode> {
  const map = new Map<string, EventNode>();
  for (const r of rows) {
    const { node } = new Resolver(new Map(), prio, cfg, NOW, { merge: false }).ingest(r, iso(NOW - DAY));
    map.set(node.feedId, node);
  }
  assert.equal(map.size, rows.length, 'setup: one event a row');
  return map;
}

/** 5,000 events with nothing to fold, then a pair of reports of one quake left apart, newest of all. */
function withPairAtTheEnd(): Map<string, EventNode> {
  return eventsOf([...cellRows(5000), obs('usgs', 'us1', { eventTimeMs: NOW - DAY / 2 }), obs('geofon', 'gfz1', { eventTimeMs: NOW - DAY / 2 + 1000, lat: 10.04 })]);
}

const byTime = (map: Map<string, EventNode>): EventNode[] =>
  [...map.values()].filter((n) => n.state === 'live').sort((a, b) => a.eventTimeMs - b.eventTimeMs || (a.feedId < b.feedId ? -1 : 1));
const at = (n: EventNode): HealPosition => ({ feed_id: n.feedId, event_time: iso(n.eventTimeMs) });

function sideRun(root: string, map: Map<string, EventNode>, stepMs: number, healDue = false): ReturnType<typeof runFeedSideSteps> {
  let clock = NOW;
  return runFeedSideSteps(root, new Resolver(map, prio, cfg, NOW, LIVE_RESOLVER_OPTIONS), new LogBuffer(0, iso(NOW)), { healDue, loadDays: 10, ingestTime: iso(NOW), now: () => (clock += stepMs) });
}

function inTemp(body: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'heal-limit-'));
  try {
    body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('the regular heal stops at its time limit and the next run goes on after the event it stopped at', () => {
  inTemp((root) => {
    const map = withPairAtTheEnd();
    const order = byTime(map);
    // Every look at the clock takes 15 ms, so a run gets to 2,999 events.
    const perRun = HEAL_TIME_LIMIT_MS / 15 - 1;
    const first = sideRun(root, map, 15);
    assert.deepEqual(first.regularHeal, { merged: 0, survivors: 0, capped: true, stoppedAt: at(order[perRun - 1]!) });
    assert.deepEqual(readHealPosition(root), at(order[perRun - 1]!));

    const second = sideRun(root, map, 15).regularHeal!;
    assert.deepEqual([second.merged, second.capped], [1, true], 'the pair at the end folds in the second run');
    // It wrapped around to the oldest events: 5,002 less the 2,999 of the first run, and the pair counts twice.
    assert.deepEqual(second.stoppedAt, at(order[2 * perRun - order.length - 1]!));

    const third = sideRun(root, map, 0).regularHeal!;
    assert.deepEqual([third.merged, third.capped, third.stoppedAt], [0, false, null]);
    assert.equal(existsSync(dataPaths(root).healPosition), false, 'a heal that looked at every event starts at the oldest again');
  });
});

test('the epoch heal has no time limit and ends a heal that was spread over runs', () => {
  inTemp((root) => {
    const map = withPairAtTheEnd();
    sideRun(root, map, 15);
    assert.ok(existsSync(dataPaths(root).healPosition));
    assert.equal(sideRun(root, map, 15, true).heal?.merged, 1);
    assert.equal(existsSync(dataPaths(root).healPosition), false);
  });
});

test('a position whose event is gone keeps its place; an unreadable one starts at the oldest event', () => {
  const map = eventsOf(cellRows(20));
  const order = byTime(map);
  const stops = (after: HealPosition | null): string => {
    let calls = 0;
    // Time for three events.
    const r = new Resolver(map, prio, cfg, NOW, LIVE_RESOLVER_OPTIONS).heal(iso(NOW), Infinity, { ms: 4, now: () => ++calls, after });
    assert.equal(r.capped, true);
    return r.stoppedAt!.feed_id;
  };
  assert.equal(stops(null), order[2]!.feedId);
  const gone = at(order[9]!);
  map.delete(gone.feed_id);
  assert.equal(stops(gone), order[12]!.feedId);
  assert.equal(stops(at(order[19]!)), order[2]!.feedId, 'after the newest event comes the oldest');

  inTemp((root) => {
    assert.equal(readHealPosition(root), null);
    const f = dataPaths(root).healPosition;
    mkdirSync(dirname(f), { recursive: true });
    for (const body of ['{"feed_id"', 'null', '[]', '{"feed_id":1,"event_time":"2026-12-19T00:00:00.000Z"}', '{"feed_id":"efd_x","event_time":"then"}']) {
      writeFileSync(f, body);
      assert.equal(readHealPosition(root), null, body);
    }
  });
});

test('a run over 10,000 small events of one cell takes seconds: 5,000 rows, half of them revised, then the heal', () => {
  const rows = cellRows(10_000);
  const map = eventsOf(rows);
  const started = performance.now();
  const r = new Resolver(map, prio, cfg, NOW, LIVE_RESOLVER_OPTIONS);
  for (const [i, row] of rows.slice(-5000).entries()) r.ingest(i % 2 ? row : { ...row, depth: 11 }, iso(NOW));
  const heal = r.heal(iso(NOW));
  const seconds = (performance.now() - started) / 1000;
  assert.deepEqual([heal.merges.length, heal.capped], [0, false]);
  assert.ok(seconds < 60, `${seconds.toFixed(1)} s`);
});

test('the time index changes nothing: every observation-log fixture gives the same lines and events with and without it', () => {
  const files = readdirSync(here('fixtures')).filter((f) => f.endsWith('.ndjson') && readFileSync(here(`fixtures/${f}`), 'utf8').startsWith('{"seq":'));
  let folds = 0;
  for (const f of files) {
    const lines = readFileSync(here(`fixtures/${f}`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Observation);
    const last = lines.at(-1)!.ingest_time;
    const replay = (opts: object): string => {
      const map = new Map<string, EventNode>();
      const r = new Resolver(map, prio, cfg, Date.parse(last), { hotFloorMs: 0, ...opts });
      const log = new LogBuffer(0, last);
      for (const o of lines) if (o.op === 'observe') log.recordIngest(observationToRaw(o), r.ingest(observationToRaw(o), o.ingest_time));
      const { merges, survivors } = r.heal(last);
      log.recordFolds(merges, survivors, 'heal');
      if (opts === LIVE_RESOLVER_OPTIONS) folds += log.merged;
      return JSON.stringify([log.lines, [...map.values()]]);
    };
    assert.equal(replay(LIVE_RESOLVER_OPTIONS), replay({ rules: LIVE_RESOLVER_OPTIONS.rules }), f);
  }
  assert.ok(files.length >= 15 && folds > 10, `${files.length} fixtures, ${folds} folds`);
});
