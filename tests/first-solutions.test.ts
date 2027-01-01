import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { FirstObservationIndex, earliestReport } from '../src/first-observations.js';
import {
  ADOPTED_FILE_CAPS,
  ADOPT_RETENTION_DAYS,
  type AdoptIo,
  type DeepEdition,
  EMPTY_DAY_RETRIES,
  GONE_STREAK_LIMIT,
  type HttpAnswer,
  MAX_DAY_EVENTS,
  MAX_MONTHS_PER_LANE,
  MAX_RECORDS_PER_LANE,
  type LaneContext,
  Pacer,
  TOO_LARGE_RETRIES,
  PartitionReader,
  type RunOutput,
  adoptEarlierRun,
  adoptable,
  buildChunks,
  deepHistory,
  deepKey,
  fetchPolitely,
  firstSolutionsLimits,
  idsInPartition,
  noteLaneRun,
  reopenChangedDeepMonths,
  runLane,
  runLanes,
  unfrozenFromEventMap,
  validateAdoptedOutput,
} from '../src/first-solutions-collect.js';
import {
  LOG_START_DAY,
  type SourceCursor,
  type WalkPlan,
  daysLeft,
  markDone,
  newSourceCursor,
  nextDay,
  newCursor,
  recordAnswer,
  recordFailure,
  stallBlocks,
  stallLevel,
  unmarkRange,
} from '../src/first-solutions-cursor.js';
import {
  type FirstSolutionRecord,
  FirstSolutionIndex,
  type HistorySource,
  HISTORY_SOURCES,
  MAX_EVENT_SOLUTIONS,
  lastSegment,
  mergeRecords,
  parseComcatSuperseded,
  parseGeonetHistory,
  parseQuakemlAllOrigins,
} from '../src/first-solutions.js';
import { AnswerTooLargeError } from '../src/fetch-body.js';
import { loadRegistry } from '../src/providers.js';
import type { Observation } from '../src/types.js';
import { parseXml, textAt } from '../src/xml.js';
import { FakeGitHub } from './fixtures/github-runs.js';

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const COLLECTED = '2026-10-01T16:00:00.000Z';
const base = (provider: string, id: string, day: string) => ({ provider, providerEventId: id, day, collected: COLLECTED });
const source = (p: string): HistorySource => HISTORY_SOURCES.find((s) => s.provider === p)!;

// --- XML ---------------------------------------------------------------------------------------------------------------

test('xml: prefixes dropped, entities decoded, CDATA kept, self-closing tags, attributes in either quote', () => {
  const root = parseXml(`<?xml version="1.0"?><!-- c --><q:quakeml xmlns:q="x"><a k='v&amp;w' j="1"/><b>x &lt; y &#x41;&#66;<![CDATA[<raw>]]></b></q:quakeml>`);
  assert.equal(root.name, 'quakeml');
  assert.deepEqual(root.children[0]!.attrs, { k: 'v&w', j: '1' });
  assert.equal(textAt(root, 'b'), 'x < y AB<raw>');
  assert.throws(() => parseXml('<a><b></a>'), /unexpected <\/a>/);
  assert.throws(() => parseXml('<a>'), /unclosed <a>/);
});

// --- ComCat ------------------------------------------------------------------------------------------------------------

test('comcat: us7000st0n keeps all three versions; the first is mb 4.5 of 06-15 07:30, revised to 4.4 on 07-06', () => {
  const r = parseComcatSuperseded(fixture('comcat-superseded-us7000st0n.json'), base('usgs', 'us7000st0n', '2026-06-15'));
  assert.equal(r.method, 'comcat-superseded');
  assert.equal(r.ids, undefined, 'one id only');
  assert.deepEqual(
    r.versions.map((v) => [v.published, v.mag, v.magType, v.status, v.evaluation, v.source]),
    [
      ['2026-06-15T07:30:35.040Z', 4.5, 'mb', 'reviewed', 'preliminary', 'us'],
      ['2026-07-06T13:03:14.040Z', 4.4, 'mb', 'reviewed', 'confirmed', 'us'],
      ['2026-08-31T21:45:43.040Z', 4.4, 'mb', 'reviewed', 'reviewed', 'us'],
    ],
  );
  assert.deepEqual([r.versions[0]!.time, r.versions[0]!.lat, r.versions[0]!.lon, r.versions[0]!.depth], ['2026-06-15T06:58:32.374Z', -8.2929, 119.5941, 172.565]);
  assert.equal(r.missing, undefined);
});

test('comcat: us7000keq3 (M6.6, 2023-07-10) — the tsunami centres published first; internal-origin is left out', () => {
  const r = parseComcatSuperseded(fixture('comcat-superseded-us7000keq3.json'), base('usgs', 'us7000keq3', '2023-07-10'));
  assert.equal(r.versions.length, 8, 'the 8 origin products, not the internal-origin one');
  assert.deepEqual(
    r.versions.slice(0, 3).map((v) => [v.source, v.published, v.mag, v.magType, v.status]),
    [
      ['pt', '2023-07-10T20:34:17.883Z', 6.4, 'Mi', 'reviewed'],
      ['at', '2023-07-10T20:36:13.352Z', 6.4, 'Mi', 'reviewed'],
      ['us', '2023-07-10T20:46:00.040Z', 6.6, 'mww', 'reviewed'],
    ],
  );
  assert.deepEqual(r.ids, ['at00rxlkvc', 'pt23191050', 'us7000keq3', 'usauto7000keq3']);
});

test('comcat: a deleted event keeps its version and the deletion time; us7000tgl2 names usauto but keeps no usauto origin', () => {
  const del = parseComcatSuperseded(fixture('comcat-superseded-aka2026lulrhk.json'), base('usgs', 'aka2026lulrhk', '2026-06-15'));
  assert.equal(del.versions.length, 1);
  assert.equal(del.versions[0]!.source, 'ak');
  assert.equal(del.deleted, '2026-06-17T22:29:56.051Z');
  const tgl2 = parseComcatSuperseded(fixture('comcat-superseded-us7000tgl2.json'), base('usgs', 'us7000tgl2', '2026-09-11'));
  assert.deepEqual(tgl2.ids, ['us7000tgl2', 'usauto7000tgl2']);
  assert.deepEqual(tgl2.versions.map((v) => [v.source, v.published, v.mag]), [['us', '2026-09-11T12:11:58.040Z', 5.9]]);
});

// --- GeoNet ------------------------------------------------------------------------------------------------------------

test('geonet: 29 versions of 2026p685142, the first 26 an automatic M3.5 at 624 km off New Zealand', () => {
  const r = parseGeonetHistory(fixture('geonet-history-2026p685142.json'), base('geonet', '2026p685142', '2026-09-11'));
  assert.equal(r.versions.length, 29);
  assert.deepEqual(
    [r.versions[0]!.published, r.versions[0]!.time, r.versions[0]!.lat, r.versions[0]!.lon, r.versions[0]!.depth, r.versions[0]!.mag, r.versions[0]!.status],
    ['2026-09-11T12:07:02.655Z', '2026-09-11T12:03:59.661Z', -39.0953, 170.33655, 624.4, 3.516, 'automatic'],
  );
  const best = r.versions.find((v) => v.status !== 'automatic')!;
  assert.deepEqual([best.published, best.lat, best.lon, best.mag, best.status], ['2026-09-11T12:09:37.676Z', -5.41176, 126.69263, 5.997, 'best']);
  assert.equal(r.versions.at(-1)!.published, '2026-09-11T12:27:40.423Z');
  const none = parseGeonetHistory('{"type":"FeatureCollection","features":[]}', base('geonet', '2025p183836', '2025-03-10'));
  assert.equal(none.missing, 'no history', 'GeoNet keeps no history after 365 days');
});

// --- QuakeML -----------------------------------------------------------------------------------------------------------

test('quakeml: INGV one-event answer — two origins with INGV version numbers, keyed by the requested id', () => {
  const [r, ...rest] = parseQuakemlAllOrigins(fixture('ingv-allorigins-41883962.xml'), 'ingv', '2025-03-10', COLLECTED, (p) => p, '41883962');
  assert.equal(rest.length, 0);
  assert.equal(r!.provider_event_id, '41883962');
  assert.equal(r!.created, '2025-03-10T00:48:31.000Z');
  assert.deepEqual(
    r!.versions.map((v) => [v.published, v.version, v.status, v.source, v.time]),
    [
      ['2025-03-10T00:48:31.000Z', '200', 'manual', 'INGV', '2025-03-10T00:41:01.880Z'],
      ['2025-05-05T16:59:38.000Z', '1000', 'manual', 'INGV', '2025-03-10T00:41:01.880Z'],
    ],
  );
  assert.ok(r!.versions.every((v) => v.magType === 'Md' && v.mag != null), 'each origin with its own Md');
});

test('quakeml: GEOFON keeps later origins only — the event creation time is earlier than every origin', () => {
  const [r] = parseQuakemlAllOrigins(fixture('geofon-allorigins-2026-09-11T1150.xml'), 'geofon', '2026-09-11', COLLECTED, lastSegment);
  assert.equal(r!.provider_event_id, 'gfz2026rvdx');
  assert.equal(r!.created, '2026-09-11T12:00:42.683Z');
  assert.deepEqual(
    r!.versions.map((v) => [v.published, v.status, v.mag, v.magType]),
    [
      ['2026-09-11T12:14:24.251Z', 'automatic', null, null],
      ['2026-09-11T12:31:35.243Z', null, 5.96, 'Mw'],
    ],
  );
});

test('quakeml: KNMI keeps the manual origin only; ETHZ keeps every automatic origin, ids are the whole publicID', () => {
  const [k] = parseQuakemlAllOrigins(fixture('knmi-allorigins-2025-03-10.xml'), 'knmi', '2025-03-10', COLLECTED, lastSegment);
  assert.equal(k!.provider_event_id, 'knmi2025evlc');
  assert.equal(k!.created, '2025-03-10T15:37:56.308Z');
  assert.deepEqual(k!.versions.map((v) => [v.published, v.status, v.evaluation, v.magType]), [['2025-03-10T19:34:45.296Z', 'manual', 'reviewed', 'MLbes']]);
  const e = parseQuakemlAllOrigins(fixture('ethz-allorigins-2025-03-10.xml'), 'ethz', '2025-03-10', COLLECTED, (p) => p);
  assert.equal(e.length, 5);
  assert.ok(e.every((r) => r.provider_event_id.startsWith('smi:ch.ethz.sed/sc20a/Event/2025e')));
  assert.equal(e.reduce((s, r) => s + r.versions.length, 0), 29, 'every origin of the day has a creation time');
  for (const r of e) {
    assert.ok(r.versions.length >= 1);
    assert.ok(r.created! <= r.versions.at(-1)!.published);
    assert.deepEqual(r.versions.map((v) => v.published), [...r.versions.map((v) => v.published)].sort(), 'oldest publication first');
  }
});

