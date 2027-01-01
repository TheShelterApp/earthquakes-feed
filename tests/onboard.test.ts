import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { dataPaths } from '../src/config.js';
import { loadEventMap, nodeToFeature, saveEventMap } from '../src/bitemporal.js';
import { emptyGeneration, liveFloor, writeGeneration } from '../src/event-map-store.js';
import { Resolver } from '../src/dedup.js';
import { ONBOARD_WARN_FAILURES, onboardStep } from '../src/onboard.js';
import type { EventNode, ProviderConfig, RawObs } from '../src/types.js';
import type { WindowOutcome } from '../src/providers.js';

const cfg = (id: string, priority: number): ProviderConfig =>
  ({ id, priority, adapter: 'fdsn', license: 'x', attribution: id.toUpperCase(), doi: null } as ProviderConfig);
const ALL = [cfg('usgs', 0), cfg('emsc', 1)];

const NOW = Date.parse('2026-07-05T12:00:00Z');
const raw = (over: Partial<RawObs>): RawObs => ({
  provider: 'usgs', providerEventId: 'x', eventTimeMs: 0, providerUpdatedMs: null, status: 'reviewed',
  lat: 38.1, lon: 21.9, depth: 10, mag: 4.5, magType: 'ml', place: 'Greece', knownAliasIds: [], fields: {}, ...over,
});

function seedEventMap(root: string): void {
  // One USGS event ~5 days ago (inside the recent window [liveDay, now-2d]).
  const map = new Map<string, EventNode>();
  const r = new Resolver(map, new Map([['usgs', 0], ['emsc', 1]]), new Map(ALL.map((p) => [p.id, p])), NOW);
  r.ingest(raw({ provider: 'usgs', providerEventId: 'us1', eventTimeMs: Date.parse('2026-06-30T10:00:00Z') }), '2026-06-30T10:05:00Z');
  saveEventMap(root, map);
  mkdirSync(dataPaths(root).indexDir, { recursive: true });
  writeFileSync(dataPaths(root).head, JSON.stringify({ seq: 100, ingest_time: '2026-06-30T10:05:00Z' }) + '\n');
  // A fresh branch's first aggregate run (storage phase 3b): the empty generation scripts/bootstrap-data-branch.sh
  // writes, the map saved before persist names its days, so the live floor is the checkout's oldest day.
  writeGeneration(root, emptyGeneration());
}

