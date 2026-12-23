import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { dataPaths } from '../src/config.js';
import {
  CUSTOM_ADAPTERS, getText, mexicoTitle, parseBgsRss, parseCsnDay, parseCwaXml, parseEnsnRss, parseGaRss, parseIgepn, parseInpres,
  parseKoeri, parseNcs, parseOvsicori, parsePhivolcs, parseSsnRss, tmdEventPageRow,
} from '../src/custom.js';
import { emptyGeneration, writeGeneration } from '../src/event-map-store.js';
import { AnswerTooLargeError, BODY_CAPS } from '../src/fetch-body.js';
import { fetchProvider, fetchProviderWindow, loadRegistry } from '../src/providers.js';
import { between, blocks, clip, firstBlock, stripTags, tagBlocks } from '../src/scan.js';
import type { ProviderConfig } from '../src/types.js';
import { XML_LIMITS, parseXml } from '../src/xml.js';

// The adapters of custom.ts read RSS and HTML with scans that only go forward (src/scan.ts) and with patterns over
// short, clipped fields, so the time a parse takes grows with the length of the answer; each bounds what one answer may
// hold: items or rows, and the length of one. The XML reader of xml.ts does the same for QuakeML.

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

// --- tagBlocks -----------------------------------------------------------------------------------------------------

test('tagBlocks: what each element holds after its opening tag, in order; a long one is left out and told', () => {
  let skipped = 0;
  const limits = { maxItems: 10, maxChars: 8, onSkip: () => skipped++ };
  assert.deepEqual([...tagBlocks('<tr a="1">x</tr><p/><tr>y</tr><tr>123456789</tr><tr>z</tr><tr>open', 'tr', limits)], ['x', 'y', 'z']);
  assert.equal(skipped, 1);
  assert.deepEqual([...tagBlocks('<TD>x</Td>', 'td', limits)], [], 'the case counts');
  assert.deepEqual([...tagBlocks('<TD>x</Td>', 'td', { ...limits, ignoreCase: true })], ['x']);
  assert.deepEqual([...tagBlocks('<tr', 'tr', limits)], []);
  assert.throws(() => [...tagBlocks('<tr></tr>'.repeat(11), 'tr', limits)], AnswerTooLargeError);
});

// --- every parser on 4 MiB -----------------------------------------------------------------------------------------

const PAGE = BODY_CAPS.page;
/** `unit` over and over, up to `size` characters, whole units only. */
const many = (unit: string, size: number = PAGE): string => unit.repeat(Math.max(1, Math.floor(size / unit.length)));
/** Long field values a number is read from: dots, digits, and digits with spaces after them. */
const LONG = (n: number): [string, string][] => [['dots', '.'.repeat(n)], ['digits', '1'.repeat(n)], ['digits and spaces', `1${' '.repeat(n)}`]];

/** `fn` returns, or throws, within two seconds. */
function within2s(name: string, fn: () => unknown): void {
  const started = performance.now();
  try {
    fn();
  } catch (e) {
    if (!(e instanceof Error)) throw e;
  } finally {
    const ms = performance.now() - started;
    assert.ok(ms < 2_000, `${name}: ${Math.round(ms)} ms`);
  }
}

const each = (parser: string, parse: (body: string) => unknown, bodies: [string, string][]): void => {
  for (const [name, body] of bodies) within2s(`${parser}, ${name}`, () => parse(body));
};

const OPENERS: [string, string][] = [['item openers', many('<item>')], ['openers without ">"', many('<item')]];
const ROW_OPENERS: [string, string][] = [
  ['row openers', many('<tr>')],
  ['row openers without ">"', many('<tr')],
  ['cell openers in rows', many(`<tr>${'<td>'.repeat(4_000)}</tr>`)],
  ['"<" in cells', many(`<tr>${`<td>${'<'.repeat(1_200)}</td>`.repeat(13)}</tr>`)],
];
/** Items of just under 16 KiB, each holding `inner` over and over. */
const items = (inner: string): string => many(`<item>${many(inner, 15_000)}</item>`);