// --- sources -----------------------------------------------------------------------------------------------------------

test('sources: every history source is a registry provider, FDSN URLs on the registry base, one host per source', () => {
  const reg = new Map(loadRegistry().map((p) => [p.id, p]));
  const hosts = new Set<string>();
  for (const s of HISTORY_SOURCES) {
    const p = reg.get(s.provider);
    assert.ok(p, s.provider);
    const url = s.url(s.unit === 'day' ? '2026-06-15' : 'X');
    // GeoNet's history is its quake API, not its FDSN node.
    if (s.method !== 'geonet-history') assert.ok(url.startsWith(`${p.base}?`), `${s.provider}: ${url}`);
    hosts.add(new URL(url).host);
    if (s.unit === 'day') assert.match(url, /starttime=2026-06-15T00:00:00&endtime=2026-06-16T00:00:00&format=xml&includeallorigins=true&includeallmagnitudes=true$/);
  }
  assert.equal(hosts.size, HISTORY_SOURCES.length);
});

// --- cursor ------------------------------------------------------------------------------------------------------------

const PLAN: WalkPlan = { targetStart: '2023-07-06', logStart: LOG_START_DAY, settledEnd: '2026-09-20', retentionStart: null };

test('cursor: done days merge into ranges; the days since the log began first, then history backward', () => {
  const c = newSourceCursor();
  assert.equal(nextDay(c, PLAN), '2026-07-05');
  c.done = [['2026-07-05', '2026-09-20']];
  assert.equal(nextDay(c, PLAN), '2026-07-04', 'caught up: history, from the day before the log');
  markDone(c, '2026-07-04');
  markDone(c, '2026-07-02');
  assert.deepEqual(c.done, [['2026-07-02', '2026-07-02'], ['2026-07-04', '2026-09-20']]);
  assert.equal(nextDay(c, PLAN), '2026-07-03');
  markDone(c, '2026-07-03');
  assert.deepEqual(c.done, [['2026-07-02', '2026-09-20']]);
  assert.equal(nextDay(c, { ...PLAN, settledEnd: '2026-09-21' }), '2026-09-21', 'a newly settled day before more history');
  c.done = [['2023-07-06', '2026-09-20']];
  assert.equal(nextDay(c, PLAN), null);
  assert.equal(nextDay(c, { ...PLAN, settledEnd: '2026-09-21' }), '2026-09-21', 'a newly settled day');
  assert.equal(nextDay(c, { ...PLAN, targetStart: '2022-07-06' }), '2023-07-05', 'a deeper target (P-4) extends the walk');
  c.pending = { day: '2026-06-01', offset: 10 };
  assert.equal(nextDay(c, PLAN), '2026-06-01', 'a pending day first');
});

test('cursor: a retention source walks oldest first from the first day it still keeps', () => {
  const plan = { ...PLAN, retentionStart: '2025-10-02' };
  const c = newSourceCursor();
  assert.equal(nextDay(c, plan), '2025-10-02');
  markDone(c, '2025-10-02');
  assert.equal(nextDay(c, plan), '2025-10-03');
  assert.equal(daysLeft(c, plan), 353);
  assert.equal(daysLeft(newSourceCursor(), PLAN), 1173);
});

test('cursor: a stall warns from 24 failed runs and goes red on every 24th from 72', () => {
  const c = newSourceCursor();
  for (let i = 0; i < 23; i++) recordFailure(c, 'HTTP 503', `t${i}`);
  assert.equal(stallLevel(c), 'ok');
  recordFailure(c, 'HTTP 503', 't23');
  assert.equal(stallLevel(c), 'warn');
  assert.equal(c.failingSince, 't0');
  while (c.failures < 72) recordFailure(c, 'HTTP 503', 'x');
  assert.equal(stallLevel(c), 'alarm');
  recordFailure(c, 'HTTP 503', 'x');
  assert.equal(stallLevel(c), 'warn');
});

test('cursor: the marker states every lane failing for 72 runs or more on every run, not only on its daily alarm; an answer clears it (SHLTR-151)', () => {
  const cursor = newCursor();
  const lanes = HISTORY_SOURCES.map((s) => s.provider);
  cursor.sources['geonet'] = newSourceCursor();
  cursor.sources['usgs'] = newSourceCursor();
  for (let i = 0; i < 73; i++) recordFailure(cursor.sources['geonet']!, 'HTTP 503', i === 0 ? '2026-11-10T00:48:00.000Z' : 'x');
  for (let i = 0; i < 71; i++) recordFailure(cursor.sources['usgs']!, 'timeout', 'x');
  assert.equal(stallLevel(cursor.sources['geonet']!), 'warn', 'the 73rd failure is no daily alarm');
  assert.deepEqual(stallBlocks(cursor, lanes), ['first-solutions geonet: 73 failed runs in a row since 2026-11-10T00:48:00.000Z: HTTP 503']);
  recordFailure(cursor.sources['usgs']!, 'timeout', 'x');
  assert.deepEqual(stallBlocks(cursor, lanes).map((l) => l.split(':')[0]), ['first-solutions geonet', 'first-solutions usgs']);
  // A source no longer among the lanes is no block; one that answers again clears its line.
  assert.deepEqual(stallBlocks(cursor, ['usgs']).length, 1);
  recordAnswer(cursor.sources['geonet']!);
  recordAnswer(cursor.sources['usgs']!);
  assert.deepEqual(stallBlocks(cursor, lanes), []);
});

// --- requests ----------------------------------------------------------------------------------------------------------

function clock() {
  let t = 0;
  return { now: () => t, wait: async (ms: number) => void (t += ms), advance: (ms: number) => void (t += ms) };
}

test('fetch: paced per host, transient errors retried with pauses, 404 is gone, a long Retry-After stops', async () => {
  const c = clock();
  const pacer = new Pacer(1000, c.now, c.wait);
  const starts: number[] = [];
  const answers: HttpAnswer[] = [
    { status: 503, body: '', retryAfterMs: null },
    { status: 200, body: '{}', retryAfterMs: null },
    { status: 404, body: 'nope', retryAfterMs: null },
    { status: 429, body: '', retryAfterMs: 600_000 },
  ];
  const get = async (): Promise<HttpAnswer> => {
    starts.push(c.now());
    c.advance(200);
    return answers.shift()!;
  };
  const src = { timeoutMs: 1, accept: '*/*', unit: 'event' as const };
  assert.deepEqual(await fetchPolitely('https://h.example/a', src, pacer, get, c.wait), { kind: 'ok', status: 200, body: '{}', attempts: 2 });
  assert.deepEqual(await fetchPolitely('https://h.example/b', src, pacer, get, c.wait), { kind: 'gone', status: 404, attempts: 1 });
  const stop = await fetchPolitely('https://h.example/c', src, pacer, get, c.wait);
  assert.equal(stop.kind, 'fail');
  assert.match((stop as { error: string }).error, /HTTP 429, Retry-After 600 s/);
  assert.deepEqual(starts, [0, 2200, 3200, 4200], 'a 2 s pause before the retry, then at least 1 s between starts');
});

// --- lanes -------------------------------------------------------------------------------------------------------------

const partitionLine = (provider: string, ids: string[]): string =>
  JSON.stringify({ type: 'Feature', id: `efd_${ids[0]}`, properties: { feed: { provenance: ids.map((native_id) => ({ provider, native_id })) } } });

function laneCtx(days: Record<string, string>, get: (url: string) => HttpAnswer, opts: Partial<LaneContext> = {}): LaneContext & { calls: string[] } {
  const c = clock();
  const calls: string[] = [];
  return {
    deadlineMs: 1e12,
    now: c.now,
    collectedAt: () => COLLECTED,
    pacer: new Pacer(1000, c.now, c.wait),
    wait: c.wait,
    get: async (url) => {
      calls.push(url);
      c.advance(100);
      return get(url);
    },
    partitions: { dayText: async (d) => days[d] ?? '' },
    // History only (nothing settled since the log began): 2026-07-04 back to 2026-07-01.
    plan: () => ({ ...PLAN, targetStart: '2026-07-01', settledEnd: '2026-07-04' }),
    calls,
    ...opts,
  };
}

const geonetBody = fixture('geonet-history-2026p685142.json');

test('lane: one-event source — ids in code-point order, resumes at the pending offset, stops at the deadline', async () => {
  assert.deepEqual(idsInPartition([partitionLine('geonet', ['b', 'a']), partitionLine('usgs', ['x']), partitionLine('geonet', ['a', 'c'])].join('\n'), 'geonet'), { ids: ['a', 'b', 'c'], bad: 0 });
  // One corrupt line of the provider is skipped and counted, not thrown: a throw stopped the lane on that day every run.
  const torn = partitionLine('geonet', ['d']).slice(0, -3);
  assert.deepEqual(idsInPartition([partitionLine('geonet', ['b']), torn, partitionLine('geonet', ['a'])].join('\n'), 'geonet'), { ids: ['a', 'b'], bad: 1 });
  const days = { '2026-07-04': [partitionLine('geonet', ['g3', 'g1', 'g2'])].join('\n') };
  const cur: SourceCursor = { ...newSourceCursor(), pending: { day: '2026-07-04', offset: 1 } };
  const ctx = laneCtx(days, () => ({ status: 200, body: geonetBody, retryAfterMs: null }), {});
  const stopped = await runLane(source('geonet'), cur, { ...ctx, deadlineMs: 0 });
  assert.equal(stopped.requests, 0, 'nothing after the deadline');
  assert.deepEqual(cur.pending, { day: '2026-07-04', offset: 1 });
  // The deadline falls after the first request: g2 is collected, g3 stays pending.
  const once = await runLane(source('geonet'), cur, { ...ctx, deadlineMs: 50 });
  assert.equal(once.records.length, 1);
  assert.deepEqual(cur.pending, { day: '2026-07-04', offset: 2 });
  const res = await runLane(source('geonet'), cur, ctx);
  assert.deepEqual(ctx.calls.map((u) => u.split('/').pop()), ['g2', 'g3'], 'g1 was done before, g2 is not asked twice');
  assert.equal(res.daysDone[0], '2026-07-04');
  assert.equal(ctx.calls.length, 2, 'the other days hold no GeoNet report: done without a request');
  assert.deepEqual(cur.done, [['2026-07-01', '2026-07-04']]);
  assert.equal(cur.pending, undefined);
  assert.equal(res.records.length, 1);
  assert.equal(res.records[0]!.versions.length, 29);
});

