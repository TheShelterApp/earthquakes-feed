import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LIVE_RESOLVER_OPTIONS } from '../src/config.js';
import { Resolver } from '../src/dedup.js';
import { LogBuffer } from '../src/oplog.js';
import { configMap, loadRegistry, priorityMap } from '../src/providers.js';
import { AliasMap, CellIndex, type FoldedInto, ReviewedTwins, type TimeRange } from '../src/resolver-index.js';
import type { EventNode, ProvenanceRow, RawObs } from '../src/types.js';

// The Resolver's reverse indexes (src/resolver-index.ts): after any run of changes they equal what a scan of the maps
// gives, and a change costs what it touches.

const registry = loadRegistry(fileURLToPath(new URL('../providers/registry.json', import.meta.url)));
const prio = priorityMap(registry);
const cfg = configMap(registry);
const NOW = Date.parse('2026-12-20T00:00:00Z');
const DAY = 86_400_000;
const T0 = NOW - DAY;
const iso = (ms: number): string => new Date(ms).toISOString();
const obs = (provider: string, id: string, over: Partial<RawObs> = {}): RawObs => ({
  provider, providerEventId: id, eventTimeMs: T0, providerUpdatedMs: null, status: 'automatic', lat: 10, lon: 120, depth: 10, mag: 4.6, magType: 'mb',
  place: 'test', knownAliasIds: [], fields: {}, ...over,
});
const live = (map: Map<string, EventNode>, at = NOW): Resolver => new Resolver(map, prio, cfg, at, LIVE_RESOLVER_OPTIONS);
interface Indexes {
  alias: AliasMap;
  foldedInto: FoldedInto;
  geo: CellIndex;
  reviewedTwins(): ReviewedTwins;
  supersededAutomaticRows(rows: readonly ProvenanceRow[]): ProvenanceRow[];
  preferred(rows: readonly ProvenanceRow[]): ProvenanceRow;
}
const inner = (r: Resolver): Indexes => r as unknown as Indexes;
const pairScore = (Resolver as unknown as { reviewedPairScore(a: ProvenanceRow | RawObs, b: ProvenanceRow | RawObs): number | null }).reviewedPairScore;
const keyOf = (r: ProvenanceRow): string => `${r.provider}:${r.nativeId}`;
const rangeOf = (n: EventNode): TimeRange => {
  const times = [n.eventTimeMs, ...n.provenance.map((row) => row.eventTimeMs)];
  return [Math.min(...times), Math.max(...times)];
};

/** A small generator of numbers in [0, 1) that gives the same row for the same seed (mulberry32). */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** The mutual-best pairs among `rows`, by a look at every pair. */
function twinsOf(rows: ReadonlyMap<string, ProvenanceRow | RawObs>): Map<string, string> {
  const best = new Map<string, string>();
  for (const [k, a] of rows) {
    const partners = [...rows].filter(([o]) => o !== k).map(([o, b]) => ({ o, s: pairScore(a, b) })).filter((x): x is { o: string; s: number } => x.s != null);
    partners.sort((x, y) => x.s - y.s || (x.o < y.o ? -1 : 1));
    if (partners[0]) best.set(k, partners[0].o);
  }
  return new Map([...best].filter(([k, o]) => best.get(o) === k));
}

/** The live rows a pair may be of: of a row two events hold, the first event's. */
function reviewedRows(map: Map<string, EventNode>): Map<string, ProvenanceRow> {
  const rows = new Map<string, ProvenanceRow>();
  for (const n of map.values()) {
    if (n.state !== 'live') continue;
    for (const row of n.provenance) if (row.provider === 'ovsicori' && !row.stray && !rows.has(keyOf(row))) rows.set(keyOf(row), row);
  }
  return rows;
}

