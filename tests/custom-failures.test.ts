import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { CUSTOM_ADAPTERS, GET_DEADLINE_MS } from '../src/custom.js';
import { BODY_CAPS, ZIP_LIMITS, unzipBounded } from '../src/fetch-body.js';
import { fetchProvider, loadRegistry } from '../src/providers.js';
import type { ProviderConfig } from '../src/types.js';

// FEED-PROV-L3: the multi-request custom adapters (IPMA, IGP, BMKG, CSN, CWA) caught each request's error and went on,
// and IGN returned no rows when its file had no readable `dias30`. With every request failing the run recorded the
// source as ok with 0 rows, which only the silent-provider budget (12 h) noticed. Now an adapter whose every request
// failed throws (status ok: false, the error named); some requests failing keeps the others' rows.

const registry = loadRegistry();
const cfgOf = (id: string, base: string): ProviderConfig => ({ ...registry.find((p) => p.id === id)!, base });

/** A local source: `routes` maps a path to its body; any other path answers 404. Every path asked is logged. */
async function serve(routes: Record<string, string | Uint8Array>, fn: (base: string, asked: string[]) => Promise<void>): Promise<void> {
  const asked: string[] = [];
  const server = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0]!;
    asked.push(path);
    const body = routes[path];
    if (body == null) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200);
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, asked);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const NOW = Date.parse('2026-11-16T12:00:00Z');
const ipmaArea = JSON.stringify({ data: [{ sismoId: 'a1', time: '2026-11-16T10:00:00', lat: 38.1, lon: -9.2, depth: 10, magnitud: 2.1, magType: 'ML', obsRegion: 'Lisboa' }] });
const igpYear = JSON.stringify([{ codigo: 'IGP/CENSIS/RS 2026-0900', fecha_utc: '2026-11-16T00:00:00', hora_utc: '1970-01-01T10:00:00', latitud: -12.1, longitud: -77.1, profundidad: 30, magnitud: 4.0, referencia: 'Lima' }]);
const bmkgFile = JSON.stringify({ Infogempa: { gempa: [{ DateTime: '2026-11-16T10:00:00+00:00', Coordinates: '-7.1,110.2', Kedalaman: '10 km', Magnitude: '3.1', Wilayah: 'Jawa' }] } });
const csnPage = '<table><tr><td><a href="https://www.sismologia.cl/sismicidad/informes/2026/11/123456.html">2026-11-16 07:00:00</a><br>10 km al S de Lugar</td>' +
  '<td>2026-11-16 10:00:00</td><td>-33.1<br>-71.2</td><td>40 km</td><td>3.2 Ml</td></tr></table>';
const cwaXml = '<cwaopendata><identifier>x</identifier><Web>https://scweb.cwa.gov.tw/zh-tw/earthquake/details/1150000000000001</Web>' +
  '<OriginTime>2026-11-16T18:00:00+08:00</OriginTime><EpicenterLatitude>23.5</EpicenterLatitude><EpicenterLongitude>121.5</EpicenterLongitude>' +
  '<FocalDepth>10</FocalDepth><MagnitudeValue>4.1</MagnitudeValue><Location>Hualien</Location></cwaopendata>';