test('lane: a corrupt partition line is skipped with a warning; the day finishes and the lane moves on', async () => {
  const days = { '2026-07-04': [partitionLine('geonet', ['g1']), partitionLine('geonet', ['g2']).slice(0, -3)].join('\n') };
  const cur = newSourceCursor();
  const logged: string[] = [];
  const log = console.log;
  console.log = (m: string) => void logged.push(m);
  let res: Awaited<ReturnType<typeof runLane>>;
  try {
    res = await runLane(source('geonet'), cur, laneCtx(days, () => ({ status: 200, body: geonetBody, retryAfterMs: null }), {}));
  } finally {
    console.log = log;
  }
  assert.equal(res.error, null);
  assert.equal(res.records.length, 1, 'g1 is collected');
  assert.deepEqual(cur.done, [['2026-07-01', '2026-07-04']]);
  assert.deepEqual(logged.filter((m) => m.startsWith('::warning::')), ['::warning::first-solutions geonet: partition 2026-07-04: 1 unreadable line(s) skipped']);
});

test('lane: a failed request keeps the day pending at that report; a streak of missing answers is dropped and stops', async () => {
  const days = { '2026-07-04': partitionLine('usgs', ['u1', 'u2', 'u3']) };
  const cur = newSourceCursor();
  const res = await runLane(source('usgs'), cur, laneCtx(days, (url) => (url.includes('u2') ? { status: 503, body: '', retryAfterMs: null } : { status: 200, body: fixture('comcat-superseded-us7000st0n.json'), retryAfterMs: null })));
  assert.equal(res.records.length, 1);
  assert.deepEqual(cur.pending, { day: '2026-07-04', offset: 1 });
  assert.match(res.error!, /usgs:u2: HTTP 503/);
  assert.equal(res.requests, 5, 'u1 once, u2 four times');

  const many = Array.from({ length: GONE_STREAK_LIMIT + 5 }, (_, i) => `n${String(i).padStart(3, '0')}`);
  const cur2 = newSourceCursor();
  const res2 = await runLane(source('usgs'), cur2, laneCtx({ '2026-07-04': partitionLine('usgs', ['a0', ...many]) }, (url) => (url.includes('a0') ? { status: 200, body: fixture('comcat-superseded-us7000st0n.json'), retryAfterMs: null } : { status: 404, body: '', retryAfterMs: null })));
  assert.equal(res2.records.length, 1, 'the streak records are dropped');
  assert.deepEqual(cur2.pending, { day: '2026-07-04', offset: 1 });
  assert.match(res2.error!, new RegExp(`${GONE_STREAK_LIMIT} answers in a row`));
});

test('lane: day source — a day without reports costs no request; 204 from a node that may be down is asked again, then recorded as missing', async () => {
  const geofonDay = fixture('geofon-allorigins-2026-09-11T1150.xml');
  const days = { '2026-07-04': partitionLine('geofon', ['gfz2026rvdx', 'gfz2026zzzz']), '2026-07-02': partitionLine('geofon', ['gfz2026aaaa']) };
  const cur = newSourceCursor();
  // The node answers its first request and nothing after it: the check of 2026-07-04 comes back empty too.
  let answered = 0;
  const ctx = laneCtx(days, (url) => (url.includes('starttime=2026-07-04') && answered++ === 0 ? { status: 200, body: geofonDay, retryAfterMs: null } : { status: 204, body: '', retryAfterMs: null }));
  const r1 = await runLane(source('geofon'), cur, ctx);
  assert.deepEqual(r1.daysDone, ['2026-07-04', '2026-07-03']);
  assert.deepEqual(r1.records.map((r) => [r.provider_event_id, r.versions.length, r.missing ?? null]), [
    ['gfz2026rvdx', 2, null],
    ['gfz2026zzzz', 0, 'not in the day answer'],
  ]);
  assert.deepEqual(cur.pending, { day: '2026-07-02', offset: 0, empty: 1 });
  assert.match(r1.error!, /no content \(HTTP 204\) for a day the feed holds 1 report\(s\) of, and none for 2026-07-04, which had content/);
  assert.equal(cur.contentDay, '2026-07-04');
  for (let i = 2; i < EMPTY_DAY_RETRIES; i++) await runLane(source('geofon'), cur, ctx);
  const last = await runLane(source('geofon'), cur, ctx);
  assert.deepEqual(last.records.map((r) => [r.provider_event_id, r.missing]), [['gfz2026aaaa', 'http 204']]);
  assert.ok(last.daysDone.includes('2026-07-02'));
  assert.equal(ctx.calls.filter((u) => u.includes('starttime=2026-07-03')).length, 0, 'no reports that day, no request');
});

test('lane: day source — an empty day is recorded at once when the last day with content still answers (the node is up)', async () => {
  const geofonDay = fixture('geofon-allorigins-2026-09-11T1150.xml');
  const days = {
    '2026-07-04': partitionLine('geofon', ['gfz2026rvdx']),
    '2026-07-03': partitionLine('geofon', ['gfz2026gone']),
    '2026-07-02': partitionLine('geofon', ['gfz2026rvdx']),
  };
  const cur = newSourceCursor();
  const ctx = laneCtx(days, (url) => (url.includes('starttime=2026-07-03') ? { status: 204, body: '', retryAfterMs: null } : { status: 200, body: geofonDay, retryAfterMs: null }));
  const res = await runLane(source('geofon'), cur, ctx);
  assert.equal(res.error, null, 'a day the node dropped is not a failure');
  assert.deepEqual(res.daysDone, ['2026-07-04', '2026-07-03', '2026-07-02', '2026-07-01']);
  assert.deepEqual(res.records.filter((r) => r.day === '2026-07-03').map((r) => [r.provider_event_id, r.missing]), [['gfz2026gone', 'http 204']]);
  assert.deepEqual(ctx.calls.map((u) => /starttime=([0-9-]+)/.exec(u)![1]), ['2026-07-04', '2026-07-03', '2026-07-04', '2026-07-02'], 'one check of the last day with content');
  assert.equal(res.requests, 4);
  assert.equal(cur.pending, undefined);
  assert.equal(cur.contentDay, '2026-07-02');
  // The check itself failing (HTTP 503) stops the lane and records nothing for the empty day.
  const cur2: SourceCursor = { ...newSourceCursor(), contentDay: '2026-07-04', done: [['2026-07-04', '2026-07-04']] };
  const ctx2 = laneCtx(days, (url) => (url.includes('starttime=2026-07-03') ? { status: 204, body: '', retryAfterMs: null } : { status: 503, body: '', retryAfterMs: null }));
  const res2 = await runLane(source('geofon'), cur2, ctx2);
  assert.match(res2.error!, /2026-07-03: no content \(HTTP 204\), and the check of 2026-07-04 failed: HTTP 503/);
  assert.equal(res2.records.length, 0);
  assert.deepEqual(cur2.done, [['2026-07-04', '2026-07-04']]);
});

test('lane: a day query the node refuses (HTTP 400) stops the lane and records nothing', async () => {
  const cur = newSourceCursor();
  const res = await runLane(source('ethz'), cur, laneCtx({ '2026-07-04': partitionLine('ethz', ['e1']) }, () => ({ status: 400, body: 'includeallmagnitudes is not supported', retryAfterMs: null })));
  assert.equal(res.records.length, 0);
  assert.deepEqual(res.daysDone, []);
  assert.match(res.error!, /2026-07-04: HTTP 400 to the day query/);
  assert.deepEqual(cur.done, []);
});

test('lane: a one-off slice with only some ids leaves the cursor alone', async () => {
  const days = { '2026-06-15': partitionLine('geonet', ['g1', 'g2']) };
  const cur = newSourceCursor();
  const ctx = laneCtx(days, () => ({ status: 200, body: geonetBody, retryAfterMs: null }), { days: ['2026-06-15'], onlyIds: new Map([['geonet', new Set(['g2'])]]) });
  const res = await runLane(source('geonet'), cur, ctx);
  assert.deepEqual(ctx.calls.map((u) => u.split('/').pop()), ['g2']);
  assert.equal(res.records.length, 1);
  assert.deepEqual(cur, newSourceCursor());
  const other = await runLane(source('usgs'), newSourceCursor(), ctx);
  assert.equal(other.requests, 0, 'a provider the ids do not name is skipped');
});

test('lane: a one-off slice stopped mid-day keeps the walk\'s own pending day and offset', async () => {
  const days = { '2026-06-15': partitionLine('geonet', ['g1', 'g2', 'g3']) };
  const cur: SourceCursor = { ...newSourceCursor(), pending: { day: '2026-07-04', offset: 7 } };
  const ctx = laneCtx(days, () => ({ status: 200, body: geonetBody, retryAfterMs: null }), { days: ['2026-06-15'] });
  const res = await runLane(source('geonet'), cur, { ...ctx, deadlineMs: 50 });
  assert.equal(res.records.length, 1, 'the deadline falls after the first request');
  assert.deepEqual(cur.pending, { day: '2026-07-04', offset: 7 }, 'the walk resumes where it stood');
  assert.deepEqual(cur.done, [], 'the slice\'s unfinished day is not done');
  const fresh = newSourceCursor();
  await runLane(source('geonet'), fresh, { ...laneCtx(days, () => ({ status: 200, body: geonetBody, retryAfterMs: null }), { days: ['2026-06-15'] }), deadlineMs: 50 });
  assert.deepEqual(fresh.pending, { day: '2026-06-15', offset: 1 }, 'with no walk pending, the slice\'s own offset is kept');
});

