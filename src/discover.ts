import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { markdownText } from '../scripts/lib/findings.mjs';
import { crashText } from './actions-log.js';
import { REGISTRY_PATH, envNumber } from './config.js';
import { BODY_CAPS, fetchTextBounded } from './fetch-body.js';
import { clip } from './scan.js';
import type { ProviderConfig } from './types.js';
import { str } from './util.js';

/**
 * Source discovery-assist (monthly): scans the FDSN datacenter registry for newly-registered
 * event services + re-probes a curated list of known-but-not-yet-added FDSN endpoints (dead /
 * blocked / moved when last checked — they sometimes revive), and writes a Markdown report of
 * any that now return events. It NEVER auto-adds a source — discovery only. A human vets each
 * (format quirks, timezone, license, reliability) and flips `active:true` in the registry.
 */
const FDSN_REGISTRY = 'https://www.fdsn.org/ws/datacenters/1/query';
const PROBE_TIMEOUT_MS = envNumber('PROBE_TIMEOUT_MS', 20_000);
const startISO = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 19);

/** Known FDSN event endpoints outside the datacenter registry — down when last checked; kept
 *  here so a monthly re-probe surfaces them if they come back. Add new leads to this list. */
const CURATED: { dc: string; url: string }[] = [
  { dc: 'IGN (Spain)', url: 'http://fdsnws.sismologia.ign.es/fdsnws/event/1/query' },
  { dc: 'BGR (Germany)', url: 'http://eida.bgr.de/fdsnws/event/1/query' },
  { dc: 'University of Bergen (Norway)', url: 'http://eida.geo.uib.no/fdsnws/event/1/query' },
  { dc: 'KOERI (Turkey)', url: 'http://eida.koeri.boun.edu.tr/fdsnws/event/1/query' },
  { dc: 'NORSAR (Norway)', url: 'https://www.norsardata.no/fdsnws/event/1/query' },
  { dc: 'GeoSphere / ZAMG (Austria)', url: 'https://geoweb.zamg.ac.at/fdsnws/event/1/query' },
  { dc: 'SGC (Colombia)', url: 'https://sismo.sgc.gov.co/sgcsismo/fdsnws/event/1/query' },
  { dc: 'Geoscience Australia', url: 'https://earthquakes.ga.gov.au/fdsnws/event/1/query' },
  { dc: 'NIEP (Romania)', url: 'http://eida-sc3.infp.ro/fdsnws/event/1/query' },
  { dc: 'ICGC (Catalonia)', url: 'https://ws.icgc.cat/fdsnws/event/1/query' },
  { dc: 'Raspberry Shake', url: 'https://fdsnws.raspberryshakedata.com/fdsnws/event/1/query' },
];

/** Event services a human reviewed and decided not to add (APIs.md, *Sources looked at and not added*): never probed and
 *  never listed as a candidate again, so a monthly run does not reopen the decision; the report names them in one
 *  line. Remove an entry to have the host probed again. */
export const DECLINED: { host: string; dc: string; issue: number; why: string }[] = [
  {
    host: 'api.geoshake.org',
    dc: 'GeoShake Data Center',
    issue: 38,
    why: 'a community MEMS network: 4 events in its whole catalogue (2026-09-18 → 10-03, Puerto Rico), each a quake the feed already had or a mislocated one; its "magnitude" is an intensity (MMI), not a magnitude, and it has no depth or creation time: no gain to measure (round 20)',
  },
  // The same application serves the same event service on its map host (round 20 review).
  { host: 'map.geoshake.org', dc: 'GeoShake Data Center (map host)', issue: 38, why: 'the event service of api.geoshake.org under another host name' },
  // The CURATED lead above stays: removing this entry brings the monthly probe back.
  {
    host: 'eida-sc3.infp.ro',
    dc: 'NIEP (Romania)',
    issue: 136,
    why: "an unadvertised SeisComP event service on NIEP's EIDA waveform host (the FDSN registry lists no fdsnws-event for NIEP); answered 1 of 3 monthly probes (2026-11-01, over http; https unconfirmed) and timed out on 2026-11-16 with every infp.ro host; no licence or terms found; NIEP's solutions already reach the feed through EMSC (author NIEP on 6 of 11 Romanian events, 2026-11-01..15)",
  },
];