test('custom adapters: every request failing throws and names the last error; one failing keeps the other rows', async () => {
  // IPMA: two area files.
  await serve({}, async (base) => {
    await assert.rejects(CUSTOM_ADAPTERS.ipma!(cfgOf('ipma', base), NOW), /^Error: ipma: every request failed \(2; last: HTTP 404\)$/);
  });
  await serve({ '/7.json': ipmaArea }, async (base) => {
    assert.deepEqual((await CUSTOM_ADAPTERS.ipma!(cfgOf('ipma', base), NOW)).map((o) => o.providerEventId), ['a1']);
  });
  // BMKG: two lists.
  await serve({}, async (base) => {
    await assert.rejects(CUSTOM_ADAPTERS.bmkg!(cfgOf('bmkg', base), NOW), /^Error: bmkg: every request failed \(2; last: HTTP 404\)$/);
  });
  await serve({ '/gempadirasakan.json': bmkgFile }, async (base) => {
    assert.equal((await CUSTOM_ADAPTERS.bmkg!(cfgOf('bmkg', base), NOW)).length, 1);
  });
  // CSN: today's and yesterday's pages live; a backfill window's day pages.
  await serve({}, async (base) => {
    await assert.rejects(CUSTOM_ADAPTERS.csn!(cfgOf('csn', base), NOW), /^Error: csn: every request failed \(2; last: HTTP 404\)$/);
  });
  await serve({ '/2026/11/20261116.html': csnPage }, async (base) => {
    assert.deepEqual((await CUSTOM_ADAPTERS.csn!(cfgOf('csn', base), NOW)).map((o) => o.providerEventId), ['123456'], "yesterday's page missing is no error");
  });
  // CWA: two zip bundles.
  await serve({}, async (base) => {
    await assert.rejects(CUSTOM_ADAPTERS.cwa!(cfgOf('cwa', base), NOW), /^Error: cwa: every request failed \(2; last: HTTP 404\)$/);
  });
  await serve({ '/E-A0016-001.zip': zipSync({ 'a.xml': strToU8(cwaXml) }) }, async (base) => {
    assert.deepEqual((await CUSTOM_ADAPTERS.cwa!(cfgOf('cwa', base), NOW)).map((o) => o.providerEventId), ['1150000000000001']);
  });
  // IGP: a body that does not parse fails like an error status.
  await serve({ '/2026': '<html>maintenance</html>' }, async (base) => {
    await assert.rejects(CUSTOM_ADAPTERS.igp!(cfgOf('igp', base), NOW), /^Error: igp: every request failed \(1; last: .*JSON/);
  });
  await serve({ '/2026': igpYear }, async (base) => {
    assert.equal((await CUSTOM_ADAPTERS.igp!(cfgOf('igp', base), NOW)).length, 1);
  });
});

test('custom adapters: the run records a source whose every request failed as failed, with the error', async () => {
  await serve({}, async (base) => {
    const r = await fetchProvider(cfgOf('ipma', base), NOW);
    assert.equal(r.status.ok, false);
    assert.equal(r.status.error, 'ipma: every request failed (2; last: HTTP 404)');
    assert.deepEqual(r.obs, []);
  });
});

// FEED-PROV-L2: IGP's live path read only the current year's file, so on 1 January a 31 December event IGP published or
// revised after midnight UTC was never fetched live. It now reads every year of the live lookback (2 days).
test('igp: the live path reads the previous year\'s file in the first two days of January, the current one otherwise', async () => {
  const dec31 = JSON.stringify([{ codigo: 'IGP/CENSIS/RS 2026-1000', fecha_utc: '2026-12-31T00:00:00', hora_utc: '1970-01-01T23:50:00', latitud: -12.1, longitud: -77.1, profundidad: 30, magnitud: 4.0, referencia: 'Lima' }]);
  await serve({ '/2026': dec31 }, async (base, asked) => {
    // 2027-01-01 00:30Z: the 2027 file does not exist yet (404); the 2026 one holds the event.
    const rows = await CUSTOM_ADAPTERS.igp!(cfgOf('igp', base), Date.parse('2027-01-01T00:30:00Z'));
    assert.deepEqual(rows.map((o) => o.providerEventId), ['IGP/CENSIS/RS 2026-1000']);
    assert.deepEqual([...new Set(asked)], ['/2026', '/2027']);
  });
  await serve({ '/2027': '[]' }, async (base, asked) => {
    await CUSTOM_ADAPTERS.igp!(cfgOf('igp', base), Date.parse('2027-01-03T00:30:00Z'));
    assert.deepEqual(asked, ['/2027'], 'from 3 January on, one file');
  });
});

test('ign: a file without a readable dias30 is an error, not an empty list', async () => {
  await serve({ '/a.js': 'var dias3 = {"features": []};' }, async (base) => {
    await assert.rejects(CUSTOM_ADAPTERS.ign!(cfgOf('ign', `${base}a.js`), NOW), /^Error: ign: no dias30 object in the answer/);
  });
  await serve({ '/a.js': 'var dias30 = {"features": [ {"x": 1,} ]};' }, async (base) => {
    await assert.rejects(CUSTOM_ADAPTERS.ign!(cfgOf('ign', `${base}a.js`), NOW), /^Error: ign: dias30 does not parse/);
  });
  await serve({ '/a.js': 'var dias30 = {"features": []};' }, async (base) => {
    assert.deepEqual(await CUSTOM_ADAPTERS.ign!(cfgOf('ign', `${base}a.js`), NOW), [], 'an empty list stays a valid answer');
  });
});

// --- CWA's zip bundles are unpacked under limits (src/fetch-body.ts ZIP_LIMITS) ------------------------------------

const MiB = 1024 * 1024;

/** Where `zip`'s first central directory entry starts. */
const directory = (zip: Buffer): number => zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));