test('lane: a day source stops before a further event month once its records cover MAX_MONTHS_PER_LANE months', async () => {
  // One GEOFON report on the 1st of each month, 2026-07 back to 2025-12 and beyond (history goes backward).
  const months = ['2026-07', '2026-06', '2026-05', '2026-04', '2026-03', '2026-02', '2026-01', '2025-12'];
  const days = Object.fromEntries(months.map((m) => [`${m}-01`, partitionLine('geofon', [`gfz${m.replace('-', '')}`])]));
  const geofonDay = fixture('geofon-allorigins-2026-09-11T1150.xml');
  const cur = newSourceCursor();
  const plan = (): WalkPlan => ({ ...PLAN, targetStart: '2025-12-01', settledEnd: '2026-07-04' });
  const ctx = laneCtx(days, () => ({ status: 200, body: geofonDay, retryAfterMs: null }), { plan });
  const first = await runLane(source('geofon'), cur, ctx);
  const monthsOf = (r: typeof first) => [...new Set(r.records.map((x) => x.day.slice(0, 7)))];
  assert.equal(monthsOf(first).length, MAX_MONTHS_PER_LANE);
  assert.equal(first.error, null, 'the cap is not a failure');
  assert.equal(first.monthCapAt, '2026-01-31', 'stops before the first day of the seventh month, which stays undone');
  assert.ok(!cur.done.some(([a, b]) => a <= '2026-01-31' && '2026-01-31' <= b));
  const second = await runLane(source('geofon'), cur, ctx);
  assert.deepEqual(monthsOf(second), ['2026-01', '2025-12'], 'the next run goes on from there');
  assert.equal(second.monthCapAt, undefined);
  assert.equal(nextDay(cur, plan()), null);
});

const sha256 = (t: string | null): string | null => (t == null ? null : createHash('sha256').update(t).digest('hex'));
/** A chunk line of 2026-07 as an uploading run writes it. */
const chunkLine = (run: string, over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    source: 'usgs',
    month: '2026-07',
    tag: 'first-solutions-2026-07',
    asset: `fs-usgs-2026-07-${run}.ndjson.gz`,
    records: 3,
    bytes: 100,
    sha256: 'a'.repeat(64),
    days: ['2026-07-05', '2026-07-05'],
    run,
    collected: COLLECTED,
    ...over,
  }) + '\n';

test('adoption: a run whose commit never landed is taken over only when it was uploaded and built on what data holds now', () => {
  const now = { cursorText: '{"schema":1,"sources":{}}\n', chunksText: chunkLine('r1-1') };
  const prev = (over: Partial<RunOutput> = {}): RunOutput => ({
    cursorText: '{"schema":1,"sources":{"usgs":{"done":[["2026-07-05","2026-07-05"]],"failures":0,"requests":3,"records":3}}}\n',
    chunksText: now.chunksText + chunkLine('r2-1') + chunkLine('r3-1'),
    base: { cursor_sha256: sha256(now.cursorText), chunks_sha256: sha256(now.chunksText) },
    summary: { run: 'r2-1', uploaded: true },
    ...over,
  });
  const ok = adoptable(prev(), now);
  assert.ok('added' in ok);
  assert.deepEqual(ok.added.map((l) => l.asset), ['fs-usgs-2026-07-r2-1.ndjson.gz', 'fs-usgs-2026-07-r3-1.ndjson.gz']);
  // The very first run: data holds neither file yet.
  const first = adoptable(prev({ chunksText: chunkLine('r2-1'), base: { cursor_sha256: null, chunks_sha256: null } }), { cursorText: null, chunksText: null });
  assert.ok('added' in first && first.added.length === 1);
  const reason = (r: ReturnType<typeof adoptable>): string => ('reason' in r ? r.reason : 'adopted');
  assert.match(reason(adoptable(prev({ summary: { run: 'local', uploaded: false } }), now)), /uploaded nothing/);
  assert.match(reason(adoptable(prev(), { cursorText: prev().cursorText, chunksText: prev().chunksText })), /built on another cursor or chunk list/, 'its commit landed');
  assert.match(reason(adoptable(prev({ chunksText: chunkLine('r9-1') + chunkLine('r2-1') }), now)), /does not extend/);
  assert.match(reason(adoptable(prev({ cursorText: now.cursorText, chunksText: now.chunksText }), now)), /changed nothing/);
  assert.match(reason(adoptable(prev({ chunksText: now.chunksText + chunkLine('r2-1', { tag: null }) }), now)), /names no Release asset/);
  assert.match(reason(adoptable(prev({ cursorText: '{' }), now)), /does not parse/);
});

test('adoption: the cursor and the added chunk lines have the shape the collector writes', () => {
  const NOW_MS = Date.parse('2026-12-22T12:00:00Z');
  // The cursor on `data` on 2026-12-22 (the months of `deep` cut to three a source).
  const real = fixture('first-solutions-cursor-2026-12-22.json');
  assert.deepEqual(validateAdoptedOutput(real, '', NOW_MS), { added: [] });
  assert.deepEqual(Object.keys((JSON.parse(real) as { sources: object }).sources).sort(), HISTORY_SOURCES.map((s) => s.provider).sort(), 'every source');
  // Every field a source's cursor can have.
  const full: Required<SourceCursor> = {
    done: [['2000-01-01', '2026-07-04'], ['2026-07-06', '2026-12-11']],
    pending: { day: '2026-07-05', offset: 0, empty: 1, tooLarge: 2, tooLargeId: 'us7000st0n' },
    contentDay: '2026-12-11',
    failures: 3,
    lastError: 'HTTP 503',
    failingSince: '2026-12-22T01:19:43.125Z',
    deep: { '2023-06': '', '2023-05': 'raw-usgs-2023-05.g2.ndjson.zst,raw-usgs-2023-05.ndjson.zst' },
    requests: 1,
    records: 1,
    lastRun: '2026-12-22T01:19:43.125Z',
  };
  const cursorOf = (usgs: unknown, over: Record<string, unknown> = {}): string => JSON.stringify({ schema: 1, sources: { usgs }, ...over });
  assert.deepEqual(validateAdoptedOutput(cursorOf(full), '', NOW_MS), { added: [] });
  assert.deepEqual(validateAdoptedOutput(cursorOf(newSourceCursor()), '', NOW_MS), { added: [] });
  // What the collector itself records (a cut error text, a pending day, a failing streak).
  const failing = newSourceCursor();
  recordFailure(failing, `HTTP 503 ${'x'.repeat(1_000)}`, '2026-12-22T01:19:43.125Z');
  markDone(failing, '2026-07-05');
  assert.deepEqual(validateAdoptedOutput(cursorOf(failing), '', NOW_MS), { added: [] });

  const why = (cursorText: string, added = ''): string => {
    const r = validateAdoptedOutput(cursorText, added, NOW_MS);
    assert.ok('reason' in r && r.invalid, 'refused, as something this collector does not write');
    return r.reason;
  };
  assert.match(why('{'), /does not parse/);
  assert.match(why('[]'), /its cursor is not valid: not an object/);
  assert.match(why(cursorOf(full, { schema: 2 })), /its cursor is not valid: schema/);
  assert.match(why(cursorOf(full, { note: 'x' })), /its cursor is not valid: note/);
  assert.match(why(JSON.stringify({ schema: 1, sources: { nowhere: full } })), /names an unknown source: nowhere/);
  assert.match(why(cursorOf(null)), /its cursor of usgs is not valid: not an object/);
  const { done: _done, ...noDone } = full;
  assert.match(why(cursorOf(noDone)), /usgs is not valid: done/);
  for (const [field, value] of [
    ['done', [['2000-01-01', '9999-12-31']]],
    ['done', [['2026-07-06', '2026-07-05']]],
    ['done', [['2026-07-01', '2026-07-05'], ['2026-07-05', '2026-07-06']]],
    ['done', [['2026-02-30', '2026-03-05']]],
    ['done', [['2026-07-01']]],
    ['done', 'all'],
    ['pending', { day: '2026-12-23', offset: 0 }],
    ['pending', { day: '2026-07-05' }],
    ['pending', { day: '2026-07-05', offset: -1 }],
    ['pending', { day: '2026-07-05', offset: 0, more: 1 }],
    ['contentDay', '2027-01-01'],
    ['failures', 1.5],
    ['failures', '1000'],
    ['lastError', 'x'.repeat(301)],
    ['failingSince', 'yesterday'],
    ['deep', { '2023-13': 'x' }],
    ['deep', { '2023-06': 'x'.repeat(2_001) }],
    ['requests', null],
    ['records', -1],
    ['lastRun', '2026-12-22'],
    ['extra', 1],
  ] as const) {
    assert.match(why(cursorOf({ ...full, [field]: value })), new RegExp(`its cursor of usgs is not valid: ${field}$`), `${field}: ${JSON.stringify(value).slice(0, 60)}`);
  }

  const ok = validateAdoptedOutput(real, chunkLine('r50975180556-1') + chunkLine('local-20261222T084400'), NOW_MS);
  assert.ok('added' in ok && ok.added.length === 2);
  assert.match(why(real, 'x\n'), /does not parse/);
  assert.match(why(real, '[]\n'), /a chunk line is not valid: not an object/);
  for (const [field, value] of [
    ['source', 'nowhere'],
    ['month', '2026-7'],
    ['records', '3'],
    ['bytes', -1],
    ['sha256', 'x'],
    ['days', ['2026-07-05']],
    ['days', ['2026-07-05', '2027-07-05']],
    ['run', 'r2'],
    ['collected', 'now'],
    ['asset', 'x'.repeat(121)],
    ['note', 'x'],
  ] as const) {
    assert.match(why(real, chunkLine('r2-1', { [field]: value })), new RegExp(`a chunk line is not valid: ${field}$`), `${field}: ${JSON.stringify(value).slice(0, 60)}`);
  }
  assert.match(why(real, chunkLine('r2-1', { sha256: undefined })), /a chunk line is not valid: sha256$/);
  assert.match(why(real, chunkLine('r2-1', { tag: 'first-solutions-2026-08' })), /names no Release asset/);
  assert.match(why(real, chunkLine('r2-1', { asset: 'fs-usgs-2026-07-r1-1.ndjson.gz' })), /does not match its asset/);
  assert.match(why(real, chunkLine('r2-1', { days: ['2026-06-30', '2026-07-05'] })), /does not match its asset/);
});