test('ENSN: unclosed markup and long fields are read within two seconds', () => {
  const item = (desc: string, title = 't'): string => `<item><title>${title}</title><link>https://x/en/events/7/summary</link><description><![CDATA[${desc}]]></description></item>`;
  const th = (label: string, v: string): string => `<th>${label}:</th><td>${v}</td>`;
  // The links of a table are searched only in an item with a time and a position: here the title gives them.
  const event = (desc: string): string => item(desc, '2026-10-05 21:35:29; 27.7223°N, 34.5987°E; 2.16 Ml');
  const href = 'href="/origins/1/event" ';
  const cells: [string, string][] = [];
  for (const [kind, v] of LONG(3_600)) {
    cells.push([`cells of ${kind}`, many(item(th('Time', `${v}x`) + th('Position', v) + th('Depth', v) + th('Magnitude', v)))]);
    cells.push([`a title of ${kind}`, many(item('', `${v};${v};${v}`))]);
  }
  const links: [string, string][] = [
    ['link openers in a table', many(event(many('<a ', 15_000)))],
    ['links without a closing ">"', many(event(many(`<a ${href}`, 15_000)))],
    ['link openers, then link targets, without a ">"', many(event(`${many('<a ', 7_500)}${many(href, 7_500)}`))],
    ['link openers, then link targets, without a "</a>"', many(event(`${many('<a ', 7_500)}${many(href, 7_500)}>`))],
  ];
  for (const [name, body] of links) assert.ok(parseEnsnRss(body, 'egypt').length > 0, `${name}: the items are read`);
  each('ENSN', (b) => parseEnsnRss(b, 'egypt'), [
    ...links,
    ...OPENERS,
    ['description openers in an item', items('<description>')],
    ['cell openers in an item', many(item(many('<th>Time:</th><td>', 15_000)))],
    ['a position of digits and spaces', many(item(th('Position', `1${' '.repeat(15_000)}`)))],
    ['a time of spaces', many(item(th('Time', `1${' '.repeat(15_000)}x`)))],
    ...cells,
  ]);
});

test('BGS, INPRES, GA: unclosed markup and long fields are read within two seconds', () => {
  each('BGS', (b) => parseBgsRss(b, 'bgs'), [...OPENERS, ['description openers in an item', `<item><geo:lat>1</geo:lat><geo:long>1</geo:long><pubDate>Wed, 16 Dec 2026 10:24:12</pubDate>${many('<description>', 15_000)}</item>`.repeat(250)]]);
  each('INPRES', (b) => parseInpres(b, 'inpres'), [...OPENERS, ['value openers in an item', items('<idSismo>')]]);
  const ga = (title: string, desc = '2026-12-22T01:02:03Z', summary = ''): string =>
    `<item><link>https://x/event/ga1</link><georss:point>1 2</georss:point><title>${title}</title><description>${desc}</description>${summary}</item>`;
  const fields: [string, string][] = [];
  for (const [kind, v] of LONG(15_000)) {
    fields.push([`a title of ${kind}`, many(ga(`Magnitude ${v};`))]);
    fields.push([`a description of ${kind}`, many(ga('t', `2026-12-22T01:02:03Z depth of ${v}`))]);
  }
  each('GA', (b) => parseGaRss(b, 'ga'), [
    ...OPENERS,
    ['summary openers in items', many(ga('t', '2026-12-22T01:02:03Z', many('<summary>', 15_000)))],
    ['a title of a number and spaces', many(ga(`Magnitude 5${' '.repeat(15_000)};`))],
    ...fields,
  ]);
});

test('every reader of items, rows and event pages: "<item>" and "<tr>" openers without a closer are read within two seconds', () => {
  const bodies: [string, string][] = [['"<item>" openers', many('<item>')], ['"<tr>" openers', many('<tr>')]];
  const readers: [string, (body: string) => unknown][] = [
    ['ENSN', (b) => parseEnsnRss(b, 'egypt')],
    ['BGS', (b) => parseBgsRss(b, 'bgs')],
    ['INPRES', (b) => parseInpres(b, 'inpres')],
    ['GA', (b) => parseGaRss(b, 'ga')],
    ['IG-EPN', (b) => parseIgepn(b, 'igepn')],
    ['CSN', (b) => parseCsnDay(b, 'csn')],
    ['CWA', (b) => parseCwaXml(b, 'cwa')],
    ['TMD', (b) => tmdEventPageRow(b, '1')],
  ];
  for (const [name, read] of readers) each(name, read, bodies);
});

