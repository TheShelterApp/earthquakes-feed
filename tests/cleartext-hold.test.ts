import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { backfillCfg } from '../src/backfill-cfg.js';
import { loadEventMap } from '../src/bitemporal.js';
import { DayBudget } from '../src/budget.js';
import { joinCleartextRows, splitCleartext } from '../src/cleartext.js';
import { CLEARTEXT_PROVIDERS, LIVE_RESOLVER_OPTIONS, SWARM_CELL_ABSOLUTE, dataPaths } from '../src/config.js';
import { CLEARTEXT_ONLY_REASON, HELD_REASON, Resolver } from '../src/dedup.js';
import { emptyGeneration, writeGeneration } from '../src/event-map-store.js';
import { type FeedSideResult, runFeedSideSteps } from '../src/heal.js';
import { LogBuffer } from '../src/oplog.js';
import { PRELIMINARY_SUPERSEDED_REASON, finalsIndex, isPreliminary, supersedingFinal } from '../src/preliminary.js';
import { configMap, loadRegistry, priorityMap } from '../src/providers.js';
import { byIngestOrder } from '../src/quality.js';
import { capRows, maxRowsOf } from '../src/row-cap.js';
import { revisionSweep } from '../src/sweep.js';
import type { EventNode, Observation, ProviderConfig, RawObs } from '../src/types.js';

// The sources asked over plain http (SSN, KOERI) only add rows to events an https source reports: they mint no event,
// represent none that holds another source's row, and keep none alive (src/cleartext.ts).

const here = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));
const registry = loadRegistry(here('../providers/registry.json'));
const prio = priorityMap(registry);
const cfg = configMap(registry);
const NOW = Date.parse('2026-12-20T12:00:00Z');
const MIN = 60_000;
const DAY = 86_400_000;
const AT = NOW - 60 * MIN;
const iso = (ms: number): string => new Date(ms).toISOString();
const obs = (provider: string, id: string, over: Partial<RawObs> = {}): RawObs => ({
  provider, providerEventId: id, eventTimeMs: AT, providerUpdatedMs: null, status: null, lat: 39.3, lon: 29, depth: 10, mag: 3.1, magType: 'ML',
  place: provider, knownAliasIds: [], fields: {}, ...over,
});
const koeri = (id: string, over: Partial<RawObs> = {}): RawObs => obs('koeri', id, { status: 'reviewed', ...over });
const live = (map: ReadonlyMap<string, EventNode>): EventNode[] => [...map.values()].filter((n) => n.state === 'live');
const idsOf = (n: EventNode): string => n.provenance.map((r) => `${r.provider}:${r.nativeId}`).sort().join(' ');

interface Run {
  lines: Observation[];
  held: number;
  side: FeedSideResult;
  minted: number;
}

/** Live runs over one event map, five minutes apart, in aggregate's order: the https sources' reports, the revision sweep,
 *  the deletes, the superseded preliminary rows, the plain http sources' reports, the feed-side steps. */
class Feed {
  readonly map = new Map<string, EventNode>();
  private seq = 0;
  private at = NOW;