test('adoption: only the output of a first-solutions.yml run on main is taken over; a read that fails takes over nothing', async () => {
  const NOW_MS = Date.parse('2026-12-22T12:00:00Z');
  const HOUR = 3_600_000;
  const NAME = 'first-solutions-out';
  const FILE = 'first-solutions.yml';
  const now = { cursorText: '{"schema":1,"sources":{}}\n', chunksText: chunkLine('r1-1') };
  const output = (run: string): Record<string, string> => ({
    'cursor.json': JSON.stringify({ schema: 1, sources: { usgs: { ...newSourceCursor(), done: [['2026-07-05', '2026-07-05']] } } }),
    'chunks.ndjson': now.chunksText + chunkLine(run),
    'base.json': JSON.stringify({ cursor_sha256: sha256(now.cursorText), chunks_sha256: sha256(now.chunksText) }),
    'summary.json': JSON.stringify({ run, uploaded: true }),
  });
  /** GitHub with the output of the trusted run 1000 (its commit never landed); every other run left a valid one too. */
  const github = (over: { files?: (id: number) => Record<string, string>; bytes?: number } = {}) => {
    const gh = new FakeGitHub();
    const downloads: number[] = [];
    const io: AdoptIo = {
      json: gh.get,
      download(id, dir) {
        downloads.push(id);
        for (const [f, text] of Object.entries((over.files ?? ((n) => output(`r${n}-1`)))(id))) writeFileSync(join(dir, f), text);
      },
      assets: () => [{ name: 'fs-usgs-2026-07-r1000-1.ndjson.gz', size: over.bytes ?? 100, state: 'uploaded' }],
    };
    gh.artifact(NAME, gh.run(1000, FILE, NOW_MS - 30 * HOUR));
    return { gh, io, downloads };
  };
  const log = console.log;
  const lines: string[] = [];
  console.log = (l: string) => void lines.push(l);
  try {
    const cases: Array<[string, (gh: FakeGitHub) => void]> = [
      ['no other run', () => {}],
      ['a fork', (gh) => gh.crowd(NAME, FILE, 1, NOW_MS - HOUR)],
      ['a pull request of this repository', (gh) => void gh.artifact(NAME, gh.run(2000, FILE, NOW_MS - HOUR, { event: 'pull_request' }))],
      ['another branch', (gh) => void gh.artifact(NAME, gh.run(2000, FILE, NOW_MS - HOUR, { head_branch: 'feature' }))],
      ['another workflow', (gh) => void gh.artifact(NAME, gh.run(2000, 'validate.yml', NOW_MS - HOUR))],
      ['100 others', (gh) => gh.crowd(NAME, FILE, 100, NOW_MS - 20 * HOUR)],
      ['more others than the listing is read for', (gh) => gh.crowd(NAME, FILE, 1_001, NOW_MS - 20 * HOUR)],
    ];
    for (const [what, add] of cases) {
      const g = github();
      add(g.gh);
      const r = await adoptEarlierRun(now, g.io, NOW_MS);
      assert.deepEqual([r?.run, r?.added.map((l) => l.run), g.downloads], ['r1000-1', ['r1000-1'], [1000]], what);
    }
    const nothing = async (g: ReturnType<typeof github>, message: RegExp): Promise<void> => {
      lines.length = 0;
      assert.equal(await adoptEarlierRun(now, g.io, NOW_MS), null);
      assert.match(lines.join('\n'), message);
    };
    // Only others' artifacts: a settled answer.
    const none = github();
    none.gh.artifacts.length = 0;
    none.gh.crowd(NAME, FILE, 1, NOW_MS - HOUR);
    await nothing(none, /^first-solutions: no earlier run left an output to take over$/);
    assert.deepEqual(none.downloads, []);
    // Reads that fail: the listing, the run, the download.
    for (const fail of [/\/actions\/artifacts\?/, /\/runs\/1000$/]) {
      const g = github();
      g.gh.fail = fail;
      await nothing(g, /^::warning::first-solutions: could not look for an earlier run to take over: .*HTTP 500/);
      assert.deepEqual(g.downloads, []);
    }
    await nothing(github({ files: () => { throw new Error('no artifact'); } }), /could not look for an earlier run to take over: no artifact/);
    // An output that is not what the collector writes, a file over its cap, a chunk that is not in its Release.
    const future = { ...output('r1000-1'), 'cursor.json': JSON.stringify({ schema: 1, sources: { usgs: { ...newSourceCursor(), done: [['2000-01-01', '9999-12-31']] } } }) };
    await nothing(github({ files: () => future }), /^::warning::first-solutions: nothing to take over from run r1000-1: its cursor of usgs is not valid: done$/);
    const large = { ...output('r1000-1'), 'summary.json': ' '.repeat(ADOPTED_FILE_CAPS['summary.json'] + 1) };
    await nothing(github({ files: () => large }), /summary\.json of run 1000 has 1048577 bytes, over 1048576/);
    await nothing(github({ bytes: 99 }), /is not in its Release with 100 bytes/);
  } finally {
    console.log = log;
  }
});

test('adoption: first-solutions.yml keeps its output as long as the search for it looks back', () => {
  const yml = readFileSync(join(import.meta.dirname, '..', '.github', 'workflows', 'first-solutions.yml'), 'utf8');
  assert.match(yml, new RegExp(`name: first-solutions-out\\n(?: {10,}.*\\n)*? {10}retention-days: ${ADOPT_RETENTION_DAYS}\\n`));
});

// --- chunks and the merged answer --------------------------------------------------------------------------------------

test('chunks: one gzip NDJSON per event month, records in (day, id) order, named by the run', () => {
  const st0n = parseComcatSuperseded(fixture('comcat-superseded-us7000st0n.json'), base('usgs', 'us7000st0n', '2026-06-15'));
  const tgl2 = parseComcatSuperseded(fixture('comcat-superseded-us7000tgl2.json'), base('usgs', 'us7000tgl2', '2026-09-11'));
  const keq3 = parseComcatSuperseded(fixture('comcat-superseded-us7000keq3.json'), base('usgs', 'us7000keq3', '2026-06-01'));
  const chunks = buildChunks('usgs', [tgl2, st0n, keq3], 'r1-1');
  assert.deepEqual(chunks.map((c) => [c.line.asset, c.line.records, c.line.days]), [
    ['fs-usgs-2026-06-r1-1.ndjson.gz', 2, ['2026-06-01', '2026-06-15']],
    ['fs-usgs-2026-09-r1-1.ndjson.gz', 1, ['2026-09-11', '2026-09-11']],
  ]);
  const lines = gunzipSync(chunks[0]!.body).toString('utf8').trim().split('\n').map((l) => JSON.parse(l) as FirstSolutionRecord);
  assert.deepEqual(lines.map((r) => r.provider_event_id), ['us7000keq3', 'us7000st0n']);
  assert.equal(buildChunks('usgs', [st0n, keq3], 'r1-1')[0]!.line.sha256, chunks[0]!.line.sha256, 'deterministic');
});

test('index: records of one report merge (versions united, later collection wins); ComCat aliases find the record', () => {
  const a = parseComcatSuperseded(fixture('comcat-superseded-us7000keq3.json'), base('usgs', 'us7000keq3', '2023-07-10'));
  const b: FirstSolutionRecord = { ...a, versions: a.versions.slice(0, 2), collected: '2026-09-01T00:00:00.000Z' };
  const m = mergeRecords(b, a);
  assert.equal(m.versions.length, 8);
  assert.equal(m.collected, COLLECTED);
  const idx = new FirstSolutionIndex();
  idx.add(b);
  idx.add(a);
  assert.equal(idx.get('usgs', 'pt23191050')!.provider_event_id, 'us7000keq3');
  assert.equal(idx.get('usgs', 'us7000keq3')!.versions.length, 8);
  const missing: FirstSolutionRecord = { ...a, versions: [], missing: 'http 404', collected: '2026-10-02T00:00:00.000Z' };
  assert.equal(mergeRecords(a, missing).missing, undefined, 'a record with versions beats a later miss');
});

const LOG = fixture('first-solutions-log-2026-09-11.ndjson').trim().split('\n').map((l) => JSON.parse(l) as Observation);

test('earliest: us7000tgl2 — ComCat published its origin at 12:11:58, five minutes before the feed first held it', () => {
  const log = new FirstObservationIndex();
  for (const l of LOG) log.add(l);
  const side = new FirstSolutionIndex();
  side.add(parseComcatSuperseded(fixture('comcat-superseded-us7000tgl2.json'), base('usgs', 'us7000tgl2', '2026-09-11')));
  const seen = log.lookup('usgs:us7000tgl2')!.reports.find((r) => r.provider === 'usgs')!;
  const r = earliestReport('usgs', 'us7000tgl2', seen, side);
  assert.deepEqual(r.first_published, { at: '2026-09-11T12:11:58.040Z', provenance: 'provider version history' });
  assert.deepEqual([r.first_solution!.mag, r.first_solution!.magType, r.first_solution!.source], [5.9, 'mww', 'us']);
  assert.equal(r.feed_first_seen!.ingest_time, '2026-09-11T12:16:45.423Z');
  // Without the history, the log's first line is the answer.
  assert.deepEqual(earliestReport('usgs', 'us7000tgl2', seen, new FirstSolutionIndex()).first_solution!.provenance, 'first seen by the feed');
});

test('earliest: GeoNet 2026p685142 — the history starts 4 min before the feed saw the first "best" version', () => {
  const log = new FirstObservationIndex();
  for (const l of LOG) log.add(l);
  const side = new FirstSolutionIndex();
  side.add(parseGeonetHistory(geonetBody, base('geonet', '2026p685142', '2026-09-11')));
  const seen = log.lookup('geonet:2026p685142')!.reports[0]!;
  const r = earliestReport('geonet', '2026p685142', seen, side);
  assert.equal(r.first_solution!.at, '2026-09-11T12:07:02.655Z');
  assert.equal(r.first_solution!.status, 'automatic');
  assert.equal(r.provider_history!.first_non_automatic!.published, '2026-09-11T12:09:37.676Z');
  assert.deepEqual([seen.lat, seen.lon, seen.mag], [-5.412, 126.693, 6], 'the feed first held the first best version (12:09:37) at 12:11:51');
});