/** What a scan of the maps gives for each index of `r`. */
function assertIndexes(r: Resolver, label: string): void {
  const { alias, foldedInto, geo } = inner(r);
  const keys = new Map<string, string[]>();
  for (const [k, fid] of alias.entries()) keys.set(fid, [...(keys.get(fid) ?? []), k].sort());
  for (const fid of r.eventMap.keys()) assert.deepEqual([...alias.keysOf(fid)].sort(), keys.get(fid) ?? [], `${label}: the alias keys of ${fid}`);

  const losers = new Map<string, string[]>();
  for (const n of r.eventMap.values()) if (n.state === 'superseded') losers.set(n.supersededBy!, [...(losers.get(n.supersededBy!) ?? []), n.feedId]);
  assert.deepEqual(new Map(foldedInto.entries()), losers, `${label}: the events folded into each, in the event map's order`);

  // Every event of these tests lies inside the hot window.
  const placed = [...r.eventMap.values()].filter((n) => n.state === 'live').map((n) => ({ cell: n.geohash, feedId: n.feedId, range: rangeOf(n) }));
  const byId = (a: { feedId: string }, b: { feedId: string }): number => (a.feedId < b.feedId ? -1 : 1);
  assert.deepEqual(geo.entries().sort(byId), placed.sort(byId), `${label}: the live events by cell, with their times`);

  const rows = reviewedRows(r.eventMap);
  const twins = inner(r).reviewedTwins();
  assert.deepEqual(new Map(twins.pairs()), twinsOf(rows), `${label}: the reviewed twins`);
  const some = [...rows.values()][0];
  if (some) {
    // A revision of a stored row counts in its place.
    const report = obs('ovsicori', some.nativeId, { eventTimeMs: some.eventTimeMs + 1000, lat: some.lat, lon: some.lon, mag: some.mag ?? 2.4, status: 'reviewed' });
    assert.equal(twins.twinOfReport(report), twinsOf(new Map<string, ProvenanceRow | RawObs>(rows).set(keyOf(some), report)).get(keyOf(some)) ?? null, `${label}: the twin of a report`);
  }
}

const SOURCES: readonly string[] = ['usgs', 'emsc', 'geofon', 'afad', 'ovsicori', 'csn', 'aec'];

/** One run of made-up reports over `map`: new and revised ones, some on top of another event, ids that name others, a
 *  copy whose agency's row stands elsewhere, withdrawals and reports of withdrawn ids, then the every-run passes. */
function randomRun(map: Map<string, EventNode>, next: () => number, at: string, steps: number, check: (r: Resolver, label: string) => void, ids = SOURCES): string[] {
  const r = live(map);
  const log = new LogBuffer(0, at);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!;
  for (let i = 0; i < steps; i++) {
    const provider = pick(ids);
    const n = Math.floor(next() * 40);
    const id = provider === 'usgs' ? `us${n}` : provider === 'aec' ? `ak${n}` : String(1000 + n);
    const near = next() < 0.6 ? pick([...map.values(), undefined]) : undefined;
    const raw = obs(provider, id, {
      eventTimeMs: (near?.eventTimeMs ?? T0 + Math.floor(next() * 8) * 45_000) + Math.floor(next() * 5) * 2_500,
      lat: (near?.lat ?? 9 + next()) + pick([0, 0, 0.02, 0.3]),
      lon: near?.lon ?? -84 + next(),
      mag: pick([null, 2.4, 4.6, 5.3, 6.4]),
      status: pick(['automatic', 'reviewed', null]),
      fields: provider === 'usgs' && next() < 0.3 ? { ids: `,us${n},us${Math.floor(next() * 40)},ak${Math.floor(next() * 40)},` } : provider === 'emsc' ? { auth: pick(['UNA', 'NEIC', 'GFZ', 'X']) } : {},
    });
    const what = next();
    if (what < 0.12) {
      const held = pick([...map.values()].filter((e) => e.state === 'live' && e.provenance.length));
      const row = held?.provenance[0];
      const gone = row ? r.tombstoneProvider({ ...raw, provider: row.provider, providerEventId: row.nativeId }, at) : null;
      if (gone?.changed) log.record(raw, gone, 'tombstone');
    } else if (what < 0.2) {
      const late = r.reviseOrMintInHotWindow(raw, at);
      if ('result' in late) log.recordIngest(raw, late.result);
    } else log.recordIngest(raw, r.ingest(raw, at));
    check(r, `step ${i}`);
  }
  for (const { raw, result } of [...r.rehomeMisplacedCopies(at), ...r.rehomeStrandedRows(at)]) log.record(raw, result);
  const { merges, survivors } = r.heal(at);
  log.recordFolds(merges, survivors, 'heal');
  check(r, 'after the heal');
  return log.lines.map((l) => JSON.stringify(l));
}

