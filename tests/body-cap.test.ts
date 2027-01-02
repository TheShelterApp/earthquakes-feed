import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { isNoAnswer } from '../src/breaker.js';
import { CUSTOM_ADAPTERS, getText } from '../src/custom.js';
import { probeGet } from '../src/discover.js';
import { parseFdsnText, parseGeoJSON } from '../src/fdsn.js';
import { AnswerTooLargeError, BODY_CAPS, ERROR_BODY_BYTES, HISTORY_MAX_ANSWER_ROWS, MAX_ANSWER_ROWS, MAX_REDIRECTS, fetchBounded } from '../src/fetch-body.js';
import { type HttpGet, Pacer, fetchPolitely, httpGet } from '../src/first-solutions-collect.js';
import { fetchHttp } from '../src/history-fetch.js';
import { fetchProvider, fetchProviderWindow, loadRegistry } from '../src/providers.js';
import { comcatCounter } from '../src/stats-history.js';
import type { ProviderConfig } from '../src/types.js';
import { fetchText } from '../src/util.js';

// Every request to a source is read with a count of its decoded bytes, under one deadline, with redirects followed by
// hand (src/fetch-body.ts); a parsed answer holds at most a set number of records. The pinned-certificate path is tested
// in tls-pins.test.ts, the zip bundles in custom-failures.test.ts.

const MiB = 1024 * 1024;
const registry = loadRegistry();
const cfgOf = (id: string, over: Partial<ProviderConfig> = {}): ProviderConfig => ({ ...registry.find((p) => p.id === id)!, ...over });

/** A body of `n` bytes that costs one megabyte to make. */
function sized(n: number, status = 200): Response {
  const chunk = new Uint8Array(MiB).fill(0x61);
  return new Response(
    new ReadableStream({
      start(c) {
        for (let left = n; left > 0; left -= MiB) c.enqueue(left >= MiB ? chunk : chunk.subarray(0, left));
        c.close();
      },
    }),
    { status },
  );
}

/** Answer every fetch of the test from `answer`, without a network: the only way to an https URL here. */
function stubFetch(t: TestContext, answer: (url: string) => Response): { asked: string[]; redirects: (string | undefined)[] } {
  const seen = { asked: [] as string[], redirects: [] as (string | undefined)[] };
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    seen.asked.push(String(url));
    seen.redirects.push(init?.redirect);
    return answer(String(url));
  });
  return seen;
}