test('earliest: the feed wins when its first sight precedes every retained version; creation time comes first where earlier', () => {
  const side = new FirstSolutionIndex();
  side.add(parseComcatSuperseded(fixture('comcat-superseded-us7000tgl2.json'), base('usgs', 'us7000tgl2', '2026-09-11')));
  const seen = {
    provider: 'usgs', provider_event_id: 'us7000tgl2', seq: 1, ingest_time: '2026-09-11T12:05:00.000Z', provider_updated: null,
    event_time: '2026-09-11T11:56:20.000Z', lat: -7.3, lon: 128.9, depth: 10, mag: 6.2, magType: 'mww', place: null, status: 'automatic', lag_seconds: 520,
  };
  const r = earliestReport('usgs', 'us7000tgl2', seen, side);
  assert.deepEqual([r.first_solution!.provenance, r.first_solution!.at, r.first_solution!.mag], ['first seen by the feed', '2026-09-11T12:05:00.000Z', 6.2]);

  const g = new FirstSolutionIndex();
  g.add(parseQuakemlAllOrigins(fixture('geofon-allorigins-2026-09-11T1150.xml'), 'geofon', '2026-09-11', COLLECTED, lastSegment)[0]!);
  const gr = earliestReport('geofon', 'gfz2026rvdx', null, g);
  assert.deepEqual(gr.first_published, { at: '2026-09-11T12:00:42.683Z', provenance: 'provider event creation time' });
  assert.equal(gr.first_solution!.at, '2026-09-11T12:14:24.251Z', 'the first values GEOFON still keeps');
});

test('earliest: NCEDC reads its history from the ComCat event of its id, through the nc origins', () => {
  const side = new FirstSolutionIndex();
  side.add(parseComcatSuperseded(fixture('comcat-superseded-nc75143581.json'), base('usgs', 'nc75143581', '2025-03-06')));
  const r = earliestReport('ncedc', '75143581', null, side);
  assert.equal(r.provider_history!.via, 'usgs:nc75143581');
  assert.deepEqual([r.first_solution!.source, r.first_solution!.at, r.first_solution!.status], ['nc', '2025-03-06T01:02:46.940Z', 'automatic']);
  assert.equal(earliestReport('scedc', '75143581', null, side).provider_history, null, 'no ComCat record of ci75143581');
});

// --- deep history (PF-5j editions before the 3-year layer) -------------------------------------------------------------

const edition = (period: string, n: number, builtFrom: string[], days: string[] = [`${period}-01`]): DeepEdition => ({
  period,
  edition: n,
  tag: `history-${period.slice(0, 4)}`,
  asset: `events-${period}.e${n}.tar.zst`,
  days,
  built_from: builtFrom,
});

test('deep: the walk reaches back over the months built from the boundary without a gap, current = highest edition', () => {
  assert.deepEqual(deepHistory(null), { boundary: null, current: new Map(), start: null });
  const d = deepHistory({
    boundary: '2023-07-06',
    editions: [edition('2023-07', 1, ['raw-usgs-2023-07.ndjson.zst']), edition('2023-06', 1, ['raw-usgs-2023-06.ndjson.zst']), edition('2023-06', 2, ['raw-usgs-2023-06.ndjson.zst', 'raw-emsc-2023-06.ndjson.zst']), edition('2023-04', 1, [])],
  });
  assert.equal(d.start, '2023-06-01', '2023-05 is not built yet: 2023-04 is not reachable');
  assert.equal(d.current.get('2023-06')!.edition, 2);
  assert.equal(deepHistory({ boundary: '2023-07-06', editions: [edition('2023-06', 1, [])] }).start, null, 'the boundary month itself first');
  assert.equal(deepKey('usgs', d.current.get('2023-06')!), 'raw-usgs-2023-06.ndjson.zst');
  assert.equal(deepKey('geofon', d.current.get('2023-06')!), '');
});

test('deep: a month whose edition has other raw assets of the source is re-opened; others stay done', () => {
  const d = deepHistory({ boundary: '2023-07-06', editions: [edition('2023-07', 1, ['raw-usgs-2023-07.ndjson.zst']), edition('2023-06', 2, ['raw-usgs-2023-06.g2.ndjson.zst'])] });
  const cur: SourceCursor = { ...newSourceCursor(), done: [['2023-06-01', '2026-09-20']], deep: { '2023-07': 'raw-usgs-2023-07.ndjson.zst', '2023-06': 'raw-usgs-2023-06.ndjson.zst' } };
  assert.deepEqual(reopenChangedDeepMonths('usgs', cur, d), ['2023-06']);
  assert.deepEqual(cur.done, [['2023-07-01', '2026-09-20']]);
  assert.deepEqual(cur.deep, { '2023-07': 'raw-usgs-2023-07.ndjson.zst' });
  assert.deepEqual(reopenChangedDeepMonths('usgs', cur, d), [], 'nothing else changed');
  const c2: SourceCursor = { ...newSourceCursor(), done: [['2023-07-01', '2023-07-31']], deep: { '2023-07': '' } };
  reopenChangedDeepMonths('usgs', c2, d);
  assert.deepEqual(c2.done, [['2023-07-06', '2023-07-31']], 'only the deep days of the boundary month');
  unmarkRange(c2, '2023-07-10', '2023-07-12');
  assert.deepEqual(c2.done, [['2023-07-06', '2023-07-09'], ['2023-07-13', '2023-07-31']]);
});

test('deep: partitions before the boundary come from the current edition; the lane records which raw assets it read', async () => {
  const d = deepHistory({ boundary: '2023-07-06', editions: [edition('2023-07', 3, ['raw-geonet-2023-07.ndjson.zst'], ['2023-07-02'])] });
  const downloads: string[] = [];
  const reader = new PartitionReader(
    mkdtempSync(join(tmpdir(), 'efd-fs-test-')),
    [],
    (e, dir) => {
      downloads.push(`${e.tag}/${e.asset}`);
      writeFileSync(join(dir, '02.ndjson'), partitionLine('geonet', ['2023p500000']) + '\n');
    },
    d,
  );
  assert.equal(await reader.dayText('2023-07-01'), '', 'a day the edition has no file of');
  assert.match(await reader.dayText('2023-07-02'), /2023p500000/);
  assert.match(await reader.dayText('2023-07-02'), /2023p500000/);
  assert.deepEqual(downloads, ['history-2023/events-2023-07.e3.tar.zst'], 'downloaded once');
  assert.equal(await reader.dayText('2023-07-10'), '', 'the 3-year layer is not read from the edition');
  reader.close();

  const cur = newSourceCursor();
  const ctx = laneCtx({ '2023-07-02': partitionLine('ingv', ['i1']) }, () => ({ status: 200, body: fixture('ingv-allorigins-41883962.xml'), retryAfterMs: null }), {
    days: ['2023-07-02', '2023-07-10'],
    deepKeyOf: (p, day) => (day < '2023-07-06' ? deepKey(p, d.current.get(day.slice(0, 7))!) : null),
  });
  const res = await runLane(source('ingv'), cur, ctx);
  assert.deepEqual(res.daysDone, ['2023-07-02', '2023-07-10']);
  assert.deepEqual(cur.deep, { '2023-07': '' }, 'no INGV raw asset in that edition yet');
});

test('firstSolutionsLimits: blank budget_minutes is 30 min; a typo, 0 or a fraction stops the run naming the variable', () => {
  assert.deepEqual(firstSolutionsLimits({}), { budgetMs: 1_800_000, minIntervalMs: 1000 });
  assert.deepEqual(firstSolutionsLimits({ FIRST_SOLUTIONS_BUDGET_MIN: '  ' }), { budgetMs: 1_800_000, minIntervalMs: 1000 });
  assert.equal(firstSolutionsLimits({ FIRST_SOLUTIONS_BUDGET_MIN: '20' }).budgetMs, 1_200_000);
  assert.equal(firstSolutionsLimits({ FIRST_SOLUTIONS_BUDGET_MIN: '20', FIRST_SOLUTIONS_BUDGET_MS: '5000' }).budgetMs, 1_200_000, 'minutes win over ms');
  assert.equal(firstSolutionsLimits({ FIRST_SOLUTIONS_BUDGET_MS: '90000' }).budgetMs, 90_000);
  for (const bad of ['2O', '0', '1.5']) {
    assert.throws(() => firstSolutionsLimits({ FIRST_SOLUTIONS_BUDGET_MIN: bad }), /FIRST_SOLUTIONS_BUDGET_MIN/, bad);
  }
  assert.throws(() => firstSolutionsLimits({ FIRST_SOLUTIONS_BUDGET_MS: 'x' }), /FIRST_SOLUTIONS_BUDGET_MS/);
  assert.equal(firstSolutionsLimits({ FIRST_SOLUTIONS_MIN_INTERVAL_MS: '500' }).minIntervalMs, 1000, 'raised to 1 s, as before');
  assert.equal(firstSolutionsLimits({ FIRST_SOLUTIONS_MIN_INTERVAL_MS: '2500' }).minIntervalMs, 2500);
  assert.throws(() => firstSolutionsLimits({ FIRST_SOLUTIONS_MIN_INTERVAL_MS: 'x' }), /FIRST_SOLUTIONS_MIN_INTERVAL_MS/, 'garbage no longer turns pacing off');
});

// Storage phase 3: the event map is never read as empty. A data checkout without one (no day files, no generation)
// fails the lane on the first day it asks for; that day is never recorded as collected for want of reports.
test('lane: a missing event map stops the lane on its first unfrozen day instead of finishing the day empty', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fs-no-map-'));
  const unfrozen = unfrozenFromEventMap(root, Date.parse('2026-07-10T12:00:00Z'));
  assert.throws(() => unfrozen.text('2026-07-04'), /refusing to read it as empty/);
  const cur = newSourceCursor();
  const res = await runLane(source('geonet'), cur, laneCtx({}, () => ({ status: 200, body: geonetBody, retryAfterMs: null }), { partitions: { dayText: async (d) => unfrozen.text(d) } }));
  assert.match(res.error ?? '', /^partition 2026-07-04: event map: .*refusing to read it as empty/);
  assert.deepEqual([res.daysDone, cur.done, res.requests], [[], [], 0]);
});