test('after random reports, folds, withdrawals, moves and returns every index equals a scan of the maps', () => {
  const seen = { superseded: 0, tombstoned: 0, lines: 0, twins: 0 };
  for (let seed = 1; seed <= 12; seed++) {
    const next = random(seed);
    const map = new Map<string, EventNode>();
    for (let run = 0; run < 3; run++) seen.lines += randomRun(map, next, iso(NOW + run * 300_000), 60, (r, l) => {
        assertIndexes(r, `seed ${seed}, run ${run}, ${l}`);
        seen.twins += inner(r).reviewedTwins().pairs().length;
        // Every other seed mostly has the source whose reviewed solutions come under a new id.
      }, seed % 2 ? SOURCES : ['ovsicori', 'ovsicori', 'emsc', 'usgs']).length;
    for (const n of map.values()) if (n.state !== 'live') seen[n.state as 'superseded' | 'tombstoned']++;
  }
  assert.ok(seen.superseded > 50 && seen.tombstoned > 5 && seen.lines > 500 && seen.twins > 300, JSON.stringify(seen));
});

/** Without the source trust rules a source may take its event to another quake's time, which is how the chain below folds. */
const untrusting = (map: Map<string, EventNode>): Resolver =>
  new Resolver(map, prio, cfg, NOW, { ...LIVE_RESOLVER_OPTIONS, rules: { ...LIVE_RESOLVER_OPTIONS.rules, sourceTrust: false } });

/** Four events 90 s apart, each with more sources than those before it together, so that each loses to the next. */
function chainOfFour(): { map: Map<string, EventNode>; ids: string[]; report: (i: number, over?: Partial<RawObs>) => RawObs } {
  const map = new Map<string, EventNode>();
  const sources = [['afad'], ['geofon', 'ga'], ['emsc', 'ingv', 'geonet', 'ign'], ['usgs', 'bmkg', 'jma', 'igepn', 'noa', 'renass', 'nrcan', 'cenc']];
  const report = (i: number, over: Partial<RawObs> = {}): RawObs => obs(sources[i]![0]!, `c${i}`, { eventTimeMs: T0 + i * 90_000, ...over });
  const ids = sources.map((own, i) => {
    const r = untrusting(map);
    const { node } = r.ingest(report(i), iso(NOW));
    for (const p of own.slice(1)) assert.equal(r.ingest({ ...report(i), provider: p }, iso(NOW)).node, node);
    return node.feedId;
  });
  assert.equal(new Set(ids).size, 4, 'setup: four events');
  return { map, ids, report };
}

test('a chain of folds over several runs leaves every retired event pointing at the live one', () => {
  const { map, ids } = chainOfFour();
  const [a, b, c, d] = ids as [string, string, string, string];
  const at = (run: number): string => iso(NOW + run * 300_000);
  /** Moves every row of `from` to the time of `to`, in a run of its own. */
  const fold = (from: string, to: string, run: number): string[] => {
    const r = untrusting(map);
    const t = map.get(to)!.eventTimeMs;
    const merges = [...map.get(from)!.provenance].flatMap((row) => {
      const raw = obs(row.provider, row.nativeId, { eventTimeMs: t + 1000 });
      return r.ingest(raw, at(run)).merges;
    });
    assertIndexes(r, `run ${run}`);
    return merges.map((m) => `${m.loser.feedId} -> ${m.survivor.feedId}: ${m.reason.split(':')[0]}`);
  };
  assert.deepEqual(fold(a, b, 1), [`${a} -> ${b}: proximity`]);
  assert.deepEqual(fold(b, c, 2), [`${b} -> ${c}: proximity`, `${a} -> ${c}: re-point`]);
  const last = fold(c, d, 3);
  assert.equal(last[0], `${c} -> ${d}: proximity`);
  // The re-points follow in the order of the event map.
  assert.deepEqual(last.slice(1), [a, b].map((id) => `${id} -> ${d}: re-point`));
  assert.deepEqual([a, b, c].map((id) => [map.get(id)!.state, map.get(id)!.supersededBy]), [['superseded', d], ['superseded', d], ['superseded', d]]);
  assert.equal(map.get(d)!.state, 'live');
});

