import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { COMCAT_CLAIM_DT_MS, COMCAT_CLAIM_KM, LIVE_RESOLVER_OPTIONS, LIVE_IDENTITY_RULES, SWARM_CELL_ABSOLUTE } from '../src/config.js';
import { Resolver } from '../src/dedup.js';
import { LogBuffer } from '../src/oplog.js';
import { configMap, loadRegistry, priorityMap } from '../src/providers.js';
import type { EventNode, Observation, RawObs } from '../src/types.js';
import { comcatIdOf, nativeIdOfComcat } from '../src/util.js';

// What one source decides in an event other agencies report too (config IdentityRules `sourceTrust`, aggregate only): which
// row represents the event, how far a revision takes a row, and how far an id names a ComCat event.

const registry = loadRegistry(fileURLToPath(new URL('../providers/registry.json', import.meta.url)));
const prio = priorityMap(registry);
const cfg = configMap(registry);
const NOW = Date.parse('2026-12-20T12:00:00Z');
const AT = NOW - 3600_000;
const KM_PER_DEG = 111.195;
const iso = (ms: number): string => new Date(ms).toISOString();
const obs = (provider: string, id: string, over: Partial<RawObs> = {}): RawObs => ({
  provider, providerEventId: id, eventTimeMs: AT, providerUpdatedMs: null, status: null, lat: 38, lon: 15, depth: 10, mag: 4, magType: 'ML',
  place: provider, knownAliasIds: [], fields: {}, ...over,
});
const live = (map: ReadonlyMap<string, EventNode>): EventNode[] => [...map.values()].filter((n) => n.state === 'live');
const idsOf = (n: EventNode): string => n.provenance.map((r) => `${r.provider}:${r.nativeId}`).sort().join(' ');
const rowOf = (n: EventNode, provider: string) => n.provenance.find((r) => r.provider === provider)!;
const straysOf = (n: EventNode): string => n.provenance.filter((r) => r.stray).map((r) => r.provider).sort().join(' ');
/** More small quakes around a place, ten minutes apart, than a cell holds before it counts as dense. */
const swarm = (lat: number, lon: number): RawObs[] =>
  Array.from({ length: SWARM_CELL_ABSOLUTE + 5 }, (_, i) => obs('ncedc', `s${i}`, { lat, lon, mag: 1, eventTimeMs: AT - (i + 1) * 600_000 }));
const solution = (n: EventNode): unknown[] => [n.feedId, n.eventTimeMs, n.lat, n.lon, n.depth, n.mag, n.status, n.chosenProvider, n.revision, n.geohash];

/** One run a call, each with a Resolver of its own over the same events; `heal` ends the run with the whole fold pass. */
class Feed {
  readonly map = new Map<string, EventNode>();
  last!: Resolver;
  private at = NOW;
  private seq = 0;

  constructor(private readonly options: ConstructorParameters<typeof Resolver>[4] = LIVE_RESOLVER_OPTIONS) {}

  run(rows: RawObs[], heal = false): Observation[] {
    this.at += 300_000;
    this.last = new Resolver(this.map, prio, cfg, this.at, this.options);
    const log = new LogBuffer(this.seq, iso(this.at));
    for (const raw of rows) log.recordIngest(raw, this.last.ingest(raw, iso(this.at)));
    if (heal) this.last.heal(iso(this.at));
    this.seq = log.seq;
    return log.lines;
  }

  get event(): EventNode {
    const [event, ...more] = live(this.map);
    assert.equal(more.length, 0, 'one live event');
    return event!;
  }
}

test('the rule is aggregate’s alone: the offline builders’ Resolver ranks, moves and joins as before', () => {
  assert.equal(LIVE_RESOLVER_OPTIONS.rules.sourceTrust, true);
  assert.equal(LIVE_IDENTITY_RULES.sourceTrust, false);
  const feed = new Feed({});
  feed.run([obs('usgs', 'us1', { status: 'automatic' }), obs('ga', 'g1', { status: 'reviewed', mag: 3.1 })]);
  feed.run([obs('ga', 'g1', { status: 'reviewed', mag: 1, lat: 42 })]);
  assert.equal(feed.event.chosenProvider, 'ga');
  assert.ok(feed.event.provenance.every((r) => !('stray' in r) && !('cleartext' in r)));
  // An id joins at any distance.
  const reports = [alaska('aka2026x'), comcat('aka2026x', ['aka2026x'], { lat: 51.5 - 2000 / KM_PER_DEG })];
  for (const order of [reports, [...reports].reverse()]) {
    const joined = new Feed({});
    for (const raw of order) {
      joined.run([raw]);
      assert.equal(joined.last.claimsRefused.size, 0);
    }
    assert.equal(idsOf(joined.event), 'aec:aka2026x usgs:aka2026x');
  }
  // So do two events fold by an id ComCat lists later.
  const at = { lat: 51.5 - 2000 / KM_PER_DEG };
  const folded = new Feed({});
  folded.run([alaska('aka2026x'), comcat('us7000x', ['us7000x'], at)]);
  assert.equal(live(folded.map).length, 2);
  folded.run([comcat('us7000x', ['us7000x', 'aka2026x'], at)]);
  assert.deepEqual([idsOf(folded.event), folded.last.claimsRefused.size], ['aec:aka2026x usgs:us7000x', 0]);
});

test('a reviewed row without a magnitude, or far below it, does not represent the event beside a higher-priority source’s', () => {
  // GA's reports of a quake outside Australia, its own region.
  for (const mag of [null, 2]) {
    const feed = new Feed();
    feed.run([obs('usgs', 'us1', { status: 'automatic' }), obs('ga', 'g1', { status: 'reviewed', mag: 4 })]);
    assert.equal(feed.event.chosenProvider, 'ga', 'the status leads among rows that agree');
    feed.run([obs('ga', 'g1', { status: 'reviewed', mag })]);
    assert.deepEqual([idsOf(feed.event), feed.event.chosenProvider, feed.event.mag], ['ga:g1 usgs:us1', 'usgs', 4], `M${mag}`);
  }
});

test('the magnitudes alone decide it: more than one unit from a higher-priority source’s, with no row marked', () => {
  const auto = { status: 'automatic' };
  const reviewed = { status: 'reviewed' };
  const at = { lat: 45, lon: -100 };
  const ci = obs('usgs', 'ci123', { ...auto, ...at, mag: 3, knownAliasIds: ['usgs:ci123'], fields: { ids: ',ci123,', net: 'ci', code: '123' } });
  for (const [label, runs, chosen, mag] of [
    ['ComCat’s revision', [obs('usgs', 'us1', auto), obs('ga', 'g1', reviewed), obs('usgs', 'us1', { ...auto, mag: 6.5 })], 'usgs', 6.5],
    ['a first report', [obs('usgs', 'us1', { ...auto, mag: 4.5 }), obs('ga', 'g1', { ...reviewed, mag: 5.6 })], 'usgs', 4.5],
    ['exactly one unit', [obs('usgs', 'us1', { ...auto, mag: 4.5 }), obs('ga', 'g1', { ...reviewed, mag: 5.5 })], 'ga', 5.5],
    ['a report joined by its id', [ci, obs('scedc', '123', { ...reviewed, ...at, mag: 6.8 })], 'usgs', 3],
    ['no magnitude to compare with', [obs('usgs', 'us1', { ...auto, mag: null }), obs('ga', 'g1', reviewed)], 'ga', 4],
  ] as const) {
    const feed = new Feed();
    for (const raw of runs) feed.run([raw]);
    assert.deepEqual([feed.event.provenance.length, straysOf(feed.event), feed.event.chosenProvider, feed.event.mag], [2, '', chosen, mag], label);
  }
});