// --- answers over the cap ----------------------------------------------------------------------------------------------

const tooLarge = (): never => {
  throw new AnswerTooLargeError('body over 8388608 bytes: the host answered, the read was stopped');
};

test('lane: day source — a day answering over the cap is asked once a run and recorded as missing by the third', async () => {
  const days = { '2026-07-04': partitionLine('geofon', ['gfz2026big1', 'gfz2026big2']), '2026-07-03': partitionLine('geofon', ['gfz2026rvdx']) };
  const geofonDay = fixture('geofon-allorigins-2026-09-11T1150.xml');
  const cur = newSourceCursor();
  const ctx = laneCtx(days, (url) => (url.includes('starttime=2026-07-04') ? tooLarge() : { status: 200, body: geofonDay, retryAfterMs: null }));
  assert.equal(TOO_LARGE_RETRIES, 3);
  for (let run = 1; run < TOO_LARGE_RETRIES; run++) {
    const res = await runLane(source('geofon'), cur, ctx);
    assert.equal(res.requests, 1);
    assert.equal(res.records.length, 0);
    assert.deepEqual(cur.pending, { day: '2026-07-04', offset: 0, tooLarge: run });
    assert.match(res.error!, new RegExp(`2026-07-04: body over .*asked again next run \\(${run}/3\\)`));
  }
  const last = await runLane(source('geofon'), cur, ctx);
  assert.equal(last.error, null);
  assert.deepEqual(last.records.map((r) => [r.provider_event_id, r.missing ?? null]), [
    ['gfz2026big1', 'answer too large'],
    ['gfz2026big2', 'answer too large'],
    ['gfz2026rvdx', null],
  ]);
  assert.deepEqual(cur.done, [['2026-07-01', '2026-07-04']]);
  assert.equal(cur.pending, undefined);
});

test('lane: day source — a last day with content that now answers over the cap still shows the node is up', async () => {
  const cur: SourceCursor = { ...newSourceCursor(), contentDay: '2026-06-30' };
  const ctx = laneCtx({ '2026-07-04': partitionLine('geofon', ['gfz2026gone']) }, (url) => (url.includes('starttime=2026-06-30') ? tooLarge() : { status: 204, body: '', retryAfterMs: null }));
  const res = await runLane(source('geofon'), cur, ctx);
  assert.equal(res.error, null);
  assert.deepEqual(res.records.map((r) => r.missing), ['http 204']);
});

test('lane: one-event source — the third run records the report over the cap as missing and collects the next one', async () => {
  const days = { '2026-07-04': partitionLine('usgs', ['u1', 'u2', 'u3']) };
  const body = fixture('comcat-superseded-us7000st0n.json');
  const cur = newSourceCursor();
  const ctx = laneCtx(days, (url) => (url.includes('eventid=u2&') ? tooLarge() : { status: 200, body, retryAfterMs: null }));
  const first = await runLane(source('usgs'), cur, ctx);
  assert.equal(first.records.length, 1);
  assert.equal(first.requests, 2, 'u1 once, u2 once');
  assert.deepEqual(cur.pending, { day: '2026-07-04', offset: 1, tooLarge: 1, tooLargeId: 'u2' });
  assert.match(first.error!, /usgs:u2: body over .*asked again next run \(1\/3\)/);
  // A run that ends before it reaches the report keeps the count.
  await runLane(source('usgs'), cur, { ...ctx, deadlineMs: 0 });
  assert.deepEqual(cur.pending, { day: '2026-07-04', offset: 1, tooLarge: 1, tooLargeId: 'u2' });
  await runLane(source('usgs'), cur, ctx);
  assert.deepEqual(cur.pending, { day: '2026-07-04', offset: 1, tooLarge: 2, tooLargeId: 'u2' });
  const third = await runLane(source('usgs'), cur, ctx);
  assert.equal(third.error, null);
  assert.equal(third.records.length, 2);
  assert.deepEqual([third.records[0]!.provider_event_id, third.records[0]!.missing], ['u2', 'answer too large']);
  assert.ok(third.records[1]!.versions.length > 0, 'u3 is collected');
  assert.deepEqual(cur.done, [['2026-07-01', '2026-07-04']]);
  assert.equal(cur.pending, undefined);
});

test('lane: a day of 150,000 reports is recorded', async () => {
  const ids = Array.from({ length: 150_000 }, (_, i) => `g${i}`);
  const ctx = laneCtx({ '2026-07-04': partitionLine('geofon', ids) }, () => ({ status: 200, body: '<quakeml><eventParameters/></quakeml>', retryAfterMs: null }));
  const res = await runLane(source('geofon'), newSourceCursor(), ctx);
  assert.equal(res.error, null);
  assert.equal(res.records.length, ids.length);
});

// --- one lane's failure, the run's time, very large answers ----------------------------------------------------------

test('lane: one-event source — a stored id that is not well-formed text is recorded as missing and the next is asked', async () => {
  const days = { '2026-07-04': partitionLine('usgs', ['u1', 'u2\ud800', 'u3']) };
  const cur = newSourceCursor();
  const ctx = laneCtx(days, () => ({ status: 200, body: fixture('comcat-superseded-us7000st0n.json'), retryAfterMs: null }));
  const res = await runLane(source('usgs'), cur, ctx);
  assert.equal(res.error, null);
  assert.deepEqual(res.records.map((r) => [r.provider_event_id, r.missing ?? null]), [
    ['u1', null],
    ['u2\ud800', 'id is not well-formed text'],
    ['u3', null],
  ]);
  assert.equal(res.requests, 2, 'no request for it');
  assert.deepEqual(cur.done, [['2026-07-01', '2026-07-04']]);
});

test('lane: a streak of missing answers with such an id inside it drops the whole streak and no earlier record', async () => {
  const gone = Array.from({ length: GONE_STREAK_LIMIT + 5 }, (_, i) => `b${String(i).padStart(3, '0')}`);
  const cur = newSourceCursor();
  const ctx = laneCtx({ '2026-07-04': partitionLine('usgs', ['a0', 'b010\ud800', ...gone]) }, (url) =>
    url.includes('eventid=a0&') ? { status: 200, body: fixture('comcat-superseded-us7000st0n.json'), retryAfterMs: null } : { status: 404, body: '', retryAfterMs: null },
  );
  const res = await runLane(source('usgs'), cur, ctx);
  assert.match(res.error ?? '', /answers in a row without the event/);
  assert.deepEqual(res.records.map((r) => r.provider_event_id), ['a0']);
  assert.deepEqual(cur.pending, { day: '2026-07-04', offset: 1 });
});

test('lanes: a lane that throws keeps its cursor and reports the error; the other lanes get their chunks', async () => {
  // GeoNet's lane finishes a day without reports and then throws building a request; GEOFON's throws packing its
  // records (a stored id that cannot be compared); USGS's goes through.
  const geofonOdd = JSON.stringify({ type: 'Feature', id: 'efd_odd', properties: { feed: { provenance: [{ provider: 'geofon', native_id: { toString: 0, valueOf: 0 } }] } } });
  const days = { '2026-07-03': `${partitionLine('geonet', ['g1'])}\n${partitionLine('usgs', ['u1'])}\n${geofonOdd}` };
  const geonet: HistorySource = {
    ...source('geonet'),
    url: () => {
      throw new Error('no address for this report');
    },
  };
  const ctx = laneCtx(days, (url) =>
    url.includes('starttime=')
      ? { status: 200, body: fixture('geofon-allorigins-2026-09-11T1150.xml'), retryAfterMs: null }
      : { status: 200, body: fixture('comcat-superseded-us7000st0n.json'), retryAfterMs: null },
  );
  const cursor = newCursor();
  const before = new Map<string, string>();
  for (const p of ['geonet', 'geofon', 'usgs']) {
    cursor.sources[p] = newSourceCursor();
    before.set(p, JSON.stringify(cursor.sources[p]));
  }
  const lanes = await runLanes([geonet, source('geofon'), source('usgs')], cursor, before, ctx, 'r1-1');
  assert.deepEqual(lanes.map((l) => [l.res.provider, l.res.records.length, l.chunks.length]), [
    ['geonet', 0, 0],
    ['geofon', 0, 0],
    ['usgs', 1, 1],
  ]);
  assert.equal(lanes[0]!.res.error, 'no address for this report');
  assert.ok(lanes[1]!.res.error, 'the packing error is the lane\'s own');
  for (const p of ['geonet', 'geofon']) assert.equal(JSON.stringify(cursor.sources[p]), before.get(p), p);
  assert.deepEqual(cursor.sources['usgs']!.done, [['2026-07-01', '2026-07-04']]);
  noteLaneRun(cursor.sources['geonet']!, lanes[0]!.res, COLLECTED);
  assert.deepEqual([cursor.sources['geonet']!.failures, cursor.sources['geonet']!.lastError], [1, 'no address for this report']);
});

const manyEvents = (n: number): string => `<quakeml><eventParameters>${Array.from({ length: n }, (_, i) => `<event publicID="x/e${i}"/>`).join('')}</eventParameters></quakeml>`;

test('lanes: a day answer with too many events counts as over its cap, for its own lane only', async () => {
  const body = manyEvents(200_000);
  assert.ok(MAX_DAY_EVENTS < 200_000);
  const days = { '2026-07-04': `${partitionLine('geofon', ['gfz2026big'])}\n${partitionLine('knmi', ['knmi2025evlc'])}` };
  const ctx = laneCtx(days, (url) => ({ status: 200, body: url.includes('geofon') ? body : fixture('knmi-allorigins-2025-03-10.xml'), retryAfterMs: null }));
  const cursor = newCursor();
  const before = new Map<string, string>();
  for (const p of ['geofon', 'knmi']) {
    cursor.sources[p] = newSourceCursor();
    before.set(p, JSON.stringify(cursor.sources[p]));
  }
  const lanes = await runLanes([source('geofon'), source('knmi')], cursor, before, ctx, 'r1-1');
  assert.equal(lanes[0]!.res.error, `2026-07-04: over ${MAX_DAY_EVENTS} events in the day answer; asked again next run (1/${TOO_LARGE_RETRIES})`);
  assert.equal(lanes[0]!.res.records.length, 0);
  assert.deepEqual(cursor.sources['geofon']!.pending, { day: '2026-07-04', offset: 0, tooLarge: 1 });
  assert.equal(cursor.sources['geofon']!.contentDay, undefined);
  assert.equal(lanes[1]!.res.error, null);
  assert.deepEqual(lanes[1]!.chunks.map((c) => c.line.records), [1]);
  await runLane(source('geofon'), cursor.sources['geofon']!, ctx);
  const third = await runLane(source('geofon'), cursor.sources['geofon']!, ctx);
  assert.equal(third.error, null);
  assert.deepEqual(third.records.map((r) => [r.provider_event_id, r.missing]), [['gfz2026big', 'answer too large']]);
  assert.deepEqual(cursor.sources['geofon']!.done, [['2026-07-01', '2026-07-04']]);
});

