import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { COMCAT_CLAIM_DT_MS, COMCAT_CLAIM_KM, LIVE_RESOLVER_OPTIONS, LIVE_IDENTITY_RULES } from '../src/config.js';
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

test('the same row still represents the event inside its agency’s own region', () => {
  const at = { lat: -25, lon: 135 };
  const feed = new Feed();
  feed.run([obs('usgs', 'us1', { status: 'automatic', ...at }), obs('ga', 'g1', { status: 'reviewed', ...at })]);
  feed.run([obs('usgs', 'us1', { status: 'automatic', mag: 5.2, ...at })]);
  assert.deepEqual([idsOf(feed.event), feed.event.chosenProvider, feed.event.mag], ['ga:g1 usgs:us1', 'ga', 4]);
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
  const lines = feed.run([igp]);
  assert.deepEqual([lines.length, rowOf(feed.event, 'igp').cleartext, feed.event.chosenProvider], [1, undefined, 'igp']);
  assert.equal(feed.run([igp]).length, 0);
  feed.run([obs('emsc', 'e2', { lat: 20 })]);
  const resolver = new Resolver(feed.map, prio, cfg, NOW, LIVE_RESOLVER_OPTIONS);
  const joined = resolver.joinHttpsEvent(obs('koeri', 'k1', { lat: 20 }), iso(NOW))!;
  assert.equal(rowOf(joined.node, 'koeri').cleartext, true, 'a row stored now says so');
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