test('a superseded event that a report brings back leaves the events its survivor took over', () => {
  const { map, ids, report } = chainOfFour();
  const [a, b] = ids as [string, string];
  live(map).ingest(report(0, { eventTimeMs: T0 + 91_000 }), iso(NOW));
  assert.equal(map.get(a)!.supersededBy, b);
  // The chain is cut, so a report of a's id finds the retired event itself.
  map.get(a)!.supersededBy = 'efd_gone';
  const r = live(map);
  inner(r).alias.set('afad:c0', a);
  assert.deepEqual(inner(r).foldedInto.of('efd_gone'), [a]);
  r.ingest(report(0, { lat: 30 }), iso(NOW + 300_000));
  assert.equal(map.get(a)!.state, 'live');
  assert.deepEqual(inner(r).foldedInto.of('efd_gone'), []);
  assertIndexes(r, 'brought back');
});

test('a row that moved to a fold\'s survivor and is revised there is the one its twins are judged by', () => {
  const map = new Map<string, EventNode>();
  const r = live(map);
  const quake = { lat: 9.5, lon: -84, mag: 2.5 };
  const automatic = (eventTimeMs: number): RawObs => obs('ovsicori', '1450000', { ...quake, eventTimeMs });
  const first = r.ingest(automatic(T0), iso(NOW)).node;
  const second = r.ingest(obs('geofon', 'g1', { ...quake, eventTimeMs: T0 + 90_000 }), iso(NOW)).node;
  assert.equal(r.ingest(obs('emsc', 'e1', { ...quake, eventTimeMs: T0 + 90_000 }), iso(NOW)).node, second);
  assert.notEqual(first, second, 'setup: two events');
  // Built before the fold, so that the fold has to keep it up to date.
  assert.deepEqual(inner(r).reviewedTwins().pairs(), []);
  // The source takes its row to the second event's time, and the first event, the earlier one in the map, folds into it.
  const moved = r.ingest(automatic(T0 + 91_000), iso(NOW));
  assert.deepEqual(moved.merges.map((m) => [m.loser, m.survivor]), [[first, second]]);
  assertIndexes(r, 'after the fold');
  // The reviewed solution under a new id, 8 s later: too far to be a twin.
  const reviewed = r.ingest(obs('ovsicori', '1450001', { ...quake, status: 'reviewed', eventTimeMs: T0 + 99_000 }), iso(NOW)).node;
  assert.notEqual(reviewed, second, 'setup: the reviewed solution stands apart');
  assertIndexes(r, 'before the revision');
  assert.equal(inner(r).reviewedTwins().pairs().length, 0);
  // The automatic row, now the survivor's, comes within 3 s of it.
  r.ingest(automatic(T0 + 96_000), iso(NOW));
  assertIndexes(r, 'after the revision');
  assert.equal(inner(r).reviewedTwins().pairs().length, 2, 'one pair, both ways');
});

/** An event map that counts the looks at it: scans of all its events, and single events. */
class CountingMap extends Map<string, EventNode> {
  scans = 0;
  looks = 0;
  override values(): MapIterator<EventNode> {
    this.scans++;
    return super.values();
  }
  override get(id: string): EventNode | undefined {
    this.looks++;
    return super.get(id);
  }
}

test('a fold reads the loser\'s own ids and retired events, not the whole map', (t) => {
  const map = new CountingMap();
  const seed = new Resolver(map, prio, cfg, NOW, { merge: false });
  const pairs = 200;
  for (let i = 0; i < pairs; i++) {
    const place = { eventTimeMs: T0 - i * 600_000, lat: -60 + (i % 100), lon: -170 + 3 * (i % 110) };
    seed.ingest(obs('afad', `a${i}`, place), iso(NOW));
    seed.ingest(obs('emsc', `e${i}`, { ...place, eventTimeMs: place.eventTimeMs + 90_000 }), iso(NOW));
  }
  assert.equal(map.size, 2 * pairs, 'setup: two events a pair');
  const r = live(map);
  map.scans = 0;
  const keysAsked = t.mock.method(AliasMap.prototype, 'keysOf');
  const allListed = t.mock.method(AliasMap.prototype, 'entries');
  let folds = 0;
  for (let i = 0; i < pairs; i++) {
    const place = { eventTimeMs: T0 - i * 600_000 + 1000, lat: -60 + (i % 100), lon: -170 + 3 * (i % 110) };
    folds += r.ingest(obs('emsc', `e${i}`, place), iso(NOW)).merges.length;
  }
  assert.equal(folds, pairs);
  // The indexes built on first use (ComCat ids, strays, reviewed ids) scan the events a few times in all.
  assert.ok(map.scans <= 5, `${map.scans} scans of the event map for ${folds} folds`);
  assert.equal(keysAsked.mock.callCount(), pairs, 'the ids of one event a fold');
  assert.equal(allListed.mock.callCount(), 0, 'no look at every id');
  assertIndexes(r, 'after the folds');
});