/** A full IG-EPN row, its latitude and longitude cells as given. */
const igepnRow = (lat: string, lon: string, id = 'igepn2026yyyr'): string =>
  `<tr>${['1', id, '3.3', 'MLv', '2026-12-21 23:34:55', lat, lon, '71.3', 'Ecuador', 'Buena Fe', 'Revisado', '2026-12-22 04:34:55', '2026-12-21 23:45:02']
    .map((c) => `<td role="gridcell">${c}</td>`)
    .join('')}</tr>`;

test('IG-EPN: unclosed markup and long coordinate cells are read within two seconds', () => {
  const cells: [string, string][] = LONG(7_000).map(([kind, v]) => [`coordinates of ${kind}`, many(igepnRow(v, v))]);
  each('IG-EPN', (b) => parseIgepn(b, 'igepn'), [...ROW_OPENERS, ...cells]);
});

test('CSN: unclosed markup and long cells are read within two seconds', () => {
  const row = (utc: string, pos: string, depth: string, mag: string): string =>
    `<tr><td><a href="/sismicidad/informes/2026/12/1.html">x</a><br>place</td><td>${utc}</td><td>${pos}</td><td>${depth}</td><td>${mag}</td></tr>`;
  const cells: [string, string][] = LONG(3_600).map(([kind, v]) => [`cells of ${kind}`, many(row(v, v, v, v))]);
  each('CSN', (b) => parseCsnDay(b, 'csn'), [...ROW_OPENERS, ...cells]);
});

const marker = (popup: string): string => `L.marker([9.5,-84.1],{icon: eq7}).bindPopup('${popup}',{minWidth: 200});`;
const popupRow = (label: string, value: string): string => `<tr><td>${label}:</td><td align="right">${value}</td></tr>`;

test('OVSICORI: unclosed markup and long numbers are read within two seconds', () => {
  const values: [string, string][] = LONG(3_000).map(([kind, v]) => [
    `popup values of ${kind}`,
    many(marker(popupRow('Fecha y Hora Local', `2026-12-22 05:00:00`) + ['Magnitud', 'Prof. [km]', 'Revisado', 'Fecha y Hora Local'].map((l) => popupRow(l, v)).join(''))),
  ]);
  each('OVSICORI', (b) => parseOvsicori(b, 'ovsicori'), [
    ['a long number after a marker', `L.marker([${'1'.repeat(PAGE)}`],
    ['long numbers after markers', many(`L.marker([${'1'.repeat(10_000)},`)],
    ['marker openers', many('L.marker([')],
    ['popups without an end', many("L.marker([1,2],{icon: eq1}).bindPopup('")],
    ['label cells without ">"', many(marker(many('Fecha y Hora Local:</td><td', 15_000)))],
    ['place cells without an end', many(marker(popupRow('Fecha y Hora Local', '2026-12-22 05:00:00') + many('Ubicacion:</td><td>', 15_000)))],
    ...values,
  ]);
});

test('CWA: unclosed markup is read within two seconds', () => {
  each('CWA', (b) => parseCwaXml(b, 'cwa'), [
    ['element openers', many('<OriginTime>')],
    ['prefixed element openers', many('<cwa:Location>')],
    ['a long prefix', `<${'a'.repeat(PAGE)}`],
    ...LONG(PAGE).map(([kind, v]): [string, string] => [`an origin time of ${kind}`, `<OriginTime>${v}</OriginTime>`]),
  ]);
});

/** One NCS event as its page embeds it. */
const ncsItem = (over: Record<string, string> = {}): string =>
  `<li data-json='${JSON.stringify({ event_id: 'e1', event_name: 'M: 3.2 - Afghanistan', origin_time: '2026-12-23 06:55:19 IST', lat_long: '36.122, 70.585', magnitude_depth: 'M: 3.2 , D: 110.0km', event_type: 'Reviewed', ...over })}'></li>`;