test('a row that disagrees with a higher-priority source’s rules out no third one that agrees with it', () => {
  const feed = new Feed();
  feed.run([obs('usgs', 'us1', { status: 'automatic' }), obs('emsc', 'e1', { mag: 5.8, status: 'automatic' }), obs('ga', 'g1', { mag: 4.5, status: 'reviewed' })]);
  assert.deepEqual([feed.event.provenance.length, feed.event.chosenProvider], [3, 'ga']);
});

test('the same row still represents the event inside its agency’s own region', () => {
  const at = { lat: -25, lon: 135 };
  const feed = new Feed();
  feed.run([obs('usgs', 'us1', { status: 'automatic', ...at }), obs('ga', 'g1', { status: 'reviewed', ...at })]);
  feed.run([obs('usgs', 'us1', { status: 'automatic', mag: 5.2, ...at })]);
  assert.deepEqual([idsOf(feed.event), feed.event.chosenProvider, feed.event.mag], ['ga:g1 usgs:us1', 'ga', 4]);
});

test('the magnitude of a row read over plain http rules out no https source’s', () => {
  // NOA stands for a source whose stored row was read over plain http; GA's reviewed solution leads IGN's.
  const feed = new Feed();
  feed.run([obs('ign', 'n1', { mag: 3.5, status: 'automatic' }), obs('noa', 'a1', { mag: 2.9 }), obs('ga', 'g1', { mag: 4, status: 'reviewed' })]);
  assert.equal(idsOf(feed.event), 'ga:g1 ign:n1 noa:a1');
  feed.run([obs('ign', 'n1', { mag: 3.5, status: 'automatic', depth: 11 })]);
  assert.notEqual(feed.event.chosenProvider, 'ga', 'over https it does: more than one unit apart');
  rowOf(feed.event, 'noa').cleartext = true;
  feed.run([obs('ign', 'n1', { mag: 3.5, status: 'automatic', depth: 12 })]);
  assert.deepEqual([feed.event.chosenProvider, feed.event.mag], ['ga', 4]);
});

test('a stored event gets the representative the rule gives it without a new report', () => {
  const feed = new Feed({ rules: { ...LIVE_RESOLVER_OPTIONS.rules, sourceTrust: false } });
  feed.run([obs('usgs', 'us1', { status: 'automatic' }), obs('ga', 'g1', { status: 'reviewed' })]);
  feed.run([obs('ga', 'g1', { status: 'reviewed', mag: null })]);
  assert.equal(feed.event.chosenProvider, 'ga');
  const resolver = new Resolver(feed.map, prio, cfg, NOW, LIVE_RESOLVER_OPTIONS);
  assert.equal(resolver.rederiveOutranked(iso(NOW)).length, 1);
  assert.equal(feed.event.chosenProvider, 'usgs');
});

test('a revision that leaves the other agencies’ rows behind is stored and marked, and moves nothing', () => {
  const ga = { status: 'reviewed', providerUpdatedMs: AT + 1 };
  const feed = new Feed();
  feed.run([obs('usgs', 'us1', { status: 'automatic' }), obs('ga', 'g1', ga)]);
  feed.run([obs('ga', 'other', { lat: 43.5 })]);
  const neighbours = live(feed.map).length;
  feed.run([obs('usgs', 'us1', { status: 'automatic' })]);
  const event = live(feed.map).find((n) => idsOf(n) === 'ga:g1 usgs:us1')!;
  const far = obs('ga', 'g1', { ...ga, lat: 42.5 });
  feed.run([far]);
  assert.deepEqual([event.chosenProvider, event.lat, event.lon, event.eventTimeMs], ['usgs', 38, 15, AT], 'USGS represents the event where it was');
  assert.deepEqual([rowOf(event, 'ga').stray, rowOf(event, 'ga').lat], [true, 42.5]);
  assert.equal(feed.last.strayed.length, 1);
  const before = live(feed.map).map(solution);
  assert.equal(feed.run([far]).length, 0, 'the same report again is no change');
  feed.run([obs('ga', 'g1', { ...ga, lat: 42.6 })], true);
  assert.deepEqual(live(feed.map).map(solution), before, 'a further one changes its own row alone, and the heal folds nothing');
  assert.equal(live(feed.map).length, neighbours);
  assert.equal(feed.last.strayed.length, 0, 'marked already');
  feed.run([obs('ga', 'g1', { ...ga, lat: 38.1 })]);
  assert.deepEqual([rowOf(event, 'ga').stray, event.chosenProvider, event.lat], [undefined, 'ga', 38.1], 'a revision that matches again counts in full');
});

test('a marked row takes no other report to its event', () => {
  // PHIVOLCS publishes a revision under a new id, which joins the event of the row it revises.
  const at = { lat: 12, lon: 124, status: 'reviewed' };
  const feed = new Feed();
  feed.run([obs('usgs', 'us1', at), obs('phivolcs', '2026_1220_1100', at)]);
  const far = { ...at, lat: 12.6 };
  feed.run([obs('phivolcs', '2026_1220_1100', far)]);
  feed.run([obs('phivolcs', '2026_1220_110005', { ...far, depth: 12 })], true);
  assert.deepEqual(live(feed.map).map(idsOf).sort(), ['phivolcs:2026_1220_1100 usgs:us1', 'phivolcs:2026_1220_110005']);
});

test('another agency’s report where a marked row now lies joins the event and lifts the mark, within 300 km of the rows left behind', () => {
  // 2026-10-13 05:44, M6.7: GEOFON's first M5.44 stood with RéNaSS's M5.3; its M6.48 is 102 km from that.
  const renass = obs('renass', 'r1', { lat: -0.804, lon: -19.862, eventTimeMs: AT + 6700, mag: 5.3 });
  const geofon = { lat: -0.55, lon: -19.576, eventTimeMs: AT + 4100, mag: 5.44 };
  const emsc = obs('emsc', 'e1', { lat: -0.012, lon: -19.083, eventTimeMs: AT - 800, mag: 6.5 });
  const start = (moved: Partial<RawObs>): Feed => {
    const feed = new Feed();
    feed.run([obs('geofon', 'g1', geofon), renass]);
    feed.run([obs('geofon', 'g1', { ...geofon, ...moved })]);
    assert.deepEqual([rowOf(feed.event, 'geofon').stray, feed.event.chosenProvider], [true, 'renass']);
    return feed;
  };
  const near = { lat: 0.098, lon: -19.321, eventTimeMs: AT - 2400, mag: 6.48 };
  const feed = start(near);
  const id = feed.event.feedId;
  feed.run([emsc]);
  assert.deepEqual([idsOf(feed.event), feed.event.feedId, feed.event.mag, feed.event.provenance.some((r) => r.stray)], ['emsc:e1 geofon:g1 renass:r1', id, 6.5, false]);
  // The same in the run that marks the row.
  const once = new Feed();
  once.run([obs('geofon', 'g1', geofon), renass]);
  once.run([obs('ga', 'x1', { lat: 40 }), obs('geofon', 'g1', { ...geofon, ...near }), emsc]);
  assert.ok(live(once.map).some((n) => idsOf(n) === 'emsc:e1 geofon:g1 renass:r1'));

  for (const [label, moved, report] of [
    ['farther off', { lat: 3, mag: 6.48 }, { ...emsc, lat: 3, lon: geofon.lon }],
    ['another magnitude', near, { ...emsc, lat: near.lat, lon: near.lon, mag: 4.5 }],
  ] as const) {
    const apart = start(moved);
    apart.run([report]);
    assert.deepEqual([live(apart.map).length, live(apart.map).filter((n) => n.provenance.some((r) => r.stray)).length], [2, 1], label);
  }
  // EMSC's copy of the row's own solution confirms nothing.
  const copied = new Feed();
  copied.run([obs('ingv', 'i1'), obs('ga', 'g1')]);
  copied.run([obs('ingv', 'i1', { lat: 39 })]);
  copied.run([obs('emsc', 'e1', { lat: 39, lon: 15.1, fields: { auth: 'INGV' } })]);
  assert.deepEqual(live(copied.map).map(idsOf).sort(), ['emsc:e1', 'ga:g1 ingv:i1']);
});