test('a cell gives the events a scan of it gives for any times asked for, in the same order', () => {
  const next = random(7);
  const index = new CellIndex();
  const plain = new Map<string, Map<string, TimeRange>>([['a', new Map()], ['b', new Map()]]);
  const at = (): number => Math.floor(next() * 40) * 30_000 + [0, 0, -1, 1][Math.floor(next() * 4)]!;
  let asked = 0;
  for (let step = 0; step < 4000; step++) {
    const [cell, ids] = [...plain][next() < 0.8 ? 0 : 1]!;
    const id = `e${Math.floor(next() * 150)}`;
    if (next() < 0.3) assert.equal(index.delete(cell, id), ids.delete(id));
    else {
      // Most events have one time or a few seconds of it, some a row hours away.
      const lo = at();
      const range: TimeRange = [lo, lo + [0, 0, 4_000, 90_000, 20 * 60_000][Math.floor(next() * 5)]!];
      index.set(cell, id, range);
      ids.set(id, range);
    }
    assert.equal(index.size(cell), ids.size);
    const from = next() < 0.05 ? -Infinity : at();
    const within: TimeRange = [from, next() < 0.05 ? Infinity : from + [0, 2_000, 60_000, 120_000, 3_600_000][Math.floor(next() * 5)]!];
    const scan = [...plain.values()].flatMap((m) => [...m].filter(([, [lo, hi]]) => lo <= within[1] && hi >= within[0]).map(([k]) => k));
    assert.deepEqual(index.near(['a', 'none', 'b'], within), scan);
    asked += scan.length;
  }
  assert.ok(asked > 10_000, `${asked} events found`);
});

test('the reviewed twins are those a look at every pair gives, after any change of the events that hold the rows', () => {
  const next = random(11);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!;
  const made = (raw: RawObs): EventNode => new Resolver(new Map(), prio, cfg, NOW, { merge: false }).ingest(raw, iso(NOW)).node;
  const like = made(obs('ovsicori', '1', { lat: 9.5, lon: -84 })).provenance[0]!;
  // Twelve events over fourteen ids with few times, places and magnitudes, so that rows compete for a partner, tie, and
  // stand in two events at once.
  const events = new Map<string, EventNode>();
  for (let i = 0; i < 12; i++) events.set(`e${i}`, { ...made(obs('usgs', `us${i}`)), feedId: `e${i}`, provenance: [] });
  const place = new Map([...events.keys()].map((id, i) => [id, i]));
  const twins = new ReviewedTwins([], { counts: (x) => x.provider === 'ovsicori' && !x.stray, score: pairScore, spanMs: 40_000, placeOf: (id) => place.get(id)! });
  const solution = () => ({
    eventTimeMs: T0 + Math.floor(next() * 6) * 3_000 + pick([0, 0, 1_000]), lat: 9.5 + pick([0, 0, 0.1]), lon: -84, mag: pick([2.5, 2.5, 2.7]), status: pick(['automatic', 'reviewed'] as const),
  });
  /** The twin of a report, which counts in place of its own stored row. */
  const twinByScan = (report: RawObs): string | null => {
    const own = `${report.provider}:${report.providerEventId}`;
    return twinsOf(new Map<string, ProvenanceRow | RawObs>(reviewedRows(events)).set(own, report)).get(own) ?? null;
  };
  const seen = { pairs: 0, reportTwins: 0, changedAnswers: 0 };
  for (let step = 0; step < 3000; step++) {
    const node = pick([...events.values()]);
    const nativeId = String(1_450_000 + Math.floor(next() * 14));
    const at = node.provenance.findIndex((x) => x.nativeId === nativeId);
    const what = next();
    if (what < 0.45) {
      const row: ProvenanceRow = { ...like, nativeId, ...solution() };
      if (at < 0) node.provenance.push(row);
      else node.provenance[at] = row;
    } else if (what < 0.65 && at >= 0) node.provenance.splice(at, 1);
    else if (what < 0.8) node.state = node.state === 'live' ? 'superseded' : 'live';
    else if (what < 0.9 && at >= 0) node.provenance[at] = { ...node.provenance[at]!, stray: true };
    twins.update(node);
    const want = twinsOf(reviewedRows(events));
    assert.deepEqual(new Map(twins.pairs()), want, `step ${step}`);
    seen.pairs += want.size;

    const report = obs('ovsicori', nativeId, solution());
    const before = twinByScan(report);
    assert.equal(twins.twinOfReport(report), before, `step ${step}: a report`);
    if (before) seen.reportTwins++;
    // The same report after one more change: the answer is the one for the rows as they are now.
    const other = pick([...events.values()]);
    other.state = other.state === 'live' ? 'superseded' : 'live';
    twins.update(other);
    const after = twinByScan(report);
    assert.equal(twins.twinOfReport(report), after, `step ${step}: the report again`);
    if (after !== before) seen.changedAnswers++;
  }
  assert.ok(seen.pairs > 2000 && seen.reportTwins > 500 && seen.changedAnswers > 50, JSON.stringify(seen));
});

