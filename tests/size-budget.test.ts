import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { admitRow } from '../src/admit.js';
import { eventDayKey, loadEventMap, saveEventMap } from '../src/bitemporal.js';
import { DayBudget, EVENT_BYTES, LogLimit, loadLogCounts, saveLogCounts, type LogCounts } from '../src/budget.js';
import { appendChanges, type ChangeRecord } from '../src/changes.js';
import {
  CHANGE_LOG_PUBLISHED_BYTES,
  CLEARTEXT_PROVIDERS,
  CLEARTEXT_PROVIDER_DAY_BYTES,
  DAY_BYTES_LIMIT,
  FETCH_LIMIT,
  LIVE_INDEX_DAYS,
  LIVE_RESOLVER_OPTIONS,
  MAX_PROVIDER_ROWS_PER_EVENT,
  PROVIDER_DAY_BYTES,
  PROVIDER_DAY_EXTRA,
  REVISIONS_PER_DAY,
  REVISIONS_PER_RUN,
  REVISION_LOG_SHARE,
  SOURCE_LOG_BYTES_PER_DAY,
  dataPaths,
} from '../src/config.js';
import { Resolver } from '../src/dedup.js';
import { dayFileName, emptyGeneration, writeGeneration } from '../src/event-map-store.js';
import { parseGeoJSON } from '../src/fdsn.js';
import { fitDay, fitDays } from '../src/fit-days.js';
import { partitionTexts, readBaselineRecord, sha256Hex } from '../src/live-baseline.js';
import { LIVE_SILENT_FILE, nextSilentLog, silentChangesAgainst, writeLiveIndex } from '../src/live-sync.js';
import { withdrawZeroedReports } from '../src/heal.js';
import { LogBuffer, observationToRaw } from '../src/oplog.js';
import { NO_PARTITION_FORMAT, dayPartitionFile, dayPartitionText, loadPartitionFormat } from '../src/partitions.js';
import { configMap, loadRegistry, priorityMap } from '../src/providers.js';
import { summaryFeats } from '../src/summaries.js';
import { revisionSweep } from '../src/sweep.js';
import { keepCursor, nextCursors, type SweepRun } from '../src/sweep-cursor.js';
import type { EventNode, Observation, ProvenanceRow, RawObs } from '../src/types.js';

// How much one source may add (src/budget.ts: bytes per event day, revisions per run and day) and how large a published
// day gets (src/fit-days.ts), up to a whole aggregate, derive and validate run.

const here = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));
const registry = loadRegistry(here('../providers/registry.json'));
const prio = priorityMap(registry);
const cfg = configMap(registry);
const DAY = 86_400_000;
const T = Date.parse('2026-12-20T00:00:00Z');
const DAY_KEY = '2026-12-20';
const iso = (ms: number): string => new Date(ms).toISOString();

const obs = (provider: string, id: string, eventTimeMs: number, over: Partial<RawObs> = {}): RawObs => ({
  provider, providerEventId: id, eventTimeMs, providerUpdatedMs: null, status: null, lat: 10, lon: 20, depth: 10, mag: 2, magType: 'ml',
  place: 'test', knownAliasIds: [], fields: {}, ...over,
});
/** Reports 4 s apart, no two of which are one quake. */
const many = (provider: string, n: number, over: (i: number) => Partial<RawObs> = () => ({})): RawObs[] =>
  Array.from({ length: n }, (_, i) => obs(provider, `${provider}${String(i).padStart(5, '0')}`, T + i * 4_000, { lat: ((i * 13) % 1600) / 10 - 80, lon: ((i * 37) % 3500) / 10 - 175, ...over(i) }));

const resolverAt = (map: Map<string, EventNode>, nowMs: number): Resolver => new Resolver(map, prio, cfg, nowMs, LIVE_RESOLVER_OPTIONS);
/** A Resolver that asks and tells the budget, as aggregate's does. */
const budgetedAt = (map: Map<string, EventNode>, nowMs: number, budget: DayBudget): Resolver => new Resolver(map, prio, cfg, nowMs, { ...LIVE_RESOLVER_OPTIONS, budget });
const NO_COUNTS: LogCounts = { day: '', bytes: {}, revisions: {} };
const ids = (rows: readonly RawObs[]): string[] => rows.map((r) => r.providerEventId).sort();

const row = (provider: string, id: string, timeMs: number, over: Partial<ProvenanceRow> = {}): ProvenanceRow => ({
  provider, nativeId: id, eventTimeMs: timeMs, providerUpdatedMs: null, status: null, lat: 10, lon: 20, depth: 10, mag: 2, magType: 'ml',
  place: 'test', chosen: true, license: 'x', attribution: 'x', doi: null, fields: {}, ...over,
});
/** A stored event with a row of each source; `pad` characters make its line longer. */
function event(id: string, sources: string[], over: Partial<EventNode> = {}, pad = 0): EventNode {
  const t = over.eventTimeMs ?? T + 3_600_000;
  const mag = over.mag === undefined ? 2 : over.mag;
  return {
    feedId: `efd_${id}`, aliases: sources.map((s) => `${s}:${id}`), eventTimeMs: t, firstIngestTime: iso(t + 60_000), lastIngestTime: iso(t + 60_000),
    lat: 10, lon: 20, depth: 10, mag, magType: 'ml', status: null, place: 'test', chosenProvider: sources[0]!,
    provenance: sources.map((s, i) => row(s, id, t, { mag, chosen: i === 0, fields: pad && i === 0 ? { note: 'n'.repeat(pad) } : {} })),
    revision: 1, firstSeenSeq: 1, lastSeq: 1, state: 'live', geohash: 'x', ...over,
  };
}
const partitionBytes = (nodes: EventNode[]): number => Buffer.byteLength(dayPartitionText(nodes, DAY_KEY, { ...NO_PARTITION_FORMAT, review_status_from: DAY_KEY }));

// --- the bytes of one source in one event day ---

test('CLEARTEXT_PROVIDERS are the registry sources with an http:// base', () => {
  assert.deepEqual([...CLEARTEXT_PROVIDERS].sort(), registry.filter((p) => p.base?.startsWith('http://')).map((p) => p.id).sort());
});

test('day budget: of 20,000 KOERI reports on one day the largest magnitudes are stored, within its budget, and the next run adds nothing', () => {
  const rows = many('koeri', 20_000, (i) => ({ mag: (i % 50) / 10, place: `KOERI ${i}` }));
  const other = many('usgs', 100, (i) => ({ lat: 85, lon: i * 3 - 150 }));
  const map = new Map<string, EventNode>();
  const first = new DayBudget(map.values()).admit([...rows, ...other]);
  const koeri = first.rows.filter((r) => r.provider === 'koeri');
  assert.equal(first.dropped, rows.length - koeri.length);
  assert.deepEqual(first.droppedBy, { koeri: first.dropped });
  assert.ok(koeri.length > 300 && koeri.length < 1_000, `${koeri.length} stored`);
  assert.equal(first.rows.length - koeri.length, 100, 'the other source keeps every report');
  const least = koeri.reduce((m, r) => Math.min(m, r.mag!), 9);
  assert.equal(rows.filter((r) => r.mag! > least && !koeri.some((k) => k.providerEventId === r.providerEventId)).length, 0, 'nothing larger is left out');
  const reversed = new DayBudget(map.values()).admit([...other, ...[...rows].reverse()]);
  assert.deepEqual(ids(reversed.rows), ids(first.rows), 'the order of the answer does not matter');

  const resolver = resolverAt(map, T + DAY);
  for (const r of first.rows) resolver.ingest(r, iso(T + DAY));
  const next = new DayBudget(map.values());
  assert.ok(next.usedBy('koeri', DAY_KEY) <= CLEARTEXT_PROVIDER_DAY_BYTES);
  assert.ok(partitionBytes([...map.values()].filter((n) => n.chosenProvider === 'koeri')) < CLEARTEXT_PROVIDER_DAY_BYTES * 1.2, 'the measure is close to the published bytes');
  const again = next.admit([...rows, ...other]);
  assert.deepEqual(ids(again.rows), ids(first.rows));
});

test('day budget: an https source has half as much again for new reports from M3 on, a plain-http one has not', () => {
  const large = (p: string): number => {
    const map = new Map<string, EventNode>();
    const budget = new DayBudget([]);
    const resolver = budgetedAt(map, T + DAY, budget);
    for (const r of budget.admit(many(p, 10_000, () => ({ mag: 3 }))).rows) resolver.ingest(r, iso(T + DAY));
    assert.equal(budget.usedBy(p, DAY_KEY), new DayBudget(map.values()).usedBy(p, DAY_KEY), 'kept up to date');
    return budget.usedBy(p, DAY_KEY);
  };
  assert.ok(large('emsc') > PROVIDER_DAY_BYTES && large('emsc') <= PROVIDER_DAY_BYTES * PROVIDER_DAY_EXTRA);
  assert.ok(large('koeri') <= CLEARTEXT_PROVIDER_DAY_BYTES);
  const small = new DayBudget([]).admit(many('emsc', 10_000, () => ({ mag: 2.9 })));
  const map = new Map<string, EventNode>();
  for (const r of small.rows) resolverAt(map, T + DAY).ingest(r, iso(T + DAY));
  assert.ok(new DayBudget(map.values()).usedBy('emsc', DAY_KEY) <= PROVIDER_DAY_BYTES);
});