test('a row is not judged against an OVSICORI solution outside its region, which never represents the event beside it', () => {
  const feed = new Feed();
  const at = { lat: 7.8, lon: -80.6, mag: 4.5 };
  feed.run([obs('emsc', 'e1', at), obs('ovsicori', '1450726', { ...at, lat: 7.9, status: 'automatic' })]);
  assert.equal(idsOf(feed.event), 'emsc:e1 ovsicori:1450726');
  feed.run([obs('emsc', 'e1', { ...at, lat: 7, mag: 4.7 })]);
  assert.deepEqual([feed.event.chosenProvider, feed.event.lat, rowOf(feed.event, 'emsc').stray], ['emsc', 7, undefined]);
});

test('the mark goes when the other agency’s row comes to match, and when none is left beside it', () => {
  const start = (): Feed => {
    const feed = new Feed();
    feed.run([obs('emsc', 'e1', { fields: { auth: 'INGV' } }), obs('ga', 'g1')]);
    feed.run([obs('ga', 'g1', { lat: 39 })]);
    assert.equal(rowOf(feed.event, 'ga').stray, true);
    return feed;
  };
  const moved = start();
  moved.run([obs('emsc', 'e1', { lat: 39, fields: { auth: 'INGV' } })]);
  // EMSC's own revision is judged the same way, and matches GA's.
  assert.ok(moved.event.provenance.every((r) => !r.stray));
  const alone = start();
  alone.last.tombstoneProvider(obs('emsc', 'e1'), iso(NOW + 600_000));
  assert.deepEqual([idsOf(alone.event), rowOf(alone.event, 'ga').stray, alone.event.lat], ['ga:g1', undefined, 39]);
});

test('when two events fold, a plain http row and a marked row do not count for which one survives', () => {
  const near = { lat: 39.4, lon: 29 };
  const usgs = obs('usgs', 'us1', { status: 'reviewed', lat: 41 });
  const fold = (feed: Feed): void => {
    const own = live(feed.map).find((n) => idsOf(n) === 'usgs:us1')!.feedId;
    feed.run([obs('usgs', 'us1', { status: 'reviewed', ...near })]);
    assert.equal(feed.event.feedId, own, 'the reviewed event stands, as against an event of one source');
  };
  const http = new Feed();
  http.run([obs('emsc', 'e1', near), { ...usgs, lon: 29 }]);
  assert.equal(http.last.joinHttpsEvent(obs('koeri', 'k1', near), iso(NOW + 300_000))?.changed, true);
  fold(http);
  const marked = new Feed();
  marked.run([obs('emsc', 'e1', near), obs('ga', 'g1', near), { ...usgs, lon: 29 }]);
  marked.run([obs('ga', 'g1', { ...near, lat: 38 })]);
  assert.equal(marked.last.strayed.length, 1);
  fold(marked);
});

test('a row left behind holds no other agency back: a small revision of the one that stands counts as usual', () => {
  const copied = { fields: { auth: 'INGV' } };
  const small = { lat: 38 + 2 / KM_PER_DEG };
  const ingv = (over: Partial<RawObs> = {}): RawObs => obs('ingv', 'i1', { status: 'automatic', ...over });
  for (const [label, rows, away, revised] of [
    ['778 km', [ingv(), obs('ga', 'g1')], { lat: 45, mag: 4.5 }, [ingv(small)]],
    ['10 minutes', [ingv(), obs('ga', 'g1')], { eventTimeMs: AT + 600_000, mag: 4.9 }, [ingv(small)]],
    ['778 km, EMSC', [obs('emsc', 'e1'), obs('ga', 'g1')], { lat: 45 }, [obs('emsc', 'e1', small)]],
    ['778 km, EMSC’s copy beside', [ingv(), obs('emsc', 'e1', copied), obs('ga', 'g1')], { lat: 45, mag: 4.5 }, [ingv(small), obs('emsc', 'e1', { ...small, ...copied })]],
  ] as const) {
    const feed = new Feed();
    feed.run([...rows]);
    feed.run([obs('ga', 'g1', away)]);
    const [id, chosen] = [feed.event.feedId, feed.event.chosenProvider];
    assert.deepEqual([straysOf(feed.event), chosen === 'ga', feed.event.lat], ['ga', false, 38], label);
    for (const raw of revised) {
      feed.run([raw]);
      assert.deepEqual([straysOf(feed.event), feed.last.strayed.length, feed.event.chosenProvider], ['ga', 0, chosen], `${label}, then ${raw.provider}`);
    }
    assert.deepEqual([feed.event.feedId, feed.event.lat, feed.event.eventTimeMs, feed.event.mag], [id, small.lat, AT, 4], label);
  }
});

test('a marked row that is revised again keeps the mark until it matches another agency’s row', () => {
  const m6 = { mag: 6, magType: 'mw' };
  const feed = new Feed();
  feed.run([obs('usgs', 'us1', m6), obs('geofon', 'f1', m6), obs('ingv', 'i1', m6)]);
  for (const [km, mag, stray] of [[167, 6.5, true], [167, 6.6, true], [60, 6.1, true], [30, 7.5, true], [30, 6.2, undefined]] as const) {
    feed.run([obs('ingv', 'i1', { ...m6, mag, lat: 38 + km / KM_PER_DEG })]);
    assert.equal(rowOf(feed.event, 'ingv').stray, stray, `${km} km, M${mag}`);
  }
});

