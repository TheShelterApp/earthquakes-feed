import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { vanishedIds } from '../src/absence.js';
import { NO_PARTITION_FORMAT, dayMagRange, writeDayPartition } from '../src/partitions.js';
import type { FetchOutcome } from '../src/providers.js';
import type { EventNode, RawObs } from '../src/types.js';
import { maxOf, minOf } from '../src/util.js';

// The length of a list a source fills is not bounded by the number of arguments one call takes (about 100,000):
// Math.min(...list) throws past it. util.ts minOf / maxOf take any length.

const NOW = Date.parse('2026-12-22T12:00:00Z');

test('minOf and maxOf: any length, null for none', () => {
  const many = Array.from({ length: 300_000 }, (_, i) => i - 100);
  assert.deepEqual([minOf(many), maxOf(many)], [-100, 299_899]);
  assert.deepEqual([minOf([]), maxOf([])], [null, null]);
  assert.deepEqual([minOf([-0.5]), maxOf([-0.5])], [-0.5, -0.5]);
});

const listed = (n: number, eventTimeMs: number): RawObs[] => Array.from({ length: n }, (_, i) => ({ providerEventId: `s${i}`, eventTimeMs })) as RawObs[];
const stored = (id: string, eventTimeMs: number): Map<string, EventNode> =>
  new Map([['n1', { state: 'live', provenance: [{ provider: 'mexico', nativeId: id, eventTimeMs }] } as unknown as EventNode]]);
const outcome = (obs: RawObs[]): FetchOutcome[] => [{ provider: 'mexico', obs, status: { ok: true } }];

test('absence watch: an SSN answer of 300,000 rows', () => {
  const res = vanishedIds(stored('gone', NOW - 3_600_000), outcome(listed(300_000, NOW - 7_200_000)), NOW);
  assert.deepEqual(res['mexico'], { count: 1, ids: ['gone'] });
});

test('absence watch: an SSN answer whose rows are all older than the window counts from the window\'s start', () => {
  const res = vanishedIds(stored('gone', NOW - 3_600_000), outcome(listed(3, NOW - 400 * 86_400_000)), NOW);
  assert.deepEqual(res['mexico'], { count: 1, ids: ['gone'] });
});

test('day partitions: the magnitude range of 200,000 events', () => {
  const nodes = Array.from({ length: 200_000 }, (_, i) => ({ state: 'live', mag: i % 9 }) as unknown as EventNode);
  assert.deepEqual(dayMagRange(nodes, undefined, false), { min_mag: 0, max_mag: 8 });
});

test('day partitions: a day of 150,000 events is written with its magnitude range', () => {
  const root = mkdtempSync(join(tmpdir(), 'long-day-'));
  try {
    const nodes = Array.from(
      { length: 150_000 },
      (_, i) =>
        ({
          feedId: `efd_${i}`, state: 'live', eventTimeMs: NOW - i, lat: 1, lon: 1, depth: 1, mag: i % 9, magType: 'ml', place: null, status: null,
          chosenProvider: 'geofon', aliases: [], provenance: [], revision: 1, supersededBy: null,
          geohash: 's00', firstIngestTime: '2026-12-22T00:00:00.000Z', lastIngestTime: '2026-12-22T00:00:00.000Z',
        }) as unknown as EventNode,
    );
    const out = writeDayPartition(root, '2026-12-22', nodes, { nowMs: NOW, headIngestTime: '2026-12-22T00:00:00.000Z', fmt: NO_PARTITION_FORMAT });
    assert.deepEqual([out.stat.count, out.stat.min_mag, out.stat.max_mag], [150_000, 0, 8]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