test('NCS: long values are read within two seconds; the zone after the time is taken off', () => {
  const values: [string, string][] = LONG(3_000).map(([kind, v]) => [`values of ${kind}`, many(ncsItem({ origin_time: `${v}x`, lat_long: v, magnitude_depth: `M: ${v}` }))]);
  each('NCS', (b) => parseNcs(b, 'ncs'), [
    ['spaces in a time', many(ncsItem({ origin_time: `2026${' '.repeat(15_000)}x` }))],
    ['attribute openers', many('data-json=')],
    ...values,
  ]);
  const [o] = parseNcs(ncsItem(), 'ncs');
  assert.equal(o!.eventTimeMs, Date.parse('2026-12-23T01:25:19Z'));
  assert.deepEqual([o!.lat, o!.lon, o!.depth, o!.mag, o!.place, o!.status], [36.122, 70.585, 110, 3.2, 'Afghanistan', 'Reviewed']);
  assert.equal(parseNcs(ncsItem({ origin_time: '2026-12-23 06:55:19  ist ' }), 'ncs')[0]!.eventTimeMs, o!.eventTimeMs);
});

test('TMD event page: unclosed markup and long cells are read within two seconds', () => {
  const page = (over: { time?: string; epi?: string; other?: string }): string =>
    `(Origin Time)</b></td><td>${over.time ?? '2026-10-10 01:23:35 UTC'}</td>(Epicenter)</b></td><td>${over.epi ?? '1°N, 2°E'}</td>` +
    ['Region', 'Depth', 'Magnitude'].map((l) => `(${l})</b></td><td>${over.other ?? '1'}</td>`).join('');
  // The short page is a whole event, so with a readable time the cells after it are read too.
  const row = tmdEventPageRow(page({}), '1')!;
  assert.deepEqual([row['otime'], row['lat'], row['lon'], row['mag']], ['2026-10-10 01:23:35', 1, 2, 1]);
  const cells: [string, string][] = LONG(PAGE / 8).flatMap(([kind, v]): [string, string][] => [
    [`a time of ${kind}`, page({ time: v })],
    [`an epicentre of ${kind}`, page({ epi: v })],
    [`a longitude of ${kind}`, page({ epi: `1°N, ${v}` })],
    [`a region, depth and magnitude of ${kind}`, page({ other: v })],
  ]);
  each('TMD', (b) => tmdEventPageRow(b, '1'), [
    ['label openers', many('(Origin Time)')],
    ['cell openers', many('(Origin Time)<td>')],
    ['cell openers without ">"', many('(Origin Time)<td')],
    ['"<" in every cell', page({ other: '<'.repeat(PAGE / 4) })],
    ['times before a long run', page({ time: many('2026-10-10 01:23:35 ', PAGE) })],
    ...cells,
  ]);
});

const phivolcsRow = (bulletin: string, close = '</tr>'): string =>
  `<tr><td><a href="2026_Earthquake_Information\\August\\${bulletin}.html">30 August 2026 - 04:42 PM</a></td>` +
  `<td>19.43</td><td>121.78</td><td>006</td><td>2.0</td><td>Babuyan Island (Cagayan)</td>${close}`;

test('PHIVOLCS: unclosed markup, long links and long cells are read within two seconds', () => {
  const href = (value: string): string => `<tr><td><a href="${value}">x</a></td></tr>`;
  each('PHIVOLCS', (b) => parsePhivolcs(b, 'phivolcs'), [
    ...ROW_OPENERS,
    ['link openers', many('<tr><td><a href="')],
    ['one link of repeated folder names and stamps', `<tr><td><a href="${many('_Earthquake_Information_2026_0830_0842_')}">x</a></td></tr>`],
    ['links of repeated folder names and stamps', many(href(many('_Earthquake_Information2026_0830_0842', 15_000)))],
    ['cell openers after a link', many(`${phivolcsRow('2026_0830_0842_B1', '')}${'<td>'.repeat(3_000)}`)],
    ['"<" in the cells of rows', many(`<tr><td><a href="_Earthquake_Information2026_0830_0842_.html">x</a></td>${`<td>${'<'.repeat(3_000)}</td>`.repeat(5)}</tr>`)],
  ]);
});