test('of an event’s rows one always stands, and a marked one never represents it, whatever the sources revise or withdraw', () => {
  // A fixed sequence of numbers in 0..1 (a linear congruential generator).
  let state = 20261220;
  const next = (): number => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
  const sources = [['ingv', 'i1', {}], ['emsc', 'e1', { auth: 'INGV' }], ['ga', 'g1', {}], ['geofon', 'f1', {}]] as const;
  let marked = 0;
  for (let round = 0; round < 60; round++) {
    const feed = new Feed();
    feed.run(sources.slice(0, 2 + (round % 3)).map(([p, id, fields]) => obs(p, id, { fields })));
    for (let step = 0; step < 12; step++) {
      // Each run reads the events as the one before stored them.
      for (const [id, n] of feed.map) feed.map.set(id, JSON.parse(JSON.stringify(n)) as EventNode);
      const rows = live(feed.map).flatMap((n) => n.provenance);
      const row = rows[Math.floor(next() * rows.length)]!;
      const revised = obs(row.provider, row.nativeId, { lat: 38 + Math.round(next() * 4) * 1.5 * next(), eventTimeMs: AT + (next() < 0.2 ? 90_000 : 0), mag: 4 + next(), fields: row.fields });
      feed.run([revised]);
      if (step === 9) feed.last.tombstoneProvider(revised, iso(NOW));
      for (const n of live(feed.map)) {
        marked += n.provenance.filter((r) => r.stray).length;
        assert.ok(n.provenance.some((r) => !r.stray), `round ${round}, step ${step}: ${idsOf(n)}`);
        assert.ok(!n.provenance.find((r) => r.chosen)!.stray, `round ${round}, step ${step}: ${n.chosenProvider}`);
      }
    }
  }
  assert.ok(marked > 100, `${marked} marks seen`);
});

test('when the last row that stands beside two marked ones is withdrawn, one of the two stands again', () => {
  const feed = new Feed();
  feed.run([obs('ga', 'g1'), obs('geofon', 'f1'), obs('ingv', 'i1')]);
  feed.run([obs('ga', 'g1', { lat: 45 }), obs('geofon', 'f1', { lat: 30 })]);
  assert.deepEqual([straysOf(feed.event), feed.event.chosenProvider], ['ga geofon', 'ingv']);
  feed.last.tombstoneProvider(obs('ingv', 'i1'), iso(NOW + 600_000));
  assert.deepEqual([idsOf(feed.event), straysOf(feed.event), feed.event.chosenProvider, feed.event.lat], ['ga:g1 geofon:f1', 'geofon', 'ga', 45]);
});

test('a plain http row is no second agency beside an https one: it neither holds its revision back nor vouches for it, nor lifts a mark', () => {
  const at = { lat: 39.3, lon: 29 };
  const start = (rows: RawObs[], koeri: number): Feed => {
    const feed = new Feed();
    feed.run(rows);
    assert.ok(feed.last.joinHttpsEvent(obs('koeri', 'k1', { ...at, lat: koeri }), iso(NOW + 300_000))?.changed);
    return feed;
  };
  const alone = start([obs('afad', 'a1', at)], 39.3);
  alone.run([obs('afad', 'a1', { ...at, lat: 41 })]);
  assert.deepEqual([idsOf(alone.event), straysOf(alone.event), alone.event.lat], ['afad:a1 koeri:k1', '', 41]);

  // KOERI's row 33 km north of EMSC's; AFAD's revision another 33 km north of that.
  const feed = start([obs('emsc', 'e1', at), obs('afad', 'a1', at)], 39.35);
  feed.last.joinHttpsEvent(obs('koeri', 'k1', { ...at, lat: 39.6 }), iso(NOW + 300_000));
  feed.run([obs('afad', 'a1', { ...at, lat: 39.9 })]);
  assert.deepEqual([rowOf(feed.event, 'koeri').lat, straysOf(feed.event), feed.event.chosenProvider], [39.6, 'afad', 'emsc']);
  feed.last.joinHttpsEvent(obs('koeri', 'k1', { ...at, lat: 39.7 }), iso(NOW + 600_000));
  assert.deepEqual([rowOf(feed.event, 'koeri').lat, straysOf(feed.event), feed.event.chosenProvider], [39.7, 'afad', 'emsc']);
  // 78 km from EMSC's row, but still beside an https one.
  assert.equal(feed.last.joinHttpsEvent(obs('koeri', 'k1', { ...at, lat: 40 }), iso(NOW + 900_000))?.moveHeld, undefined);
  assert.deepEqual([rowOf(feed.event, 'koeri').lat, straysOf(feed.event), feed.event.chosenProvider], [40, 'afad', 'emsc']);
});

test('two agencies whose revisions agree with each other both count, whichever left the others first', () => {
  const feed = new Feed();
  feed.run([obs('geofon', 'f1'), obs('ga', 'g1'), obs('ingv', 'i1')]);
  feed.run([obs('ga', 'g1', { lat: 39 })]);
  assert.equal(straysOf(feed.event), 'ga');
  feed.run([obs('ingv', 'i1', { lat: 39.1 })]);
  assert.deepEqual([straysOf(feed.event), feed.last.strayed], ['', []]);
});

test('RESIF’s row is no second agency beside RéNaSS’s: one catalogue, which moves its event alone', () => {
  const at = { lat: 45, lon: 3 };
  const feed = new Feed();
  feed.run([obs('renass', 'fr2026x', at), obs('resif', 'fr2026x', at)]);
  feed.run([obs('renass', 'fr2026x', { ...at, lat: 46 })]);
  assert.deepEqual([feed.event.provenance.length, straysOf(feed.event)], [2, '']);
});

test('in a swarm cell a marked row joins no report or event by a copy of its solution or by an id it names', () => {
  const at = { lat: 38.05, lon: 15.05 };
  for (const [label, marked, far, copy] of [
    ['EMSC’s copy', obs('ingv', 'i1', at), { mag: 6 }, obs('emsc', 'e2', { ...at, mag: 6, fields: { auth: 'INGV' } })],
    ['ISC’s copy', obs('geofon', 'f1', at), { mag: 6 }, obs('isc', '7', { ...at, mag: 6, fields: { Author: 'GFZ' } })],
    // Too far for the ComCat id to hold (COMCAT_CLAIM_KM), so the two events are judged by their place.
    ['an id', obs('scedc', '123', at), { lat: 45 }, comcat('ci123', ['ci123'], at)],
  ] as const) {
    const feed = new Feed();
    feed.run([obs('ga', 'g1', at), marked]);
    feed.run(swarm(at.lat, at.lon));
    feed.run([{ ...marked, ...far }]);
    feed.run([copy], true);
    feed.run([copy], true);
    const own = `${copy.provider}:${copy.providerEventId}`;
    const ids = live(feed.map).filter((n) => !idsOf(n).startsWith('ncedc:')).map(idsOf).sort();
    assert.deepEqual(ids, [own, `ga:g1 ${marked.provider}:${marked.providerEventId}`].sort(), label);
    assert.equal(live(feed.map).filter((n) => straysOf(n)).length, 1, label);
  }
});

test('two events do not fold by the revised id of a marked row', () => {
  // PHIVOLCS's second bulletin stands in an event of its own before the first one's row moves beside it.
  const at = { lat: 12, lon: 124, status: 'reviewed' };
  const far = { ...at, lat: 12.6 };
  const feed = new Feed();
  feed.run([obs('usgs', 'us1', at), obs('phivolcs', '2026_1220_1100', at)]);
  feed.run([obs('phivolcs', '2026_1220_110005', { ...far, lat: 12.9 })]);
  feed.run([obs('phivolcs', '2026_1220_1100', far)], true);
  feed.run([obs('phivolcs', '2026_1220_110005', { ...far, lat: 12.8 })], true);
  assert.deepEqual(live(feed.map).map(idsOf).sort(), ['phivolcs:2026_1220_1100 usgs:us1', 'phivolcs:2026_1220_110005']);
});