test('the time index changes no choice: whole-cell scans give the same change lines and events', (t) => {
  const replay = (): { lines: string[]; events: string } => {
    const lines: string[] = [];
    const maps: Map<string, EventNode>[] = [];
    for (let seed = 101; seed <= 130; seed++) {
      const next = random(seed);
      const map = new Map<string, EventNode>();
      for (let run = 0; run < 2; run++) lines.push(...randomRun(map, next, iso(NOW + run * 300_000), 80, () => {}));
      maps.push(map);
    }
    return { lines, events: JSON.stringify(maps.map((m) => [...m.values()])) };
  };
  const indexed = replay();
  let scans = 0;
  t.mock.method(CellIndex.prototype, 'near', function (this: CellIndex, cells: Iterable<string>) {
    scans++;
    return [...cells].flatMap((c) => [...this.idsIn(c)]);
  });
  const scanned = replay();
  assert.ok(scans > 1000 && indexed.lines.length > 2000 && indexed.lines.some((l) => l.includes('"op":"merge"')), 'setup: a full replay');
  assert.deepEqual(indexed.lines, scanned.lines);
  assert.equal(indexed.events, scanned.events);
});

test('a report in or beside a cell of 3,000 events looks at the events of its minutes, whichever rule asks', () => {
  // Outside OVSICORI's region and every other regional agency's that the cases below name.
  const [lat, lon] = [15.1, -88.1];
  const map = new CountingMap();
  for (let i = 0; i < 3000; i++) {
    const time = NOW - 3 * DAY + i * 57_600;
    const { node } = new Resolver(new Map(), prio, cfg, NOW, { merge: false }).ingest(
      obs('geofon', `g${i}`, { eventTimeMs: time, lat: lat + ((i * 7919) % 100) / 2000, lon: lon + ((i * 104_729) % 100) / 2000, mag: 2 + (i % 10) / 10 }),
      iso(NOW),
    );
    map.set(node.feedId, node);
  }
  const beside = { lat: lat + 0.3, lon, mag: 6.1, eventTimeMs: NOW - 2 * DAY + 20_000 };
  const inside = { lat: lat + 0.02, lon: lon + 0.02, mag: 2.1, eventTimeMs: NOW - 2 * DAY + 25_000 };
  const later = (raw: RawObs, over: Partial<RawObs>): RawObs => ({ ...raw, ...over });
  const cases: [name: string, seed: RawObs | null, report: RawObs][] = [
    ['a small report in the cell', null, obs('afad', '1', inside)],
    ['a large one beside it', null, obs('usgs', 'us1', beside)],
    ['a source that re-locates a quake under a new id', null, obs('csn', '100', beside)],
    ['a source outside its own region', null, obs('ovsicori', '1450001', { ...beside, status: 'reviewed' })],
    ['a network that is not minted beside another event', null, obs('aec', 'ak1', { ...beside, mag: 2 })],
    ['a revision of a large one', obs('usgs', 'us2', beside), obs('usgs', 'us2', { ...beside, mag: 6.3 })],
    ['a revision of a regional agency\'s large one outside its region', obs('ign', 'es1', beside), obs('ign', 'es1', { ...beside, mag: 6.3 })],
    ['a revision of a source outside its own region', obs('ovsicori', '1450002', { ...beside, status: 'reviewed' }), obs('ovsicori', '1450002', { ...beside, status: 'reviewed', mag: 6.3 })],
    ['a revision of a source that re-locates quakes', obs('csn', '200', beside), obs('csn', '200', { ...beside, mag: 6.3 })],
  ];
  for (const [name, seed, report] of cases) {
    const own = new CountingMap(map);
    if (seed) live(own).ingest(seed, iso(NOW));
    const r = live(own);
    own.looks = 0;
    const { changed, withheld } = r.ingest(report, iso(NOW));
    assert.ok(changed || withheld, `${name}: taken`);
    assert.ok(own.looks > 0 && own.looks <= 100, `${name}: ${own.looks} looks at the event map`);
  }

  // EMSC's row of an event it no longer belongs to: a copy of another agency's solution, and a row moved to another quake.
  for (const [name, fields] of [['a copy', { auth: 'AFAD' }], ['a moved row', {}]] as const) {
    const own = new CountingMap(map);
    const first = live(own);
    const { node } = first.ingest(obs('usgs', 'us3', beside), iso(NOW));
    assert.equal(first.ingest(obs('emsc', 'e3', { ...beside, fields }), iso(NOW)).node, node, `setup: ${name} joins`);
    const row = node.provenance.find((x) => x.provider === 'emsc')!;
    row.eventTimeMs += 200_000;
    const r = live(own);
    own.looks = 0;
    r.ingest(later(obs('emsc', 'e3', { ...beside, fields }), { eventTimeMs: row.eventTimeMs }), iso(NOW));
    assert.ok(own.looks > 0 && own.looks <= 100, `${name}: ${own.looks} looks at the event map`);
  }
});