test('onboard: bootstrap seeds a source whose live lookback reaches the live floor as onboarded (no gap-fill)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-onb-'));
  try {
    // The floor is today's start, inside every 2-day lookback.
    const res = await onboardStep(root, ALL, ALL, '2026-07-05', NOW, '2026-07-05T12:00:00Z', async () => {
      throw new Error('must not fetch on bootstrap');
    });
    assert.equal(res.bootstrapped, true);
    const st = JSON.parse(readFileSync(dataPaths(root).onboardCursor, 'utf8'));
    assert.deepEqual(st.onboarded.sort(), ['emsc', 'usgs']);
    assert.deepEqual(st.pending, {});
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('onboard: bootstrap queues a source whose lookback stops short of the floor (the 2026-07-05 seam), not one that reaches it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-onb-'));
  try {
    // A list source's week of rows set the floor about a week back (2026-06-29 00:00, 6.5 days before noon on 07-05);
    // usgs asks 2 days, noa 7 (its lookbackDays). The floor is a day start: a lookback reaches it only when it reaches
    // that midnight (7 days from 07-05 noon would not reach 06-28 00:00).
    const all = [...ALL, { ...cfg('noa', 2), lookbackDays: 7 } as ProviderConfig];
    const floor = '2026-06-29';
    const res = await onboardStep(root, all, all, floor, NOW, '2026-07-05T12:00:00Z', async () => {
      throw new Error('must not fetch on bootstrap');
    });
    assert.equal(res.bootstrapped, true);
    const st = JSON.parse(readFileSync(dataPaths(root).onboardCursor, 'utf8'));
    assert.deepEqual(st.onboarded, ['noa'], 'a 7-day lookback reaches the floor');
    assert.deepEqual(Object.keys(st.pending).sort(), ['emsc', 'usgs']);
    assert.deepEqual(st.pending.usgs, { recentBackTo: new Date(NOW - 2 * 86_400_000).toISOString().slice(0, 10), windowDays: 14 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('onboard: an existing cursor is never re-bootstrapped', async () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-onb-'));
  try {
    seedEventMap(root);
    const before = JSON.stringify({ onboarded: ['usgs', 'emsc'], pending: {} }, null, 2) + '\n';
    writeFileSync(dataPaths(root).onboardCursor, before);
    const res = await onboardStep(root, ALL, ALL, '2026-06-28', NOW, '2026-07-05T12:00:00Z', async () => {
      throw new Error('nothing pending: no fetch');
    });
    assert.equal(res.bootstrapped, undefined);
    assert.equal(readFileSync(dataPaths(root).onboardCursor, 'utf8'), before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('onboard: a NEW source fills its recent window into the event_map (merges + mints)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-onb-'));
  try {
    seedEventMap(root);
    const liveDay = liveFloor(root, NOW);
    assert.equal(liveDay, '2026-06-30');
    // Pretend only usgs was here before; emsc is the newly-added source.
    writeFileSync(dataPaths(root).onboardCursor, JSON.stringify({ onboarded: ['usgs'], pending: {} }) + '\n');

    // Stub: emsc reports the SAME quake (should merge onto us1) + one emsc-only quake.
    const stub = async (): Promise<WindowOutcome> =>
      ({
        provider: 'emsc',
        status: { ok: true, events_returned: 2 },
        overflow: false,
        obs: [
          raw({ provider: 'emsc', providerEventId: 'em1', eventTimeMs: Date.parse('2026-06-30T10:00:04Z'), lat: 38.11, lon: 21.9, mag: 4.6, magType: 'mb', place: 'GREECE' }),
          raw({ provider: 'emsc', providerEventId: 'em2', eventTimeMs: Date.parse('2026-07-01T05:00:00Z'), lat: 40.0, lon: 25.0, mag: 3.2, place: 'Aegean' }),
        ],
      } satisfies WindowOutcome);

    const res = await onboardStep(root, ALL, ALL, liveDay, NOW, '2026-07-05T12:00:00Z', stub);
    assert.equal(res.provider, 'emsc');
    assert.ok((res.changed ?? 0) >= 2, 'merged the shared event + minted the emsc-only event');

    const map = loadEventMap(root, {});
    const nodes = [...map.values()];
    const shared = nodes.find((n) => n.provenance.some((p) => p.nativeId === 'us1'))!;
    assert.ok(shared.provenance.some((p) => p.provider === 'emsc'), 'emsc merged into the existing USGS event');
    assert.ok(shared.aliases.includes('emsc:em1'));
    assert.ok(nodes.some((n) => n.provenance.some((p) => p.nativeId === 'em2')), 'emsc-only event minted');

    // Cursor walked back to the live floor; the next step completes onboarding.
    const done = await onboardStep(root, ALL, ALL, liveDay, NOW, '2026-07-05T12:00:00Z', async () => {
      throw new Error('should not fetch once at the floor');
    });
    assert.equal(done.done, true);
    const st = JSON.parse(readFileSync(dataPaths(root).onboardCursor, 'utf8'));
    assert.ok(st.onboarded.includes('emsc') && !('emsc' in st.pending), 'emsc handed off to deep backfill');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('onboard never folds two live events: no log line on this path, so no op:merge either', async () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-onb-'));
  try {
    // Two live events 60 km apart (separate at first sight: beyond the 50 km cap of every window):
    // A = usgs, B = geofon to the north. emsc is the newly-added source.
    const all = [...ALL, cfg('geofon', 2)];
    const prio = new Map(all.map((p) => [p.id, p.priority]));
    const map = new Map<string, EventNode>();
    const r = new Resolver(map, prio, new Map(all.map((p) => [p.id, p])), NOW);
    const t = Date.parse('2026-06-30T10:00:00Z');
    const kmNorth = (km: number): number => 38.1 + km / 111.195;
    r.ingest(raw({ provider: 'usgs', providerEventId: 'us1', eventTimeMs: t, status: 'automatic', mag: 6.6, magType: 'mww' }), '2026-06-30T10:05:00Z');
    r.ingest(raw({ provider: 'geofon', providerEventId: 'gf1', eventTimeMs: t, status: 'automatic', mag: 6.5, magType: 'mw', lat: kmNorth(60) }), '2026-06-30T10:06:00Z');
    assert.equal(map.size, 2);
    saveEventMap(root, map);
    mkdirSync(dataPaths(root).indexDir, { recursive: true });
    writeFileSync(dataPaths(root).head, JSON.stringify({ seq: 100, ingest_time: '2026-06-30T10:06:00Z' }) + '\n');
    writeGeneration(root, emptyGeneration());
    writeFileSync(dataPaths(root).onboardCursor, JSON.stringify({ onboarded: ['usgs', 'geofon'], pending: {} }) + '\n');

    // emsc's reviewed solution sits 12 km from B and joins it; as B's new representative it
    // moves B to 48 km from A — inside the moderate-event window (50 km × 0.97), so aggregate's merge pass would fold
    // them.
    const stub = async (): Promise<WindowOutcome> =>
      ({
        provider: 'emsc',
        status: { ok: true, events_returned: 1 },
        overflow: false,
        obs: [raw({ provider: 'emsc', providerEventId: 'em1', eventTimeMs: t, status: 'reviewed', mag: 6.5, magType: 'mw', lat: kmNorth(48) })],
      } satisfies WindowOutcome);
    const res = await onboardStep(root, all, all, '2026-06-30', NOW, '2026-07-05T12:00:00Z', stub);
    assert.equal(res.changed, 1);

    const after = [...loadEventMap(root, {}).values()];
    assert.deepEqual(after.map((n) => n.state), ['live', 'live'], 'both events stay live — nothing retired unlogged');
    const b = after.find((n) => n.aliases.includes('geofon:gf1'))!;
    assert.ok(b.aliases.includes('emsc:em1'), 'emsc joined B at first sight');
    assert.equal(b.chosenProvider, 'emsc', "B's representative moved to the reviewed row");
    assert.equal(new Resolver(new Map(after.map((n) => [n.feedId, n])), prio, new Map(all.map((p) => [p.id, p])), NOW).whyNotMerged(after[0]!, after[1]!), null, "aggregate's merge pass would fold them on the next logged revision");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('onboard screens reports like the live path: no coordinate-less or out-of-range row enters the map', async () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-onb-'));
  try {
    seedEventMap(root);
    writeFileSync(dataPaths(root).onboardCursor, JSON.stringify({ onboarded: ['usgs'], pending: {} }) + '\n');
    const t = Date.parse('2026-07-01T05:00:00Z');
    const stub = async (): Promise<WindowOutcome> =>
      ({
        provider: 'emsc',
        status: { ok: true, events_returned: 3 },
        overflow: false,
        obs: [
          raw({ provider: 'emsc', providerEventId: 'placeholder', eventTimeMs: t, lat: 0, lon: 0, depth: 0, mag: 0, magType: 'MU' }),
          raw({ provider: 'emsc', providerEventId: 'bad', eventTimeMs: t, lat: 3512.3, lon: 13519.8 }),
          raw({ provider: 'emsc', providerEventId: 'ok', eventTimeMs: t, lat: 40.0, lon: 25.0, mag: 3.2 }),
        ],
      } satisfies WindowOutcome);
    const res = await onboardStep(root, ALL, ALL, liveFloor(root, NOW), NOW, '2026-07-05T12:00:00Z', stub);
    assert.equal(res.changed, 1, 'only the located report');
    assert.deepEqual(res.screened, { bad_coords: 1, coordinateless: 1 }, 'the drops are counted in the result aggregate prints');
    const aliases = [...loadEventMap(root, {}).values()].flatMap((n) => n.aliases);
    assert.ok(aliases.includes('emsc:ok'));
    assert.ok(!aliases.includes('emsc:placeholder') && !aliases.includes('emsc:bad'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('onboard: a chunk with a bad update stamp leaves a map that derive can publish', async () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-onb-'));
  try {
    seedEventMap(root);
    writeFileSync(dataPaths(root).onboardCursor, JSON.stringify({ onboarded: ['usgs'], pending: {} }) + '\n');
    const stub = async (): Promise<WindowOutcome> => ({
      provider: 'emsc',
      status: { ok: true, events_returned: 1, rows_rejected: 1, fields_dropped: 2 },
      overflow: false,
      obs: [raw({ provider: 'emsc', providerEventId: 'em-stamp', eventTimeMs: Date.parse('2026-07-01T05:00:00Z'), providerUpdatedMs: 1e16, lat: 40, lon: 25 })],
    });

    const res = await onboardStep(root, ALL, ALL, liveFloor(root, NOW), NOW, '2026-07-05T12:00:00Z', stub);

    const nodes = [...loadEventMap(root, {}).values()];
    assert.ok(nodes.some((n) => n.aliases.includes('emsc:em-stamp')));
    for (const n of nodes) nodeToFeature(n);
    assert.deepEqual([res.rows_rejected, res.fields_dropped], [1, 2], 'the drops are counted in the result aggregate prints');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const cursorOf = (root: string): { onboarded: string[]; pending: Record<string, { recentBackTo: string; failures?: number; lastTriedMs?: number }> } =>
  JSON.parse(readFileSync(dataPaths(root).onboardCursor, 'utf8'));
const empty = (provider: string): WindowOutcome => ({ provider, status: { ok: true, events_returned: 0 }, overflow: false, obs: [] });

test('onboard: the source asked longest ago goes next, so one whose fetch keeps failing does not hold back the others', async () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-onb-'));
  try {
    seedEventMap(root);
    // emsc sorts first by id and always fails; usgs answers.
    writeFileSync(dataPaths(root).onboardCursor, JSON.stringify({ onboarded: [], pending: {} }) + '\n');
    const asked: string[] = [];
    const fetch = async (p: ProviderConfig): Promise<WindowOutcome> => {
      asked.push(p.id);
      return p.id === 'emsc' ? { ...empty(p.id), status: { ok: false, error: 'HTTP 503' } } : empty(p.id);
    };
    const liveDay = liveFloor(root, NOW);
    for (let i = 0; i < 6; i++) await onboardStep(root, ALL, ALL, liveDay, NOW + i * 300_000, '2026-07-05T12:00:00Z', fetch);
    assert.deepEqual(cursorOf(root).onboarded, ['usgs'], asked.join(' '));
    assert.deepEqual(asked.slice(0, 2), ['emsc', 'usgs']);
    const emsc = cursorOf(root).pending['emsc']!;
    assert.equal(emsc.failures, asked.filter((id) => id === 'emsc').length);
    assert.equal(emsc.lastTriedMs, NOW + 5 * 300_000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('onboard: a fetch that throws is a counted failure with the cursor saved; a chunk that is merged clears the count', async () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-onb-'));
  try {
    seedEventMap(root);
    writeFileSync(dataPaths(root).onboardCursor, JSON.stringify({ onboarded: ['usgs'], pending: {} }) + '\n');
    const liveDay = liveFloor(root, NOW);
    const res = await onboardStep(root, ALL, ALL, liveDay, NOW, '2026-07-05T12:00:00Z', async () => {
      throw new Error('socket hang up\nat once');
    });
    assert.deepEqual(res, { provider: 'emsc', note: 'fetch failed: socket hang up at once' });
    assert.deepEqual([cursorOf(root).pending['emsc']!.failures, cursorOf(root).pending['emsc']!.lastTriedMs], [1, NOW]);
    await onboardStep(root, ALL, ALL, liveDay, NOW + 300_000, '2026-07-05T12:05:00Z', async () => empty('emsc'));
    assert.equal(cursorOf(root).pending['emsc']!.failures, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('onboard: a step that fails after the fetch still leaves the source behind the others', async () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-onb-'));
  try {
    seedEventMap(root);
    writeFileSync(dataPaths(root).onboardCursor, JSON.stringify({ onboarded: ['usgs'], pending: {} }) + '\n');
    const liveDay = liveFloor(root, NOW);
    rmSync(dataPaths(root).head);
    await assert.rejects(onboardStep(root, ALL, ALL, liveDay, NOW, '2026-07-05T12:00:00Z', async () => empty('emsc')), /ENOENT/);
    assert.equal(cursorOf(root).pending['emsc']!.lastTriedMs, NOW);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('onboard: a source that has failed a day of runs in a row is warned about', async () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-onb-'));
  try {
    seedEventMap(root);
    const pending = { recentBackTo: '2026-07-03', windowDays: 1, failures: ONBOARD_WARN_FAILURES - 2 };
    writeFileSync(dataPaths(root).onboardCursor, JSON.stringify({ onboarded: ['usgs'], pending: { emsc: pending } }) + '\n');
    const down = async (): Promise<WindowOutcome> => ({ ...empty('emsc'), status: { ok: false, error: 'HTTP 503' } });
    const step = (): ReturnType<typeof onboardStep> => onboardStep(root, ALL, ALL, liveFloor(root, NOW), NOW, '2026-07-05T12:00:00Z', down);
    assert.equal((await step()).warning, undefined);
    assert.equal(ONBOARD_WARN_FAILURES, 288);
    assert.equal((await step()).warning, 'emsc has failed 288 tries in a row (last error: HTTP 503); its recent window is not filled');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
