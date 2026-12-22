import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { mexicoTitle, parseKoeri, parseSsnRss } from '../src/custom.js';
import { AnswerTooLargeError, BODY_CAPS } from '../src/fetch-body.js';
import { fetchProvider, fetchProviderWindow, loadRegistry } from '../src/providers.js';
import { between, blocks, clip, firstBlock, stripTags } from '../src/scan.js';
import type { ProviderConfig } from '../src/types.js';

// SSN's RSS and KOERI's page are read with scans that only go forward (src/scan.ts), so the time a parse takes grows
// with the length of the answer, and both parsers bound what one answer may hold: items or rows, and the length of one.

const registry = loadRegistry();
const cfgOf = (id: string, base: string): ProviderConfig => ({ ...registry.find((p) => p.id === id)!, base });
const NOW = Date.parse('2026-12-22T12:00:00Z');
const MiB = BODY_CAPS.cleartext;

/** 1 MiB of `unit`, over and over: the most a plain http source may answer. */
const fill = (unit: string): string => unit.repeat(Math.ceil(MiB / unit.length)).slice(0, MiB);

/** `fn`'s result, which must come within a second. */
function quick<T>(name: string, fn: () => T): T {
  const started = performance.now();
  try {
    return fn();
  } finally {
    const ms = performance.now() - started;
    assert.ok(ms < 1_000, `${name}: ${Math.round(ms)} ms`);
  }
}