test('the reports of a source with reviewed twins read its own rows, not the whole map for each', () => {
  const map = new CountingMap();
  const r = live(map);
  let joined = 0;
  for (let i = 0; i < 600; i++) {
    const quake = Math.floor(i / 2);
    const { node } = r.ingest(
      obs('ovsicori', String(1_450_000 + i), { eventTimeMs: T0 - quake * 300_000 + (i % 2) * 1000, lat: 9 + (quake % 20) / 10, lon: -84, mag: 2.5, status: i % 2 ? 'reviewed' : 'automatic' }),
      iso(NOW),
    );
    if (node.provenance.length === 2) joined++;
  }
  assert.equal(joined, 300, 'every reviewed solution joins the event of its automatic one');
  assert.ok(map.scans <= 5, `${map.scans} scans of the event map for 600 reports`);
  assertIndexes(r, 'after the reports');
});

test('an event of 500 automatic and reviewed rows of one source asks for the twin of each row once, and keeps its representative', (t) => {
  const map = new Map<string, EventNode>();
  const r = new Resolver(map, prio, cfg, NOW, { rules: LIVE_RESOLVER_OPTIONS.rules });
  const { node } = r.ingest(obs('ovsicori', '1450000', { lat: 9, lon: -84, mag: 3 }), iso(NOW));
  const first = node.provenance[0]!;
  for (let i = 1; i < 500; i++) {
    node.provenance.push({
      ...first, nativeId: String(1_450_000 + i), chosen: false, eventTimeMs: T0 + Math.floor(i / 2) * 9_000 + (i % 2) * 700, status: i % 2 && i % 5 ? 'reviewed' : 'automatic', magType: i % 3 ? 'mw' : null,
    });
  }
  r.rederive(node);
  const look = inner(r);
  const twins = look.reviewedTwins();
  const pairs = twins.pairs().length / 2;
  assert.ok(pairs > 150, `setup: ${pairs} pairs`);

  // By a look at every pair of rows, as the rule reads: an automatic row whose reviewed twin stands beside it.
  const behind = node.provenance.filter((a) => a.status === 'automatic' && node.provenance.some((o) => o !== a && twins.twinOf(keyOf(a)) === keyOf(o)));
  assert.deepEqual(look.supersededAutomaticRows(node.provenance), behind);
  assert.equal(behind.length, pairs);
  const chosen = node.provenance.find((x) => x.chosen)!;
  assert.equal(chosen.status, 'reviewed');

  const asked = t.mock.method(ReviewedTwins.prototype, 'twinOf');
  assert.equal(look.preferred(node.provenance), chosen);
  assert.ok(asked.mock.callCount() <= 500, `${asked.mock.callCount()} looks for a twin`);
});