async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void, fn: (base: string) => Promise<void>): Promise<void> {
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

/** Every wrapper of a source request, with the most its answer may hold over https. */
const WRAPPERS: { name: string; cap: number; get: (url: string) => Promise<unknown> }[] = [
  { name: 'fetchText (live and sweeps)', cap: BODY_CAPS.live, get: (url) => fetchText(url, 5_000) },
  { name: 'fetchHttp (deep history)', cap: BODY_CAPS.history, get: (url) => fetchHttp(url, 5_000) },
  { name: 'getText (custom adapters)', cap: BODY_CAPS.live, get: (url) => getText(url, { retries: 0 }) },
  { name: 'httpGet (first solutions, one day)', cap: BODY_CAPS.firstSolutionsDay, get: (url) => httpGet(url, { timeoutMs: 5_000, accept: '*/*', maxBytes: BODY_CAPS.firstSolutionsDay }) },
  { name: 'httpGet (first solutions, one event)', cap: BODY_CAPS.firstSolutionsEvent, get: (url) => httpGet(url, { timeoutMs: 5_000, accept: '*/*', maxBytes: BODY_CAPS.firstSolutionsEvent }) },
  {
    name: 'probeGet (discovery)',
    cap: BODY_CAPS.live,
    // Discovery takes a failed probe as no answer, the reason dropped.
    get: async (url) => {
      const r = await probeGet(url);
      if (!r) throw new Error('no answer');
      return r;
    },
  },
];

test('body caps: the table by kind of source, far above the largest real answer (PHIVOLCS 1.9 MB, 2026-11-16)', () => {
  assert.deepEqual(BODY_CAPS, { live: 16 * MiB, history: 64 * MiB, firstSolutionsDay: 32 * MiB, firstSolutionsEvent: 32 * MiB, cleartext: MiB, page: 4 * MiB, phivolcs: 8 * MiB, zip: 4 * MiB });
  assert.ok(BODY_CAPS.page > 2 * 1_877_164);
  // One ComCat event with every superseded product (ci38457511, 2026-12-22).
  assert.ok(BODY_CAPS.firstSolutionsEvent >= 2 * 14_577_793);
});

test('body caps: every wrapper reads an answer of exactly its cap and refuses one a byte longer', async (t) => {
  let n = 0;
  const seen = stubFetch(t, () => sized(n));
  for (const w of WRAPPERS) {
    n = w.cap;
    await assert.doesNotReject(w.get('https://src.example/a'), w.name);
    n = w.cap + 1;
    await assert.rejects(w.get('https://src.example/a'), w.name.startsWith('probeGet') ? /no answer/ : new RegExp(`body over ${w.cap} bytes`), w.name);
  }
  assert.ok(seen.redirects.every((r) => r === 'manual'), 'no wrapper leaves redirects to fetch');
});

test('body caps: a gzip body is counted as it inflates, and a request over plain http holds 1 MiB at most', async () => {
  const bodies = { under: gzipSync(Buffer.alloc(BODY_CAPS.cleartext, 0x61)), over: gzipSync(Buffer.alloc(BODY_CAPS.cleartext + 1, 0x61)) };
  await serve(
    (req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' });
      res.end(req.url === '/over' ? bodies.over : bodies.under);
    },
    async (base) => {
      for (const w of WRAPPERS) {
        await assert.doesNotReject(w.get(`${base}/under`), w.name);
        await assert.rejects(w.get(`${base}/over`), w.name.startsWith('probeGet') ? /no answer/ : new RegExp(`body over ${BODY_CAPS.cleartext} bytes`), w.name);
      }
    },
  );
});

test('body cap: a streamed body past maxBytes is aborted; one under it reads as before', async () => {
  const text = 'Boğaziçi Üniversitesi\n';
  await serve(
    (req, res) => {
      if (req.url === '/big') {
        // Streamed in chunks, as a source that keeps sending would.
        res.writeHead(200, { 'content-type': 'text/plain' });
        let sent = 0;
        const tick = setInterval(() => {
          if (sent >= 5_000 || res.destroyed) {
            clearInterval(tick);
            res.end();
            return;
          }
          res.write('x'.repeat(500));
          sent += 500;
        }, 5);
        res.on('close', () => clearInterval(tick));
        return;
      }
      if (req.url === '/missing') {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('x'.repeat(5_000));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text.repeat(10), 'utf8')]));
    },
    async (base) => {
      await assert.rejects(getText(`${base}/big`, { retries: 0, maxBytes: 1_000 }), (e: Error) => {
        assert.ok(e instanceof AnswerTooLargeError);
        assert.match(e.message, /body over 1000 bytes/);
        // The host answered: an oversized body is never 'no answer' for the circuit breaker.
        assert.equal(isNoAnswer({ ok: false, error: e.message }), false);
        return true;
      });
      assert.equal(await getText(`${base}/big`, { retries: 0, maxBytes: 5_000 }), 'x'.repeat(5_000), 'exactly the cap passes');
      // UTF-8 as res.text() decodes it: the BOM dropped, multi-byte characters intact.
      assert.equal(await getText(`${base}/ok`, { retries: 0, maxBytes: 1_000 }), text.repeat(10));
      // An error status is reported as before, whatever its body.
      await assert.rejects(getText(`${base}/missing`, { retries: 0, maxBytes: 1_000 }), /^Error: HTTP 404$/);
    },
  );
});

test('body cap: an error answer keeps its status, its body read only so far', async (t) => {
  stubFetch(t, () => sized(BODY_CAPS.history + MiB, 503));
  const r = await fetchText('https://src.example/a', 5_000);
  assert.equal(r.status, 503);
  assert.equal(r.body.length, ERROR_BODY_BYTES);
});

test('body cap: an oversized answer is asked for once, retries or not', async (t) => {
  const seen = stubFetch(t, () => sized(BODY_CAPS.live + 1));
  await assert.rejects(getText('https://src.example/a', { retries: 3 }), AnswerTooLargeError);
  assert.equal(seen.asked.length, 1);
});