test('lane: a lane takes no further day once it holds MAX_RECORDS_PER_LANE records, and counts no failure', async () => {
  const ids = (from: number, n: number): string => partitionLine('geofon', Array.from({ length: n }, (_, i) => `g${from + i}`));
  const days = { '2026-07-04': ids(0, 150_000), '2026-07-03': ids(200_000, MAX_RECORDS_PER_LANE - 150_000), '2026-07-02': ids(900_000, 1) };
  const cur: SourceCursor = { ...newSourceCursor(), failures: 3 };
  const res = await runLane(source('geofon'), cur, laneCtx(days, () => ({ status: 200, body: '<quakeml><eventParameters/></quakeml>', retryAfterMs: null })));
  assert.equal(res.error, null);
  assert.equal(res.records.length, MAX_RECORDS_PER_LANE);
  assert.equal(res.recordCapAt, '2026-07-02');
  assert.deepEqual(cur.done, [['2026-07-03', '2026-07-04']]);
  noteLaneRun(cur, res, COLLECTED);
  assert.equal(cur.failures, 0);
});

/** A lane context on its own clock, with the pauses it waited. */
function timedCtx(days: Record<string, string>, deadlineMs: number, get: (url: string) => HttpAnswer): LaneContext & { waits: number[]; calls: string[] } {
  const c = clock();
  const waits: number[] = [];
  const wait = async (ms: number): Promise<void> => {
    waits.push(ms);
    await c.wait(ms);
  };
  const calls: string[] = [];
  const base = laneCtx(days, get);
  return {
    ...base,
    deadlineMs,
    now: c.now,
    wait,
    pacer: new Pacer(1000, c.now, c.wait),
    get: async (url) => {
      calls.push(url);
      c.advance(100);
      return get(url);
    },
    waits,
    calls,
  };
}

const busy: HttpAnswer = { status: 429, body: '', retryAfterMs: 120_000 };

test('lane: a retry pause that would end after the run\'s budget is not waited; no failure, and the report stays pending', async () => {
  const days = { '2026-07-04': partitionLine('usgs', ['u1', 'u2']) };
  const ok: HttpAnswer = { status: 200, body: fixture('comcat-superseded-us7000st0n.json'), retryAfterMs: null };
  const cur = newSourceCursor();
  const ctx = timedCtx(days, 60_000, (url) => (url.includes('eventid=u2&') ? busy : ok));
  const res = await runLane(source('usgs'), cur, ctx);
  assert.deepEqual(ctx.waits, []);
  assert.deepEqual([res.error, res.outOfTime, res.requests, res.records.length], [null, true, 2, 1]);
  assert.deepEqual(cur.pending, { day: '2026-07-04', offset: 1 });
  noteLaneRun(cur, res, COLLECTED);
  assert.equal(cur.failures, 0);
  // Stopped before any report: the failures counted so far stay as they were.
  const failing: SourceCursor = { ...newSourceCursor(), failures: 5, lastError: 'HTTP 503' };
  const none = await runLane(source('usgs'), failing, timedCtx(days, 60_000, () => busy));
  noteLaneRun(failing, none, COLLECTED);
  assert.deepEqual([failing.failures, failing.lastError, failing.requests, failing.pending], [5, 'HTTP 503', 1, { day: '2026-07-04', offset: 0 }]);
});

test('lane: day source — the day query and the check of the last day with content stop at the budget too', async () => {
  const days = { '2026-07-04': partitionLine('geofon', ['gfz2026gone']) };
  for (const get of [(): HttpAnswer => busy, (url: string): HttpAnswer => (url.includes('starttime=2026-06-30') ? busy : { status: 204, body: '', retryAfterMs: null })]) {
    const cur: SourceCursor = { ...newSourceCursor(), contentDay: '2026-06-30', pending: { day: '2026-07-04', offset: 0, empty: 1 } };
    const ctx = timedCtx(days, 60_000, get);
    const res = await runLane(source('geofon'), cur, ctx);
    assert.deepEqual(ctx.waits, []);
    assert.deepEqual([res.error, res.outOfTime, res.records.length, res.daysDone.length], [null, true, 0, 0]);
    assert.deepEqual(cur.pending, { day: '2026-07-04', offset: 0, empty: 1 });
  }
});

test('fetch: no retry starts after the run\'s deadline, also when a pause ran long', async () => {
  const c = clock();
  const pacer = new Pacer(1000, c.now, c.wait);
  let asked = 0;
  const get = async (): Promise<HttpAnswer> => {
    asked++;
    return { status: 503, body: '', retryAfterMs: null };
  };
  const src = { timeoutMs: 1, accept: '*/*', unit: 'event' as const };
  const slow = async (): Promise<void> => c.advance(20_000);
  assert.deepEqual(await fetchPolitely('https://h.example/a', src, pacer, get, slow, { deadlineMs: 10_000, now: c.now }), { kind: 'budget', attempts: 1 });
  assert.equal(asked, 1);
  // A first attempt is made even when the deadline has passed.
  assert.deepEqual(await fetchPolitely('https://h.example/b', src, pacer, get, c.wait, { deadlineMs: 0, now: c.now }), { kind: 'budget', attempts: 1 });
  assert.equal(asked, 2);
});

// --- QuakeML of many origins ---------------------------------------------------------------------------------------------

/** One event of `n` origins and `n` magnitudes, every id distinct or one shared by all. */
function wideEvent(n: number, shared: boolean, i = 0): string {
  const id = (k: number): string => (shared ? 'o' : `o${k}`);
  const origins = Array.from({ length: n }, (_, k) => `<origin publicID="${id(k)}"><creationInfo><creationTime>2026-07-04T00:00:00Z</creationTime></creationInfo></origin>`).join('');
  const mags = Array.from({ length: n }, (_, k) => `<magnitude publicID="m${k}"><originID>${id(k)}</originID></magnitude>`).join('');
  return `<event publicID="x/e${i}"><preferredMagnitudeID>m${n - 1}</preferredMagnitudeID>${origins}${mags}</event>`;
}
const quakeml = (events: string): string => `<quakeml><eventParameters>${events}</eventParameters></quakeml>`;
const parseWide = (body: string): FirstSolutionRecord[] => parseQuakemlAllOrigins(body, 'geofon', '2026-07-04', COLLECTED, lastSegment);
function within2s<T>(run: () => T): T {
  const from = performance.now();
  const out = run();
  const ms = performance.now() - from;
  assert.ok(ms < 2_000, `took ${Math.round(ms)} ms`);
  return out;
}

test('quakeml: events of the most origins and magnitudes parse in time that grows with their number', () => {
  for (const shared of [false, true]) {
    const body = quakeml([0, 1, 2].map((i) => wideEvent(MAX_EVENT_SOLUTIONS, shared, i)).join(''));
    const recs = within2s(() => parseWide(body));
    assert.deepEqual(recs.map((r) => r.undated), [MAX_EVENT_SOLUTIONS, MAX_EVENT_SOLUTIONS, MAX_EVENT_SOLUTIONS]);
  }
  // Many origins of one publicID, and one magnitude of many elements.
  const origins = '<origin publicID="o"><creationInfo><creationTime>2026-07-04T00:00:00Z</creationTime></creationInfo></origin>'.repeat(MAX_EVENT_SOLUTIONS);
  const heavy = quakeml(`<event publicID="x/e">${origins}<magnitude><originID>o</originID>${'<c/>'.repeat(200_000)}<type>Mw</type></magnitude></event>`);
  within2s(() => parseWide(heavy));
});

test('quakeml: an event with more origins or magnitudes than the limit is an unreadable answer', () => {
  for (const shared of [false, true]) {
    const body = quakeml(wideEvent(50_000, shared));
    within2s(() => assert.throws(() => parseWide(body), /over 10000 origins or magnitudes/));
  }
  const magnitudes = quakeml(`<event publicID="x/e">${'<magnitude/>'.repeat(MAX_EVENT_SOLUTIONS + 1)}</event>`);
  assert.throws(() => parseWide(magnitudes), /over 10000 origins or magnitudes/);
});

test('quakeml: an origin takes the preferred magnitude, else its first of that type, else its first', () => {
  const origin = (id: string, minute: number): string =>
    `<origin publicID="${id}"><time><value>2026-07-04T00:00:00Z</value></time><latitude><value>1</value></latitude><longitude><value>2</value></longitude><creationInfo><creationTime>2026-07-04T00:0${minute}:00Z</creationTime></creationInfo></origin>`;
  const mag = (id: string, originId: string, type: string, value: number): string =>
    `<magnitude publicID="${id}"><originID>${originId}</originID><type>${type}</type><mag><value>${value}</value></mag></magnitude>`;
  const [r] = parseWide(
    quakeml(
      `<event publicID="x/e"><preferredMagnitudeID>p</preferredMagnitudeID>${origin('a', 1)}${origin('b', 2)}${origin('c', 3)}${origin('d', 4)}` +
        `${mag('1', 'a', 'mb', 1)}${mag('2', 'a', 'Mw', 2)}${mag('p', 'a', 'Mw', 3)}${mag('3', 'b', 'mb', 4)}${mag('4', 'b', 'Mw', 5)}${mag('5', 'b', 'Mw', 6)}${mag('6', 'c', 'ML', 7)}${mag('7', 'c', 'mb', 8)}</event>`,
    ),
  );
  assert.deepEqual(r!.versions.map((v) => [v.mag, v.magType]), [[3, 'Mw'], [5, 'Mw'], [7, 'ML'], [null, null]]);
});