test('PHIVOLCS: rows without </tr> and inside a layout table are all kept', () => {
  const bulletins = ['2026_0830_0842_B1', '2026_0830_0900_B1', '2026_0830_0915_B1'];
  const ids = ['2026_0830_0842', '2026_0830_0900', '2026_0830_0915'];
  const open = `<table>${bulletins.map((b) => phivolcsRow(b, '')).join('\n')}</table>`;
  assert.deepEqual(parsePhivolcs(open, 'phivolcs').map((o) => o.providerEventId), ids);
  const nested = `<table><tr><td><table>${bulletins.map((b) => phivolcsRow(b)).join('\n')}</table></td></tr></table>`;
  const rows = parsePhivolcs(nested, 'phivolcs');
  assert.deepEqual(rows.map((o) => o.providerEventId), ids);
  assert.deepEqual([rows[2]!.lat, rows[2]!.lon, rows[2]!.fields['bulletin']], [19.43, 121.78, '2026_0830_0915_B1.html']);
  // What follows the last row, however long, leaves it whole.
  assert.equal(parsePhivolcs(`${open}${'x'.repeat(100_000)}`, 'phivolcs').length, 3);
  let skipped = 0;
  const wide = phivolcsRow('2026_0830_1000_B1').replace('<td>19.43', `<td>${' '.repeat(17_000)}19.43`);
  assert.equal(parsePhivolcs(`<table>${wide}${phivolcsRow(bulletins[0]!)}</table>`, 'phivolcs', () => skipped++).length, 1);
  assert.equal(skipped, 1, 'a row cut before its last cell is told');
  assert.throws(() => parsePhivolcs('<tr>'.repeat(20_001), 'phivolcs'), AnswerTooLargeError);
});

// --- what the readers give, and their limits -----------------------------------------------------------------------

test('IG-EPN, CSN: a row as the page writes it', () => {
  const [o] = parseIgepn(`<table>${igepnRow('0.837° S', '79.643° W')}</table>`, 'igepn');
  assert.deepEqual([o!.providerEventId, o!.lat, o!.lon, o!.depth, o!.mag, o!.magType, o!.place, o!.status], ['igepn2026yyyr', -0.837, -79.643, 71.3, 3.3, 'MLv', 'Ecuador', 'reviewed']);
  assert.equal(o!.eventTimeMs, Date.parse('2026-12-22T04:34:55Z'), 'the UTC cell, not the local one');
  const day = '<table>\n<tr>\n <td><a href="/sismicidad/informes/2026/12/399043.html">2026-12-22 20:21:57</a><br>20 km al E de Mina Los Pelambres</td>\n <td>2026-12-22 23:21:57</td>\n <td>-31.766<br> -70.384</td>\n <td>107 km</td>\n <td class="magnitud">2.6 Mlv</td>\n </tr></table>';
  const seen = new Set<string>();
  const [c] = parseCsnDay(day, 'csn', undefined, seen);
  assert.deepEqual([c!.providerEventId, c!.lat, c!.lon, c!.depth, c!.mag, c!.magType, c!.place], ['399043', -31.766, -70.384, 107, 2.6, 'Mlv', '20 km al E de Mina Los Pelambres']);
  assert.equal(c!.eventTimeMs, Date.parse('2026-12-22T23:21:57Z'));
  assert.deepEqual(parseCsnDay(day, 'csn', undefined, seen), [], 'an id already seen');
});