/** Labels of a host name that name a service, not its operator (`api.geoshake.org` → `geoshake`). */
const GENERIC_HOST_LABELS = new Set(['api', 'www', 'ws', 'service', 'services', 'webservices', 'fdsnws', 'data']);

/** The registry id a candidate's entry suggests: the host's first label that is not a generic service label. */
export function candidateId(host: string): string {
  const labels = host.toLowerCase().split('.');
  const label = labels.slice(0, -1).find((l) => !GENERIC_HOST_LABELS.has(l)) ?? labels[0] ?? '';
  return label.replace(/[^a-z0-9]/g, '') || 'src';
}

/** The registry entry the report suggests for a candidate. The probe reads no licence: `license` is "unknown" until a
 *  human reads the source's terms (the entry is never added automatically). */
export function suggestedEntry(c: { dc: string; url: string; fmt: 'text' | 'geojson' }): Record<string, unknown> {
  return {
    id: candidateId(hostOf(c.url)),
    name: c.dc,
    priority: 25,
    active: false,
    adapter: 'fdsn',
    parse: c.fmt,
    queryFormat: c.fmt === 'geojson' ? 'geojson' : 'text',
    base: c.url,
    supportsTimeRange: true,
    refreshSeconds: 600,
    license: 'unknown',
    attribution: c.dc,
    doi: null,
    contact: '',
  };
}

const hostOf = (u: string): string => {
  try {
    return new URL(u).host.toLowerCase();
  } catch {
    return u.toLowerCase();
  }
};

/** One fdsnws-event service of the FDSN data centre registry (https://www.fdsn.org/ws/datacenters/1/query). */
export interface RegistryDatacenter {
  name?: string;
  fullName?: string;
  repositories?: { services?: { name?: string; url?: string }[] }[];
}

/** The event services to probe, by host: the registry's fdsnws-event services, then the curated leads, without the
 *  hosts the feed already reads (`known`) and the ones a human declined (`declined`, DECLINED). A service whose name or
 *  address is no text is left out. Exported for the tests. */
export function candidateServices(
  datacenters: RegistryDatacenter[],
  curated: { dc: string; url: string }[],
  known: ReadonlySet<string>,
  declined: ReadonlySet<string>,
): Map<string, { dc: string; url: string }> {
  const cand = new Map<string, { dc: string; url: string }>();
  const consider = (host: string, c: { dc: string; url: string }): void => {
    if (!known.has(host) && !declined.has(host) && !cand.has(host)) cand.set(host, c);
  };
  for (const dc of datacenters)
    for (const rp of dc.repositories ?? [])
      for (const s of rp.services ?? []) {
        if (typeof s.name !== 'string' || typeof s.url !== 'string' || !/^fdsnws-event/.test(s.name) || !s.url) continue;
        const url = s.url.replace(/\/+$/, '') + '/query';
        const host = hostOf(url);
        consider(host, { dc: str(dc.fullName) || str(dc.name) || host, url });
      }
  for (const c of curated) consider(hostOf(c.url), c);
  return cand;
}

/** One probe of the registry or of a candidate service: null when there is no usable answer. Exported for the tests. */
export async function probeGet(url: string): Promise<{ status: number; body: string } | null> {
  try {
    const { status, body } = await fetchTextBounded(url, {
      timeoutMs: PROBE_TIMEOUT_MS,
      maxBytes: BODY_CAPS.live,
      headers: { 'user-agent': 'earthquakes-feed-discovery/1.0 (+https://earthquakes-feed.theshelter.app)' },
    });
    return { status, body };
  } catch {
    return null;
  }
}

/** The heading of a candidate in the report: its name as the registry sends it, as one line of plain text (the report
 *  becomes the body of an issue). */
export const candidateHeading = (c: { dc: string; fmt: string; n: number }): string => `### ${markdownText(clip(c.dc, 120))} — probe returned ${c.n} event(s) as \`${c.fmt}\``;

interface Live {
  dc: string;
  url: string;
  fmt: 'text' | 'geojson';
  n: number;
}