test('EMSC’s copy of a marked row’s solution stays in the event it is in', () => {
  const north = { lat: 38 + 30 / KM_PER_DEG, mag: 5.5 };
  const emsc = obs('emsc', 'e1', { ...north, fields: { auth: 'INGV' } });
  const feed = new Feed();
  feed.run([obs('ga', 'g1'), obs('ingv', 'i1')]);
  feed.run([obs('geofon', 'f1', north), emsc]);
  const ids = ['emsc:e1 geofon:f1', 'ga:g1 ingv:i1'];
  assert.deepEqual(live(feed.map).map(idsOf).sort(), ids);
  feed.run([obs('ingv', 'i1', north)]);
  assert.equal(feed.last.strayed.length, 1);
  feed.run([emsc], true);
  assert.deepEqual([live(feed.map).map(idsOf).sort(), feed.last.rehomedCopies], [ids, []]);
});

test('a reviewed report does not join the event of its automatic twin once that row is marked', () => {
  // OVSICORI publishes the review of an automatic solution under a higher id.
  const at = { lat: 9.5, lon: -84 };
  const moved = { ...at, lat: 10.1, status: 'automatic' };
  const start = (revised: boolean): string[] => {
    const feed = new Feed();
    feed.run([obs('emsc', 'e1', at), obs('ovsicori', '1450001', { ...at, status: 'automatic' })]);
    if (revised) feed.run([obs('ovsicori', '1450001', moved)]);
    feed.run([obs('ovsicori', '1450009', { ...(revised ? moved : at), status: 'reviewed' })], true);
    return live(feed.map).map(idsOf).sort();
  };
  assert.deepEqual(start(false), ['emsc:e1 ovsicori:1450001 ovsicori:1450009']);
  assert.deepEqual(start(true), ['emsc:e1 ovsicori:1450001', 'ovsicori:1450009']);
});

test('a marked AEC row does not keep other agencies’ reports out of its event', () => {
  const feed = new Feed();
  feed.run([obs('emsc', 'e1', { lat: 61, lon: -150 }), obs('aec', 'aka2026x', { lat: 61, lon: -150, status: 'automatic' })]);
  feed.run([obs('aec', 'aka2026x', { lat: 61, lon: -150, status: 'automatic', eventTimeMs: AT + 70_000 })]);
  assert.equal(straysOf(feed.event), 'aec');
  feed.run([obs('geofon', 'f1', { lat: 61, lon: -150 })]);
  assert.equal(idsOf(feed.event), 'aec:aka2026x emsc:e1 geofon:f1');
});

test('a report where a marked row now lies starts its own event, or is held, when the usual rules keep the two apart', () => {
  // EMSC's row and the region's agency's, which moves 111 km north of it.
  const start = (marked: RawObs, more: RawObs[] = []): Feed => {
    const feed = new Feed();
    feed.run([obs('emsc', 'e1', { lat: marked.lat, lon: marked.lon }), marked]);
    if (more.length) feed.run(more);
    feed.run([{ ...marked, lat: marked.lat + 1 }]);
    assert.equal(feed.last.strayed.length, 1);
    return feed;
  };
  const joined = (feed: Feed, report: RawObs): boolean => {
    feed.run([report]);
    return live(feed.map).some((n) => n.provenance.length > 2 && idsOf(n).includes(`${report.provider}:${report.providerEventId}`));
  };
  const ingv = obs('ingv', 'i1', { lat: 38.05, lon: 15.05 });
  const there = { lat: 39.05, lon: 15.05 };
  assert.equal(joined(start(ingv), obs('geofon', 'f1', there)), true, 'nothing keeps them apart');
  assert.equal(joined(start(ingv), obs('geofon', 'f1', { ...there, lat: 39.35 })), false, '33 km from the row, beyond the window of an M4');
  assert.equal(joined(start(ingv, swarm(39.05, 15.05)), obs('geofon', 'f1', there)), false, 'the report in a swarm cell');
  assert.equal(joined(start(ingv, swarm(38.05, 15.05)), obs('geofon', 'f1', there)), false, 'the event in a swarm cell');
  assert.equal(joined(start(ingv), obs('emsc', 'e2', there)), false, 'another quake of EMSC’s, whose row the event holds');
  const aec = obs('aec', 'aka2026x', { lat: 62, lon: -150, status: 'automatic', eventTimeMs: AT + 20_000 });
  assert.equal(joined(start(obs('geofon', 'f1', { lat: 61, lon: -150 })), aec), false, 'AEC’s, 20 s from the event');

  const http = start(obs('afad', 'a1', { lat: 39.3, lon: 29 }));
  assert.equal(http.last.joinHttpsEvent(obs('koeri', 'k1', { lat: 40.3, lon: 29 }), iso(NOW + 900_000)), null, 'KOERI’s is held');
  assert.deepEqual([idsOf(http.event), straysOf(http.event)], ['afad:a1 emsc:e1', 'afad']);
});

test('the mark goes when its event folds with one that holds another agency’s row where it lies', () => {
  const feed = new Feed();
  const usgs = obs('usgs', 'us1', { lat: 38.6, status: 'reviewed' });
  feed.run([obs('geofon', 'f1'), obs('ga', 'g1')]);
  feed.run([usgs, obs('ingv', 'i1', { lat: 38.6 })]);
  feed.run([obs('ga', 'g1', { lat: 38.85 })]);
  assert.deepEqual(live(feed.map).map((n) => [idsOf(n), straysOf(n)]).sort(), [['ga:g1 geofon:f1', 'ga'], ['ingv:i1 usgs:us1', '']]);
  feed.run([{ ...usgs, lat: 38.05 }]);
  assert.deepEqual([idsOf(feed.event), straysOf(feed.event)], ['ga:g1 geofon:f1 ingv:i1 usgs:us1', '']);
});

/** GFZ's (or `left`'s) and INGV's rows of one quake; `beside`, another agency's event of it, 111 km north; then INGV's row moves to
 *  `moved`, by default 2 km from that event. No heal has run yet. */
const PAIR = { lat: 39, lon: 15 };
function splitPair(o: { left?: string; first?: Partial<RawObs>; beside?: RawObs[]; moved?: Partial<RawObs>; more?: RawObs[] } = {}): Feed {
  const feed = new Feed();
  const own = obs('ingv', 'i1', { mag: 3.9, ...o.first });
  feed.run([obs(o.left ?? 'geofon', 'f1', o.first), own]);
  for (const raw of o.beside ?? [obs('usgs', 'us1', PAIR)]) feed.run([raw]);
  if (o.more) feed.run(o.more);
  feed.run([{ ...own, lat: PAIR.lat + 2 / KM_PER_DEG, ...o.moved }]);
  assert.equal(feed.last.strayed.length, 1, 'setup: INGV’s row is marked');
  return feed;
}
/** What a heal folds, in a run of its own, as `loser > survivor` by the rows each held, and the events after it. */
function healed(feed: Feed, maxFolds?: number, options = LIVE_RESOLVER_OPTIONS) {
  const held = new Map([...feed.map.values()].map((n) => [n.feedId, idsOf(n)]));
  const { merges, capped } = new Resolver(feed.map, prio, cfg, NOW + 3600_000, options).heal(iso(NOW + 3600_000), maxFolds);
  return { folds: merges.map((m) => `${held.get(m.loser.feedId)} > ${held.get(m.survivor.feedId)}`), reasons: merges.map((m) => m.reason), capped, events: live(feed.map) };
}