test('day budget: reports lose their fields, the smallest magnitudes first, before any is left out; the members that identify them stay', () => {
  const rows = many('emsc', 1_000, (i) => ({ mag: i / 1_000, fields: { unid: `u${i}`, auth: 'EMSC', note: 'n'.repeat(3_000) } }));
  const out = new DayBudget([]).admit(rows);
  assert.equal(out.dropped, 0);
  assert.equal(out.rows.length, rows.length);
  assert.ok(out.trimmed > 100 && out.trimmed < 1_000, `${out.trimmed} trimmed`);
  out.rows.forEach((r, i) => {
    assert.equal(r.providerEventId, rows[i]!.providerEventId, 'in the order given');
    if (i < out.trimmed) assert.deepEqual(r.fields, { unid: `u${i}`, auth: 'EMSC' });
    else assert.equal(r, rows[i], 'an untouched report is the same object');
  });
});

test('day budget: a stored report that did not change is free, a revision may use the extra half, past that the stored row stays', () => {
  const map = new Map<string, EventNode>();
  const resolver = resolverAt(map, T + DAY);
  const stored = many('emsc', 1_200, () => ({ fields: { note: 'n'.repeat(500) } }));
  for (const r of stored) resolver.ingest(r, iso(T + DAY));
  const fill = (): DayBudget => new DayBudget(map.values());
  assert.ok(fill().usedBy('emsc', DAY_KEY) < PROVIDER_DAY_BYTES);
  // Every report again, each with 4,000 more bytes: 1,200 x 4,000 is more than what is left of the extra.
  const grown = stored.map((r) => ({ ...r, mag: 2.5, fields: { note: 'n'.repeat(4_500) } }));
  const out = fill().admit(grown);
  assert.ok(out.dropped > 0 && out.dropped < grown.length, `${out.dropped} left out`);
  assert.equal(out.trimmed, 0, 'a revision is taken whole or not at all');
  for (const r of out.rows) resolver.ingest(r, iso(T + DAY + 300_000));
  assert.ok(fill().usedBy('emsc', DAY_KEY) > PROVIDER_DAY_BYTES && fill().usedBy('emsc', DAY_KEY) <= PROVIDER_DAY_BYTES * PROVIDER_DAY_EXTRA);
  // Over the budget now: a new small report is left out, the unchanged ones and a revision of the same size pass.
  const same = [...out.rows].map((r) => ({ ...r }));
  const revised = { ...out.rows[0]!, mag: 2.6 };
  const late = fill().admit([...same.slice(1), revised, obs('emsc', 'new', T + 80_000_000)]);
  assert.deepEqual(late.droppedBy, { emsc: 1 });
  assert.ok(late.rows.includes(revised) && !late.rows.some((r) => r.providerEventId === 'new'));
});

test('day budget: retired events count, a report moved to another day counts there, a recovered report always passes', () => {
  const n = Math.ceil(PROVIDER_DAY_BYTES / EVENT_BYTES);
  const retired = Array.from({ length: n }, (_, i) => event(`r${i}`, ['emsc'], { state: 'tombstoned', provenance: [] }));
  const full = new DayBudget(retired);
  assert.equal(full.usedBy('emsc', DAY_KEY), n * EVENT_BYTES);
  const rescued = obs('emsc', 'rescued', T + 5_000);
  const out = full.admit([obs('emsc', 'a', T + 1_000), obs('usgs', 'b', T + 1_000), rescued], new Set([rescued]));
  assert.deepEqual(ids(out.rows), ['b', 'rescued']);

  const elsewhere = event('m', ['emsc'], { eventTimeMs: T - DAY });
  const moved = new DayBudget([...retired, elsewhere, ...Array.from({ length: n }, (_, i) => event(`s${i}`, ['emsc'], { state: 'tombstoned', provenance: [] }))]).admit([obs('emsc', 'm', T + 1_000)]);
  assert.deepEqual(moved.droppedBy, { emsc: 1 });
});

/** The most a source takes up on any day of the map, in bytes. */
const mostUsed = (map: Map<string, EventNode>, provider: string): number => {
  const budget = new DayBudget(map.values());
  return Math.max(...Array.from({ length: 9 }, (_, d) => budget.usedBy(provider, eventDayKey(T + (d - 1) * DAY))));
};
const MOST = PROVIDER_DAY_BYTES * PROVIDER_DAY_EXTRA;
/** One run over the reports of an answer, as aggregate makes it: how many were left out, before and during the ingest. */
function ingestRun(map: Map<string, EventNode>, rows: RawObs[], nowMs: number): { chosenOut: number; refused: number } {
  const budget = new DayBudget(map.values());
  const out = budget.admit(rows);
  const resolver = budgetedAt(map, nowMs, budget);
  for (const r of out.rows) resolver.ingest(r, iso(nowMs));
  const fresh = new DayBudget(map.values());
  for (const p of new Set(rows.map((r) => r.provider))) for (let d = -1; d < 8; d++) assert.equal(budget.usedBy(p, eventDayKey(T + d * DAY)), fresh.usedBy(p, eventDayKey(T + d * DAY)), 'kept up to date');
  return { chosenOut: out.dropped, refused: Object.values(budget.refused).reduce((n, r) => n + r, 0) };
}
const storedRows = (map: Map<string, EventNode>): ProvenanceRow[] => [...map.values()].filter((n) => n.state === 'live').flatMap((n) => n.provenance);
const naming = (id: string, bytes: number): Partial<RawObs> => ({ knownAliasIds: [`emsc:${id}`], fields: { ids: id, note: 'n'.repeat(bytes) } });

test('day budget: new reports of other days that name events of one day count on that day, run after run', () => {
  const map = new Map<string, EventNode>();
  const now = T + 6 * DAY + 3_600_000;
  ingestRun(map, many('emsc', 1_800), now);
  let total = 1_800;
  let left = 0;
  for (let run = 0; run < 5; run++) {
    const rows = many('emsc', 1_080, (i) => ({ providerEventId: `b${run}_${i}`, eventTimeMs: T + (1 + (i % 6)) * DAY + 5_000 + i, ...naming(`emsc${String((run * 1_080 + i) % 1_800).padStart(5, '0')}`, 16_000) }));
    const out = ingestRun(map, rows, now + (run + 1) * 300_000);
    assert.equal(out.refused, 0, 'chosen before the first is ingested');
    total += rows.length;
    left += out.chosenOut;
    assert.ok(mostUsed(map, 'emsc') <= MOST, `run ${run}: ${mostUsed(map, 'emsc')} bytes`);
    assert.equal(storedRows(map).length, total - left, 'every other report is stored');
  }
  assert.ok(left > 4_000, `${left} left out`);

  // The same with ids first seen in the answer itself: each report names the next, the last one is on the first day.
  const chain = many('emsc', 1_400, (i) => ({ providerEventId: `c${i}`, eventTimeMs: T + (i % 7) * DAY + 5_000 + i, ...(i % 7 ? naming(`c${i - 1}`, 16_000) : {}) }));
  const empty = new Map<string, EventNode>();
  const out = new DayBudget([]).admit(chain);
  const resolver = resolverAt(empty, now);
  for (const r of out.rows) resolver.ingest(r, iso(now));
  assert.ok(new DayBudget(empty.values()).usedBy('emsc', DAY_KEY) > PROVIDER_DAY_BYTES / 2, 'setup: they join on the first day');
  assert.ok(out.trimmed > 1_000 && mostUsed(empty, 'emsc') <= MOST, `${mostUsed(empty, 'emsc')} bytes`);
});

test('day budget: revisions that move the origin of a row to another day count on the day of its event as well', () => {
  const map = new Map<string, EventNode>();
  const now = T + 6 * DAY;
  // 110 events of 16 rows; the first row is the reviewed one and represents the event.
  ingestRun(map, many('emsc', 110, () => ({ status: 'reviewed', mag: 5 })), now);
  const others = (run: number, over: (i: number) => Partial<RawObs>): RawObs[] =>
    many('emsc', 110 * 15, (i) => ({ providerEventId: `x${i}`, eventTimeMs: T + (i % 110) * 4_000, ...naming(`emsc${String(i % 110).padStart(5, '0')}`, 0), ...over(i) })).filter((_, i) => run < 0 || Math.floor(i / 110) % 5 === run);
  ingestRun(map, others(-1, () => ({})), now);
  assert.deepEqual([map.size, storedRows(map).length], [110, 110 * 16], 'setup');
  let left = 0;
  for (let run = 0; run < 5; run++) {
    const out = ingestRun(map, others(run, (i) => ({ mag: 2.1, eventTimeMs: T + (run + 1) * DAY + i, ...naming(`emsc${String(i % 110).padStart(5, '0')}`, 16_000) })), now + (run + 1) * 300_000);
    left += out.chosenOut + out.refused;
    assert.ok(mostUsed(map, 'emsc') <= MOST, `run ${run}: ${mostUsed(map, 'emsc')} bytes`);
  }
  const revised = storedRows(map).filter((r) => r.mag === 2.1).length;
  assert.equal(revised, 110 * 15 - left);
  assert.ok(left > 0 && revised > 0, `${left} left out, ${revised} revised`);
  assert.equal(storedRows(map).length, 110 * 16, 'a revision left out keeps the stored row');
});

