import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeCanonical, qualityCount } from '../src/canonical.js';

test('qualityCount tolerates a missing field-map (never crashes dedup)', () => {
  assert.equal(qualityCount(undefined), 0);
  assert.equal(qualityCount(null), 0);
  assert.equal(qualityCount({}), 0);
  assert.equal(qualityCount({ nst: 5, gap: 90, dmin: 0.1, rms: 0.3 }), 4);
  assert.equal(qualityCount({ nst: 5, other: 'x' }), 1);
});

test('mergeCanonical is fill-only and tolerates nullish rows', () => {
  // chosen first; present value wins; gaps fill; a null/undefined row is skipped.
  const merged = mergeCanonical([
    { nst: 41, gap: 71 }, // chosen (USGS)
    undefined as unknown as Record<string, never>,
    { nst: 99, felt: 12, source_catalog: 'EMSC-RTS' }, // EMSC
  ]);
  assert.equal(merged['nst'], 41, 'chosen value is not overwritten by a later row');
  assert.equal(merged['gap'], 71);
  assert.equal(merged['felt'], 12, 'gap filled from a later row');
  assert.equal(merged['catalog'], 'EMSC-RTS', 'aliased source_catalog -> catalog');
});

test('mergeCanonical coerces numeric aliases and normalizes spellings', () => {
  // FDSN-text values arrive as strings; canonical numeric keys are coerced.
  const merged = mergeCanonical([{ MagAuthor: 'GFZ', EventType: 'earthquake', felt: '7' }]);
  assert.equal(merged['magAuthor'], 'GFZ');
  assert.equal(merged['type'], 'earthquake');
  assert.equal(merged['felt'], 7, 'string "7" coerced to number');
});

test('mergeCanonical: a value of the wrong type or range is skipped, and the next record fills the key', () => {
  const bad = { url: 5, detail: 'http://example.org/d', tsunami: 0.5, nst: 9.2e18, felt: -1, gap: 400, cdi: 13, sig: true, rms: ' ', dmin: 'x', title: 't'.repeat(513), ids: 'i'.repeat(2_049), alert: false, region: 'r'.repeat(513) };
  assert.deepEqual(mergeCanonical([bad]), {});
  const good = { url: 'https://example.org/u', detail: 'https://example.org/d', tsunami: '1', nst: 41, felt: 0, gap: '360', cdi: 12, sig: 10_000, rms: 0.5, dmin: 0, title: 't'.repeat(512), ids: 'i'.repeat(2_048), alert: 'green', region: 'Crete' };
  assert.deepEqual(mergeCanonical([bad, good]), { ...good, tsunami: 1, gap: 360 });
});

test('mergeCanonical: a number under a text key is written out, and a link is https only', () => {
  assert.deepEqual(mergeCanonical([{ code: 7000, type: 3 }]), { code: '7000', type: '3' });
  for (const url of ['javascript:alert(1)', 'https:', 'https://a b', '//example.org', 'ftp://example.org']) assert.deepEqual(mergeCanonical([{ url, detail: url }]), {}, url);
});