test('the heal folds two events when a marked row of one lies beside the solution that represents the other', () => {
  const feed = splitPair();
  const before = live(feed.map).map((n) => [idsOf(n), straysOf(n)]).sort();
  assert.deepEqual(before, [['geofon:f1 ingv:i1', 'ingv'], ['usgs:us1', '']], 'the revision itself folds nothing');
  assert.deepEqual(feed.last.foldAround(feed.map.keys(), iso(NOW + 1800_000)).merges, [], 'nor does the pass behind a correction');
  const { lat, lon, mag } = live(feed.map).find((n) => idsOf(n) === 'usgs:us1')!;
  assert.deepEqual(healed(feed, undefined, { ...LIVE_RESOLVER_OPTIONS, rules: { ...LIVE_RESOLVER_OPTIONS.rules, sourceTrust: false } }).folds, [], 'aggregate’s rule alone');
  const { folds, reasons, events } = healed(feed);
  assert.equal(folds.length, 1);
  assert.match(reasons[0]!, /^marked row: ingv i1 of efd_\w+ d=2\.0 km dt=0\.0 s from usgs us1 \(events 111\.2 km and 0\.0 s apart\)$/);
  assert.equal(events.length, 1);
  const event = events[0]!;
  assert.deepEqual([idsOf(event), straysOf(event)], ['geofon:f1 ingv:i1 usgs:us1', ''], 'the row now lies beside another agency’s');
  assert.deepEqual([event.chosenProvider, event.lat, event.lon, event.mag], ['usgs', lat, lon, mag]);
  assert.deepEqual(healed(feed).folds, [], 'and nothing is left to fold');
});

test('a marked row folds no events the other limits keep apart', () => {
  const alaska = { lat: 62, lon: -150 };
  const turkey = { lat: 39.3, lon: 29 };
  const km = (n: number): number => 38 + n / KM_PER_DEG;
  for (const [label, near, far] of [
    ['300 km between the rows that stand',
      { beside: [obs('usgs', 'us1', { lat: km(298) })], moved: { lat: km(296) } },
      { beside: [obs('usgs', 'us1', { lat: km(302) })], moved: { lat: km(300) } }],
    ['60 s between the rows that stand',
      { beside: [obs('usgs', 'us1', { ...PAIR, eventTimeMs: AT + 59_000 })], moved: { eventTimeMs: AT + 9_000 } },
      { beside: [obs('usgs', 'us1', { ...PAIR, eventTimeMs: AT + 61_000 })], moved: { eventTimeMs: AT + 9_000 } }],
    ['10 s between the marked row and the row it left',
      { moved: { eventTimeMs: AT + 10_000 } },
      { moved: { eventTimeMs: AT + 10_001 } }],
    ['one unit between the magnitudes of the events',
      { beside: [obs('usgs', 'us1', { ...PAIR, mag: 3 })], moved: { mag: 3.5 } },
      { beside: [obs('usgs', 'us1', { ...PAIR, mag: 2.9 })], moved: { mag: 3.5 } }],
    ['one unit between the marked row and the other event',
      { beside: [obs('usgs', 'us1', { ...PAIR, mag: 4.2 })], moved: { mag: 3.2 } },
      { beside: [obs('usgs', 'us1', { ...PAIR, mag: 4.2 })], moved: { mag: 3.1 } }],
    ['0.8 between two reviewed solutions',
      { first: { status: 'reviewed' }, beside: [obs('usgs', 'us1', { ...PAIR, mag: 3.2, status: 'reviewed' })], moved: { mag: 3.5 } },
      { first: { status: 'reviewed' }, beside: [obs('usgs', 'us1', { ...PAIR, mag: 3.1, status: 'reviewed' })], moved: { mag: 3.5 } }],
    ['the distance at which a report joins an event',
      { moved: { lat: km(111.195 + 9) } },
      { moved: { lat: km(111.195 + 21) } }],
    ['another quake of a source of the event',
      { beside: [obs('usgs', 'us1', PAIR), obs('emsc', 'e1', PAIR)] },
      { beside: [obs('usgs', 'us1', PAIR), obs('geofon', 'f2', PAIR)] }],
    ['another quake of the marked row’s source',
      { beside: [obs('geonet', 'g1', PAIR)] },
      { beside: [obs('ingv', 'i2', PAIR)] }],
    ['a swarm cell where the other event lies', {}, { more: swarm(PAIR.lat, PAIR.lon) }],
    ['a swarm cell where the marked row’s event lies', {}, { more: swarm(38, 15) }],
    ['AEC’s location rule',
      { first: { ...alaska, lat: 61 }, beside: [obs('geonet', 'g1', { ...alaska, eventTimeMs: AT + 20_000 })], moved: { lat: 62 } },
      { first: { ...alaska, lat: 61 }, beside: [obs('aec', 'aka2026x', { ...alaska, eventTimeMs: AT + 20_000 })], moved: { lat: 62 } }],
    ['an OVSICORI solution outside its region',
      { beside: [obs('geonet', 'g1', PAIR)] },
      { beside: [obs('ovsicori', '1450001', PAIR)] }],
    ['a NOA solution outside its region',
      { beside: [obs('geonet', 'g1', PAIR)] },
      { beside: [obs('noa', 'a1', PAIR)] }],
    ['a NOA solution outside its region beside the place the marked row left', { left: 'geonet' }, { left: 'noa' }],
    ['a source read over plain http',
      { first: { ...turkey, lat: 38.3 }, beside: [obs('geonet', 'g1', turkey)], moved: { lat: 39.3 } },
      { first: { ...turkey, lat: 38.3 }, beside: [obs('koeri', 'k1', turkey)], moved: { lat: 39.3 } }],
  ] as [string, Parameters<typeof splitPair>[0], Parameters<typeof splitPair>[0]][]) {
    const marked = (folds: string[]): number => folds.filter((f) => f.includes('ingv:i1')).length;
    assert.equal(marked(healed(splitPair(near)).folds), 1, `${label}: within`);
    assert.equal(marked(healed(splitPair(far)).folds), 0, `${label}: beyond`);
  }
});

test('the rows that stand decide, not the representatives alone', () => {
  // EMSC's row of the other event lies 302 km from GFZ's, USGS's 296 km.
  const other = [obs('usgs', 'us1', { lat: 38 + 296 / KM_PER_DEG }), obs('emsc', 'e1', { lat: 38 + 302 / KM_PER_DEG })];
  const feed = splitPair({ beside: other, moved: { lat: 38 + 296 / KM_PER_DEG } });
  assert.deepEqual(live(feed.map).map(idsOf).sort(), ['emsc:e1 usgs:us1', 'geofon:f1 ingv:i1']);
  assert.deepEqual(healed(feed).folds, []);

  // The marked row's own event: USGS's event lies 290 km from GFZ's row, which represents it, and GA's row stands south of that.
  for (const [south, folds] of [[5, 1], [45, 0]] as const) {
    const own = new Feed();
    own.run([obs('geofon', 'f1', { status: 'reviewed' }), obs('ingv', 'i1', { mag: 3.9 }), obs('ga', 'g1')]);
    own.run([obs('usgs', 'us1', { lat: 38 + 290 / KM_PER_DEG })]);
    own.run([obs('ga', 'g1', { lat: 38 - south / KM_PER_DEG })]);
    own.run([obs('ingv', 'i1', { mag: 3.9, lat: 38 + 290 / KM_PER_DEG })]);
    assert.deepEqual(live(own.map).map((n) => [idsOf(n), straysOf(n), n.chosenProvider]).sort(), [['ga:g1 geofon:f1 ingv:i1', 'ingv', 'geofon'], ['usgs:us1', '', 'usgs']]);
    assert.equal(healed(own).folds.length, folds, `${south} km south`);
  }
});