test('day budget: an event that moves to another day brings all its rows, so a day takes only the events that fit', () => {
  const map = new Map<string, EventNode>();
  const now = T + 6 * DAY;
  // On each of six days 12 events of 16 rows, 15 of them with 16 KB of text: about 3 MB a day.
  const first = (d: number, i: number): string => `f${d}_${i}`;
  const reps = Array.from({ length: 72 }, (_, k) => obs('emsc', first(k % 6, Math.floor(k / 6)), T + (k % 6) * DAY + k * 60_000, { lat: k - 36, lon: k * 4 - 150, status: 'reviewed', mag: 5 }));
  ingestRun(map, [...reps, ...reps.flatMap((r) => Array.from({ length: MAX_PROVIDER_ROWS_PER_EVENT - 1 }, (_, j) => ({ ...r, providerEventId: `${r.providerEventId}_${j}`, status: null, mag: 3, ...naming(r.providerEventId, 16_000) })))], now);
  assert.equal(storedRows(map).length, 72 * MAX_PROVIDER_ROWS_PER_EVENT, 'setup');
  // Every event is given an origin on the first day.
  const out = ingestRun(map, reps.map((r, k) => ({ ...r, eventTimeMs: T + k * 60_000 })), now + 300_000);
  assert.ok(out.refused > 0 && out.refused < 60, `${out.refused} refused`);
  assert.equal([...map.values()].filter((n) => eventDayKey(n.eventTimeMs) === DAY_KEY).length, 72 - out.refused);
  assert.ok(mostUsed(map, 'emsc') <= MOST, `${mostUsed(map, 'emsc')} bytes`);
});

test('day budget: events on both sides of midnight that name each other fold only while the day has room, after a report and in the heal', () => {
  const midnight = T + DAY;
  const now = T + 2 * DAY;
  const pair = (i: number, text: number, named: boolean): RawObs[] => [-1, 1].map((side) => {
    const id = (s: number): string => `${s < 0 ? 'before' : 'after'}${i}`;
    return obs('emsc', id(side), midnight + side * 5_000, { lat: (i % 16) * 10 - 75, lon: Math.floor(i / 16) * 10 - 170, mag: 3, ...naming(named ? id(-side) : 'none', text) });
  });
  const pairs = (named: boolean, text = 12_000): RawObs[] => Array.from({ length: 300 }, (_, i) => pair(i, text, named)).flat();
  const folded = (map: Map<string, EventNode>): number => [...map.values()].filter((n) => n.state === 'superseded').length;
  const check = (map: Map<string, EventNode>, what: string): void => {
    assert.ok(folded(map) > 0 && folded(map) < 300, `${what}: ${folded(map)} folds`);
    assert.ok(mostUsed(map, 'emsc') <= MOST, `${what}: ${mostUsed(map, 'emsc')} bytes`);
  };

  const revised = new Map<string, EventNode>();
  assert.deepEqual(ingestRun(revised, pairs(false, 9_000), now), { chosenOut: 0, refused: 0 });
  assert.equal(folded(revised), 0, 'setup: two events a pair');
  ingestRun(revised, pairs(true, 9_000).map((r) => ({ ...r, mag: 3.1 })), now + 300_000);
  check(revised, 'a report');

  // The heal over the same events, stored apart with their ids.
  const healed = new Map<string, EventNode>();
  const apart = new Resolver(healed, prio, cfg, now, { ...LIVE_RESOLVER_OPTIONS, merge: false });
  for (const r of pairs(false, 9_000)) apart.ingest(r, iso(now));
  const names = new Map(pairs(true, 9_000).map((r) => [r.providerEventId, r.fields]));
  for (const n of healed.values()) for (const r of n.provenance) r.fields = names.get(r.nativeId)!;
  const budget = new DayBudget(healed.values());
  budgetedAt(healed, now, budget).heal(iso(now));
  check(healed, 'the heal');
  assert.equal(budget.usedBy('emsc', DAY_KEY), new DayBudget(healed.values()).usedBy('emsc', DAY_KEY));

  // On a day with room every pair folds.
  const small = new Map<string, EventNode>();
  ingestRun(small, pairs(false, 0), now);
  ingestRun(small, pairs(true, 0).map((r) => ({ ...r, mag: 3.1 })), now + 300_000);
  assert.equal(folded(small), 300);
});

test('day budget: a report the Resolver leaves out mints nothing, moves no watermark and is taken once the day has room', () => {
  const now = T + DAY;
  const filler = Array.from({ length: Math.floor(MOST / EVENT_BYTES) }, (_, i) => event(`r${i}`, ['usgs'], { state: 'tombstoned', provenance: [] }));
  const map = new Map(filler.map((n) => [n.feedId, n]));
  const late = obs('usgs', 'late', T + 5_000, { providerUpdatedMs: T + DAY - 60_000 });
  const budget = new DayBudget(map.values());
  const resolver = budgetedAt(map, now, budget);
  assert.equal(resolver.ingest(late, iso(now)).overBudget, true);
  const marks: Record<string, number> = {};
  const log = new LogBuffer(0, iso(now));
  assert.equal(revisionSweep(resolver, log, [late], marks, iso(now), undefined, now).lateMinted.length, 0);
  assert.deepEqual([map.size, log.lines.length, marks, budget.refused], [filler.length, 0, {}, { usgs: 2 }]);

  // A recovered report is taken all the same.
  budget.admit([], new Set([late]));
  assert.equal(resolver.ingest(late, iso(now)).changed, true);
  const roomy = new Map(filler.slice(10).map((n) => [n.feedId, n]));
  const sweep = revisionSweep(budgetedAt(roomy, now, new DayBudget(roomy.values())), log, [late], marks, iso(now), undefined, now);
  assert.deepEqual([sweep.lateMinted.length, marks], [1, { usgs: late.providerUpdatedMs }]);
});

// --- revisions ---