test('OVSICORI, INPRES, BGS, CWA: an event as the source writes it', () => {
  const page = marker(
    `<table>${popupRow('Magnitud', '3.4')}\\n${popupRow('Fecha y Hora Local', '2026-12-22 05:00:00')}${popupRow('Prof. [km]', '12.5')}` +
      `${popupRow('Ubicacion', ' 5 km al N de Quepos ')}${popupRow('Revisado', ' y ')}${popupRow('Autor', ' AB ')}</table>`,
  );
  const [o] = parseOvsicori(`<script>${page}\n${page.replace('eq7', 'eq8').replace('> y <', '> n <')}</script>`, 'ovsicori');
  assert.deepEqual([o!.providerEventId, o!.lat, o!.lon, o!.depth, o!.mag, o!.place, o!.status], ['7', 9.5, -84.1, 12.5, 3.4, '5 km al N de Quepos', 'reviewed']);
  assert.equal(o!.eventTimeMs, Date.parse('2026-12-22T11:00:00Z'));
  assert.deepEqual(o!.fields, { eqid: '7', fecha_local: '2026-12-22 05:00:00', autor: 'AB' });

  const [i] = parseInpres('<lista><item><idSismo>20261223035805</idSismo><latitud>-31.230</latitud><longitud>-68.420</longitud><prof>92</prof><mg>2.8</mg><prov> SAN JUAN </prov></item></lista>', 'inpres');
  assert.deepEqual([i!.providerEventId, i!.lat, i!.lon, i!.depth, i!.mag, i!.place], ['20261223035805', -31.23, -68.42, 92, 2.8, 'SAN JUAN']);

  const [b] = parseBgsRss(
    '<item><title>UK Earthquake alert</title><description>Origin date/time: Wed, 16 Dec 2026 10:24:12 ; Location: ARDVORLICH,STIRLING ; Depth: 3 km ; Magnitude:  0.5</description>' +
      '<link>http://x/recent_events/20261216102252.html</link><pubDate>Wed, 16 Dec 2026 10:24:12</pubDate><geo:lat>56.380</geo:lat><geo:long>-4.198</geo:long></item>',
    'bgs',
  );
  assert.deepEqual([b!.providerEventId, b!.lat, b!.lon, b!.depth, b!.mag, b!.place], ['20261216102252', 56.38, -4.198, 3, 0.5, 'ARDVORLICH,STIRLING']);

  const c = parseCwaXml(
    '<cwa:cwaopendata><cwa:Web>https://x/details/1150000000000001</cwa:Web><OriginTime>2026-12-22T01:00:00+08:00</OriginTime><cwa:EpicenterLatitude>23.5</cwa:EpicenterLatitude>' +
      '<EpicenterLongitude>121.5</EpicenterLongitude><FocalDepth>10</FocalDepth><MagnitudeValue>4.1</MagnitudeValue><Location>\n Hualien \n</Location></cwa:cwaopendata>',
    'cwa',
  )!;
  assert.deepEqual([c.providerEventId, c.eventTimeMs, c.lat, c.lon, c.depth, c.mag, c.place], ['1150000000000001', Date.parse('2026-12-21T17:00:00Z'), 23.5, 121.5, 10, 4.1, 'Hualien']);
  assert.equal(parseCwaXml('<cwa:cwaopendata/>', 'cwa'), null);
});

test('an item or row over 16 KiB is left out and counted; over 5,000 the answer fails', () => {
  const long = 'x'.repeat(17_000);
  const rss: [string, (xml: string, onSkip: () => void) => unknown[]][] = [
    ['egypt', (x, s) => parseEnsnRss(x, 'egypt', s)],
    ['bgs', (x, s) => parseBgsRss(x, 'bgs', s)],
    ['inpres', (x, s) => parseInpres(x, 'inpres', s)],
    ['ga', (x, s) => parseGaRss(x, 'ga', s)],
  ];
  for (const [id, parse] of rss) {
    let skipped = 0;
    parse(`<item></item><item>${long}</item>`, () => skipped++);
    assert.equal(skipped, 1, id);
    assert.doesNotThrow(() => parse('<item></item>'.repeat(5_000), () => {}), id);
    assert.throws(() => parse('<item></item>'.repeat(5_001), () => {}), /^AnswerTooLargeError: answer over 5000 items$/, id);
  }
  const html: [string, (page: string, onSkip: () => void) => unknown[], (n: number) => string, string][] = [
    ['igepn', (x, s) => parseIgepn(x, 'igepn', s), (n) => '<tr></tr>'.repeat(n), `<tr><td>${long}</td></tr>`],
    ['csn', (x, s) => parseCsnDay(x, 'csn', s), (n) => '<tr></tr>'.repeat(n), `<tr><td>${long}</td></tr>`],
    ['ovsicori', (x, s) => parseOvsicori(x, 'ovsicori', s), (n) => "L.marker([1,2],{icon: eq1}).bindPopup('',{minWidth".repeat(n), marker(long)],
    ['ncs', (x, s) => parseNcs(x, 'ncs', s), (n) => "data-json=''".repeat(n), `data-json='${long}'`],
  ];
  for (const [id, parse, rows, over] of html) {
    let skipped = 0;
    parse(over, () => skipped++);
    assert.equal(skipped, 1, id);
    assert.doesNotThrow(() => parse(rows(5_000), () => {}), id);
    assert.throws(() => parse(rows(5_001), () => {}), AnswerTooLargeError, id);
  }
});