test('body caps: RSS and HTML sources hold 4 MiB, the cleartext ones 1 MiB, a JSON one 16 MiB', async (t) => {
  let n = 0;
  stubFetch(t, () => sized(n));
  const refuses = async (id: string, cap: number): Promise<void> => {
    n = cap + 1;
    await assert.rejects(CUSTOM_ADAPTERS[id]!(cfgOf(id), Date.parse('2026-11-16T12:00:00Z')), new RegExp(`body over ${cap} bytes`), id);
  };
  for (const id of ['egypt', 'bgs', 'ign', 'inpres', 'ga', 'ovsicori', 'igepn', 'ncs', 'csn']) await refuses(id, BODY_CAPS.page);
  // The registry's plain http sources.
  for (const id of ['mexico', 'koeri']) {
    assert.match(cfgOf(id).base, /^http:/);
    await refuses(id, BODY_CAPS.cleartext);
  }
  await refuses('aec', BODY_CAPS.live);
});

test('statistics: a ComCat count is read under the history cap', async (t) => {
  stubFetch(t, () => new Response(`{"count":7}${' '.repeat(BODY_CAPS.live + 1)}`));
  assert.equal(await comcatCounter(cfgOf('usgs'), { gapMs: 0, sleep: async () => {} })(0, 86_400_000, 6), 7);
});

