# Contributing

Thanks for helping build an open, free earthquake feed. The most valuable
contribution is **adding a seismic source**.

## Adding a provider

### FDSN sources (no code needed)

Most seismic agencies expose an [FDSN `event` web service](https://www.fdsn.org/webservices/).
Adding one is a single entry in [`providers/registry.json`](providers/registry.json):

```jsonc
{
  "id": "ethz", "name": "ETH Zürich / Swiss Seismological Service", "priority": 12, "active": true,
  "adapter": "fdsn", "parse": "text", "queryFormat": "text",
  "base": "https://eida.ethz.ch/fdsnws/event/1/query",
  "supportsTimeRange": true, "refreshSeconds": 600,
  "license": "CC-BY-4.0", "attribution": "Swiss Seismological Service (SED) at ETH Zürich",
  "doi": null, "contact": "https://www.seismo.ethz.ch"
}
```

- `parse`: `geojson` (USGS/EMSC-style) or `text` (FDSN pipe-delimited bulletin).
- `queryFormat`: the value sent as the FDSN `format=` query param.
- Add `"noLimit": true` if the service rejects the `limit` param (e.g. GeoNet).
- `priority`: lower = more authoritative; it's the preferred-pick tiebreak.
- `"timeoutMs": 20000` for a slow endpoint (default 8 s on the live path). A source that does not answer within it on
  5 runs in a row is skipped for a while by the live path's circuit breaker (APIs.md *Failing and silent sources*).
- `"liveActive": false` for a months-delayed catalog (e.g. ISC) — skipped on the 5-min
  live path but still backfilled for historical depth.
- `"lookbackDays": 7` for an FDSN source that publishes many events days after their origin
  (e.g. NRCan) — the live path asks it for that many days instead of 2 (at most 7, the
  window in which reports are matched by time and place).
- `"retentionDays": 7` for a source whose time-range query answers only its recent past (AFAD: its newest 1,000
  events) — backfill and remediation never ask it for an older day and report such windows as `retention`, not as
  filled (APIs.md *Turkey (AFAD)*).
- `"fallbackBase": "<query URL>"` for an FDSN source with a second host of the same catalogue
  under the same event ids (NOA) — asked when `base` fails or answers with no rows.
- `"activityBudgetHours": 72` for a source that is often quiet for a day or two, `null` for one
  that can go weeks without an event — the hours it may answer with no rows before `status.json`
  lists it as silent (default 12; see APIs.md *Failing and silent sources*).
- **License & attribution are required** — put the source's real terms and any DOI.

Once merged and enabled, the source **fills in automatically**: its recent window is
onboarded into the live `event_map`, deep history is backfilled toward the ~3-year
target, and any already-archived months are pulled from their Release, merged, and
re-rolled. No manual steps, no gaps.

Then regenerate credits and run the checks:

```bash
node scripts/gen-attributions.mjs
DATA_DIR=.data npm run aggregate   # confirm it fetches & parses (check status.json)
npm run typecheck && npm test
```

### Custom (non-FDSN) sources

For sources with a bespoke JSON/HTML/RSS format (AFAD, CENC, JMA, IPMA, …), add a
`CustomAdapter` in [`src/custom.ts`](src/custom.ts) and register it in the
`CUSTOM_ADAPTERS` map (keyed by the provider `id`); set `"adapter": "custom"` in the
registry. Return `RawObs[]`, stay fail-open, convert the source's timezone to UTC, and
reuse the shared `getText` helper (browser UA by default, a 45 s deadline over all attempts; pass
`maxBytes: BODY_CAPS.page` for an HTML or RSS answer). Never call `fetch` directly for a source (APIs.md *What a source
may answer*).
Read markup with the helpers of [`src/scan.ts`](src/scan.ts), which only go forward through the text, bound the rows of
an answer and the length of one, and report a row left out for its size to the adapter's `onSkip`. A pattern reads one
short field, clipped first, and never has two repeats that can take the same characters; `tests/parser-linear.test.ts`
refuses `[\s\S]` (a match across the document) and `[^>]` (a tag pattern). Export the parser apart from the request
and add its long inputs to that test.
Read a record's values with `str`, `num`, `idText` and `parseUtcMs` ([`src/util.ts`](src/util.ts)), never with a type
cast: a source may send any JSON type. Every report then passes [`src/admit.ts`](src/admit.ts), which bounds it
(APIs.md *Row admission*).
Print and store a source's text (an error, an id, a place) as one bounded line: `logLine`, `errorLine`, `annotate` and
`markerText` of [`src/actions-log.ts`](src/actions-log.ts), and `markdownText` of
[`scripts/lib/findings.mjs`](scripts/lib/findings.mjs) for an issue or a job summary. Do not write a `::warning::` line
by hand; `tests/actions-log.test.ts` refuses it.
A source's `base` is https: the registry loader refuses another scheme. A source with no https service is listed in
`CLEARTEXT_PROVIDERS` ([`src/config.ts`](src/config.ts)) first, and its rows then only add to events an https source
reports (APIs.md, *Sources asked over plain http*).
TLS verification is never turned off: for a host that serves its leaf certificate without
the intermediate, pin the intermediate in [`providers/tls/`](providers/tls/README.md), name it in
the entry's `"tlsIntermediates"` and pass `ca: pinnedCa(cfg)`. **Set `fields: flattenScalars(rawRecord)`** so the
provider's *entire* original vocabulary is preserved (never an allowlist — the feed's
promise is that no source field is left out by choice; only the size limits of APIs.md *Row admission* and the day
budget of *What a source may answer* apply). The existing
adapters (AFAD/CENC/TMD/KAGSR/NCS/JMA/IPMA/IGP/mexico/egypt/BGS) are the templates.

## Ground rules

- **Facts only.** Copy numeric parameters and a short factual place string — never
  verbatim prose, testimonies, logos, or a bulk clone of one source's catalog.
- **Fail-open.** A source being down must never lose or corrupt existing data.
- Keep it deterministic — no `Date.now()` inside dedup/identity resolution.

## Dev workflow

```bash
npm install
npm test          # identity / dedup / order-independence
npm run typecheck
```

Open a PR against `main`; `validate.yml` runs typecheck + tests. While the feed's own runs are held up, open runs of pull
requests from forks are cancelled (README *The heartbeat Worker*): a cancelled check says nothing about your change. A
maintainer runs it again, and your next push to the pull request starts it again too.

By contributing you agree your contribution is licensed under [CDLA-Permissive-2.0](LICENSE) (data) and
that any source you add is redistributable as factual data (see [TAKEDOWN.md](TAKEDOWN.md)).