test('a row left out for its length reaches status.json rows_rejected', async () => {
  const body = `<table>${igepnRow('0.837° S', '79.643° W')}<tr><td>${'x'.repeat(17_000)}</td></tr></table>`;
  await serve(body, async (url) => {
    const r = await fetchProvider(cfgOf('igepn', url), NOW);
    assert.deepEqual([r.status.ok, r.status.events_returned, r.status.rows_rejected], [true, 1, 1]);
  });
});

// --- XML -----------------------------------------------------------------------------------------------------------

test('xml: a long start tag is refused at once, those near the limit are read quickly', () => {
  const letters = 'x'.repeat(2 * 1024 * 1024);
  const attributes = `<event ${'a="1" '.repeat(Math.ceil(MiB / 6))}/>`;
  for (const doc of [`<event ${letters}>`, `<event ${letters}`, `<a></a ${letters}>`, `<event ${'x'.repeat(4 * 1024 * 1024)}/>`, attributes]) {
    within2s('a long tag', () => parseXml(doc));
    assert.throws(() => parseXml(doc), /^Error: xml: a tag over 65536 characters$/);
  }
  const started = performance.now();
  assert.deepEqual(parseXml(`<event ${'x'.repeat(60_000)}/>`).attrs, {});
  assert.deepEqual(parseXml(`<event ${'x '.repeat(30_000)}/>`).attrs, {});
  assert.deepEqual(parseXml(`<event a${' '.repeat(60_000)}/>`).attrs, {});
  assert.ok(performance.now() - started < 300, `${Math.round(performance.now() - started)} ms`);
  assert.equal(parseXml(`<a ${'x'.repeat(XML_LIMITS.tagChars - 5)}/>`).name, 'a', 'exactly the limit');
  assert.throws(() => parseXml(`<a ${'x'.repeat(XML_LIMITS.tagChars - 4)}/>`), /a tag over/);
});

test('xml: attributes read once, left to right', () => {
  assert.deepEqual(parseXml('<a b=c d="e"/>').attrs, { d: 'e' });
  assert.deepEqual(parseXml(`<a b = 'c>' q:d\n=\t"x &amp; y" e f= ="g" h=""/>`).attrs, { b: 'c>', d: 'x & y', h: '' });
  assert.deepEqual(parseXml('<a k="1" k="2"/>').attrs, { k: '2' }, 'a repeated name keeps the last value');
  assert.deepEqual(parseXml('<a x=1c="2" y=b="3"/>').attrs, { '1c': '2', b: '3' });
  assert.deepEqual(parseXml('<a = = "v" k="1"></a>').attrs, { k: '1' });
});

test('xml: the limits on attributes, depth and elements', () => {
  const attrs = (n: number): string => `<a ${Array.from({ length: n }, (_, i) => `k${i}="1"`).join(' ')}/>`;
  assert.equal(Object.keys(parseXml(attrs(256)).attrs).length, 256);
  assert.throws(() => parseXml(attrs(257)), /over 256 attributes/);
  const nested = (n: number): string => `${'<a>'.repeat(n)}${'</a>'.repeat(n)}`;
  assert.equal(parseXml(nested(64)).name, 'a');
  assert.throws(() => parseXml(nested(65)), /over 64 deep/);
  assert.throws(() => parseXml(`${'<a>'.repeat(64)}<b/>`), /over 64 deep/);
  const flat = (n: number): string => `<r>${'<a/>'.repeat(n - 1)}</r>`;
  assert.equal(parseXml(flat(500_000)).children.length, 499_999);
  assert.throws(() => parseXml(flat(500_001)), /over 500000 elements/);
});

