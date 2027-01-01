import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LIVE_RESOLVER_OPTIONS } from '../src/config.js';
import { Resolver } from '../src/dedup.js';
import { LogBuffer } from '../src/oplog.js';
import { configMap, loadRegistry, priorityMap } from '../src/providers.js';
import type { AliasMap, FoldedInto } from '../src/resolver-index.js';
import type { EventNode, RawObs } from '../src/types.js';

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
const inner = (r: Resolver): { alias: AliasMap; foldedInto: FoldedInto } => r as unknown as { alias: AliasMap; foldedInto: FoldedInto };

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

/** What a scan of the maps gives for each index of `r`. */
function assertIndexes(r: Resolver, label: string): void {
  const { alias, foldedInto } = inner(r);
  const keys = new Map<string, string[]>();
  for (const [k, fid] of alias.entries()) keys.set(fid, [...(keys.get(fid) ?? []), k].sort());
  for (const fid of r.eventMap.keys()) assert.deepEqual([...alias.keysOf(fid)].sort(), keys.get(fid) ?? [], `${label}: the alias keys of ${fid}`);

  const losers = new Map<string, string[]>();
  for (const n of r.eventMap.values()) if (n.state === 'superseded') losers.set(n.supersededBy!, [...(losers.get(n.supersededBy!) ?? []), n.feedId]);
  assert.deepEqual(new Map(foldedInto.entries()), losers, `${label}: the events folded into each, in the event map's order`);
}

/** One run of made-up reports over `map`: new and revised ones, some on top of another event, ids that name others, a
 *  copy whose agency's row stands elsewhere, withdrawals and reports of withdrawn ids, then the every-run passes. */
function randomRun(map: Map<string, EventNode>, next: () => number, at: string, steps: number, check: (r: Resolver, label: string) => void): string[] {
  const r = live(map);
  const log = new LogBuffer(0, at);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!;
  const ids = ['usgs', 'emsc', 'geofon', 'afad', 'ovsicori', 'csn', 'aec'];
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
  const seen = { superseded: 0, tombstoned: 0, lines: 0 };
  for (let seed = 1; seed <= 12; seed++) {
    const next = random(seed);
    const map = new Map<string, EventNode>();
    for (let run = 0; run < 3; run++) seen.lines += randomRun(map, next, iso(NOW + run * 300_000), 60, (r, l) => assertIndexes(r, `seed ${seed}, run ${run}, ${l}`)).length;
    for (const n of map.values()) if (n.state !== 'live') seen[n.state as 'superseded' | 'tombstoned']++;
  }
  assert.ok(seen.superseded > 50 && seen.tombstoned > 5 && seen.lines > 500, JSON.stringify(seen));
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

test('a fold reads the loser\'s own ids and retired events, not the whole map', () => {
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
  let folds = 0;
  for (let i = 0; i < pairs; i++) {
    const place = { eventTimeMs: T0 - i * 600_000 + 1000, lat: -60 + (i % 100), lon: -170 + 3 * (i % 110) };
    folds += r.ingest(obs('emsc', `e${i}`, place), iso(NOW)).merges.length;
  }
  assert.equal(folds, pairs);
  // The indexes built on first use (ComCat ids, strays, reviewed ids) scan the events a few times in all.
  assert.ok(map.scans <= 5, `${map.scans} scans of the event map for ${folds} folds`);
  assertIndexes(r, 'after the folds');
});