/** `zip` with the declared unpacked size of its first central directory entry rewritten. */
function declaring(zip: Uint8Array, size: number): Uint8Array {
  const out = Buffer.from(zip);
  out.writeUInt32LE(size, directory(out) + 24);
  return out;
}

/** The one-entry `zip` with its directory entry in ZIP64 form: both size fields hold the marker 0xffffffff and an extra
 *  field holds the sizes, `size` the unpacked one. With `extra` false the markers stand without that field. */
function zip64(zip: Uint8Array, size: number, extra = true): Uint8Array {
  const src = Buffer.from(zip);
  const at = directory(src);
  const end = src.length - 22;
  const field = Buffer.alloc(extra ? 20 : 0);
  if (extra) {
    field.writeUInt16LE(1, 0);
    field.writeUInt16LE(16, 2);
    field.writeBigUInt64LE(BigInt(size), 4);
    field.writeBigUInt64LE(BigInt(src.readUInt32LE(at + 20)), 12);
  }
  const head = Buffer.from(src.subarray(at, end));
  head.writeUInt32LE(0xffffffff, 20);
  head.writeUInt32LE(0xffffffff, 24);
  head.writeUInt16LE(field.length, 30);
  const named = 46 + head.readUInt16LE(28);
  const tail = Buffer.from(src.subarray(end));
  tail.writeUInt32LE(head.length + field.length, 12);
  return Buffer.concat([src.subarray(0, at), head.subarray(0, named), field, head.subarray(named), tail]);
}

/** `zip` with the compression method of its first central directory entry rewritten. */
function compressedAs(zip: Uint8Array, method: number): Uint8Array {
  const out = Buffer.from(zip);
  out.writeUInt16LE(method, directory(out) + 10);
  return out;
}

/** `zip` with a zip64 end record that says the directory holds `entries` entries. */
function claiming(zip: Uint8Array, entries: number): Uint8Array {
  const src = Buffer.from(zip);
  const end = src.length - 22;
  const record = Buffer.alloc(56);
  record.writeUInt32LE(0x06064b50, 0);
  record.writeUInt32LE(entries, 32);
  record.writeUInt32LE(src.readUInt32LE(end + 16), 48);
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50, 0);
  locator.writeUInt32LE(end, 8);
  return Buffer.concat([src.subarray(0, end), record, locator, src.subarray(end)]);
}