// --- the patterns, and the time a parse takes ----------------------------------------------------------------------

test('custom.ts, xml.ts, fdsn.ts: no pattern reads across a document or a whole tag', () => {
  for (const file of ['custom.ts', 'xml.ts', 'fdsn.ts']) {
    const source = readFileSync(fileURLToPath(new URL(`../src/${file}`, import.meta.url)), 'utf8');
    // `[\s\S]` (written so in a pattern, or with two backslashes in a string) and `[^>]`, the class of every tag
    // pattern: use src/scan.ts.
    for (const banned of [/\[\\{1,2}s\\{1,2}S\]/, /\[\^>\]/]) assert.doesNotMatch(source, banned, file);
  }
});

test('parse_ms: the time an adapter reads its answers, its requests not counted', async () => {
  const before = CUSTOM_ADAPTERS['aec']!;
  const spin = (ms: number): void => {
    const until = performance.now() + ms;
    while (performance.now() < until);
  };
  CUSTOM_ADAPTERS['aec'] = async (c) => {
    await getText(c.base);
    spin(150);
    return [];
  };
  const server = createServer((_req, res) => void setTimeout(() => res.end('[]'), 500));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  try {
    const cfg = cfgOf('aec', `http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    for (const { status } of [await fetchProvider(cfg, NOW), await fetchProviderWindow(cfg, NOW - 86_400_000, NOW)]) {
      assert.ok(status.parse_ms! >= 149 && status.parse_ms! < 450, `parse_ms ${status.parse_ms}`);
      assert.ok(status.latency_ms! >= 640, `latency_ms ${status.latency_ms}`);
    }
    CUSTOM_ADAPTERS['aec'] = async () => {
      spin(20);
      throw new Error('unreadable');
    };
    const failed = await fetchProvider(cfg, NOW);
    assert.deepEqual([failed.status.ok, failed.status.parse_ms! >= 19], [false, true]);
  } finally {
    CUSTOM_ADAPTERS['aec'] = before;
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('aggregate run: a source read for over 500 ms is named in a warning', async () => {
  const root = mkdtempSync(join(tmpdir(), 'efd-parse-'));
  try {
    const data = join(root, 'data');
    mkdirSync(dataPaths(data).indexDir, { recursive: true });
    writeFileSync(dataPaths(data).head, '{"seq":0,"ingest_time":""}\n');
    writeFileSync(dataPaths(data).watermarks, '{}\n');
    writeGeneration(data, emptyGeneration());
    writeFileSync(join(root, 'registry.json'), JSON.stringify({ providers: [registry.find((p) => p.id === 'aec')] }));
    const custom = new URL('../src/custom.ts', import.meta.url).href;
    writeFileSync(
      join(root, 'slow.mjs'),
      `const { CUSTOM_ADAPTERS } = await import(${JSON.stringify(custom)});\n` +
        'CUSTOM_ADAPTERS.aec = async () => { const until = performance.now() + 600; while (performance.now() < until); return []; };\n',
    );
    const env: NodeJS.ProcessEnv = { ...process.env, DATA_DIR: data, REGISTRY_PATH: join(root, 'registry.json') };
    delete env['FEED_RECOVER'];
    delete env['RUN_INGEST_TIME'];
    const run = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--import', pathToFileURL(join(root, 'slow.mjs')).href, 'src/aggregate.ts'], { cwd: fileURLToPath(new URL('..', import.meta.url)), env });
    assert.match(run.stderr, /::warning::aggregate: reading the answer took over 500 ms: \{"aec":\d+\}/);
    const status = JSON.parse(readFileSync(dataPaths(data).status, 'utf8')) as { providers: Record<string, { parse_ms: number }> };
    assert.ok(status.providers['aec']!.parse_ms >= 599);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