test('only a marked row links the two events, not a row that stands in an event that holds one', () => {
  // GA's row stands 5 km from USGS's event and 40 km from GFZ's, which represents its own; INGV's moved to where nothing stands.
  const feed = new Feed();
  feed.run([obs('geofon', 'f1', { mag: 3, status: 'reviewed' }), obs('ingv', 'i1', { mag: 3 }), obs('ga', 'g1', { mag: 3 })]);
  feed.run([obs('usgs', 'us1', { mag: 3, lat: 38 + 45 / KM_PER_DEG })]);
  feed.run([obs('ga', 'g1', { mag: 3, lat: 38 + 40 / KM_PER_DEG })]);
  feed.run([obs('ingv', 'i1', { mag: 3, lon: 15 + 200 / (KM_PER_DEG * Math.cos((38 * Math.PI) / 180)) })]);
  assert.deepEqual(live(feed.map).map((n) => [idsOf(n), straysOf(n)]).sort(), [['ga:g1 geofon:f1 ingv:i1', 'ingv'], ['usgs:us1', '']]);
  assert.deepEqual(healed(feed).folds, []);
  // The mark is all that keeps GA's row from it.
  rowOf(live(feed.map).find((n) => idsOf(n) !== 'usgs:us1')!, 'ga').stray = true;
  assert.equal(healed(feed).folds.length, 1);
});

test('a second marked row does not hold the first one: a row that stands must be within 10 s of it', () => {
  for (const [seconds, folds] of [[9, 1], [15, 0]] as const) {
    const feed = new Feed();
    const eventTimeMs = AT + seconds * 1000;
    feed.run([obs('geofon', 'f1'), obs('ingv', 'i1'), obs('ga', 'g1')]);
    feed.run([obs('usgs', 'us1', { ...PAIR, eventTimeMs })]);
    feed.run([obs('ga', 'g1', { lat: 37, eventTimeMs })]);
    feed.run([obs('ingv', 'i1', { ...PAIR, eventTimeMs })]);
    assert.deepEqual(live(feed.map).map((n) => [idsOf(n), straysOf(n)]).sort(), [['ga:g1 geofon:f1 ingv:i1', 'ga ingv'], ['usgs:us1', '']]);
    assert.equal(healed(feed).folds.length, folds, `${seconds} s`);
  }
});

test('an event folds by a marked row with its best match only, once a run, and the limit of folds counts', () => {
  // Two quakes of one source beside the marked row: the nearer one's event takes it, the other stays.
  const two = splitPair({ beside: [obs('usgs', 'us1', PAIR), obs('usgs', 'us2', { ...PAIR, lat: 39.06 })] });
  assert.deepEqual(healed(two).events.map(idsOf).sort(), ['geofon:f1 ingv:i1 usgs:us1', 'usgs:us2']);

  // A row of each event lies beside the next one: GFZ's event to CENC's, CENC's to ComCat's.
  const chain = splitPair({ beside: [obs('cenc', 'c1', PAIR), obs('ga', 'g1', PAIR), obs('usgs', 'us1', { lat: 40, lon: 15 })] });
  chain.run([obs('ga', 'g1', { lat: 40 - 1 / KM_PER_DEG, lon: 15 })]);
  assert.equal(live(chain.map).length, 3);
  const first = healed(chain);
  assert.deepEqual(first.folds.length, 1, first.folds.join(', '));
  assert.ok(first.folds[0]!.includes('cenc:c1') && first.folds[0]!.includes('usgs:us1'), 'the nearer pair');

  // Two pairs, one fold allowed.
  const pairs = splitPair();
  const east = { lon: 30, lat: 38 };
  pairs.run([obs('geofon', 'f9', east), obs('ingv', 'i9', east), obs('usgs', 'us9', { ...east, lat: 39 })]);
  pairs.run([obs('ingv', 'i9', { ...east, lat: 39 })]);
  const limited = healed(pairs, 1);
  assert.deepEqual([limited.folds.length, limited.capped], [1, true]);
  const rest = healed(pairs, 1);
  assert.deepEqual([rest.folds.length, rest.capped, rest.events.length], [1, false, 2]);
});

test('a source alone in its event, or with EMSC’s copy of its solution only, moves it as before', () => {
  for (const beside of [[], [obs('emsc', 'e1', { fields: { auth: 'INGV' } })]]) {
    const feed = new Feed();
    feed.run([...beside, obs('ingv', 'i1', { status: 'reviewed' })]);
    feed.run([obs('ingv', 'i1', { status: 'reviewed', lat: 39.5 })]);
    assert.deepEqual([feed.event.chosenProvider, feed.event.lat, rowOf(feed.event, 'ingv').stray], ['ingv', 39.5, undefined]);
  }
});

test('a ComCat revision 150 km away keeps the event id and still moves the event', () => {
  const feed = new Feed();
  feed.run([obs('usgs', 'us1', { status: 'reviewed' }), obs('emsc', 'e1')]);
  const id = feed.event.feedId;
  const lat = 38 + 150 / KM_PER_DEG;
  feed.run([obs('usgs', 'us1', { status: 'reviewed', lat })]);
  assert.deepEqual([feed.event.feedId, feed.event.chosenProvider, feed.event.lat, rowOf(feed.event, 'usgs').stray], [id, 'usgs', lat, undefined]);
});

test('a row read over plain http only adds to its event until its source reports it over https', () => {
  // IGP stands for a source whose address has become https: its stored row still says how it was read.
  const feed = new Feed();
  const igp = obs('igp', '2026-1', { status: 'reviewed' });
  feed.run([obs('emsc', 'e1'), igp]);
  assert.equal(feed.event.chosenProvider, 'igp');
  rowOf(feed.event, 'igp').cleartext = true;
  feed.run([obs('emsc', 'e1', { depth: 11 })]);
  assert.equal(feed.event.chosenProvider, 'emsc');
  const only = structuredClone(feed.event);
  only.provenance = only.provenance.filter((r) => r.provider === 'igp');
  const alone = new Resolver(new Map([[only.feedId, only]]), prio, cfg, NOW, LIVE_RESOLVER_OPTIONS);
  assert.equal(alone.joinHttpsEvent(obs('koeri', 'k0'), iso(NOW)), null, 'nor is an event of it alone one an https source reports');
  const lines = feed.run([igp]);
  assert.deepEqual([lines.length, rowOf(feed.event, 'igp').cleartext, feed.event.chosenProvider], [1, undefined, 'igp']);
  assert.equal(feed.run([igp]).length, 0);
  feed.run([obs('emsc', 'e2', { lat: 20 })]);
  const resolver = new Resolver(feed.map, prio, cfg, NOW, LIVE_RESOLVER_OPTIONS);
  const joined = resolver.joinHttpsEvent(obs('koeri', 'k1', { lat: 20 }), iso(NOW))!;
  assert.equal(rowOf(joined.node, 'koeri').cleartext, true, 'a row stored now says so');
});