  run(rows: RawObs[], more: { sweep?: RawObs[]; deletes?: RawObs[] } = {}): Run {
    this.at += 5 * MIN;
    const ingestTime = iso(this.at);
    const r = new Resolver(this.map, prio, cfg, this.at, LIVE_RESOLVER_OPTIONS);
    const log = new LogBuffer(this.seq, ingestTime);
    const answered = capRows(rows, cfg).rows;
    const finals = finalsIndex([...answered, ...live(this.map).flatMap((n) => n.provenance)]);
    const { https, cleartext } = splitCleartext(answered.filter((x) => !(isPreliminary(x) && supersedingFinal(x, finals))));
    for (const raw of https.sort(byIngestOrder)) log.recordIngest(raw, r.ingest(raw, ingestTime));
    const sweep = revisionSweep(r, log, more.sweep ?? [], {}, ingestTime, undefined, this.at);
    for (const raw of more.deletes ?? []) {
      const t = r.tombstoneProvider(raw, ingestTime);
      if (t?.changed) log.record(raw, t, 'tombstone');
    }
    for (const w of r.withdrawSupersededPreliminaries(0, ingestTime, cleartext)) log.record(w.raw, w.result, 'tombstone', PRELIMINARY_SUPERSEDED_REASON);
    const joins = joinCleartextRows(r, log, cleartext.sort(byIngestOrder), ingestTime);
    const dir = mkdtempSync(join(tmpdir(), 'efd-cleartext-'));
    try {
      const side = runFeedSideSteps(dir, r, log, { healDue: false, loadDays: 10, ingestTime });
      return { lines: log.lines, held: joins.heldTotal, side, minted: sweep.lateMinted.length };
    } finally {
      this.seq = log.seq;
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

/** An event map as the feed stored it while every source minted events and any row could represent one. */
function storedBefore(rows: RawObs[]): Feed {
  const feed = new Feed();
  const r = new Resolver(feed.map, prio, cfg, NOW);
  for (const raw of rows) r.ingest(raw, iso(NOW));
  return feed;
}

test('a report only a plain http source has is held: the event map stays as it was and no line is written', () => {
  const feed = new Feed();
  feed.run([obs('usgs', 'us1', { lat: -20, lon: -70 })]);
  const before = JSON.stringify([...feed.map]);
  const lone = [koeri('koeri-1', { mag: 7.8, lat: 41, lon: 29 }), obs('mexico', 'ssn-1', { mag: 7.8, lat: 19.4, lon: -99.1 })];
  for (let run = 0; run < 3; run++) {
    const { lines, held } = feed.run(lone);
    assert.deepEqual([lines.length, held], [0, 2]);
  }
  assert.equal(JSON.stringify([...feed.map]), before);
});

test('the two plain http sources together still make no event', () => {
  const feed = new Feed();
  assert.equal(feed.run([koeri('koeri-1'), obs('mexico', 'ssn-1')]).held, 2);
  assert.equal(feed.map.size, 0);
});

test('a held report joins once an https source reports the quake, in the same run or a later one, and does not represent it', () => {
  const feed = new Feed();
  feed.run([koeri('koeri-1', { mag: 3.4 })]);
  const { lines, held } = feed.run([koeri('koeri-1', { mag: 3.4 }), obs('afad', 'a1')]);
  assert.equal(held, 0);
  assert.deepEqual(lines.map((l) => [l.op, l.provider]), [['observe', 'afad'], ['observe', 'koeri']]);
  const [event] = live(feed.map);
  assert.equal(feed.map.size, 1);
  assert.equal(idsOf(event!), 'afad:a1 koeri:koeri-1');
  // KOERI calls its solution reviewed and AFAD says nothing of its own: the https row represents the event all the same.
  assert.deepEqual([event!.chosenProvider, event!.mag, event!.status], ['afad', 3.1, null]);
  assert.equal(feed.run([koeri('koeri-1', { mag: 3.4 }), obs('afad', 'a1')]).lines.length, 0, 'the same answers again change nothing');
});

test('EMSC’s copy of the source’s own solution counts as an https report and represents the event', () => {
  for (const [provider, auth] of [['koeri', 'KOERI'], ['mexico', 'UNM']] as const) {
    const feed = new Feed();
    feed.run([obs('emsc', 'e1', { fields: { auth } }), obs(provider, 'n1', { status: 'reviewed', mag: 9 })]);
    const [event] = live(feed.map);
    assert.equal(live(feed.map).length, 1, provider);
    assert.deepEqual([idsOf(event!), event!.chosenProvider, event!.mag], [`emsc:e1 ${provider}:n1`, 'emsc', 3.1]);
  }
});

test('a joined row that changes its magnitude and place changes its own row and nothing of the event', () => {
  const feed = new Feed();
  feed.run([obs('emsc', 'e1'), koeri('koeri-1')]);
  const [event] = live(feed.map);
  const of = (n: EventNode): unknown[] => [n.feedId, n.eventTimeMs, n.lat, n.lon, n.depth, n.mag, n.magType, n.status, n.place, n.chosenProvider, n.revision, n.geohash];
  const before = of(event!);
  const { lines } = feed.run([obs('emsc', 'e1'), koeri('koeri-1', { mag: 4, lat: 39.6, lon: 29, place: 'ISTANBUL' })]);
  assert.deepEqual(of(live(feed.map)[0]!), before);
  assert.deepEqual(lines.map((l) => [l.op, l.provider, l.revision]), [['observe', 'koeri', event!.revision]], 'the row’s own line');
  assert.equal(feed.map.size, 1);
});

test('a revision that leaves every https row of its event behind is held: the stored row stays, run after run', () => {
  for (const auth of ['KOERI', 'AFAD']) {
    const feed = new Feed();
    const emsc = obs('emsc', 'e1', { fields: { auth } });
    feed.run([emsc, koeri('koeri-1')]);
    const before = JSON.stringify([...feed.map]);
    for (const over of [{ lat: 41 }, { mag: 9 }, { eventTimeMs: AT + 90_000 }]) {
      const { lines, held } = feed.run([emsc, koeri('koeri-1', over)]);
      assert.deepEqual([lines.length, held], [0, 1], JSON.stringify(over));
      assert.equal(JSON.stringify([...feed.map]), before);
    }
    assert.equal(feed.run([emsc, koeri('koeri-1', { lat: 39.4 })]).lines.length, 1, 'a revision that stays with them is stored');
  }
});

test('a plain http report beside a late ComCat event or an AEC report does not withhold it', () => {
  for (const provider of CLEARTEXT_PROVIDERS) {
    const beside = obs(provider, 'n1', { eventTimeMs: AT - 30_000, lat: 61.25, lon: -150, mag: null, magType: null });
    const late = obs('usgs', 'us1', { status: 'reviewed', lat: 61, lon: -150, mag: 4.4, providerUpdatedMs: NOW - MIN });
    const automatic = obs('aec', 'ak1', { status: 'automatic', lat: 61, lon: -150, mag: 2.4 });

    const comcat = new Feed();
    comcat.run([beside]);
    assert.equal(comcat.run([beside], { sweep: [late] }).minted, 1, provider);
    assert.deepEqual(live(comcat.map).map(idsOf), ['usgs:us1']);

    const aec = new Feed();
    aec.run([beside]);
    aec.run([beside, automatic]);
    assert.deepEqual(live(aec.map).map(idsOf), ['aec:ak1']);
  }
});

test('plain http reports fill no grid cell: two agencies’ reports of one quake there still join', () => {
  const feed = new Feed();
  const many = Array.from({ length: SWARM_CELL_ABSOLUTE + 10 }, (_, i) => koeri(`koeri-${i}`, { eventTimeMs: AT - DAY + i * 10 * MIN, lat: 39.3 + (i % 5) * 0.01, mag: 1.5 }));
  feed.run(many);
  feed.run([...many, obs('afad', 'a1'), obs('emsc', 'e1', { lat: 39.33, eventTimeMs: AT + 2_000, mag: 3.2 })]);
  assert.deepEqual(live(feed.map).map(idsOf), ['afad:a1 emsc:e1']);
});

test('300 runs of new ids: no event, no log line, nothing stored', () => {
  const feed = new Feed();
  const max = maxRowsOf(cfg.get('mexico'));
  assert.ok(max >= 15 && max <= 50, `maxRows ${max}: SSN lists its last 15 items`);
  for (let run = 0; run < 300; run++) {
    // More rows than the source's cap, each under an id of its own, all in one cell and one minute.
    const rows = Array.from({ length: max + 5 }, (_, i) => obs('mexico', `ssn-${run}-${i}`, { lat: 16 + (i % 10) * 0.01, lon: -95, mag: 4 }));
    const { lines, held } = feed.run(rows);
    assert.deepEqual([lines.length, held], [0, max]);
  }
  assert.equal(feed.map.size, 0);
});

test('two ids of one plain http source near one event: one joins, the other is held', () => {
  const feed = new Feed();
  const pair = [koeri('koeri-1', { mag: 3.1 }), koeri('koeri-2', { eventTimeMs: AT + 15_000, mag: 2.5, lat: 39.35 })];
  const { held } = feed.run([obs('afad', 'a1'), ...pair]);
  assert.equal(held, 1);
  assert.deepEqual(live(feed.map).map(idsOf), ['afad:a1 koeri:koeri-1']);
});

test('an event whose last https row is withdrawn leaves the live set, and its plain http row brings nothing back', () => {
  const feed = new Feed();
  const row = koeri('koeri-1');
  feed.run([obs('usgs', 'us1'), row]);
  // The same run's answer revises the row: with no https row left in the event the revision is held, not stored.
  const { lines, side, held } = feed.run([koeri('koeri-1', { mag: 3.6 })], { deletes: [obs('usgs', 'us1')] });
  assert.deepEqual([side.cleartextRetracted, held], [1, 1]);
  assert.deepEqual(lines.map((l) => [l.op, l.provider, l.reason]), [['tombstone', 'usgs', undefined], ['tombstone', 'koeri', CLEARTEXT_ONLY_REASON]]);
  assert.equal(live(feed.map).length, 0);
  const again = feed.run([row]);
  assert.deepEqual([again.lines.length, again.held, live(feed.map).length], [0, 1, 0]);

  // Another https source reports it: the row joins that event.
  feed.run([row, obs('afad', 'a1')]);
  assert.deepEqual(live(feed.map).map(idsOf), ['afad:a1 koeri:koeri-1']);
});

test('a plain http row does not lift the hold of a regional agency’s solution outside its region; it joins once that solution is reviewed', () => {
  // OVSICORI's automatic solution off Oaxaca and NOA's without a magnitude in Türkiye, each with a row of the local source.
  const ovsicori = obs('ovsicori', 'o1', { status: 'automatic', mag: 5.2, lat: 17, lon: -95 });
  const noa = obs('noa', 'n1', { mag: null, magType: null, lon: 33 });
  const pairs: [RawObs, RawObs, RawObs][] = [
    [ovsicori, obs('mexico', 'ssn-1', { mag: 5.2, lat: 17, lon: -95 }), { ...ovsicori, status: 'reviewed' }],
    [noa, koeri('koeri-1', { lon: 33 }), { ...noa, mag: 3.1, magType: 'ML' }],
  ];
  for (const [solution, row, final] of pairs) {
    const feed = new Feed();
    const ids = [solution, row].map((r) => `${r.provider}:${r.providerEventId}`).sort();
    const first = feed.run([solution, row]);
    assert.deepEqual([live(feed.map).length, first.side.held, first.side.cleartextRetracted], [0, 2, 0], solution.provider);
    const withdrawn = first.lines.filter((l) => l.op === 'tombstone');
    assert.deepEqual(withdrawn.map((l) => [`${l.provider}:${l.provider_event_id}`, l.reason]), ids.map((id) => [id, HELD_REASON]));
    const again = feed.run([solution, row]);
    assert.deepEqual([live(feed.map).length, again.lines.length, again.held], [0, 0, 1], solution.provider);

    feed.run([final, row]);
    assert.deepEqual(live(feed.map).map((n) => [idsOf(n), n.chosenProvider]), [[ids.join(' '), solution.provider]]);
  }
});

/** SSN's preliminary solution of a quake EMSC reports too, and the reviewed one that replaces it under another id. */
const emscChiapas = obs('emsc', 'e1', { lat: 15.02, lon: -93.01, mag: 4.5 });
const preliminary = obs('mexico', 'ssn-p', { status: 'automatic', lat: 15.05, lon: -93.05, mag: 4.4, fields: { title: 'Preliminar: M 4.4, 85 km al SUROESTE de MAPASTEPEC, CHIS' } });
const reviewed = obs('mexico', 'ssn-f', { eventTimeMs: AT - 4_000, lat: 15, lon: -93, mag: 4.4, fields: { title: '4.4, 88 km al SUROESTE de MAPASTEPEC, CHIS' } });
const opsOf = (run: Run): unknown[] => run.lines.map((l) => [l.op, `${l.provider}:${l.provider_event_id}`, l.reason]);
const superseded = ['tombstone', 'mexico:ssn-p', PRELIMINARY_SUPERSEDED_REASON];

test('SSN’s reviewed solution takes the place of its preliminary one in an https source’s event', () => {
  const feed = new Feed();
  feed.run([emscChiapas, preliminary]);
  assert.deepEqual(live(feed.map).map(idsOf), ['emsc:e1 mexico:ssn-p'], 'setup');
  const second = feed.run([emscChiapas, reviewed]);
  assert.deepEqual([opsOf(second), second.held], [[superseded, ['observe', 'mexico:ssn-f', undefined]], 0]);
  assert.deepEqual(live(feed.map).map((n) => [idsOf(n), n.chosenProvider, n.mag]), [['emsc:e1 mexico:ssn-f', 'emsc', 4.5]]);
  // The same answer again, and one that still lists the preliminary item.
  for (const rows of [[emscChiapas, reviewed], [emscChiapas, preliminary, reviewed]]) {
    const again = feed.run(rows);
    assert.deepEqual([again.lines.length, again.held, live(feed.map).map(idsOf)], [0, 0, ['emsc:e1 mexico:ssn-f']]);
  }
});

test('SSN’s preliminary row leaves its event when the event does not take the reviewed solution, which is held', () => {
  const feed = new Feed();
  // 111 km from the preliminary position, and farther from EMSC's than one quake of this size may be.
  const far = { ...reviewed, lat: 14.05 };
  feed.run([emscChiapas, preliminary]);
  const second = feed.run([emscChiapas, far]);
  assert.deepEqual([opsOf(second), second.held], [[superseded], 1]);
  assert.deepEqual(live(feed.map).map(idsOf), ['emsc:e1']);
  const third = feed.run([emscChiapas, far]);
  assert.deepEqual([third.lines.length, third.held, live(feed.map).map(idsOf)], [0, 1, ['emsc:e1']]);
});

test('a reviewed solution under the preliminary row’s own id revises the row', () => {
  const feed = new Feed();
  feed.run([emscChiapas, preliminary]);
  const second = feed.run([emscChiapas, { ...reviewed, providerEventId: 'ssn-p' }]);
  assert.deepEqual(second.lines.map((l) => [l.op, `${l.provider}:${l.provider_event_id}`]), [['observe', 'mexico:ssn-p']]);
  assert.deepEqual(live(feed.map).map(idsOf), ['emsc:e1 mexico:ssn-p']);
});

test('events stored before with plain http rows alone leave the live set, beside another event too; other stored ones get an https row', () => {
  // Magnitudes too far apart to be one quake at this distance, so the two stand side by side.
  const feed = storedBefore([
    koeri('lone'), obs('mexico', 'ssn-1', { lat: 16, lon: -95 }),
    obs('afad', 'beside', { lat: 39.5, mag: 1.2 }),
    obs('afad', 'a2', { lat: 37, lon: 36 }), koeri('joined', { lat: 37.01, lon: 36, mag: 3.3 }),
  ]);
  const stored = (id: string): EventNode => [...feed.map.values()].find((n) => n.aliases.includes(id))!;
  assert.deepEqual([live(feed.map).length, stored('koeri:joined').chosenProvider], [4, 'koeri'], 'setup');
  const { side, lines } = feed.run([]);
  assert.deepEqual([side.cleartextRetracted, side.rederived], [2, 1]);
  assert.deepEqual(live(feed.map).map(idsOf).sort(), ['afad:a2 koeri:joined', 'afad:beside']);
  assert.deepEqual([stored('koeri:joined').chosenProvider, stored('koeri:joined').mag], ['afad', 3.1]);
  assert.equal(lines.filter((l) => l.op === 'tombstone').length, 2);
  assert.equal(feed.run([]).lines.length, 0, 'once');
});

test('an event past the hot window stays as stored unless this run withdrew its https row', () => {
  const old = { eventTimeMs: NOW - 9 * DAY };
  const feed = storedBefore([]);
  const r = new Resolver(feed.map, prio, cfg, NOW, { hotFloorMs: 0 });
  for (const raw of [koeri('old', old), obs('usgs', 'us1', { ...old, lat: 37, lon: 36 }), koeri('joined', { ...old, lat: 37, lon: 36 })]) r.ingest(raw, iso(NOW));
  assert.equal(live(feed.map).length, 2, 'setup');
  assert.equal(feed.run([]).lines.length, 0);
  feed.run([], { deletes: [obs('usgs', 'us1', { ...old, lat: 37, lon: 36 })] });
  assert.deepEqual(live(feed.map).map(idsOf), ['koeri:old']);
});

test('a held report takes no share of its source’s day budget', () => {
  const map = new Map<string, EventNode>();
  const budget = new DayBudget([]);
  const r = new Resolver(map, prio, cfg, NOW, { ...LIVE_RESOLVER_OPTIONS, budget });
  const log = new LogBuffer(0, iso(NOW));
  r.ingest(obs('afad', 'a1', { lat: 37, lon: 36, mag: 1 }), iso(NOW));
  // Far more than the 1 MiB of a plain http source's day, all larger than the one that has an event.
  const rows = [...Array.from({ length: 2_000 }, (_, i) => koeri(`koeri-${i}`, { lat: 41, mag: 6, eventTimeMs: AT + i * 1_000 })), koeri('real', { lat: 37, lon: 36, mag: 1 })];
  let dropped = -1;
  const joins = joinCleartextRows(r, log, rows, iso(NOW), { admit: (x) => {
    const a = budget.admit(x);
    dropped = a.dropped;
    return a.rows;
  } });
  assert.deepEqual([joins.held, dropped], [{ koeri: 2_000 }, 0]);
  assert.deepEqual(live(map).map(idsOf), ['afad:a1 koeri:real']);
});

test('the offline builders’ Resolver keeps the order it had', () => {
  const map = new Map<string, EventNode>();
  const r = new Resolver(map, prio, cfg, NOW, { hotFloorMs: 0, merge: false });
  r.ingest(obs('afad', 'a1'), iso(NOW));
  r.ingest(koeri('koeri-1'), iso(NOW));
  assert.deepEqual(live(map).map((n) => n.chosenProvider), ['koeri']);
  assert.deepEqual(r.retractCleartextOnly(iso(NOW)), []);
});

test('loadRegistry takes an http base or fallback for the listed sources only, and no other scheme or unreadable address', () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-registry-'));
  try {
    const load = (p: Partial<ProviderConfig>): ProviderConfig[] => {
      const f = join(root, 'registry.json');
      writeFileSync(f, JSON.stringify({ providers: [{ ...cfg.get('usgs'), ...p }] }));
      return loadRegistry(f);
    };
    for (const id of CLEARTEXT_PROVIDERS) assert.equal(load({ id, base: 'http://a.example/x' }).length, 1);
    assert.equal(load({ id: 'usgs', base: 'https://a.example/x', fallbackBase: 'https://b.example/x' }).length, 1);
    const bad: Partial<ProviderConfig>[] = [
      { base: 'http://a.example/x' }, { base: 'HTTP://a.example/x' }, { base: 'ftp://a.example/x' }, { base: 'a.example/x' }, { base: '' },
      { fallbackBase: 'http://b.example/x' }, { base: 'http://a.example/x', active: false }, { id: 'koeri', base: 'ftp://a.example/x' },
    ];
    for (const p of bad) assert.throws(() => load(p), /is not an https URL/, JSON.stringify(p));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('onboarding and backfill skip a plain http source whatever the registry says', () => {
  for (const id of CLEARTEXT_PROVIDERS) assert.equal(backfillCfg({ ...cfg.get(id)!, adapter: 'fdsn', backfill: { enabled: true } }), null);
});

// --- aggregate itself ----------------------------------------------------------------------------------------------

/** One line of KOERI's list, in its fixed columns. */
const koeriLine = (ms: number, lat: string, lon: string, ml: string): string =>
  `${iso(ms).slice(0, 10).replace(/-/g, '.')} ${iso(ms).slice(11, 19)}  ${lat.padEnd(7)}   ${lon.padEnd(7)}       16.1      -.-  ${ml}  -.-   ${'TEST'.padEnd(50)}REVISE01`;

type Status = Record<string, unknown> & { providers: Record<string, Record<string, unknown>> };

/** An empty data folder on which aggregate itself runs, with stubbed answers: USGS's live list and revision sweep, and
 *  the one page of the plain http source. */
function aggregateFeed(root: string, cleartextProvider: string) {
  const data = join(root, 'data');
  mkdirSync(dataPaths(data).indexDir, { recursive: true });
  writeFileSync(dataPaths(data).head, '{"seq":0,"ingest_time":""}\n');
  writeFileSync(dataPaths(data).watermarks, '{}\n');
  writeGeneration(data, emptyGeneration());
  writeFileSync(join(root, 'registry.json'), JSON.stringify({ providers: [cfg.get('usgs'), cfg.get(cleartextProvider)] }));
  return {
    async run(page: string, live: unknown[], sweep: unknown[] = []): Promise<Status> {
      writeFileSync(
        join(root, 'answer.mjs'),
        `const geo = (f) => new Response(JSON.stringify({ type: 'FeatureCollection', features: f }));
globalThis.fetch = async (u) => {
  const url = String(u);
  if (url.startsWith('http://')) return new Response(${JSON.stringify(page)});
  if (url.includes('includedeleted')) return geo([]);
  return geo(url.includes('updatedafter') ? ${JSON.stringify(sweep)} : ${JSON.stringify(live)});
};\n`,
      );
      const env: NodeJS.ProcessEnv = { ...process.env, DATA_DIR: data, REGISTRY_PATH: join(root, 'registry.json') };
      delete env['FEED_RECOVER'];
      delete env['RUN_INGEST_TIME'];
      await promisify(execFile)(process.execPath, ['--import', 'tsx', '--import', pathToFileURL(join(root, 'answer.mjs')).href, 'src/aggregate.ts'], { cwd: here('..'), env });
      return JSON.parse(readFileSync(dataPaths(data).status, 'utf8')) as Status;
    },
    events: (): EventNode[] => live(loadEventMap(data, { sinceDays: 10, nowMs: Date.now() })),
    logFiles: (): string[] => (existsSync(dataPaths(data).observationsDir) ? readdirSync(dataPaths(data).observationsDir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ndjson')) : []),
  };
}

const usgsFeature = (time: number, lon: number, lat: number) => ({
  type: 'Feature', id: 'us1', geometry: { type: 'Point', coordinates: [lon, lat, 10] },
  properties: { mag: 4.2, magType: 'mb', place: 'test', time, updated: time + MIN, status: 'automatic', net: 'us', code: '1', ids: ',us1,', type: 'earthquake' },
});

test('aggregate runs: a lone KOERI report leaves no event and no log line; one an https source confirms is stored as a second row', async () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-cleartext-run-'));
  try {
    const feed = aggregateFeed(root, 'koeri');
    const time = Math.floor((Date.now() - 3 * 60 * MIN) / 1000) * 1000;
    const feature = usgsFeature(time, 29, 39.3);
    const page = `<pre>\n${koeriLine(time, '39.3000', '29.0000', '4.4')}\n${koeriLine(time - 30_000, '61.2500', '-150.00', '-.-')}\n${koeriLine(time, '41.0000', '29.0000', '7.8')}\n</pre>`;
    // The late event is in the revision sweep's answer only, 30 s and 28 km from KOERI's second line.
    const late = { ...feature, id: 'ak9', geometry: { type: 'Point', coordinates: [-150, 61, 10] }, properties: { ...feature.properties, status: 'reviewed', net: 'ak', code: '9', ids: ',ak9,' } };

    const first = await feed.run(page, []);
    assert.deepEqual([first['cleartext_held'], first.providers['koeri']!['cleartext_held'], first['new_observations'], first['head_seq'], first['budget_dropped']], [3, 3, 0, 0, 0]);
    assert.deepEqual([feed.events().length, feed.logFiles()], [0, []]);
    assert.ok(!(first['degraded'] as string[]).includes('koeri'), 'a held report is no fault of the source');

    const second = await feed.run(page, [feature], [late]);
    assert.deepEqual([second['cleartext_held'], second['late_minted'], second['late_withheld'], second['cleartext_retracted']], [2, 1, 0, undefined]);
    assert.deepEqual(feed.events().map((n) => [n.chosenProvider, n.mag, n.provenance.length]).sort(), [['usgs', 4.2, 1], ['usgs', 4.2, 2]]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('aggregate runs: SSN’s reviewed item takes the place of its preliminary one in the event, and the next run writes nothing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-cleartext-ssn-'));
  try {
    const feed = aggregateFeed(root, 'mexico');
    const time = Math.floor((Date.now() - 3 * 60 * MIN) / 1000) * 1000;
    const item = (title: string, ms: number, lat: number, lon: number): string =>
      `<rss><item><title>${title}</title><description>Fecha:${iso(ms - 6 * 60 * MIN).slice(0, 19).replace('T', ' ')} Profundidad: 10 km</description><geo:lat>${lat}</geo:lat><geo:long>${lon}</geo:long></item></rss>`;
    const feature = usgsFeature(time, -93.01, 15.02);
    const titles = (): unknown[] => feed.events().map((n) => [n.chosenProvider, ...n.provenance.filter((r) => r.provider === 'mexico').map((r) => r.fields['title'])]);

    await feed.run(item('Preliminar: M 4.3, 85 km al SUROESTE de MAPASTEPEC, CHIS', time, 15.05, -93.05), [feature]);
    assert.deepEqual(titles(), [['usgs', 'Preliminar: M 4.3, 85 km al SUROESTE de MAPASTEPEC, CHIS']]);
    const final = item('4.3, 88 km al SUROESTE de MAPASTEPEC, CHIS', time - 4_000, 15, -93);
    const second = await feed.run(final, [feature]);
    assert.deepEqual([second['preliminary_superseded'], second['cleartext_held'], second['new_observations']], [1, 0, 2]);
    assert.deepEqual(titles(), [['usgs', '4.3, 88 km al SUROESTE de MAPASTEPEC, CHIS']]);
    const third = await feed.run(final, [feature]);
    assert.deepEqual([third['preliminary_superseded'], third['cleartext_held'], third['new_observations']], [0, 0, 0]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