test('revisions: 300 reports changing their magnitude in each of 288 runs keep the change log under its published size', () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-revisions-'));
  try {
    const map = new Map<string, EventNode>();
    const file = join(root, 'changes.ndjson');
    const rows = many('koeri', 300);
    let seq = 0;
    let cursor = 0;
    let counts = NO_COUNTS;
    let held = 0;
    let lines = 0;
    const run = (nowMs: number, reports: RawObs[]): LogLimit => {
      const resolver = resolverAt(map, nowMs);
      const limit = new LogLimit(counts, nowMs);
      const log = new LogBuffer(seq, iso(nowMs), limit);
      for (const r of reports) {
        const kind = resolver.reportKind(r);
        if (limit.holds(r, kind)) continue;
        const before = log.lines.length;
        log.recordIngest(r, resolver.ingest(r, iso(nowMs)));
        limit.countRevision(r, kind, log.lines.length - before);
      }
      seq = log.seq;
      counts = limit.counts();
      lines += log.lines.length;
      cursor = appendChanges(file, [...map.values()], cursor).cursor;
      return limit;
    };
    for (let i = 0; i < 288; i++) held += run(T + i * 300_000, rows.map((r) => ({ ...r, mag: 2 + i / 1_000 }))).heldTotal;
    assert.ok(held > 60_000, `${held} held`);
    assert.ok(lines >= REVISIONS_PER_DAY && lines <= REVISIONS_PER_DAY + 300, `${lines} lines`);
    assert.ok(statSync(file).size < CHANGE_LOG_PUBLISHED_BYTES, `${statSync(file).size} bytes`);

    // The source still brings a new earthquake that day, and its revisions count from 0 the next day.
    const late = T + 288 * 300_000 - 60_000;
    assert.equal(run(late, [obs('koeri', 'new', late - 60_000, { lat: 85 })]).heldTotal, 0);
    assert.ok([...map.values()].some((n) => n.aliases.includes('koeri:new')));
    const tomorrow = run(T + DAY, rows.map((r) => ({ ...r, mag: 2.7 })));
    assert.equal(tomorrow.heldTotal, 0);
    assert.deepEqual([counts.day, counts.revisions], ['2026-12-21', { koeri: 300 }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const logBytes = (lines: readonly Observation[]): number => lines.reduce((n, l) => n + Buffer.byteLength(JSON.stringify(l)) + 1, 0);
/** A line of the largest report, with room for what the fields leave out. */
const LINE = 26 * 1024;
/** The most a line has once its source is at the limit of a day. */
const SHORT_LINE = 1_024;

/** The observation-log lines and counts of runs over `answer`, one every five minutes, as aggregate makes them. */
function logRuns(map: Map<string, EventNode>, runs: number, startMs: number, answer: (run: number) => RawObs[]): { bytes: number[]; held: number; heldNew: number; counts: LogCounts } {
  let counts = NO_COUNTS;
  let seq = 0;
  let held = 0;
  let heldNew = 0;
  const bytes: number[] = [];
  for (let run = 0; run < runs; run++) {
    const nowMs = startMs + run * 300_000;
    const budget = new DayBudget(map.values());
    const resolver = budgetedAt(map, nowMs, budget);
    const limit = new LogLimit(counts, nowMs);
    const log = new LogBuffer(seq, iso(nowMs), limit);
    for (const r of budget.admit(answer(run)).rows) {
      const kind = resolver.reportKind(r);
      if (limit.holds(r, kind)) continue;
      const before = log.lines.length;
      log.recordIngest(r, resolver.ingest(r, iso(nowMs)));
      limit.countRevision(r, kind, log.lines.length - before);
    }
    seq = log.seq;
    counts = limit.counts();
    held += limit.heldTotal;
    heldNew += limit.heldNew['emsc'] ?? 0;
    bytes.push(logBytes(log.lines));
  }
  assert.equal(counts.bytes['emsc'], bytes.reduce((n, b) => n + b, 0), 'every line is counted');
  return { bytes, held, heldNew, counts };
}

test('log of a day: large reports that change in every run stop at the share of revisions, and new reports still come in up to the limit', () => {
  const map = new Map<string, EventNode>();
  // 600 reports of about 23 KB on seven days, all within the day budgets, then 100 new ones.
  const text = { a: 'a'.repeat(11_500), b: 'b'.repeat(11_500) };
  const rows = (run: number): RawObs[] => many('emsc', 600, (i) => ({ eventTimeMs: T + (i % 7) * DAY + i * 8_000, mag: 3 + run / 100, fields: text }));
  const late = many('emsc', 100, (i) => ({ providerEventId: `late${i}`, eventTimeMs: T + (i % 7) * DAY + 80_000_000 + i * 8_000, mag: 3, fields: text }));
  const share = SOURCE_LOG_BYTES_PER_DAY * REVISION_LOG_SHARE;
  const out = logRuns(map, 12, T + 7 * DAY, (run) => [...rows(run), ...(run === 11 ? late : [])]);
  assert.equal(map.size, 700, 'every new report is stored');
  const revised = out.bytes.slice(0, 11).reduce((n, b) => n + b, 0);
  assert.ok(revised >= share && revised <= share + LINE, `${revised} bytes with the revisions`);
  assert.equal(out.held + out.counts.revisions['emsc']!, 11 * 600, 'every other revision is counted');
  assert.ok(out.bytes[11]! > 100 * 23_000 && out.counts.bytes['emsc']! <= SOURCE_LOG_BYTES_PER_DAY);
});

test('log of a day: a source that makes room for new reports in every run stops at the limit', () => {
  const map = new Map<string, EventNode>();
  const text = { a: 'a'.repeat(11_500), b: 'b'.repeat(11_500) };
  // Each run lists 300 new large reports, and those of the run before without their text.
  const batch = (run: number, over: Partial<RawObs>): RawObs[] => many('emsc', 300, (i) => ({ providerEventId: `n${run}_${i}`, eventTimeMs: T + (i % 7) * DAY + i * 8_000 + run * 700, mag: 3, ...over }));
  const out = logRuns(map, 6, T + 7 * DAY, (run) => [...(run ? batch(run - 1, { mag: 3.1 }) : []), ...batch(run, { fields: text })]);
  assert.ok(out.heldNew > 0, `${out.heldNew} new reports left out`);
  assert.ok(out.counts.bytes['emsc']! >= SOURCE_LOG_BYTES_PER_DAY && out.counts.bytes['emsc']! <= SOURCE_LOG_BYTES_PER_DAY + LINE);
  assert.equal(out.bytes.at(-1), 0);
});

test('log of a day: 5,000 withdrawals of large reports are all applied, by deletes and by zeroed reports, and past the limit their lines have no text', () => {
  const now = T + 5 * DAY;
  const big = (names: [string, string]): Partial<RawObs> => ({ place: '\u5b57'.repeat(500), status: '\u5b57'.repeat(64), magType: '\u5b57'.repeat(32), fields: { [names[0]]: 'x'.repeat(15_000), [names[1]]: 'y'.repeat(8_000) } });
  const rows = (over: Partial<RawObs> = {}): RawObs[] => many('usgs', 5_000, (i) => ({ eventTimeMs: T + (i % 5) * DAY + i * 10_000, ...over }));
  const ways = {
    deletes: (resolver: Resolver, log: LogBuffer, names: [string, string]) => {
      for (const raw of rows(big(names))) {
        const r = resolver.tombstoneProvider(raw, iso(now));
        if (r?.changed) log.record(raw, r, 'tombstone');
      }
    },
    zeroed: (resolver: Resolver, log: LogBuffer, names: [string, string]) => {
      withdrawZeroedReports(resolver, log, rows({ ...big(names), lat: 0, lon: 0, mag: 0 }), iso(now));
    },
  };
  for (const [way, withdraw] of Object.entries(ways)) {
    for (const before of [0, SOURCE_LOG_BYTES_PER_DAY]) {
      for (const names of [['a', 'b'], ['ids', 'auth']] as [string, string][]) {
        const what = `${way}, ${before} bytes before, ${names.join()}`;
        const map = new Map<string, EventNode>();
        const resolver = resolverAt(map, now);
        for (const r of rows()) resolver.ingest(r, iso(now));
        const limit = new LogLimit({ day: eventDayKey(now), bytes: { usgs: before }, revisions: {} }, now);
        const log = new LogBuffer(0, iso(now), limit);
        withdraw(resolver, log, names);
        const gone = log.lines.filter((l) => l.op === 'tombstone');
        assert.equal(gone.length, 5_000, what);
        assert.ok([...map.values()].every((n) => n.state !== 'live'), what);
        const full = log.lines.filter((l) => Object.keys(l.fields).length);
        const short = gone.filter((l) => !Object.keys(l.fields).length);
        assert.ok(before + logBytes(full) <= SOURCE_LOG_BYTES_PER_DAY + LINE, `${what}: ${logBytes(full)} bytes in full`);
        assert.equal(full.length > 0, before === 0, what);
        assert.equal(limit.shortenedTotal, log.lines.length - full.length, what);
        for (const l of short) assert.ok(logBytes([l]) <= SHORT_LINE && l.place === null && l.status === null && l.magType === null, what);
        assert.equal(limit.counts().bytes['usgs'], before + logBytes(log.lines), what);

        // A replay of the lines withdraws the same rows.
        const again = new Map<string, EventNode>();
        const replay = resolverAt(again, now);
        for (const r of rows()) replay.ingest(r, iso(now));
        for (const l of log.lines) if (l.op === 'tombstone') replay.tombstoneProvider(observationToRaw(l), iso(now));
        assert.ok([...again.values()].every((n) => n.state !== 'live'), what);
      }
    }
  }
});

test('log of a day: every kind of line passes the limit of the source it names; another source and the next day are not touched', () => {
  const now = T + DAY;
  const full: LogCounts = { day: eventDayKey(now), bytes: { usgs: SOURCE_LOG_BYTES_PER_DAY }, revisions: {} };
  const node = event('a', ['usgs'], { place: 'here', status: 'reviewed' });
  const other = event('b', ['usgs'], { place: 'there', status: 'reviewed' });
  const raw = obs('usgs', 'a', T, { place: 'here', fields: { ids: 'a', note: 'n' } });
  const done = { node, changed: true, revision: 2, merges: [] };
  const write = (log: LogBuffer, r: RawObs): void => {
    log.record(r, { ...done, merges: [{ loser: other, survivor: node, reason: 'r'.repeat(5_000) }], rehomed: { from: done, old: r, reason: 're-homed' } });
    log.recordRow(r, done);
    log.recordCorrections([node], 'c'.repeat(5_000));
    log.recordFolds([{ loser: other, survivor: node, reason: 'fold' }], [node], 'heal');
  };
  const log = new LogBuffer(0, iso(now), new LogLimit(full, now));
  write(log, raw);
  assert.deepEqual(log.lines.map((l) => l.op), ['tombstone', 'merge', 'observe', 'observe', 'correction', 'merge', 'correction']);
  for (const l of log.lines) {
    assert.deepEqual([l.fields, l.place, l.status, l.magType], [{}, null, null, null], l.op);
    assert.ok(logBytes([l]) <= SHORT_LINE && l.feed_id && l.provider_event_id, l.op);
  }
  for (const [at, provider] of [[now, 'emsc'], [now + DAY, 'usgs']] as const) {
    const free = new LogBuffer(0, iso(at), new LogLimit(full, at));
    free.record({ ...raw, provider }, done);
    assert.deepEqual([free.lines[0]!.fields, free.lines[0]!.place], [raw.fields, 'here']);
  }
});

test('revisions: a sweep stops at the limit of a run, keeps its watermark and cursor, and goes on in the next run', () => {
  const map = new Map<string, EventNode>();
  const rows = many('usgs', REVISIONS_PER_RUN + 50);
  const seed = resolverAt(map, T + DAY);
  for (const r of rows) seed.ingest(r, iso(T + DAY));
  const now = T + DAY + 300_000;
  const updates = rows.map((r, i) => ({ ...r, mag: 2.4, providerUpdatedMs: T + DAY + i }));
  const sweepOnce = (counts: LogCounts, watermarks: Record<string, number>): { held: Record<string, number>; counts: LogCounts } => {
    const limit = new LogLimit(counts, now);
    revisionSweep(resolverAt(map, now), new LogBuffer(0, iso(now), limit), updates, watermarks, iso(now), undefined, now);
    return { held: limit.held, counts: limit.counts() };
  };
  const marks: Record<string, number> = {};
  const first = sweepOnce(NO_COUNTS, marks);
  assert.deepEqual(first.held, { usgs: 50 });
  assert.equal(marks['usgs'], T + DAY + REVISIONS_PER_RUN - 1, 'the newest row applied');
  assert.deepEqual(sweepOnce(first.counts, marks).held, {}, 'the rest fits the next run');
  assert.equal([...map.values()].filter((n) => n.mag === 2.4).length, rows.length);

  const prev = { through: 1, epoch: 1 } as unknown as NonNullable<SweepRun['cursor']>;
  const key = 'usgs:updated';
  const swept = { key, cursor: { ...prev, through: 2 }, status: { through: 2, epoch: 2 } } as unknown as SweepRun;
  keepCursor(swept, prev);
  assert.deepEqual(nextCursors({ [key]: prev }, [swept]), { [key]: prev });
  assert.deepEqual([swept.status.through, swept.status.epoch], [1, 1]);
});

test('revisions: the counts are stored by day; a missing or unreadable file counts as none', () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-counts-'));
  try {
    const path = dataPaths(root).logCounts;
    assert.deepEqual(loadLogCounts(path), { counts: NO_COUNTS, unreadable: false });
    const counts: LogCounts = { day: DAY_KEY, bytes: { usgs: 9_000, afad: 700, koeri: 500 }, revisions: { usgs: 3, afad: 1 } };
    saveLogCounts(path, counts);
    assert.deepEqual(loadLogCounts(path), { counts, unreadable: false });
    for (const bad of ['{', '[]', '{"day":1,"bytes":{},"revisions":{}}', '{"day":"2026-12-20","bytes":{}}']) {
      writeFileSync(path, bad);
      assert.deepEqual(loadLogCounts(path), { counts: NO_COUNTS, unreadable: true }, bad);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// --- the size of a published day ---

test('fitDay: a day within the limit is published as it is, the same array', () => {
  const nodes = [event('a', ['usgs']), event('b', ['emsc'], { state: 'tombstoned' })];
  assert.equal(fitDay(nodes), nodes);
  const fit = fitDays(nodes);
  assert.deepEqual([fit.nodes, fit.shed, fit.shedTotal, fit.byDay.get(DAY_KEY)], [nodes, {}, 0, nodes]);
});

test('fitDay: 10,000 tombstoned events leave a day first, the oldest retirement first; every live event stays', () => {
  const live = [event('one', ['koeri']), event('two', ['usgs', 'emsc'])];
  const retired = Array.from({ length: 10_000 }, (_, i) => event(`t${String(i).padStart(5, '0')}`, ['emsc'], { state: 'tombstoned', lastIngestTime: iso(T + i * 1_000) }));
  const nodes = [...retired.slice(5_000), ...live, ...retired.slice(0, 5_000)];
  assert.ok(partitionBytes(nodes) > DAY_BYTES_LIMIT, 'setup');
  const fit = fitDay(nodes);
  assert.ok(partitionBytes(fit) <= DAY_BYTES_LIMIT && partitionBytes(fit) > DAY_BYTES_LIMIT * 0.99);
  for (const n of live) assert.ok(fit.includes(n));
  const left = fit.filter((n) => n.state !== 'live').map((n) => n.feedId).sort();
  assert.deepEqual(left, retired.slice(-left.length).map((n) => n.feedId), 'the newest retirements');
  assert.deepEqual(fit.map((n) => n.feedId), nodes.filter((n) => fit.includes(n)).map((n) => n.feedId), 'in the order given');
});

test('fitDay: of the live events those only one source lists go first, from the source with the most bytes; two sources or M4.5 over https keep an event', () => {
  const small = (p: string, n: number): EventNode[] => Array.from({ length: n }, (_, i) => event(`${p}${String(i).padStart(4, '0')}`, [p], { mag: (i % 30) / 10, eventTimeMs: T + i * 1_000 }, 1_000));
  const koeri = small('koeri', 3_000);
  const afad = small('afad', 400);
  const kept = [event('big', ['emsc'], { mag: 4.5 }), event('both', ['koeri', 'afad'], { mag: 0.1 })];
  const loud = event('loud', ['koeri'], { mag: 6 });
  const nodes = [...koeri, loud, ...afad, ...kept];
  const fit = fitDay(nodes);
  assert.ok(partitionBytes(fit) <= DAY_BYTES_LIMIT);
  for (const n of [...kept, ...afad, loud]) assert.ok(fit.includes(n), n.feedId);
  const least = fit.filter((n) => n.chosenProvider === 'koeri' && n.provenance.length === 1).reduce((m, n) => Math.min(m, n.mag!), 9);
  assert.equal(koeri.filter((n) => n.mag! > least && !fit.includes(n)).length, 0, 'smallest magnitudes first');
  const shuffled = [...nodes].sort((a, b) => sha256Hex(a.feedId).localeCompare(sha256Hex(b.feedId)));
  assert.deepEqual(fitDay(shuffled).map((n) => n.feedId).sort(), fit.map((n) => n.feedId).sort(), 'whatever order the nodes come in');

  // A magnitude alone does not keep an event of a plain-http source, and nothing is kept past the limit.
  const strong = (p: string): EventNode[] => Array.from({ length: 4_000 }, (_, i) => event(`${p}s${i}`, [p], { mag: 6 }, 1_000));
  const mixed = fitDay([...strong('koeri'), ...kept]);
  assert.ok(partitionBytes(mixed) <= DAY_BYTES_LIMIT && kept.every((n) => mixed.includes(n)));
  const all = fitDay([...strong('emsc'), kept[1]!]);
  assert.ok(partitionBytes(all) <= DAY_BYTES_LIMIT && all.includes(kept[1]!), 'then the large ones of one source, before one two sources list');
  const pairs = Array.from({ length: 6_000 }, (_, i) => event(`p${i}`, ['usgs', 'emsc'], { mag: i / 1_000 }));
  const last = fitDay(pairs);
  assert.ok(partitionBytes(last) <= DAY_BYTES_LIMIT && last.includes(pairs.at(-1)!) && !last.includes(pairs[0]!));
});

test('partitionTexts leaves out what derive leaves out of a full day; an event that comes back is a silent change every covering delta carries', () => {
  const now = T + DAY / 2;
  const swarm = Array.from({ length: 4_000 }, (_, i) => event(`k${String(i).padStart(4, '0')}`, ['koeri'], { mag: 1 + (i % 10) / 10, eventTimeMs: T + i * 1_000 }, 1_000));
  const quiet = event('quiet', ['koeri'], { mag: 0.5 });
  const before = [...swarm, quiet];
  const fit = fitDays(before);
  assert.ok(!fit.nodes.includes(quiet) && fit.shed[DAY_KEY] === fit.shedTotal && fit.shedTotal > 0);
  const text = dayPartitionText(fit.byDay.get(DAY_KEY)!, DAY_KEY, NO_PARTITION_FORMAT);
  assert.equal(partitionTexts(before, [DAY_KEY], NO_PARTITION_FORMAT).get(DAY_KEY), text);

  // The change log has the event left out too: it is written from every node.
  const root = mkdtempSync(join(tmpdir(), 'efd-shed-'));
  try {
    const file = join(root, 'changes.ndjson');
    appendChanges(file, before, 0);
    assert.ok(readFileSync(file, 'utf8').split('\n').filter(Boolean).some((l) => (JSON.parse(l) as ChangeRecord).id === quiet.feedId));

    // The swarm is withdrawn down to what fits: `quiet` is published again with its old seq.
    const after = [...swarm.slice(0, 50), quiet];
    const lines = new Map([[DAY_KEY, new Map(text.split('\n').filter(Boolean).map((l) => [(JSON.parse(l) as { id: string }).id, l]))]]);
    const back = silentChangesAgainst(lines as never, fitDays(after).nodes, [DAY_KEY], 1, new Set([DAY_KEY]));
    assert.ok(back.includes(quiet.feedId), 'found by the comparison with the previous lines');
    const silent = nextSilentLog([], back, 1, now, 0);
    const live = writeLiveIndex(summaryFeats(after, now), after, { publicV1: join(root, 'v1'), nowMs: now, headSeq: 1, silent });
    for (const d of live.index.deltas) assert.ok(live.files[d.path]!.includes(quiet.feedId), d.name);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// --- a whole run ---

test('aggregate, derive, validate: 20,000 reports of one source on a day that already holds 7 MB give a day under its limit, twice the same', async () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-size-run-'));
  try {
    const data = join(root, 'data');
    const pub = join(root, 'public');
    mkdirSync(dataPaths(data).indexDir, { recursive: true });
    mkdirSync(join(root, 'tmp'));
    // A whole UTC day inside the hot window and the live index.
    const start = Math.floor(Date.now() / DAY) * DAY - DAY;
    const day = eventDayKey(start);
    // 4,500 events another source reported and withdrew, and one two sources list.
    const map = new Map<string, EventNode>();
    const add = (n: EventNode, i: number): void => void map.set(n.feedId, { ...n, firstSeenSeq: i, lastSeq: i });
    const feedId = (id: string): string => `efd_${id.padStart(26, '0')}`;
    for (let i = 0; i < 4_500; i++) add(event(`T${i}`, ['geofon'], { feedId: feedId(`T${i}`), eventTimeMs: start + i * 1_000, state: 'tombstoned', lastIngestTime: iso(start + i * 10_000) }, 500), i + 1);
    const both = event('B', ['geofon', 'emsc'], { feedId: feedId('B'), eventTimeMs: start + 80_000_000, lat: 84, lon: 100, mag: 1 });
    add(both, 4_501);
    saveEventMap(data, map);
    writeGeneration(data, { ...emptyGeneration(), head_seq: 4_501 });
    writeFileSync(dataPaths(data).head, `${JSON.stringify({ seq: 4_501, ingest_time: iso(start + 80_100_000) })}\n`);
    const seeded = join(dataPaths(data).observationsDir, `${day.replaceAll('-', '/')}.ndjson`);
    mkdirSync(join(seeded, '..'), { recursive: true });
    writeFileSync(seeded, `${JSON.stringify({ seq: 4_501, ingest_time: iso(start + 80_100_000), op: 'observe', provider: 'geofon', provider_event_id: 'B', feed_id: both.feedId, revision: 1, event_time: iso(both.eventTimeMs), lat: both.lat, lon: both.lon })}\n`);
    writeFileSync(dataPaths(data).watermarks, '{}\n');
    writeFileSync(join(root, 'registry.json'), JSON.stringify({ providers: registry.filter((p) => ['usgs', 'geofon', 'emsc'].includes(p.id)) }));
    writeFileSync(
      join(root, 'answer.mjs'),
      `const start = ${start};
const usgs = Array.from({ length: 20000 }, (_, i) => ({ type: 'Feature', id: 'us' + String(i).padStart(5, '0'),
  geometry: { type: 'Point', coordinates: [((i * 37) % 3500) / 10 - 175, ((i * 13) % 1600) / 10 - 80, 10] },
  properties: { time: start + i * 4000, updated: start + i * 4000, mag: 1 + (i % 40) / 10, magType: 'ml', place: 'x', status: 'automatic', type: 'earthquake', note: 'n'.repeat(i < 15000 ? 0 : 1500) } }));
const collection = (features) => new Response(JSON.stringify({ type: 'FeatureCollection', metadata: { count: features.length }, features }));
globalThis.fetch = async (url) => {
  const u = String(url);
  if (/updatedafter|includedeleted/.test(u) || !u.includes('usgs.gov')) return u.includes('format=text') ? new Response(null, { status: 204 }) : collection([]);
  return collection(usgs);
};
`,
    );
    const env: NodeJS.ProcessEnv = { ...process.env, DATA_DIR: data, PUBLIC_DIR: pub, RUNNER_TEMP: join(root, 'tmp'), REGISTRY_PATH: join(root, 'registry.json') };
    for (const k of ['FEED_RECOVER', 'RUN_INGEST_TIME', 'FETCH_LIMIT', 'LIVE_BASELINE_DIR']) delete env[k];
    const script = async (file: string, ...imports: string[]): Promise<string> => {
      const { stdout, stderr } = await promisify(execFile)(process.execPath, [...['tsx', ...imports].flatMap((i) => ['--import', i]), file], { cwd: here('..'), env, maxBuffer: 1 << 26 });
      return stdout + stderr;
    };
    const answer = pathToFileURL(join(root, 'answer.mjs')).href;

    type Status = { degraded: string[]; row_cap: number; budget_dropped: number; budget_trimmed: number; revisions_held: number; providers: Record<string, { budget_dropped?: number; ok: boolean }> };
    const readStatus = (): Status => JSON.parse(readFileSync(dataPaths(data).status, 'utf8')) as Status;
    const usgsRows = (): string[] => [...loadEventMap(data, { nowMs: Date.now() }).values()].flatMap((n) => n.provenance.filter((r) => r.provider === 'usgs').map((r) => r.nativeId)).sort();

    const log = await script('src/aggregate.ts', answer);
    const status = readStatus();
    assert.equal(status.row_cap, 20_000 - FETCH_LIMIT, 'the row cap comes first');
    assert.ok(status.budget_dropped > 0 && status.budget_trimmed > 0, JSON.stringify([status.budget_dropped, status.budget_trimmed]));
    assert.equal(status.providers['usgs']!.budget_dropped, status.budget_dropped);
    assert.ok(status.degraded.includes('usgs') && status.providers['usgs']!.ok);
    assert.match(log, /::warning title=Day budget::/);
    const stored = usgsRows();
    assert.ok(stored.length > 1_000 && stored.length <= FETCH_LIMIT - status.budget_dropped, `${stored.length} stored`);
    const used = new DayBudget(loadEventMap(data, { nowMs: Date.now() }).values()).usedBy('usgs', day);
    assert.ok(used <= PROVIDER_DAY_BYTES * PROVIDER_DAY_EXTRA, `${used} bytes`);

    const derived = await script('src/derive.ts');
    const file = dayPartitionFile(data, day);
    const first = readFileSync(file);
    assert.ok(first.length <= DAY_BYTES_LIMIT, `${first.length} bytes`);
    assert.match(derived, /::warning title=Day size::/);
    assert.ok(first.includes(both.feedId), 'an event two sources list stays');
    const published = JSON.parse(readFileSync(join(pub, 'v1', 'status.json'), 'utf8')) as { shed: number; shed_days: Record<string, number>; live_deltas_omitted: string[]; changes_truncated: boolean; budget_dropped: number };
    assert.ok(published.shed > 0);
    assert.deepEqual(published.shed_days, { [day]: published.shed });
    assert.deepEqual([published.live_deltas_omitted, published.changes_truncated, published.budget_dropped], [[], false, status.budget_dropped]);
    const changes = readdirSync(dataPaths(data).changesDir).flatMap((f) => readFileSync(join(dataPaths(data).changesDir, f), 'utf8').split('\n').filter(Boolean));
    assert.equal(changes.length, loadEventMap(data, { nowMs: Date.now() }).size, 'the change log has every event, published or not');

    // The event map gives the bytes derive recorded, so the next run's comparison has its baseline on a full day.
    const texts = partitionTexts(loadEventMap(data, { nowMs: Date.now() }).values(), [day], loadPartitionFormat(data));
    assert.equal(texts.get(day), first.toString('utf8'));
    assert.ok(JSON.stringify(readBaselineRecord(data)).includes(sha256Hex(texts.get(day)!)));

    const gate = await script('src/validate.ts');
    assert.match(gate, new RegExp(`::warning.*${day.replaceAll('-', '.')}.*bytes derive fits a day into`));

    // The same answer again.
    await script('src/aggregate.ts', answer);
    assert.deepEqual(usgsRows(), stored);
    assert.equal(readStatus().revisions_held, 0);
    await script('src/derive.ts');
    assert.ok(readFileSync(file).equals(first), 'the same bytes');
    assert.ok(existsSync(join(data, 'knowledge', 'index', 'event_map', dayFileName(day))));

    // A run that leaves a delta out for its size passes the checks too.
    const nodes = [...loadEventMap(data, { nowMs: Date.now() }).values()];
    const nowMs = Date.now();
    const headSeq = (JSON.parse(readFileSync(dataPaths(data).head, 'utf8')) as { seq: number }).seq;
    const live = writeLiveIndex(summaryFeats(fitDays(nodes).nodes, nowMs), nodes, { publicV1: join(pub, 'v1'), nowMs, headSeq, maxDeltaBytes: 1_000 });
    assert.ok(live.omitted.includes('24h'), live.omitted.join());
    assert.ok(!existsSync(join(pub, 'v1', 'live', 'delta-24h.geojson')));
    await script('src/validate.ts');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** A data checkout holding `nodes` at `headSeq`, with a status of the last aggregate, and its derive and validate. */
function deriveSetup(root: string, nodes: readonly EventNode[], headSeq: number): { data: string; pub: string; script: (file: string) => Promise<string> } {
  const data = join(root, 'data');
  const pub = join(root, 'public');
  mkdirSync(dataPaths(data).indexDir, { recursive: true });
  mkdirSync(join(root, 'tmp'));
  saveEventMap(data, new Map(nodes.map((n) => [n.feedId, n])));
  writeGeneration(data, { ...emptyGeneration(), head_seq: headSeq });
  writeFileSync(dataPaths(data).head, `${JSON.stringify({ seq: headSeq, ingest_time: iso(Date.now() - 60_000) })}\n`);
  writeFileSync(dataPaths(data).status, JSON.stringify({ generated: iso(Date.now() - 60_000), head_seq: headSeq, degraded: [], providers: {} }));
  // The snapshot step asks the Pages origin for a day that differs from the record: a closed local port here.
  const env: NodeJS.ProcessEnv = { ...process.env, DATA_DIR: data, PUBLIC_DIR: pub, RUNNER_TEMP: join(root, 'tmp'), LIVE_BASELINE_DIR: join(root, 'baseline'), LIVE_BASELINE_PAGES_BASE: 'http://127.0.0.1:9/' };
  const script = async (file: string): Promise<string> => {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, ['--import', 'tsx', file], { cwd: here('..'), env, maxBuffer: 1 << 26 });
    return stdout + stderr;
  };
  return { data, pub, script };
}
const numberedId = (i: number): string => `efd_${String(i).padStart(26, '0')}`;
const silentEntries = (data: string): { id: string; head_before: number }[] =>
  (JSON.parse(readFileSync(join(data, LIVE_SILENT_FILE), 'utf8')) as { entries: { id: string; head_before: number }[] }).entries;

test('derive: a live event left out of a full day is in none of the published files, and the next run does not take it for a change', async () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-full-day-'));
  try {
    // 6,000 live events one source lists, over a whole UTC day of the live index; some of the smallest have a felt
    // report, which gives a published event a share page.
    const start = Math.floor(Date.now() / DAY) * DAY - DAY;
    const day = eventDayKey(start);
    const nodes = Array.from({ length: 6_000 }, (_, i) => {
      const n = event(`u${i}`, ['usgs'], { feedId: numberedId(i + 1), eventTimeMs: start + i * 14_000, mag: (i % 40) / 10, firstSeenSeq: i + 1, lastSeq: i + 1 }, 1_000);
      if (i % 400 === 0) n.provenance[0]!.fields['felt'] = 3;
      return n;
    });
    const { data, pub, script } = deriveSetup(root, nodes, nodes.length);
    await script('src/derive.ts');
    const idsOf = (features: { id: string }[]): string[] => features.map((f) => f.id);
    const partition = new Set(idsOf(readFileSync(dayPartitionFile(data, day), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { id: string })));
    const leftOut = nodes.filter((n) => !partition.has(n.feedId));
    assert.ok(leftOut.length > 1_000 && partition.size > 1_000, `${leftOut.length} left out, ${partition.size} published`);
    assert.ok(leftOut.some((n) => n.provenance[0]!.fields['felt']), 'setup');
    const status = JSON.parse(readFileSync(join(pub, 'v1', 'status.json'), 'utf8')) as { shed_days: Record<string, number> };
    assert.deepEqual(status.shed_days, { [day]: leftOut.length });

    // Every published GeoJSON: the features are events of the partition.
    const v1 = join(pub, 'v1');
    const published = new Map((readdirSync(v1, { recursive: true }) as string[]).filter((f) => f.endsWith('.geojson')).map((f) => [f, idsOf((JSON.parse(readFileSync(join(v1, f), 'utf8')) as { features: { id: string }[] }).features)]));
    for (const [file, list] of published) assert.deepEqual(list.filter((id) => !partition.has(id)).slice(0, 3), [], file);
    // And the files that hold the whole day hold all of it.
    const whole = [...partition].sort();
    assert.deepEqual([...published.get(join('events', `${day}.geojson`))!].sort(), whole);
    assert.deepEqual([...published.get(join('live', 'days', `${day}.geojson`))!].sort(), whole);
    assert.deepEqual([...published].filter(([f]) => f.startsWith(join('detail', day))).flatMap(([, list]) => list).sort(), whole);
    assert.ok(published.get('all_week.geojson')!.length > 0);
    const pages = readdirSync(join(pub, 'share', 'event')).map((f) => f.replace(/\.html$/, ''));
    assert.deepEqual(pages.filter((id) => id !== '404' && !partition.has(id)), [], 'share pages');
    await script('src/validate.ts');

    // The next run over the same events, with the baseline of this one.
    await script('src/live-baseline.ts');
    const log = await script('src/derive.ts');
    assert.match(log, /silent-change baseline (\d+) of \1 window day\(s\) verified; silent=0/);
    assert.deepEqual(silentEntries(data), []);
    await script('src/validate.ts');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('derive: a delta over its size is left out and keeps its bound in the silent log, a change log over its size is cut at a line, and status.json says both', async () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-over-size-'));
  try {
    // Five days of large events, all changed 12 hours ago: only the 24-hour delta has them. The one before them was
    // last changed two days ago, so its seq is that delta's bound.
    const now = Date.now();
    const today = Math.floor(now / DAY) * DAY;
    const bound = 10;
    const old = event('old', ['usgs'], { feedId: numberedId(1), eventTimeMs: today - 6 * DAY - 3_600_000, lastIngestTime: iso(now - 2 * DAY), firstSeenSeq: bound, lastSeq: bound });
    const perDay = 3_000;
    const large = Array.from({ length: 5 * perDay }, (_, i) =>
      event(`u${i}`, ['usgs'], {
        feedId: numberedId(i + 2), eventTimeMs: today - (6 - Math.floor(i / perDay)) * DAY + (i % perDay) * 28_000, lastIngestTime: iso(now - DAY / 2),
        firstSeenSeq: bound + 1 + i, lastSeq: bound + 1 + i, place: 'p'.repeat(500),
      }));
    const head = bound + large.length;
    const { data, pub, script } = deriveSetup(root, [old, ...large], head);
    // One silent change at the omitted delta's bound, which that delta would have carried, and one below it.
    const silent = [{ id: numberedId(3), head_before: bound - 1, at: now - 2 * DAY }, { id: old.feedId, head_before: bound, at: now - DAY }];
    writeFileSync(join(data, LIVE_SILENT_FILE), JSON.stringify({ entries: silent }));
    // The day's change log is over its published size already (tomorrow's too, should midnight UTC pass now).
    const line = `${JSON.stringify({ seq: 1, id: old.feedId, note: 'n'.repeat(1_000) })}\n`;
    const lines = line.repeat(Math.ceil(CHANGE_LOG_PUBLISHED_BYTES / line.length) + 5);
    mkdirSync(dataPaths(data).changesDir, { recursive: true });
    for (const d of [today, today + DAY]) writeFileSync(join(dataPaths(data).changesDir, `${eventDayKey(d)}.ndjson`), lines);

    await script('src/derive.ts');
    const status = JSON.parse(readFileSync(join(pub, 'v1', 'status.json'), 'utf8')) as { shed: number; live_deltas_omitted: string[]; changes_truncated: boolean };
    assert.deepEqual([status.shed, status.live_deltas_omitted, status.changes_truncated], [0, ['24h'], true]);

    const index = JSON.parse(readFileSync(join(pub, 'v1', 'live', 'index.json'), 'utf8')) as { deltas: { name: string; from_seq: number }[] };
    assert.deepEqual(index.deltas.map((d) => [d.name, d.from_seq]), [['15m', head], ['1h', head], ['6h', head]]);
    assert.ok(!existsSync(join(pub, 'v1', 'live', 'delta-24h.geojson')));
    assert.deepEqual(silentEntries(data).map((e) => [e.id, e.head_before]), [[old.feedId, bound]], 'kept from the bound of the delta left out on');

    const logs = readdirSync(join(pub, 'v1', 'changes'));
    assert.equal(logs.length, 1);
    const copy = readFileSync(join(pub, 'v1', 'changes', logs[0]!));
    assert.ok(copy.length <= CHANGE_LOG_PUBLISHED_BYTES && copy.length > CHANGE_LOG_PUBLISHED_BYTES - line.length, `${copy.length} bytes`);
    assert.equal(copy.at(-1), 0x0a, 'ends on a whole line');
    assert.ok(readFileSync(join(dataPaths(data).changesDir, logs[0]!)).subarray(0, copy.length).equals(copy), 'the first lines of the log');
    await script('src/validate.ts');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('aggregate: the day budget covers the sweeps, and a source at its limit on revisions keeps its cursor and still brings new events', async () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-revision-run-'));
  try {
    const data = join(root, 'data');
    mkdirSync(dataPaths(data).indexDir, { recursive: true });
    writeFileSync(dataPaths(data).head, '{"seq":0,"ingest_time":""}\n');
    writeFileSync(dataPaths(data).watermarks, '{}\n');
    writeGeneration(data, emptyGeneration());
    writeFileSync(join(root, 'registry.json'), JSON.stringify({ providers: registry.filter((p) => p.id === 'usgs') }));
    const start = Math.floor(Date.now() / DAY) * DAY - DAY;
    // The first run: 10 live reports. The second: the same with another magnitude, one new and 1,000 large new ones, and a
    // sweep of 4,500 late events with one more revision among them.
    writeFileSync(
      join(root, 'answer.mjs'),
      `const second = process.env.TEST_RUN === '2';
const row = (i, mag, note) => ({ type: 'Feature', id: 'us' + String(i).padStart(5, '0'),
  geometry: { type: 'Point', coordinates: [((i * 37) % 3500) / 10 - 175, ((i * 13) % 1600) / 10 - 80, 10] },
  properties: { time: ${start} + i * 4000, updated: ${start} + i * 4000 + (mag > 2 ? 60000 : 0), mag, magType: 'ml', place: 'x', status: 'automatic', type: 'earthquake', note: 'n'.repeat(note) } });
const collection = (features) => new Response(JSON.stringify({ type: 'FeatureCollection', metadata: { count: features.length }, features }));
const live = Array.from({ length: 10 }, (_, i) => row(i, second ? 2.5 : 2, 0));
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes('includedeleted')) return collection([]);
  if (u.includes('updatedafter')) return collection(second ? [row(3, 2.7, 0), ...Array.from({ length: 4500 }, (_, i) => row(100 + i, 1, 1500))] : []);
  return collection(second ? [...live, row(20000, 2, 0), ...Array.from({ length: 1000 }, (_, i) => row(10000 + i, 1, 1500))] : live);
};
`,
    );
    const run = async (n: number): Promise<string> => {
      const env: NodeJS.ProcessEnv = { ...process.env, DATA_DIR: data, REGISTRY_PATH: join(root, 'registry.json'), TEST_RUN: String(n) };
      for (const k of ['FEED_RECOVER', 'RUN_INGEST_TIME', 'FETCH_LIMIT']) delete env[k];
      const { stdout, stderr } = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--import', pathToFileURL(join(root, 'answer.mjs')).href, 'src/aggregate.ts'], { cwd: here('..'), env, maxBuffer: 1 << 26 });
      return stdout + stderr;
    };
    const cursors = (): Record<string, unknown> => JSON.parse(readFileSync(join(dataPaths(data).indexDir, 'sweeps.json'), 'utf8')) as Record<string, unknown>;
    await run(1);
    const before = cursors();
    const today = eventDayKey(Date.now());
    assert.deepEqual(loadLogCounts(dataPaths(data).logCounts).counts.revisions, {}, 'new reports are no revisions');
    saveLogCounts(dataPaths(data).logCounts, { day: today, bytes: {}, revisions: { usgs: REVISIONS_PER_DAY } });
    const log = await run(2);
    if (eventDayKey(Date.now()) !== today) return; // midnight UTC passed: the count started again

    const status = JSON.parse(readFileSync(dataPaths(data).status, 'utf8')) as { degraded: string[]; budget_dropped: number; revisions_held: number; providers: Record<string, { budget_dropped?: number; revisions_held?: number }> };
    assert.equal(status.revisions_held, 11, '10 live and one of the sweep');
    assert.ok(status.budget_dropped > 0);
    assert.deepEqual([status.providers['usgs']!.revisions_held, status.providers['usgs']!.budget_dropped], [11, status.budget_dropped]);
    assert.deepEqual(status.degraded, ['usgs']);
    assert.match(log, /::warning title=Revision limit::/);
    const nodes = [...loadEventMap(data, { nowMs: Date.now() }).values()];
    assert.ok(new DayBudget(nodes).usedBy('usgs', eventDayKey(start)) <= PROVIDER_DAY_BYTES);
    assert.equal(nodes.filter((n) => n.mag === 2).length, 11, 'the 10 stored reports as they were, and the new one');
    assert.deepEqual(cursors()['usgs:updated'], before['usgs:updated'], 'the sweep asks for its window again');
    assert.notDeepEqual(cursors()['usgs:deleted'], before['usgs:deleted']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('aggregate: a source that fills every loaded day and withdraws every row the same day, with all the text its answers hold, keeps the hour file under 90 MiB', async () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-log-day-'));
  try {
    const data = join(root, 'data');
    mkdirSync(dataPaths(data).indexDir, { recursive: true });
    // The most rows a source can have: 16 of the smallest its parser and the budget let through in each event (an id of
    // three characters, one-digit numbers, empty texts, no `fields`), as many events as its budget takes on each of the
    // days a run loads. Another source represents the events, so its budget holds rows only.
    const today = Math.floor(Date.now() / DAY) * DAY;
    const DAYS = LIVE_INDEX_DAYS + 1;
    const CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
    const idOf = (i: number): string => CHARS[Math.floor(i / 3844)]! + CHARS[Math.floor(i / 62) % 62]! + CHARS[i % 62]!;
    const small = { lat: 1, lon: 1, depth: 1, mag: 3, status: '', magType: '', place: '' };
    const [parsed] = parseGeoJSON(JSON.stringify({ features: [{ id: idOf(0), geometry: { coordinates: [1, 1, 1] }, properties: { time: today, mag: 3, status: '', magType: '', place: '' } }] }), 'usgs');
    assert.deepEqual({ ...admitRow(parsed!, Date.now()), fields: {} }, obs('usgs', idOf(0), today, small), 'setup: a report the feed takes');
    const smallest = new DayBudget([event('one', ['emsc'], { eventTimeMs: today, provenance: [row('usgs', idOf(0), today, small)] })]).usedBy('usgs', eventDayKey(today));
    const PER_DAY = Math.floor(MOST / smallest / MAX_PROVIDER_ROWS_PER_EVENT);
    const EVENTS = DAYS * PER_DAY;
    const ROWS = EVENTS * MAX_PROVIDER_ROWS_PER_EVENT;
    const HEAD = 9_000_000; // one digit more than the live log's seq (434,268 on 2026-12-31)
    const map = new Map<string, EventNode>();
    for (let e = 0; e < EVENTS; e++) {
      const t = today - (e % DAYS) * DAY + Math.floor(e / DAYS) * Math.floor(DAY / PER_DAY);
      const at = { ...small, lat: 1 + (Math.floor(e / DAYS) % 9), lon: 1 + ((Math.floor(e / DAYS) * 2) % 9) };
      const own = Array.from({ length: MAX_PROVIDER_ROWS_PER_EVENT }, (_, j) => row('usgs', idOf(e * MAX_PROVIDER_ROWS_PER_EVENT + j), t, { ...at, chosen: false }));
      const provenance = [row('emsc', `e${e}`, t, at), ...own];
      const n = event(`e${e}`, ['emsc'], { feedId: numberedId(e + 1), eventTimeMs: t, ...at, provenance, aliases: provenance.map((p) => `${p.provider}:${p.nativeId}`), firstSeenSeq: e + 1, lastSeq: e + 1 });
      map.set(n.feedId, n);
    }
    const seededBudget = new DayBudget(map.values());
    for (let d = 0; d < DAYS; d++) {
      const used = seededBudget.usedBy('usgs', eventDayKey(today - d * DAY));
      assert.ok(used > MOST * 0.98 && used <= MOST, `setup: ${used} bytes on day ${d}, ${PER_DAY} events`);
    }
    saveEventMap(data, map);
    writeGeneration(data, { ...emptyGeneration(), head_seq: HEAD });
    const seedTime = iso(today - DAY);
    writeFileSync(dataPaths(data).head, `${JSON.stringify({ seq: HEAD, ingest_time: seedTime })}\n`);
    const seeded = join(dataPaths(data).observationsDir, 'ingest=2000', '01', '01', '00.ndjson');
    mkdirSync(join(seeded, '..'), { recursive: true });
    writeFileSync(seeded, `${JSON.stringify({ seq: HEAD })}\n`);
    writeFileSync(dataPaths(data).watermarks, '{}\n');
    writeFileSync(join(root, 'registry.json'), JSON.stringify({ providers: registry.filter((p) => p.id === 'usgs') }));
    // Run 1: all a run can read, each answer near the 16 MiB it may have. Eight full pages of deletes withdraw 39,300
    // rows, eight pages of the revision sweep zero 39,300 others and the live answer 4,900 more, with their text in the
    // members that identify a report and numbers of every digit. Run 2: the rest, zeroed as
    // far as the sweep reads (the longer line) and then deleted, and the live answer has a revision and a new report.
    writeFileSync(
      join(root, 'answer.mjs'),
      `const second = process.env.TEST_RUN === '2';
const CHARS = '${CHARS}';
const idOf = (i) => CHARS[Math.floor(i / 3844)] + CHARS[Math.floor(i / 62) % 62] + CHARS[i % 62];
const row = (i, over, at) => ({ type: 'Feature', id: typeof i === 'string' ? i : idOf(i), geometry: { type: 'Point', coordinates: at ?? [10, 10, 10] },
  properties: { time: ${today} - 3600000, updated: ${today} - 3600000, mag: 3, magType: 'ml', place: 'x', status: 'automatic', type: 'earthquake', ...over } });
const rows = (from, to, make) => Array.from({ length: Math.max(0, Math.min(to, ${ROWS}) - from) }, (_, k) => make(from + k));
const deleted = (i) => row(i, { note: 'n'.repeat(2900), mag: 1.234567890123456 }, [-100.1234567890123, -10.12345678901234, 10.12345678901234]);
const zeroed = (i) => row(i, { mag: null, ids: 'i'.repeat(1450), auth: 'a'.repeat(1450) }, [0, 0, -1.2345678901234567e-300]);
const collection = (features) => {
  const body = JSON.stringify({ type: 'FeatureCollection', metadata: { count: features.length }, features });
  if (body.length > 16 * 1024 * 1024) throw new Error('setup: an answer over 16 MiB');
  return new Response(body);
};
globalThis.fetch = async (url) => {
  const q = new URL(String(url)).searchParams;
  const from = Number(q.get('offset') ?? 1) - 1;
  const to = from + Number(q.get('limit'));
  if (q.has('includedeleted')) return collection(second ? rows(122800 + from, 122800 + to, deleted) : rows(from, to, deleted));
  if (q.has('updatedafter')) return collection(second ? rows(83500 + from, 83500 + to, zeroed) : rows(39300 + from, 39300 + to, zeroed));
  return collection(second ? [row(${ROWS - 1}, { mag: 4 }), row('newest', { note: 'n' }, [50, 60, 10])] : rows(78600, 83500, zeroed));
};
`,
    );
    const day = eventDayKey(Date.now());
    const run = async (n: number): Promise<{ bytes: number; lines: Observation[]; log: string; status: Record<string, unknown> }> => {
      const env: NodeJS.ProcessEnv = { ...process.env, DATA_DIR: data, REGISTRY_PATH: join(root, 'registry.json'), TEST_RUN: String(n), SWEEP_TIMEOUT_MS: '240000' };
      for (const k of ['FEED_RECOVER', 'RUN_INGEST_TIME', 'FETCH_LIMIT', 'LIVE_INDEX_DAYS']) delete env[k];
      const { stdout, stderr } = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--import', pathToFileURL(join(root, 'answer.mjs')).href, 'src/aggregate.ts'], { cwd: here('..'), env, maxBuffer: 1 << 28 });
      const dir = join(dataPaths(data).observationsDir, `ingest=${day.slice(0, 4)}`, day.slice(5, 7), day.slice(8, 10));
      const text = readdirSync(dir).sort().map((f) => readFileSync(join(dir, f), 'utf8')).join('');
      return { bytes: Buffer.byteLength(text), lines: text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Observation), log: stdout + stderr, status: JSON.parse(readFileSync(dataPaths(data).status, 'utf8')) as Record<string, unknown> };
    };
    const withdrawn = (lines: Observation[]): number => new Set(lines.filter((l) => l.op === 'tombstone').map((l) => l.provider_event_id)).size;
    const inFull = (lines: Observation[]): Observation[] => lines.filter((l) => Object.keys(l.fields).length);

    const first = await run(1);
    if (eventDayKey(Date.now()) !== day) return; // midnight UTC passed: the lines are in two days
    assert.equal(withdrawn(first.lines), 83_500, 'every withdrawal of the run is applied');
    const MiB = 1024 * 1024;
    assert.ok(logBytes(inFull(first.lines)) >= SOURCE_LOG_BYTES_PER_DAY * 0.99 && logBytes(inFull(first.lines)) <= SOURCE_LOG_BYTES_PER_DAY + LINE);
    assert.ok(first.bytes <= 60 * MiB, `${first.bytes} bytes in the run`);
    assert.match(first.log, /::warning title=Log limit::/);
    assert.equal(first.status['log_lines_shortened'], first.lines.length - inFull(first.lines).length);
    assert.equal(loadLogCounts(dataPaths(data).logCounts).counts.bytes['usgs'], first.bytes, 'counted as written');

    const both = await run(2);
    if (eventDayKey(Date.now()) !== day) return;
    assert.equal(withdrawn(both.lines), ROWS, 'and those of the next run');
    assert.ok([...loadEventMap(data, { nowMs: Date.now() }).values()].every((n) => n.state === 'live' && n.provenance.every((r) => r.provider !== 'usgs')), 'the other source keeps its events');
    assert.equal(inFull(both.lines).length, inFull(first.lines).length, 'no more text that day');
    assert.ok(both.lines.slice(first.lines.length).every((l) => logBytes([l]) <= SHORT_LINE));
    assert.ok(both.bytes <= 90 * MiB, `${both.bytes} bytes in the day`);
    // Runs that zero every row, none of them deleted, write the longest of these lines for each.
    const longest = Math.max(...both.lines.slice(first.lines.length).map((l) => logBytes([l])));
    assert.ok(SOURCE_LOG_BYTES_PER_DAY + ROWS * longest <= 90 * MiB, `${longest} bytes a line, ${ROWS} rows`);
    assert.deepEqual([both.status['revisions_held'], both.status['budget_dropped']], [1, 1], 'the revision and the new report wait');
    assert.equal(loadLogCounts(dataPaths(data).logCounts).counts.bytes['usgs'], both.bytes);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