test('a one-time correction that fills a stored row keeps its marks, and lifts the first once the rows match', () => {
  const ga = { status: 'reviewed', lat: 45 };
  const start = (over: Partial<RawObs>): Feed => {
    const feed = new Feed();
    feed.run([obs('usgs', 'us1', { status: 'automatic' }), obs('ga', 'g1', { status: 'reviewed' })]);
    feed.run([obs('ga', 'g1', { status: 'reviewed', ...over })]);
    assert.deepEqual([straysOf(feed.event), feed.event.chosenProvider], ['ga', 'usgs']);
    return feed;
  };
  const feed = start(ga);
  assert.equal(feed.last.fillReport(obs('ga', 'g1', { ...ga, place: 'filled' }), iso(NOW + 900_000))?.changed, true);
  assert.deepEqual([rowOf(feed.event, 'ga').place, straysOf(feed.event), feed.event.chosenProvider, feed.event.lat], ['filled', 'ga', 'usgs', 38]);
  const magnitude = start({ mag: 2 });
  magnitude.last.fillReport(obs('ga', 'g1', { status: 'reviewed', mag: 4.1 }), iso(NOW + 900_000));
  assert.deepEqual([straysOf(magnitude.event), magnitude.event.chosenProvider, magnitude.event.mag], ['', 'ga', 4.1]);

  // IGP stands for a source whose address has become https since the row was stored.
  const http = new Feed();
  http.run([obs('emsc', 'e1'), obs('igp', '2026-1', { status: 'reviewed' })]);
  rowOf(http.event, 'igp').cleartext = true;
  http.last.fillReport(obs('igp', '2026-1', { status: 'reviewed', place: 'filled' }), iso(NOW + 900_000));
  assert.deepEqual([rowOf(http.event, 'igp').place, rowOf(http.event, 'igp').cleartext, http.event.chosenProvider], ['filled', true, 'emsc']);
});

// --- ids ---

const alaska = (id: string, over: Partial<RawObs> = {}): RawObs => obs('aec', id, { status: 'automatic', lat: 51.5, lon: -179.98, ...over });
const comcat = (id: string, ids: string[], over: Partial<RawObs> = {}): RawObs =>
  obs('usgs', id, { status: 'reviewed', lat: 51.5, lon: -179.98, knownAliasIds: ids.map((x) => `usgs:${x}`), fields: { ids: `,${ids.join(',')},`, net: id.slice(0, 2), code: id.slice(2) }, ...over });

test('a ComCat id joins an AEC report to ComCat’s event within the bound only, whichever comes first, in later runs and after a heal', () => {
  const north = (km: number): number => 51.5 - km / KM_PER_DEG;
  for (const [label, over, events] of [
    ['inside both bounds', { lat: north(COMCAT_CLAIM_KM - 20), eventTimeMs: AT + COMCAT_CLAIM_DT_MS }, 1],
    ['farther', { lat: north(COMCAT_CLAIM_KM + 20) }, 2],
    ['later', { eventTimeMs: AT + COMCAT_CLAIM_DT_MS + 1000 }, 2],
    ['2,000 km', { lat: north(2000) }, 2],
  ] as const) {
    // ComCat's own id of the event, and one it lists under another preferred id.
    for (const report of [comcat('aka2026x', ['aka2026x'], over), comcat('us7000x', ['us7000x', 'aka2026x'], over)]) {
      for (const order of [[report, alaska('aka2026x')], [alaska('aka2026x'), report]]) {
        const name = `${label}, ${order.map((r) => r.providerEventId).join(' then ')}`;
        const feed = new Feed();
        for (const raw of order) feed.run([raw]);
        const ids = live(feed.map).map((n) => [n.feedId, idsOf(n)]).sort();
        assert.equal(ids.length, events, name);
        assert.equal(feed.last.claimsRefused.size > 0, events === 2, name);
        for (let run = 0; run < 2; run++) assert.equal(feed.run(order, true).length, 0, `${name}: the next runs change nothing`);
        assert.deepEqual(live(feed.map).map((n) => [n.feedId, idsOf(n)]).sort(), ids, name);
      }
    }
  }
});

test('an AEC report ComCat’s event of the id does not take leaves the id to that event', () => {
  const feed = new Feed();
  feed.run([comcat('aka2026x', ['aka2026x'], { lat: 33 }), alaska('aka2026x')]);
  assert.deepEqual(live(feed.map).map((n) => n.aliases.join(' ')).sort(), ['aec:aka2026x', 'usgs:aka2026x']);
});

test('a row an id joined from farther off moves freely within 300 km of the other agencies’ rows, and is marked beyond', () => {
  const report = comcat('aka2026x', ['aka2026x'], { lat: 49.5 });
  for (const [lat, stray] of [[51.6, undefined], [53, true]] as const) {
    const feed = new Feed();
    feed.run([report, alaska('aka2026x')]);
    feed.run([alaska('aka2026x', { lat })]);
    assert.deepEqual([idsOf(feed.event), rowOf(feed.event, 'aec').stray], ['aec:aka2026x usgs:aka2026x', stray], `${lat} N`);
  }
});

test('the fold by an id ComCat lists later keeps the bound too', () => {
  for (const [km, events] of [[300, 1], [2000, 2]] as const) {
    const feed = new Feed();
    const at = { lat: 51.5 - km / KM_PER_DEG };
    feed.run([alaska('aka2026x'), comcat('us7000x', ['us7000x'], at)]);
    assert.equal(live(feed.map).length, 2);
    const listed = comcat('us7000x', ['us7000x', 'aka2026x'], at);
    feed.run([listed], true);
    assert.equal(live(feed.map).length, events, `${km} km`);
    const before = live(feed.map).map(solution);
    feed.run([listed, alaska('aka2026x')], true);
    assert.deepEqual(live(feed.map).map(solution), before, 'the next run changes nothing');
  }
});

test('while an AEC event names an id ComCat holds elsewhere, a ComCat report of the id finds ComCat’s event', () => {
  const feed = new Feed();
  feed.run([alaska('aka2026x')]);
  feed.run([comcat('aka2026x', ['aka2026x'], { lat: 33 })]);
  const own = live(feed.map).find((n) => idsOf(n) === 'usgs:aka2026x')!;
  // Whatever order the events are loaded in.
  for (const nodes of [[...feed.map], [...feed.map].reverse()]) {
    const map = new Map(structuredClone(nodes));
    const r = new Resolver(map, prio, cfg, NOW, LIVE_RESOLVER_OPTIONS).ingest(comcat('aka2026x', ['aka2026x'], { lat: 33.1 }), iso(NOW));
    assert.equal(r.node.feedId, own.feedId);
    assert.equal(live(map).length, 2);
  }
});

test('an AEC id is a ComCat id only with the Alaska network’s prefix', () => {
  assert.equal(comcatIdOf('aec', 'aka2026x'), 'aka2026x');
  assert.equal(nativeIdOfComcat('aec', 'ak2025x'), 'ak2025x');
  assert.equal(comcatIdOf('aec', 'us7000x'), null);
  assert.equal(nativeIdOfComcat('aec', 'us7000x'), null);
  assert.equal(comcatIdOf('ncedc', '75466187'), 'nc75466187');
  const feed = new Feed();
  feed.run([comcat('us7000x', ['us7000x'], { lat: 51 })]);
  feed.run([alaska('us7000x', { lat: 53.5 })]);
  assert.deepEqual(live(feed.map).map(idsOf).sort(), ['aec:us7000x', 'usgs:us7000x']);
  assert.ok(live(feed.map).every((n) => !n.aliases.includes('usgs:null')));
});
