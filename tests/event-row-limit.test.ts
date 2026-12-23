import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LIVE_RESOLVER_OPTIONS, MAX_PROVIDER_ROWS_PER_EVENT } from '../src/config.js';
import { Resolver } from '../src/dedup.js';
import { LogBuffer } from '../src/oplog.js';
import { configMap, loadRegistry, priorityMap } from '../src/providers.js';
import type { EventNode, RawObs } from '../src/types.js';

// On the live path one event holds at most MAX_PROVIDER_ROWS_PER_EVENT rows of one provider (Resolver `maxProviderRows`).

const registry = loadRegistry(fileURLToPath(new URL('../providers/registry.json', import.meta.url)));
const prio = priorityMap(registry);
const cfg = configMap(registry);
const NOW = Date.parse('2026-12-20T00:00:00Z');
const IT = '2026-12-20T00:00:00.000Z';
const CAP = MAX_PROVIDER_ROWS_PER_EVENT;
const live = (map: Map<string, EventNode>): EventNode[] => [...map.values()].filter((n) => n.state === 'live');
const resolver = (map: Map<string, EventNode>, opts: object = LIVE_RESOLVER_OPTIONS): Resolver => new Resolver(map, prio, cfg, NOW, opts);
const obs = (provider: string, id: string, over: Partial<RawObs> = {}): RawObs => ({
  provider, providerEventId: id, eventTimeMs: NOW - 86_400_000, providerUpdatedMs: null, status: null, lat: 38.5, lon: 30, depth: 10, mag: 3, magType: 'ml',
  place: 'test', knownAliasIds: [], fields: {}, ...over,
});
const ids = (n: number, prefix = 'k'): string[] => Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(2, '0')}`);

test('40 reports of one solution under new ids: the event stays at the limit over three runs, the rest are held, none mints', () => {
  const map = new Map<string, EventNode>();
  let seq = 0;
  for (let run = 0; run < 3; run++) {
    const r = resolver(map);
    const log = new LogBuffer(seq, IT);
    for (const id of ids(40)) log.recordIngest(obs('koeri', id), r.ingest(obs('koeri', id), IT));
    assert.equal(map.size, 1);
    assert.equal(live(map)[0]!.provenance.length, CAP);
    assert.deepEqual([...r.rowsHeld], ids(40).slice(CAP).map((id) => `koeri:${id}`));
    // The revision sweep's copy of a held report resolves to the same event and counts once.
    assert.equal(r.reviseExisting(obs('koeri', 'k39'), IT)?.changed, false);
    assert.equal(r.rowsHeld.size, 40 - CAP);
    assert.equal(log.lines.length, run === 0 ? CAP : 0, 'a held report writes no line');
    seq = log.seq;
  }
  const [event] = live(map);
  assert.equal(event!.aliases.length, CAP);

  // The limit is per provider, and a row already stored is revised as usual.
  const r = resolver(map);
  assert.equal(r.ingest(obs('afad', 'a1'), IT).node, event);
  assert.equal(r.ingest(obs('koeri', 'k00', { mag: 3.1 }), IT).node, event);
  assert.equal(event!.provenance.length, CAP + 1);
  assert.equal(event!.provenance.find((p) => p.nativeId === 'k00')!.mag, 3.1);
  assert.equal(r.rowsHeld.size, 0);
});

test('without the option (backfill, history, re-merge) an event takes every row', () => {
  const map = new Map<string, EventNode>();
  const r = resolver(map, {});
  for (const id of ids(40)) r.ingest(obs('koeri', id), IT);
  assert.deepEqual([map.size, live(map)[0]!.provenance.length, r.rowsHeld.size], [1, 40, 0]);
});

/** Two events of `n` KOERI rows each, 200 km apart, then every row of the second revised to the first one's solution. */
function converge(n: number, opts?: object): { map: Map<string, EventNode>; r: Resolver } {
  const map = new Map<string, EventNode>();
  const r = resolver(map, opts);
  for (const id of ids(n, 'a')) r.ingest(obs('koeri', id), IT);
  for (const id of ids(n, 'b')) r.ingest(obs('koeri', id, { lat: 40.3 }), IT);
  assert.equal(live(map).length, 2);
  for (const id of ids(n, 'b')) r.ingest(obs('koeri', id), IT);
  r.heal(IT);
  return { map, r };
}

test('two events whose rows together pass the limit stay apart; within it they fold as before', () => {
  const half = CAP / 2;
  const within = live(converge(half).map);
  assert.deepEqual(within.map((n) => n.provenance.length), [CAP]);
  const over = live(converge(half + 1).map);
  assert.deepEqual(over.map((n) => n.provenance.length), [half + 1, half + 1]);
  assert.equal(live(converge(half + 1, {}).map).length, 1, 'without the option they are one event');
});

test('an event at the limit still folds with one that adds no row of that provider', () => {
  const map = new Map<string, EventNode>();
  const r = resolver(map);
  for (const id of ids(CAP)) r.ingest(obs('koeri', id), IT);
  r.ingest(obs('afad', 'a1', { lat: 40.3 }), IT);
  assert.equal(live(map).length, 2);
  r.ingest(obs('afad', 'a1'), IT);
  assert.deepEqual(live(map).map((n) => n.provenance.length), [CAP + 1]);
});

test("EMSC's copy whose agency event is full stays stored where it is", () => {
  const at = { lat: 38.96, lon: -0.38, mag: 3.2 };
  const later = { ...at, eventTimeMs: NOW - 86_400_000 + 600_000 };
  const copy = (id: string, over: Partial<RawObs>): RawObs => obs('emsc', id, { ...over, fields: { auth: 'IGN', unid: id } });
  const build = (n: number): { map: Map<string, EventNode>; r: Resolver } => {
    const map = new Map<string, EventNode>();
    const r = resolver(map);
    r.ingest(obs('ign', 'es1', at), IT);
    for (const id of ids(n, 'e')) r.ingest(copy(id, at), IT);
    r.ingest(obs('ign', 'es2', later), IT);
    r.ingest(copy('moved', later), IT);
    return { map, r };
  };
  const holder = (map: Map<string, EventNode>): string[] => live(map).filter((n) => n.provenance.some((p) => p.nativeId === 'moved')).map((n) => n.provenance.find((p) => p.provider === 'ign')!.nativeId);

  const room = build(CAP - 1);
  assert.deepEqual(holder(room.map), ['es2']);
  room.r.ingest(copy('moved', at), IT);
  assert.deepEqual(holder(room.map), ['es1'], 'with room the copy moves to the row it copies');

  const full = build(CAP);
  full.r.ingest(copy('moved', at), IT);
  assert.deepEqual(holder(full.map), ['es2'], 'the row is never lost');
  assert.equal(full.r.rehomedCopies.length, 0);
});

test('a stranded EMSC row whose event is full stays stored where it is', () => {
  const at = { lat: 38.96, lon: -0.38, mag: 3.2 };
  const later = { ...at, eventTimeMs: NOW - 86_400_000 + 600_000 };
  const own = (id: string, over: Partial<RawObs>): RawObs => obs('emsc', id, { ...over, fields: { auth: 'X', unid: id } });
  // Another event's row, re-pointed at the solution an event with `n` EMSC rows holds.
  const holder = (n: number): string[] => {
    const map = new Map<string, EventNode>();
    const r = resolver(map);
    r.ingest(obs('ign', 'es1', at), IT);
    for (const id of ids(n, 'e')) r.ingest(own(id, at), IT);
    r.ingest(obs('ign', 'es2', later), IT);
    r.ingest(own('moved', later), IT);
    r.ingest(own('moved', at), IT);
    r.rehomeStrandedRows(IT);
    assert.equal(live(map).length, 2);
    return live(map).filter((e) => e.provenance.some((p) => p.nativeId === 'moved')).map((e) => e.provenance.find((p) => p.provider === 'ign')!.nativeId);
  };
  assert.deepEqual(holder(CAP - 1), ['es1'], 'with room the row moves');
  assert.deepEqual(holder(CAP), ['es2'], 'the row is never lost');
});