/** A local source answering `body` to every request. */
async function serve(body: string, fn: (url: string) => Promise<void>): Promise<void> {
  const server = createServer((_req, res) => {
    res.writeHead(200);
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

// --- src/scan.ts ---------------------------------------------------------------------------------------------------

test('blocks: what each opener and its closer hold, in order; a block over the length limit is left out and told', () => {
  let skipped = 0;
  const limits = { maxItems: 10, maxChars: 8, onSkip: () => skipped++ };
  assert.deepEqual([...blocks('x<i>1</i>y<i><i>2</i></i><i>123456789</i><i>3</i><i>open', '<i>', '</i>', limits)], ['1', '<i>2', '3']);
  assert.equal(skipped, 1);
  assert.deepEqual([...blocks('<i>12345678</i>', '<i>', '</i>', limits)], ['12345678'], 'exactly the limit is read');
  assert.deepEqual([...blocks('no items', '<i>', '</i>', limits)], []);
  assert.equal([...blocks('<i></i>'.repeat(10), '<i>', '</i>', limits)].length, 10);
  assert.throws(() => [...blocks('<i></i>'.repeat(11), '<i>', '</i>', limits)], AnswerTooLargeError);
});

test('between, clip: the first such span, or null; never more than the limit, never half a character', () => {
  assert.equal(between('<a>1</a><a>2</a>', '<a>', '</a>'), '1');
  assert.equal(between('<a></a>', '<a>', '</a>'), '');
  assert.equal(between('<a>1', '<a>', '</a>'), null);
  assert.equal(between('1</a>', '<a>', '</a>'), null);
  assert.equal(clip('abc', 3), 'abc');
  assert.equal(clip('abcd', 3), 'abc');
  assert.equal(clip('ab\u{1F30D}', 3), 'ab');
  assert.equal(clip('a\u{1F30D}b', 3), 'a\u{1F30D}');
});

test('stripTags: the same text as replacing every `<…>`, in time that grows with the length', () => {
  for (const s of ['', 'a', '<b>a</b>', 'a<br/>b<br />c', '<>', '<<a>>', '<>x>', 'a < b', 'a > b < c', '<![CDATA[x<br/>y]]>', '<a\nb>c<']) {
    for (const by of ['', ' ']) assert.equal(stripTags(s, by), s.replace(/<[^>]+>/g, by), JSON.stringify(s));
  }
  for (const unit of ['<', '<>', '< ', '<a>', 'a>']) quick(`stripTags of ${JSON.stringify(unit)}`, () => stripTags(fill(unit), ' '));
});

test('firstBlock: the first whole element, the tag in any case; none, or one over the limit, throws', () => {
  const limit = { maxChars: 100 };
  assert.equal(firstBlock('a<pre>1</pre>b<pre>2</pre>', 'pre', limit), '1');
  assert.equal(firstBlock('İ<PRE class="x">İ1\n</Pre>', 'pre', limit), 'İ1\n');
  assert.equal(firstBlock('<pre><pre>1</pre>', 'pre', limit), '<pre>1');
  for (const page of ['', '<p>x</p>', '<pre>1', '<pre', '<pre x</pre>', '</pre><pre>']) {
    assert.throws(() => firstBlock(page, 'pre', limit), /no <pre> block in the answer/, page);
  }
  assert.equal(firstBlock(`<pre>${'x'.repeat(100)}</pre>`, 'pre', limit).length, 100);
  assert.throws(() => firstBlock(`<pre>${'x'.repeat(101)}</pre>`, 'pre', limit), AnswerTooLargeError);
});

// --- SSN (mexico) --------------------------------------------------------------------------------------------------

const ssnItem = (minute: number, over: { title?: string; description?: string } = {}): string =>
  `<item><title>${over.title ?? '4.2, 188 km al SUROESTE de MAPASTEPEC, CHIS'}</title>` +
  `<description>${over.description ?? `<![CDATA[<p>Fecha:2026-12-22 05:${String(minute).padStart(2, '0')}:48 (Hora de M&eacute;xico)<br/>Lat/Lon: 14.095/-93.375<br/>Profundidad: 16.0 km</p>]]>`}</description>` +
  '<link>http://www2.ssn.unam.mx/</link><geo:lat>14.095</geo:lat><geo:long>-93.375</geo:long></item>';
const rss = (...items: string[]): string => `<?xml version="1.0"?><rss><channel><title>SSN</title>${items.join('\n')}</channel></rss>`;

test('SSN: an item gives its time, place, depth and magnitude; the description keeps its text', () => {
  const [o] = parseSsnRss(rss(ssnItem(33, { description: 'Fecha:2026-12-22 05:33:48<br/>\n  Profundidad:  16.0 km' })), 'mexico');
  assert.equal(o!.providerEventId, '2026-12-22053348_14.095_-93.375');
  assert.equal(o!.eventTimeMs, Date.parse('2026-12-22T11:33:48Z'));
  assert.deepEqual([o!.lat, o!.lon, o!.depth, o!.mag, o!.place], [14.095, -93.375, 16, 4.2, '188 km al SUROESTE de MAPASTEPEC, CHIS']);
  assert.equal(o!.fields['description'], 'Fecha:2026-12-22 05:33:48 Profundidad: 16.0 km');
});

test('SSN: 1 MiB of unclosed or repeated markup is read within a second', () => {
  const read = (name: string, xml: string): number => quick(name, () => parseSsnRss(xml, 'mexico')).length;
  assert.equal(read('item openers without a closer', fill('<item>')), 0);
  assert.equal(read('an opener with no ">"', fill('<item')), 0);
  assert.equal(read('description openers in one item', `<item>${fill('<description>')}</item>`), 0);
  assert.equal(read('"<" in one description', `<item><geo:lat>1<</geo:lat><geo:long>1<</geo:long><description>Fecha:2026-12-22 05:00:00${fill('<')}</description></item>`), 0);
  assert.equal(read('title and value openers in one item', `<item>${fill('<title><geo:lat>')}</item>`), 0);
  // At the length limit of an item every scan inside it runs.
  const full = '<'.repeat(16_000);
  assert.equal(read('items at the length limit', rss(...Array.from({ length: 60 }, (_, i) => ssnItem(i, { description: `Fecha:2026-12-22 05:00:00${full}` })))), 60);
});

test('SSN: a long run of spaces in a title is read within a second, the title clipped to 512 characters', () => {
  const spaces = `Preliminar${' '.repeat(MiB)}`;
  assert.deepEqual(quick('spaces after Preliminar', () => mexicoTitle(spaces)), { mag: null, place: 'Preliminar', preliminary: true });
  quick('spaces after the magnitude', () => mexicoTitle(`Preliminar: M 4.4${' '.repeat(MiB)}`));
  quick('spaces before the word', () => mexicoTitle(`${' '.repeat(MiB)}Preliminar`));
  const [o] = parseSsnRss(rss(ssnItem(1, { title: `4.2, ${'x'.repeat(2_000)}` })), 'mexico');
  assert.equal((o!.fields['title'] as string).length, 512);
  assert.equal(o!.place!.length, 512 - '4.2, '.length);
});

test('SSN: an item over 16 KiB is left out and counted in rows_rejected, its neighbours kept', async () => {
  const body = rss(ssnItem(1), ssnItem(2, { title: 'x'.repeat(17_000) }), ssnItem(3));
  let skipped = 0;
  assert.deepEqual(parseSsnRss(body, 'mexico', () => skipped++).map((o) => o.providerEventId.slice(10, 16)), ['050148', '050348']);
  assert.equal(skipped, 1);
  await serve(body, async (url) => {
    const live = await fetchProvider(cfgOf('mexico', url), NOW);
    assert.deepEqual([live.status.ok, live.status.events_returned, live.status.rows_rejected], [true, 2, 1]);
    const window = await fetchProviderWindow(cfgOf('mexico', url), NOW - 86_400_000, NOW);
    assert.deepEqual([window.status.ok, window.status.events_returned, window.status.rows_rejected], [true, 2, 1]);
  });
});

test('SSN: an answer of over 1,000 items fails the source', async () => {
  assert.equal(parseSsnRss(rss(...Array.from({ length: 1_000 }, () => '<item></item>')), 'mexico').length, 0);
  await serve(rss(...Array.from({ length: 1_001 }, () => '<item></item>')), async (url) => {
    const r = await fetchProvider(cfgOf('mexico', url), NOW);
    assert.deepEqual([r.status.ok, r.status.error, r.obs], [false, 'answer over 1000 items', []]);
  });
});

// --- KOERI ---------------------------------------------------------------------------------------------------------

/** One line of KOERI's list, in its fixed columns. */
const koeriLine = (i: number, tail = 'Quick'): string => {
  const at = new Date(NOW - i * 60_000).toISOString();
  return `${at.slice(0, 10).replace(/-/g, '.')} ${at.slice(11, 19)}  39.2787   28.9977       16.1      -.-  1.0  -.-   ${'YESILDERE-SIMAV (KUTAHYA)'.padEnd(50)}${tail}`;
};
const koeriPage = (lines: string[], tag = 'pre'): string =>
  `<html><head><title>Recent earthquakes</title></head><body>\n<${tag}>\n..................TURKEY AND NEAR CITY..................\n\n` +
  `Date       Time      Latit(N)  Long(E)   Depth(km)     MD   ML   Mw    Region\n${lines.join('\r\n')}\n</${tag}></body></html>`;
const lines = (n: number): string[] => Array.from({ length: n }, (_, i) => koeriLine(i));

test('KOERI: a full-size page gives its 500 rows; the tag may be upper-case and only the first block is read', () => {
  const page = koeriPage(lines(500));
  assert.ok(page.length > 60_000 && page.length < 80_000, `${page.length}`);
  assert.equal(quick('a full page', () => parseKoeri(page, 'koeri')).length, 500);
  const two = `${koeriPage(lines(2), 'PRE')}<pre>\n${koeriLine(9)}\n</pre>`;
  assert.deepEqual(parseKoeri(two, 'koeri'), parseKoeri(koeriPage(lines(2)), 'koeri'));
});

test('KOERI: 1 MiB of unclosed or repeated markup is refused within a second', () => {
  for (const unit of ['<pre>', '<pre<pre<pre', '<pre ', '</pre>']) {
    assert.throws(() => quick(unit, () => parseKoeri(fill(unit), 'koeri')), /no <pre> block in the answer/, unit);
  }
  assert.deepEqual(quick('closed blocks over and over', () => parseKoeri(fill('<pre></pre>'), 'koeri')), []);
  assert.deepEqual(quick('a block of line breaks', () => parseKoeri(`<pre>${'\n'.repeat(MiB - 11)}</pre>`, 'koeri')), []);
});

test('KOERI: a page without its list fails the source, not ok with 0 rows', async () => {
  await serve('<html><body><h1>Under maintenance</h1></body></html>', async (url) => {
    const r = await fetchProvider(cfgOf('koeri', url), NOW);
    assert.deepEqual([r.status.ok, r.status.error, r.obs], [false, 'no <pre> block in the answer', []]);
  });
});

test('KOERI: a line over 512 characters is left out and counted in rows_rejected', async () => {
  const page = koeriPage([koeriLine(1), koeriLine(2, 'x'.repeat(10_000)), koeriLine(3)]);
  await serve(page, async (url) => {
    const r = await fetchProvider(cfgOf('koeri', url), NOW);
    assert.deepEqual([r.status.ok, r.status.events_returned, r.status.rows_rejected], [true, 2, 1]);
  });
  const atLimit = koeriLine(1).padEnd(512, 'x');
  assert.equal(parseKoeri(koeriPage([atLimit]), 'koeri').length, 1);
  assert.equal(parseKoeri(koeriPage([`${atLimit}x`]), 'koeri').length, 0);
});

test('KOERI: a page of over 1,000 data rows fails the source', () => {
  assert.equal(parseKoeri(koeriPage(lines(1_000)), 'koeri').length, 1_000);
  assert.throws(() => parseKoeri(koeriPage(lines(1_001)), 'koeri'), /^AnswerTooLargeError: answer over 1000 rows$/);
});