async function main(): Promise<void> {
  const registry = JSON.parse(readFileSync(REGISTRY_PATH, 'utf8')) as { providers: ProviderConfig[] };
  // A source's fallback host (NOA's registered node, PF-5j-NOA) is known too: when it answers again it is not a new source.
  const known = new Set(registry.providers.flatMap((p) => [p.base, ...(p.fallbackBase ? [p.fallbackBase] : [])]).map(hostOf));
  // A declined host is skipped like a known one, and named in the report.
  const declined = new Set(DECLINED.map((d) => d.host));

  // 1) Newly-registered FDSN event services (the rare, high-value case), then 2) the curated leads (re-probe the
  //    known-down endpoints).
  const reg = await probeGet(FDSN_REGISTRY);
  let registryOk = false;
  let dcs: RegistryDatacenter[] = [];
  if (reg && reg.status < 400) {
    try {
      dcs = (JSON.parse(reg.body) as { datacenters?: RegistryDatacenter[] }).datacenters ?? [];
      registryOk = true;
    } catch {
      /* fall through to curated */
    }
  }
  let cand: Map<string, { dc: string; url: string }>;
  try {
    cand = candidateServices(dcs, CURATED, known, declined);
  } catch {
    // A registry answer of an unexpected shape: the curated leads only, as before.
    registryOk = false;
    cand = candidateServices([], CURATED, known, declined);
  }

  // 3) Probe each; keep endpoints returning events in a format the generic adapter can parse
  //    (text or geojson — QuakeML-only nodes aren't usable without a new parser).
  const live = (
    await Promise.all(
      [...cand.values()].map(async ({ dc, url }): Promise<Live | null> => {
        for (const fmt of ['text', 'geojson'] as const) {
          const r = await probeGet(`${url}?format=${fmt}&limit=3&starttime=${startISO}&minmagnitude=2.5`);
          if (!r || r.status >= 400) continue;
          const b = r.body.trim();
          let n = 0;
          if (b.startsWith('{')) {
            try {
              n = ((JSON.parse(b) as { features?: unknown[] }).features ?? []).length;
            } catch {
              continue;
            }
          } else if (b.startsWith('<')) {
            continue; // QuakeML-only — not parseable by the generic FDSN adapter
          } else {
            n = b.split('\n').filter((l) => l.trim() && !l.startsWith('#')).length;
          }
          if (n > 0) return { dc, url, fmt, n };
        }
        return null;
      }),
    )
  ).filter((x): x is Live => x != null);
  live.sort((a, b) => b.n - a.n);

  const L: string[] = [];
  L.push(`Scanned the [FDSN datacenter registry](${FDSN_REGISTRY})${registryOk ? '' : ' _(fetch failed — curated leads only)_'} + ${CURATED.length} curated leads against \`providers/registry.json\` (${known.size} known hosts, ${cand.size} probed).`);
  L.push('');
  L.push(`Reviewed and not added, not probed (\`DECLINED\` in src/discover.ts): ${DECLINED.map((d) => `${d.dc} (${d.host}, #${d.issue})`).join(', ')}.`);
  L.push('');
  if (!live.length) {
    L.push('**No new working FDSN event endpoints found** — all registered datacenters are already covered and the curated leads are still down.');
  } else {
    L.push(`**${live.length} candidate source(s) returned events.** Review each (format / timezone / license / terms / reliability / whether its events are its own solutions or copies), then add to \`providers/registry.json\` and flip \`active:true\`, or add it to \`DECLINED\` with the issue that holds the evidence. The suggested entry's \`license\` is \`unknown\`: the probe reads none.`);
    L.push('');
    for (const c of live) {
      L.push(candidateHeading(c));
      L.push('```json');
      L.push(JSON.stringify(suggestedEntry(c), null, 2));
      L.push('```');
      L.push('');
    }
  }
  L.push('---');
  L.push('_Generated by `discover.yml` (monthly). Non-FDSN national feeds (e.g. Indonesia BMKG, Chile CSN) need bespoke adapters and are not auto-suggested here._');

  writeFileSync(process.env.REPORT_FILE ?? 'discovery-report.md', L.join('\n') + '\n');
  console.log(`candidates=${live.length}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(crashText('discover failed:', e));
    console.log('candidates=0');
    process.exit(0);
  });
}