const files = (n: number, body: (i: number) => Uint8Array, ext = 'xml'): Record<string, Uint8Array> =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}.${ext}`, body(i)]));
const noise = (n: number): Uint8Array => {
  const out = new Uint8Array(n);
  for (let i = 0, x = 1; i < n; i++) out[i] = x = (x * 48_271) % 2_147_483_647;
  return out;
};

const REFUSED: [string, () => Uint8Array, RegExp][] = [
  ['65 entries', () => zipSync(files(65, () => strToU8(cwaXml))), /zip: over 64 entries/],
  ['65 entries, none of them XML', () => zipSync(files(65, () => strToU8('x'), 'txt')), /zip: over 64 entries/],
  ['a 2 MiB entry', () => zipSync({ 'a.xml': new Uint8Array(2 * MiB) }), /zip: an entry over 1048576 bytes/],
  ['a deflated entry declaring 4 GB, more than its bytes can expand to', () => declaring(zipSync({ 'a.xml': strToU8(cwaXml) }), 0xfffffff0), /zip: invalid zip data/],
  ['a stored entry declaring 4 GB', () => declaring(zipSync({ 'a.xml': strToU8(cwaXml) }, { level: 0 }), 0xfffffff0), /zip: an entry over 1048576 bytes/],
  ['a deflated entry declaring 2 MiB that its bytes could expand to', () => declaring(zipSync({ 'a.xml': noise(4096) }), 2 * MiB), /zip: an entry over 1048576 bytes/],
  ['a ZIP64 entry stating 2 MiB', () => zip64(zipSync({ 'a.xml': noise(4096) }), 2 * MiB), /zip: an entry over 1048576 bytes/],
  ['a ZIP64 stored entry stating over 4 GiB', () => zip64(zipSync({ 'a.xml': strToU8(cwaXml) }, { level: 0 }), 2 ** 32 + 5), /zip: an entry over 1048576 bytes/],
  ['a ZIP64 deflated entry stating over 4 GiB', () => zip64(zipSync({ 'a.xml': strToU8(cwaXml) }), 2 ** 32 + 5), /zip: invalid zip data/],
  ['ZIP64 markers without the ZIP64 field', () => zip64(zipSync({ 'a.xml': strToU8(cwaXml) }), 0, false), /zip: invalid zip data/],
  ['an entry the filter would not take, declaring 4 GB', () => declaring(zipSync({ 'b.txt': strToU8('x'), 'a.xml': strToU8(cwaXml) }), 0xfffffff0), /zip: invalid zip data/],
  ['an unknown compression method', () => compressedAs(zipSync({ 'a.xml': strToU8(cwaXml) }), 99), /zip: unknown compression type 99/],
  ['a stored entry over 1 MiB that declares 10 bytes', () => declaring(zipSync({ 'a.xml': new Uint8Array(1.5 * MiB) }, { level: 0 }), 10), /zip: an entry over/],
  ['9 MiB in all', () => zipSync(files(9, () => new Uint8Array(MiB))), /zip: over 8388608 bytes unpacked/],
  ['2.4 MiB packed', () => zipSync(files(3, () => noise(0.8 * MiB)), { level: 0 }), /zip: over 2097152 bytes packed/],
  ['a zip64 record claiming millions of entries', () => claiming(zipSync(files(65, () => strToU8(cwaXml))), 5_000_000), /zip: over 64 entries/],
  ['a zip64 record claiming entries the directory lacks', () => claiming(zipSync({ 'a.xml': strToU8(cwaXml) }), 5_000_000), /zip: invalid zip data/],
  ['a bundle over its download cap', () => new Uint8Array(BODY_CAPS.zip + 1), /body over \d+ bytes/],
];

test('cwa: a bundle past a zip limit is refused whole and the other bundle\'s rows are kept', async () => {
  assert.deepEqual(ZIP_LIMITS, { entries: 64, entryBytes: MiB, totalBytes: 8 * MiB, packedBytes: 2 * MiB });
  const good = zipSync({ 'a.xml': strToU8(cwaXml) });
  for (const [name, bad, error] of REFUSED) {
    const zip = bad();
    // Both bundles refused: the adapter fails and names the limit. (Over plain http a bundle is capped at 1 MiB, so
    // the bundles larger than that come from a stub in the next test.)
    if (zip.length <= MiB) {
      await serve({ '/E-A0015-001.zip': zip, '/E-A0016-001.zip': zip }, async (base) => {
        await assert.rejects(CUSTOM_ADAPTERS.cwa!(cfgOf('cwa', base), NOW), error, name);
      });
      await serve({ '/E-A0015-001.zip': zip, '/E-A0016-001.zip': good }, async (base) => {
        assert.deepEqual((await CUSTOM_ADAPTERS.cwa!(cfgOf('cwa', base), NOW)).map((o) => o.providerEventId), ['1150000000000001'], name);
      });
    }
  }
  // At the limit: 64 entries are read.
  await serve({ '/E-A0016-001.zip': zipSync(files(ZIP_LIMITS.entries, () => strToU8(cwaXml))) }, async (base) => {
    assert.equal((await CUSTOM_ADAPTERS.cwa!(cfgOf('cwa', base), NOW)).length, 1);
  });
});

test('cwa: the limits hold for the bundles as the https bucket serves them', async (t) => {
  let zip: Uint8Array = new Uint8Array();
  t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.from(zip)));
  for (const [name, bad, error] of REFUSED) {
    zip = bad();
    await assert.rejects(CUSTOM_ADAPTERS.cwa!(cfgOf('cwa', 'https://bucket.example/'), NOW), error, name);
  }
});

/** The name and unpacked length of each entry `unzipBounded` returns for the XML ones. */
const unpacked = (zip: Uint8Array): [string, number][] =>
  Object.entries(unzipBounded(zip, (name) => name.endsWith('.xml'))).map(([name, bytes]) => [name, bytes.length]);

test('cwa: an entry longer than it declares is cut at the declared size', async () => {
  const short = declaring(zipSync({ 'a.xml': strToU8(cwaXml + ' '.repeat(512 * 1024)) }), 10);
  await serve({ '/E-A0015-001.zip': short, '/E-A0016-001.zip': zipSync({ 'a.xml': strToU8(cwaXml) }) }, async (base) => {
    assert.equal((await CUSTOM_ADAPTERS.cwa!(cfgOf('cwa', base), NOW)).length, 1);
  });
  assert.deepEqual(unpacked(short), [['a.xml', 10]]);
  // Bytes that do not compress travel in DEFLATE's stored blocks, which are cut the same way.
  assert.deepEqual(unpacked(declaring(zipSync({ 'a.xml': noise(100_000) }), 10)), [['a.xml', 10]]);
  assert.deepEqual(unpacked(zip64(zipSync({ 'a.xml': noise(100_000) }), 10)), [['a.xml', 10]]);
});

test('cwa: an entry declaring more than it holds is returned at its own length', () => {
  const xml = strToU8(cwaXml);
  assert.deepEqual(unpacked(declaring(zipSync({ 'a.xml': xml }), xml.length + 500)), [['a.xml', xml.length]]);
});

test('cwa: a ZIP64 entry within the limits is read at the sizes its ZIP64 field states', async () => {
  const xml = strToU8(cwaXml);
  const alone = zip64(zipSync({ 'a.xml': xml }), xml.length);
  const withRecord = claiming(alone, 1);
  for (const zip of [alone, withRecord]) {
    assert.deepEqual(unpacked(zip), [['a.xml', xml.length]]);
    await serve({ '/E-A0016-001.zip': zip }, async (base) => {
      assert.deepEqual((await CUSTOM_ADAPTERS.cwa!(cfgOf('cwa', base), NOW)).map((o) => o.providerEventId), ['1150000000000001']);
    });
  }
});

test('cwa: an entry the filter does not take is not unpacked and its size does not count', () => {
  const xml = strToU8(cwaXml);
  assert.deepEqual(unpacked(zipSync({ 'big.bin': new Uint8Array(2 * MiB), 'a.xml': xml })), [['a.xml', xml.length]]);
  assert.deepEqual(unpacked(compressedAs(zipSync({ 'b.txt': xml, 'a.xml': xml }), 99)), [['a.xml', xml.length]]);
});

test('cwa: one bundle\'s attempts share one deadline', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    asked.push(url);
    // Each attempt takes 30 s of the clock and fails.
    t.mock.timers.setTime(Date.now() + 30_000);
    throw new Error('fetch failed');
  });
  assert.equal(GET_DEADLINE_MS, 45_000);
  await assert.rejects(CUSTOM_ADAPTERS.cwa!(cfgOf('cwa', 'https://bucket.example/'), NOW), /every request failed \(2; last: deadline: 45000 ms spent after 2 attempt\(s\); last: fetch failed\)/);
  assert.equal(asked.length, 4, 'two attempts a bundle, not three');
});