test('redirects: followed hop by hop, relative ones too, and at most five', async () => {
  await serve(
    (req, res) => {
      const left = Number(/^\/hop\/(\d+)$/.exec(req.url ?? '')?.[1] ?? NaN);
      if (left > 0) {
        res.writeHead([301, 302, 303, 307, 308][left % 5]!, { location: left === 1 ? '/end' : `${left - 1}` });
        res.end('moved');
        return;
      }
      if (req.url === '/away') {
        res.writeHead(302, { location: 'data:text/plain,hello' });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end('arrived');
    },
    async (base) => {
      assert.equal((await fetchText(`${base}/hop/${MAX_REDIRECTS}`, 5_000)).body, 'arrived');
      await assert.rejects(fetchText(`${base}/hop/${MAX_REDIRECTS + 1}`, 5_000), /more than 5 redirects \(HTTP \d{3}\)/);
      await assert.rejects(fetchText(`${base}/away`, 5_000), /to a non-https URL refused/);
    },
  );
});

test('redirects: a request on https never leaves it, and the refused hop is not requested, by any wrapper', async (t) => {
  const to = (location: string): Response => new Response(null, { status: 302, headers: { location } });
  const seen = stubFetch(t, (url) => (url === 'https://src.example/a' ? to('http://mirror.example/b') : url === 'http://mirror.example/b' ? to('https://other.example/c') : new Response('end')));
  for (const w of WRAPPERS) {
    seen.asked.length = 0;
    await assert.rejects(w.get('https://src.example/a'), w.name.startsWith('probeGet') ? /no answer/ : /redirect \(HTTP 302\) to a non-https URL refused/, w.name);
    assert.deepEqual(seen.asked, ['https://src.example/a'], w.name);
  }
  // Over http the chain may move up to https, and from there on stays on it.
  await assert.doesNotReject(fetchText('http://mirror.example/b', 5_000));
  assert.equal(isNoAnswer({ ok: false, error: 'redirect (HTTP 302) to a non-https URL refused' }), false);
});

test('one deadline covers every hop and the whole body', async () => {
  await serve(
    (req, res) => {
      if (req.url === '/a') {
        setTimeout(() => {
          res.writeHead(302, { location: '/slow' });
          res.end();
        }, 100);
        return;
      }
      res.writeHead(200);
      const tick = setInterval(() => res.write('x'), 20);
      res.on('close', () => clearInterval(tick));
    },
    async (base) => {
      await assert.rejects(fetchBounded(`${base}/a`, { timeoutMs: 300, maxBytes: MiB }), { name: 'AbortError' });
    },
  );
});

// --- records -------------------------------------------------------------------------------------------------------

const textBody = (n: number): string =>
  ['#EventID|Time|Latitude|Longitude|Depth/km', ...Array.from({ length: n }, (_, i) => `e${i}|2026-12-21T00:00:00|1|1|1`), ''].join('\n');
const geojsonBody = (n: number): string =>
  JSON.stringify({ features: Array.from({ length: n }, (_, i) => ({ id: `e${i}`, properties: { time: Date.parse('2026-12-21T00:00:00Z') }, geometry: { coordinates: [1, 1, 1] } })) });

test('records: exactly 20,000 rows parse and 20,001 are refused, in both formats', () => {
  assert.equal(MAX_ANSWER_ROWS, 20_000);
  for (const [name, body, parse] of [['text', textBody, parseFdsnText], ['geojson', geojsonBody, parseGeoJSON]] as const) {
    assert.equal(parse(body(MAX_ANSWER_ROWS), 'usgs').length, MAX_ANSWER_ROWS, name);
    assert.throws(() => parse(body(MAX_ANSWER_ROWS + 1), 'usgs'), (e: Error) => e instanceof AnswerTooLargeError && e.message === 'answer over 20000 records' && !isNoAnswer({ ok: false, error: e.message }), name);
    // Deep history passes its own cap, above its largest page.
    assert.equal(parse(body(MAX_ANSWER_ROWS + 1), 'usgs', undefined, HISTORY_MAX_ANSWER_ROWS).length, MAX_ANSWER_ROWS + 1, name);
  }
});

test('records: a text row is read up to 64 columns', () => {
  const [row] = parseFdsnText(`e1|2026-12-21T00:00:00|1|1|1${'|x'.repeat(100_000)}`, 'geofon');
  assert.equal(Object.keys(row!.fields).length, 64);
});

test('records: the live path fails the source; a backfill window over a cap reads as an overflow', async (t) => {
  let answer = (): Response => new Response(textBody(MAX_ANSWER_ROWS + 1));
  stubFetch(t, () => answer());
  const live = await fetchProvider(cfgOf('geofon'), Date.parse('2026-12-22T00:00:00Z'));
  assert.deepEqual([live.status.ok, live.status.error, live.obs.length], [false, 'answer over 20000 records', 0]);
  const from = Date.parse('2026-12-01T00:00:00Z');
  const rows = await fetchProviderWindow(cfgOf('geofon'), from, from + 86_400_000);
  assert.deepEqual([rows.status.ok, rows.overflow], [false, true]);
  answer = () => sized(BODY_CAPS.live + 1);
  const bytes = await fetchProviderWindow(cfgOf('geofon'), from, from + 86_400_000);
  assert.deepEqual([bytes.status.ok, bytes.overflow], [false, true]);
  // A custom adapter's window too.
  const custom = await fetchProviderWindow(cfgOf('imo'), from, from + 86_400_000);
  assert.deepEqual([custom.status.ok, custom.overflow], [false, true]);
  // Any other failure is none.
  answer = () => new Response('', { status: 500 });
  assert.equal((await fetchProviderWindow(cfgOf('imo'), from, from + 86_400_000)).overflow, false);
});

test('first solutions: an answer over its cap is asked for once, under the day or the one-event cap', async () => {
  const asked: number[] = [];
  const get: HttpGet = async (_url, { maxBytes }) => {
    asked.push(maxBytes);
    throw new AnswerTooLargeError(`body over ${maxBytes} bytes`);
  };
  const pacer = new Pacer(1_000, () => 0, async () => {});
  for (const unit of ['day', 'event'] as const) {
    const res = await fetchPolitely('https://h.example/a', { timeoutMs: 1, accept: '*/*', unit }, pacer, get, async () => {});
    assert.equal(res.kind, 'too_large');
    assert.equal(res.attempts, 1);
  }
  assert.deepEqual(asked, [BODY_CAPS.firstSolutionsDay, BODY_CAPS.firstSolutionsEvent]);
});

// --- one way to a source -------------------------------------------------------------------------------------------

test('source requests go through fetch-body.ts: no other file fetches or reads a whole body', () => {
  // These talk to the project's own services (GitHub, R2, the state store, the published feed), never to a source.
  const own = new Set(['r2.ts', 'state-store.ts', 'state-sources.ts', 'state-rehearsal.ts', 'live-baseline.ts']);
  for (const dir of ['../src', '../scripts']) {
    const root = fileURLToPath(new URL(dir, import.meta.url));
    for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
      if (!file.endsWith('.ts') || file.endsWith('.d.ts') || file === 'fetch-body.ts' || own.has(file)) continue;
      const code = readFileSync(`${root}/${file}`, 'utf8')
        .split('\n')
        .filter((l) => !/^\s*(\/\/|\/?\*)/.test(l));
      const found = code.filter((l) => /\.text\(\)|\.arrayBuffer\(\)|(?<![\w.])fetch\(/.test(l));
      assert.deepEqual(found, [], `${dir}/${file}`);
    }
  }
});
