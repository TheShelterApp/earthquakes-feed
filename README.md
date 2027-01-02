# earthquakes-feed

An open, free earthquake feed. A GitHub Actions job aggregates earthquakes from 42
seismic networks on a schedule, deduplicates them into one feed, and commits the
result to Git — so the full history is queryable by both *when the quake happened*
and *when the feed learned about it*. Served worldwide over a CDN, free to consume.

- **Live:** <https://earthquakes-feed.theshelter.app>
- **Format:** a USGS-GeoJSON superset — any USGS-GeoJSON parser works unchanged.
- **Cost:** $0 to run (public-repo Actions) and $0 to consume (CDN, full CORS).
- **License:** [CDLA-Permissive-2.0](LICENSE); each record keeps its source's license in `provenance[]`.

An open community dataset stewarded by [TheShelterApp](https://github.com/TheShelterApp)
— see [GOVERNANCE.md](GOVERNANCE.md) and [RELATIONSHIP.md](RELATIONSHIP.md).

## Consuming the feed

Everything is plain GeoJSON/NDJSON over a CDN with `Access-Control-Allow-Origin: *`.
Start from the manifest; don't hardcode paths. **Full API reference: [APIs.md](APIs.md).**

```bash
# Catalog: every summary + partition, with freshness and cache hints:
curl -s https://earthquakes-feed.theshelter.app/v1/manifest.json

# The current day, all 42 sources deduped (one CORS-open request):
curl -s https://earthquakes-feed.theshelter.app/v1/all_day.geojson

# One recent day as a ready-to-render full-detail FeatureCollection (Pages; days in the
# live window only, older days 404 — a partition's pages_url in manifest.json tells you it exists):
curl -s "https://earthquakes-feed.theshelter.app/v1/events/$(date -u +%F).geojson"

# The week kept current without re-downloading it: per-day files with sha256 fingerprints plus
# head_seq deltas (APIs.md, Live index):
curl -s https://earthquakes-feed.theshelter.app/v1/live/index.json

# The month under the week (M >= 2.5, days through today - 6) the same way, without deltas (APIs.md, Month index):
curl -s https://earthquakes-feed.theshelter.app/v1/live/month.json

# One event's full detail: the live events of its UTC hour, full-fat (APIs.md, Event detail):
curl -s https://earthquakes-feed.theshelter.app/v1/detail/2026-10-05T09.geojson

# The share page of a significant event (M4+, felt, a tsunami flag or a PAGER alert, about the last 45 days): static
# HTML for people and link previews, the target of https://theshelter.app/event/<feed id> (APIs.md, Share pages):
curl -s https://earthquakes-feed.theshelter.app/share/event/efd_01M6Z5Z7N0YS0YZKJ7H5HDQMVE

# Any frozen day as NDJSON from the data branch, pinned to the manifest's data_commit (immutable; jsDelivr's `@data`
# branch ref can answer 403 for a file its package no longer holds). Days older than about 120 days are in archives[]:
M=$(curl -s https://earthquakes-feed.theshelter.app/v1/manifest.json)
curl -s "https://cdn.jsdelivr.net/gh/TheShelterApp/earthquakes-feed@$(jq -r .data_commit <<<"$M")/$(jq -r '[.partitions[] | select(.frozen)][0].path' <<<"$M")"

# A day of the last 11 (not frozen yet) as NDJSON: the manifest's `url` for it, on Pages:
curl -s "https://earthquakes-feed.theshelter.app/events/$(date -u +%Y/%m/%d).ndjson"

# Statistics: the catalog of the columnar day tables (today - 60 .. today) and the year and area files, each with
# its sha256 (APIs.md, Statistics; listed while providers/stats.json has derive_publish "on"):
curl -s https://earthquakes-feed.theshelter.app/v1/stats/index.json
```

### Statistics

`/v1/stats/` holds what a statistics screen needs without downloading day files or asking ComCat: one compact
columnar table per UTC day for the last 61 days (every live event with its magnitude, position, depth, place, chosen
provider, review status and report delay; the non-earthquakes and unusable rows counted), the current year and the two
before it as per-day magnitude bins plus their M5+ events, and every year since 1973 on a 0.1° grid for "near me" counts
(M4.5+ before 2000 from USGS ComCat). The index lists every file with its sha256 and the signed v2 manifest names the
index's sha256, so a client re-reads only the files whose fingerprint changed. The rows are the feed's own events,
merged by the feed's own rule (where an input is not yet re-merged, the stats builder runs the same `remergeNodes` over
it in memory); the statistics then collapse the reports of one quake that the merge keeps apart (the reconciliation:
other catalogues within 60 s, 100 km and 1.0 magnitude of an M4.5+ row, 200 km and 1.5 for M7+, ComCat's row kept) and leave out regional networks' M4.5+ solutions far outside their own
regions (ComCat's authoritative-region practice), counted per file; `collapsed_into` names the row each collapsed id
folded into, so an id shared from the live map still resolves after the collapse. The year and area files come from the `stats` workflow (`src/stats-history.ts`, every
6 h): it rebuilds a year when the checksums of its inputs change, checks each year against USGS ComCat's M6+ and M4.5+
counts before it commits the files to `data`, and keeps a year's previous files when the check fails. Format, row rule,
inputs and completeness epochs: [APIs.md](APIs.md#get-v1statsindexjson--statistics). `providers/stats.json` holds the
switches (`derive_publish` off / shadow / on, `history_enabled`).

### Rolling summary feeds (USGS-style matrix)

`/v1/{threshold}_{window}.geojson`, `threshold ∈ {all, 1.0, 2.5, 4.5, significant}`,
`window ∈ {hour, day, week, month}` — e.g. `4.5_week.geojson`, `all_hour.geojson`.
The threshold in the name is a *minimum*, not a promise: a file that would blow the size
budget is republished one magnitude rung higher (up to M≥5.0) — month files start at
M≥2.5, but a dense week escalates too. Read `metadata.min_mag` for the effective floor
instead of inferring it from the name. If even that doesn't fit, the **oldest** features
are dropped and `metadata.truncated: true` says so — the file then covers a shorter span
than its window name implies. `significant` is `sig≥600` or `mag≥6` (a predicate, so no
floor applies to it). Summaries carry **compact** Features — full top-level properties +
`feed` core (`aliases`, `chosen_provider`, …) but no `feed.provenance[]`; the full
per-provider detail lives in the day files and partitions below.

### Historical day slices

Same Features, two shapes per UTC day:

- `/v1/events/YYYY-MM-DD.geojson` — FeatureCollection on Cloudflare Pages for the days
  in the live window (~45 days); present **iff** the partition entry in `manifest.json`
  carries `pages_url`. Convenient for map time-sliders.
- `events/YYYY/MM/DD.ndjson` — one Feature per line, full history, on the `data`
  branch (via jsDelivr `@data`), and for the unfrozen days (the last 11) also on Pages
  at `https://earthquakes-feed.theshelter.app/events/YYYY/MM/DD.ndjson`, which their
  `url` names. Discover paths, counts, and `frozen`/`pages_url` through `manifest.json`.
  **From the merge of PR #154 (2026-11-16, the port of #120), `@data/events/...` holds a day only once it
  is frozen; use `pages_url` / the manifest** (APIs.md, *Historical day partitions*): the
  unfrozen days are then on Pages only, and the day that froze last stays there for one
  more day.

Both shapes are **full-fat** (complete `feed.provenance[]` with each provider's original
`fields`) — only the rolling summaries are compact.

For an **immutable, cache-forever** copy of a `frozen` partition, pin it to the
manifest's `data_commit` (a git SHA) instead of the `@data` branch ref:
`https://cdn.jsdelivr.net/gh/TheShelterApp/earthquakes-feed@<data_commit>/events/YYYY/MM/DD.ndjson`.
Very old months live in Release tarballs — see `manifest.archives[]` (`partitions[]`
overrides `archives[]` for any day in both). An archive month's asset is `events-YYYY-MM.tar.zst`, or after a re-roll
or a re-merge `events-YYYY-MM.e<N>.tar.zst` (the entry names the current one; earlier ones stay in the Release, listed in
`previous[]`). Re-merged assets hold `superseded` lines beside the live ones: keep `feed.state === "live"`.

### The Feature shape

Top-level `properties` is the full USGS-standard set (`mag`, `place`, `time` in ms,
`updated`, `status`, `net`, `tz`/`url`/`felt`/`cdi`/`mmi`/`alert`/`sig`/`nst`/`dmin`/
`rms`/`gap`/`code`/`ids`/`sources`/`types`/`title`, …) plus cross-source extras when a
source provides them (`author`, `magAuthor`, `catalog`, `country`/`province`/…). A
top-level `source` (= `net`) sits beside `id`/`geometry`/`properties`; `coordinates`
omits the depth slot (never `null`) when unknown. These top-level values are a
**fill-only field merge** — the chosen provider's coherent solution leads, gaps fill
from the other providers, core geometry/magnitude is never mixed across solutions.

**No allowlist of source fields:** each provider's *complete* original vocabulary is
preserved verbatim under `provenance[].fields` (dedup is field-addressable, not a
lowest-common-denominator subset); only size limits remove a member, and each removal is
counted ([APIs.md](APIs.md), *Row admission*, and *What a source may answer* for a source over its budget for an event
day). Top-level values have fixed types and ranges.
Feed-specific data lives under `properties.feed`:

```jsonc
{
  "type": "Feature",
  "id": "efd_01KWQM1FJ06ZG64AHRSAVXS7CW",     // stable feed id, never churns
  "source": "usgs",                            // = properties.net (chosen network)
  "geometry": { "type": "Point", "coordinates": [lon, lat, depthKm] },  // [lon, lat] if depth unknown
  "properties": {
    "mag": 4.6, "magType": "ml", "place": "…", "time": 1783204207460,
    "updated": 1783204304415, "status": "reviewed", "net": "usgs", "type": "earthquake",
    "nst": 41, "dmin": 0.35, "rms": 0.82, "gap": 71, "felt": 12, "mmi": 3.4, "sig": 326,
    "feed": {
      "feed_id": "efd_…",
      "event_time": "…Z", "ingest_time": "…Z",   // the two clocks
      "first_seen_seq": 1516, "ingest_seq": 1702, "revision": 3, "state": "live", "tombstone": false,
      "chosen_provider": "usgs",
      "aliases": ["usgs:us7000nabc", "emsc:20260704_0000117"],
      "provenance": [ { "provider": "usgs", "native_id": "us7000nabc", "mag": 4.6,
        "status": "reviewed", "license": "US-PD", "attribution": "…", "chosen": true,
        "fields": { "code": "us7000nabc", "ids": ",us7000nabc,", "nst": 41, … } }, … ]
    }
  }
}
```

### Freshness

Scheduled runs are best-effort (GitHub delays low-activity crons — often ~hourly,
not every 5 min). Treat the feed as an archive that is usually minutes-fresh, not a
guaranteed real-time bus. Every FeatureCollection carries
`metadata.generated` (ms epoch) and `metadata.age_seconds`; the manifest carries the same
clock as the top-level `generated` (ms epoch) and `generated_iso`, plus
`freshness.stale_after_seconds` (default 1800). Consumers should mark the layer
degraded past that and fall back to their own real-time source (e.g. the EMSC
WebSocket) if they have one. For live-map dedup, index `feed.aliases[]` and merge a
WebSocket event that shares an alias or falls within ±60 s / ±10 km (for a large quake,
both ≥ M5.5, the window widens to `20 + 20·(min(M) − 5.5)` km, at most 50 km, while
|ΔM| ≤ 1 — see [APIs.md](APIs.md#realtime--client-dedup)). Drop every feature whose
`feed.state` is not `live`: an event superseded by a merge (once agencies' solutions
converged) or deleted (tombstoned) stays published, compact and non-live, for 48 h so
pollers see the removal ([APIs.md](APIs.md#retired-events)). A UTC day over its size limit (7 MiB, more than twice the
largest so far) is published without some of its events, the retired ones first
([APIs.md](APIs.md#size-of-a-day)).

## Sources

42 networks, configured in [`providers/registry.json`](providers/registry.json)
(add more — see [CONTRIBUTING.md](CONTRIBUTING.md)). A server runner has no CORS limit,
so the feed carries national sources a browser can't reach directly, down to small
local magnitudes. Full credits: [ATTRIBUTIONS.md](ATTRIBUTIONS.md).

- **Global (FDSN):** USGS/ANSS, EMSC/CSEM, GEOFON, ISC (reviewed but months-delayed — backfill-only).
- **Europe (FDSN):** INGV (Italy), RESIF + RéNaSS + IPGP (France), NOA (Greece), ETHZ (Switzerland), KNMI (Netherlands), LMU (Germany/Bavaria).
- **Americas / Oceania (FDSN):** NCEDC + SCEDC (California), NRCan (Canada), GeoNet (New Zealand), AusPass (Australia), USP (Brazil).
- **National APIs (custom adapters):** AFAD (Turkey, to ~M0.6), CENC (China), JMA (Japan), NCS (India), TMD (Thailand + Myanmar), CWA (Taiwan), KAGSR (Russia — Kamchatka/Kurils), BMKG (Indonesia), IGN (Spain), IMO (Iceland), IPMA (Portugal + Azores), BGS (UK), ENSN (Egypt), SSN (Mexico), IGP (Peru), OVSICORI (Costa Rica), IG-EPN (Ecuador), CSN (Chile), INPRES (Argentina), GA (Australia), GeoSphere (Austria), KOERI (Turkey), PHIVOLCS (Philippines, an HTML bulletin parsed by a custom adapter), AEC (Alaska — automatic solutions within minutes, published as `automatic`; its ids are ComCat ids).

A monthly [`discover.yml`](.github/workflows/discover.yml) scans the FDSN datacenter
registry and re-probes known-down endpoints, opening an issue with vetted candidates, or
refreshing the oldest open one it opened itself (an issue by anyone else is left alone) —
new sources are reviewed and enabled by hand, then **auto-backfilled** into history.

Kazakhstan, Kyrgyzstan, Uzbekistan, Tajikistan, Turkmenistan, Belarus, Ukraine, and
Pakistan have no open real-time earthquake API (KNDC is CTBTO-restricted; others publish
only delayed waveforms); Iran (IRSC) geo-restricts to domestic IPs, and Romania (INFP/NIEP) has no
advertised, reliably reachable event service (its solutions arrive through EMSC; APIs.md, *Sources looked at and not
added*). Those regions are covered via the global catalogs until an
open, reachable source appears. The Philippines (PHIVOLCS) has no machine API either, but is a source: its public
HTML bulletin is read by a custom adapter (hypocentre parameters only).

## Architecture

- **Source of truth** is an append-only **observation log**
  (`knowledge/observations/…`) on the `data` branch — one bitemporal record per
  provider report, with a global monotonic `seq`. It is never rewritten.
- Everything consumers read (summaries, day partitions, `manifest.json`) is a
  **rebuildable derived view** of that log.
- **Two phases:** `aggregate` (fetch → dedup → append the log) → `derive` (rebuild
  views, publish), both in every `aggregate` run, one after the other on the same checkout. Each source fetch is
  fail-open — one dead source loses nothing — and a source that has not answered at all (a timeout or a connection
  failure, not an HTTP error) on 5 runs in a row (about 25 min) is skipped by a circuit breaker for 2, then 3 runs
  between single probes, so a source that comes back is read again within 20 min and a host down for hours costs about
  a third of the runs its timeout instead of all of them. Tuned for freshness over run time on the week 2026-11-07 →
  11-13 (2,010 runs): 4 skipped source-runs that would have answered, against 98 with the first tuning (3 runs, back-off
  up to 12); the core sources `usgs`, `emsc` and `geofon` are always asked (`src/breaker.ts`; APIs.md *Failing and
  silent sources*). Each answer is read under a byte cap, one deadline and checked redirects (APIs.md *What a source may
  answer*).
- **One writer at a time:** `aggregate`, `backfill`, `archive` (and `derive` dispatched by hand) share the concurrency
  group `earthquakes-feed-writer` with `queue: max`, so a run waits its turn instead of being cancelled by the next
  one; every commit to `data` goes through `scripts/push-data.sh` (fetch, rebase, retry, fail loudly on a conflict). The
  side-index commits of `history`, `first-solutions` and `remediate` write only their own files and push without the
  lock. `scripts/writer-group-sim.ts` replays a week of runs under GitHub's queue rules. The queue is bounded: see
  [Writer group](#writer-group).
- **History & growth:** `backfill` walks each source backward (paced, idempotent, ~3-yr
  target), and `archive` rolls cold months (>120 d) to GitHub Releases (un-metered) and
  prunes the tree — so the `data` branch stays bounded. The run logs (`status/history`, one
  file per day since round 17, and `changes/`) keep only the current month in the tree; finished months become immutable
  gzip assets of the `logs-YYYY-MM` releases ([APIs.md](APIs.md#run-logs)). The `health`
  workflow logs the repository's size and files `feed:repo-size` above 8 GB (5.48 GB on 2026-10-04, 5.64 GB on
  2026-10-06, about 67 MB a day: GitHub keeps about one compressed copy of every large file a commit rewrites, see
  [APIs.md](APIs.md#repository-size); `scripts/repo-growth/` measures it). `event_map` is sharded by UTC
  hour of each event-day (`YYYY-MM-DD-HH.ndjson`) while git tracks it, one file per event-day once it does not (storage
  phase 3b; a day's store blob is the same canonical bytes either way) and pruned to
  a 45-day dedup horizon; identity older than that lives in the frozen day partitions. Storage phase 3 moves it out of
  git: its days live as content-addressed blobs in the state store (the `earthquakes-feed-state` Worker in front of one
  R2 bucket, GitHub OIDC, no static secret), named by `knowledge/index/generation.json`, which every aggregate and
  derive commit carries ([APIs.md](APIs.md#repository-size), phase 3). Since phase 3b the store holds the only copy: git
  tracks the generation and two sentinel files under `knowledge/index/event_map/`, every job hydrates the map from the
  store before it reads it, and a failed hydrate or persist stops the run before its push. Every source with a time-range query reached the target
  (2023-07-06) in July 2026 except ISC, whose walk is paused; a backfilled row is the
  source's solution when it was fetched, while the log holds each report as first seen
  since 2026-07-05 (`scripts/first-observations.ts`; [APIs.md](APIs.md#history-and-backfill)). A source that answers
  for its recent past only (registry `retentionDays`; AFAD since late 2026: it answers its newest 1,000 events, about 12 days at its usual rate, and is asked for the last 7 whole days only, `retentionDays: 7`, and a window that a swarm has pushed out of those 1,000 fails instead) is
  never asked for an older day: backfill skips such windows with the reason `retention` and remediation builds the day
  without it (`not_fetched` in the edition), instead of recording its empty answer as filled
  ([APIs.md](APIs.md#turkey-afad)). `gh workflow run backfill.yml -f dry_run=true` (with `starttime`, `endtime`,
  `providers`) prints the plan day by day and writes, asks and uploads nothing.
  History before 2023-07-06 goes elsewhere: the `history` walk (switched by `providers/history.json` `enabled`; on since
  2026-10-01 for its first era, 2022-07-01 → 2023-07-06: ComCat in edition 1, the 17 FDSN sources that reached the 3-year
  target in edition 2; era A takes the same 17 back to 2000-01-01; era B is ComCat alone, M ≥ 4.5 only, back to
  1973-01-01) writes
  immutable `history-YYYY` Release assets only, and the `data` branch gains just `knowledge/index/history.json` and the
  walk's small `knowledge/index/history-state.json` ([APIs.md](APIs.md#deep-history-before-2023-07-06)).
- **Remediation editions:** a backfill day whose one-day window still filled a source's page cap
  (`saturatedDays`), and the 2026-06-28..07-03 seam that 15 sources never fetched, are asked
  again in sub-day windows by the `remediate` workflow (a saturated day in hour windows, taken by its daily run; until
  an edition completes it, backfill's marker names it on the health board) and published as one additive, immutable
  edition per day in a `remediation-YYYY` Release; refills wait in a persistent queue until
  their month is archived, and the archived day is never rewritten. A day that failed goes behind the others on the
  next run, and each day has a time and request limit of its own. ComCat's late publications (M4.5+ solutions
  published or revised after the live day froze) are asked again once a day for the frozen, unarchived days of the
  last 45, each changed day getting a `late_usgs` edition built on its frozen partition
  ([APIs.md](APIs.md#remediation-editions-saturated-days-and-the-2026-07-seam)).
- **Re-merged history:** history written with the merge pass off (backfill, the deep-history build, remediation) keeps
  a quake that reached it source by source as several events; the offline re-merge (`src/remerge.ts`, config
  `REMERGE_EPOCH`, 0 = off) replays the live feed's identity steps over it in sliding 7-day windows and publishes the
  result as new assets beside the old ones: history editions `events-YYYY-MM.e<N+1>.tar.zst` (the hourly `history`
  walk), archive assets `events-YYYY-MM.e<N>.tar.zst` (`remerge.yml`, every 6 h, compare-and-set commit) and refreshed
  remediation editions. Losers become `superseded` and keep their rows; no asset is replaced or deleted (a re-roll takes
  the next free name too, the earlier asset listed in `previous[]`) ([APIs.md](APIs.md#re-merged-history)).
- **Earliest solutions:** `first-solutions` collects the version histories that ComCat,
  GeoNet, INGV and several SeisComP nodes keep (every solution they still hold, with its
  publication time) into a side index of Release assets, one request per second per
  source; `scripts/first-observations.ts` merges it with the log into each source's
  earliest published solution ([APIs.md](APIs.md#earliest-solutions-side-index)).
- **A newly-added source fills in automatically:** its recent live window is onboarded
  into the `event_map`, deep history is backfilled, and already-archived months are
  pulled from their Release, merged, and re-rolled — no manual steps, no gaps. Sources waiting to be onboarded take
  turns, one chunk a run, the one asked longest ago first; 288 failed tries in a row (about a day) put a warning on the
  `aggregate` run.
- **Serving split:** the live surface (summaries + recent day files + manifest) is
  published to **Cloudflare Pages** via Direct Upload (which doesn't consume the
  500 git-builds/month cap). The deploy (`scripts/pages-deploy.sh`) caps each of its
  three attempts at 7 minutes inside the job's budget; when every attempt fails, a live
  manifest under 15 minutes old keeps the run green with a warning (the next run deploys
  again), and `health`'s 30-minute freshness check stays the alarm. The R2 origin
  (`publish-r2`) is off while its settings are blank, and an R2 error never skips the
  Pages deploy. The same deploy carries the static share pages (`share/event/<feed id>.html`, at most 5,000, and a
  generic `404.html`; `src/share-pages.ts`), which `theshelter.app/event/<feed id>` redirects to: no Worker or Function
  runs for a shared link ([APIs.md](APIs.md#get-shareeventfeed-id--share-pages)). Full-history partitions serve from the `data` branch via
  **jsDelivr** (branch refs cache ~12 h — resolve through the manifest). Never
  `raw.githubusercontent.com` (60 req/hr/IP).

## Writer group

Every workflow that commits to `data` beyond its own side index takes the concurrency group `earthquakes-feed-writer`
(`queue: max`: first in, first out, up to 100 waiting), so one writes at a time. `aggregate`, the live feed's publisher,
waits in the same queue as everyone else: on 2026-11-08 a loop of 47 `backfill.yml` dispatches (a usgs refill, 4–5 s
apart) queued ahead of every aggregate run and the live manifest went 1 h 47 min stale (SHLTR-149;
`npx tsx scripts/writer-group-sim.ts incident` replays it). Since then:

- **The lock is job-level, behind a gate.** `backfill.yml`, `archive.yml`, `derive.yml` and `state-gc.yml` (which commits
  nothing but holds the group so that no aggregate persists the event map while the state store's GC applies its keep
  set) start with a `gate` job
  outside every group ([`scripts/writer-queue.mjs`](scripts/writer-queue.mjs)): it counts the writer runs created before
  its own that wait for the group or are about to enter it (aggregate included) and lets the writing job join only while
  fewer than 2 do. A refused dispatch fails in seconds with an `::error::` naming what waits; a refused scheduled run
  (backfill's hourly walk, which the heartbeat Worker dispatches without a window, or `walk-fallback.yml` after two
  missed ticks; archive's 6-hourly run) is a
  `::warning::` and a green run, and its next run does the work. `aggregate.yml` has no gate: it is never refused. The
  bound is "about 2": a gate that cannot see a run created a moment before its own can let a third in, and a gate
  that cannot read the queue refuses (the input `force` overrides both).
- **What counts as a writer run.** A scheduled or dispatched run of a writer workflow in this repository, on any branch
  (`scripts/lib/trusted-runs.mjs`). An open run of another event, a pull request's say, is named in the gate's log and
  not counted. A status with more than 100 open runs is read again by event, up to 300 runs each, and the jobs of the 100
  oldest writer runs are read. When there are more than that, the gate and the re-track check refuse (as when the queue
  cannot be read; `force` overrides the gate), and health judges the runs it has. GitHub's count of a listing can be
  slightly above the runs it lists; within the pages read, that is not taken as more runs.
- **The locked part is short.** `backfill` holds the lock on a sparse, blobless checkout of `data` (the index files and
  the months of its windows): the full checkout was 94–101 s of the 2 min 15 s each backfill held it, the backfill
  itself 0–2 s. `archive` (4 runs a day) and `derive` (by hand) keep the full checkout: each reads most of the tree.
- **Health watches it.** `feed:writer-queue` (P2) opens when more than 3 writer runs wait, or when the live manifest is
  older than 15 minutes while any does ([Health watchdogs](#health-watchdogs-githubworkflowshealthyml)).
- **The heartbeat frees it.** While `aggregate` runs wait and none has finished for 20 minutes, the heartbeat Worker
  cancels unfinished pull request runs from other repositories
  ([The heartbeat Worker](#the-heartbeat-worker-heartbeat)).

**Pacing.** Dispatch at most 2 writer runs at a time and the next ones as those finish, e.g. a refill of many windows:

```sh
for w in 2026-01-01/2026-01-08 2026-01-08/2026-01-15 …; do
  # Unfinished backfill runs among the newest 20 (the one holding the group included).
  while [ "$(gh run list -R TheShelterApp/earthquakes-feed -w backfill.yml -L 20 --json status -q '[.[] | select(.status != "completed")] | length')" -ge 2 ]; do sleep 30; done
  gh workflow run backfill.yml -R TheShelterApp/earthquakes-feed -f starttime="${w%/*}T00:00:00Z" -f endtime="${w#*/}T00:00:00Z" -f providers=usgs
  sleep 15
done
```

`node scripts/writer-queue.mjs status` (with `GH_TOKEN` and `GITHUB_REPOSITORY` set) prints the whole queue as the gates
see it. `-f force=true` joins whatever waits; every aggregate run then waits behind it, so keep it for a single urgent run. To
drain a queue that got too long: `gh run cancel <id>` for the surplus runs (never the one holding the group).

## Run locally

Requires Node 22.19+ (the lowest release `wrangler` runs on). `.npmrc` turns dependency install scripts off
(`ignore-scripts=true`, as in every workflow's `npm ci`); nothing here needs them, and `validate.yml` checks esbuild,
tsx and wrangler without them.

```bash
npm install
npm test          # identity / dedup / swarm-guard / revision tests
npm run typecheck

# Run the pipeline against a scratch dir (hits live public APIs, read-only). A fresh dir has no event map, which the
# readers refuse to take as empty (storage phase 3): EVENT_MAP_BOOTSTRAP=1 starts one, as the data branch's empty
# knowledge/index/generation.json does. A checkout of `data` holds no event-map day either (phase 3b): hydrate it from a
# daily backup first (APIs.md "Reading the event map outside the feed's jobs").
EVENT_MAP_BOOTSTRAP=1 DATA_DIR=.data npm run aggregate   # fetch → dedup → append log
DATA_DIR=.data PUBLIC_DIR=public npm run derive  # summaries + day files + partitions + live and month index + detail hours + manifest
DATA_DIR=.data PUBLIC_DIR=public npm run validate
```

The numeric settings read from the environment (`FETCH_TIMEOUT_MS`, `LIVE_INDEX_DAYS`, and the workflow_dispatch
inputs such as `max_units`, `months`, `max_days`, `max_years` and first-solutions' `budget_minutes`) take their default
when unset or blank; any other value must be a whole number of at least 1 (`REMERGE_EPOCH_OVERRIDE` also takes 0,
`BACKFILL_TARGET_YEARS` a fraction; `envNumber`, src/config.ts), or the run stops at once with an error naming the
variable.

## Deploy (for a fork)

1. **Bootstrap the data branch:** `bash scripts/bootstrap-data-branch.sh && git push -u origin data`
2. **Cloudflare Pages** (for the live surface): create a Direct-Upload Pages project,
   point your domain at it, and add repo secrets `CF_API_TOKEN` + `CF_ACCOUNT_ID`. Give the API token an expiry date:
   four times a day `aggregate` asks Cloudflare how long it has left and uploads a marker (the secret's name, its status
   and the days left, never the value), which the health boards count down (`platform:cf-token-expiry:api`).
3. **Enable Actions.** `aggregate` (with its derive steps) runs on a cron. Because GitHub throttles low-activity
   schedules, an external 5-minute heartbeat (`workflow_dispatch`) is recommended for tight freshness.
4. **The state store** (storage phase 3, required since phase 3b: it holds the event map, and the feed's state steps
   fail closed without it): deploy the state Worker (`state/`, its README) with your own repository id and domain, and
   point `FEED_STATE_URL` in the workflows at it; `bash scripts/phase3/dryrun.sh` rehearses a cycle with a local
   directory as the store (`FEED_STATE_BACKEND=fs:<dir>`).

### The heartbeat Worker (`heartbeat/`)

A cron-only Cloudflare Worker that dispatches `aggregate` (every 5 min), `health` (every 15 min), `health-liveness`
(:28 and :58, minutes none of its own cron slots share, with `tick=1`, so the run acts like a cron delivery instead of the manual dry run), `backfill`,
`first-solutions` and `history` (hourly), and the state store's `state-backup` (00:31 and 06:31 UTC: the second retries a lost first
dispatch or failed run before the P2 line of `feed:state-backup` and `feed:state-versions` at 12:00 UTC of the next day) and
`state-gc` (03:33 UTC, with `tick=1`: the scheduled run) through the Actions API with a fine-grained
`GH_PAT` (Actions: write). The two daily jobs keep their own GitHub crons (00:41, 03:23) as the fallback for a Worker
outage; GitHub delivered neither on 2026-11-16 or 11-17. Health has no such fallback of its own beyond its `:25` cron:
`health-liveness.yml` dispatches it when no health run reconciled for 45 minutes and mentions the owner after 90
(*Health watchdogs*, Liveness); the Worker's ticks of `health-liveness.yml` came in 2026-11-26, when GitHub had
delivered that workflow's own cron about 20 times in 6.5 days, and the cron stays its second, independent path (while
the Worker is down it is the only one, as before). It has no HTTP surface (`workers_dev = false`, `preview_urls = false`).
Cron Triggers are not exactly-once (on 2026-10-14 the one `* * * * *` trigger fired twice a minute, 30 s apart, and every
workflow was dispatched twice), so each activation first claims its (workflow, intended UTC minute) in a dispatch
ledger, one SQLite-backed Durable Object (`heartbeat/src/ledger.js`): exactly one activation per minute dispatches, a
failed dispatch releases its claim so a later activation of the minute may retry, an activation over an hour late is
skipped as stale, and an unreachable ledger never stops a dispatch. Each activation logs `dispatch …` or
`skip …: duplicate|stale`; Workers Logs keep these lines for a few days (`[observability]` in `heartbeat/wrangler.toml`),
and `wrangler tail` shows them live.

After each `aggregate` dispatch the Worker looks whether the feed's own runs still finish (`releaseHeldGroups`). GitHub
matches a concurrency group by name over every run of the repository, pull requests included, and the Worker is outside
those groups. While dispatched `aggregate` runs have not finished for 20 minutes, or `health` runs for 45 (a cancelled
run does not count as finished), it cancels the unfinished pull request runs that come from **other repositories**, the
running ones first, at most 10 a tick, and logs `cancel run <id> …` for each and one `held: …` line. It never cancels a
run of this repository, scheduled, dispatched or a pull request's. While both workflows finish on time it cancels
nothing, and a workflow that is not being dispatched (a disabled one) is not held; when a read fails, it logs
`release failed: …` and the next tick tries again. The step has its own 10-second limit and starts after the dispatch was sent. A pull request check
cancelled this way can be run again.

**Deploy it only from `main`:** `bash heartbeat/deploy.sh` refuses unless the checkout is exactly
`origin/main` with no local change under `heartbeat/` or in `scripts/lib/trusted-runs.mjs` (the one module it imports
from elsewhere) and `wrangler whoami` names `FEED_HEARTBEAT_CF_EMAIL` (a heartbeat on another account would dispatch
every workflow a second time), and tags the version with the main commit (`wrangler deployments list` lists oldest
first; the active version is the last entry). A change to the Worker goes through a pull request like any other code and is deployed after the merge.

### The state Worker (`state/`)

The event map's blob store (storage phase 3): an HTTP Worker on `feed-state.theshelter.app` (staging
`feed-state-staging.theshelter.app`) in front of one R2 bucket of content-addressed gzip blobs, with `PUT
/v1/cas/sha256/<hex>`, a framed `POST /v1/cas:batchGet`, a paged `POST /v1/gc` and `GET /v1/budget`. There is no
secret: every call carries a GitHub Actions OIDC token, checked against GitHub's keys, this repository's numeric id,
`main`, a scheduled or dispatched run on a GitHub-hosted runner, and a per-route workflow allow-list. A SQLite-backed
Durable Object meters every call against hard daily ceilings that keep the bucket inside the R2 free tier.
**Deploy it only from `main`** with `bash state/deploy.sh` (`--env staging` for staging), which refuses unless the
checkout is a clean `main` at `origin/main` and `wrangler whoami` names `FEED_STATE_CF_EMAIL`. Contract, policy,
budgets, rollback and the verify matrix: [`state/README.md`](state/README.md).

**Cron-only workflows.** `remediate` (daily, 04:43 UTC), `remerge` (`:41` every 6 h) and `stats` (`:43` every 6 h) run
on GitHub's crons and by hand only: the Worker does not dispatch them and `walk-fallback.yml` does not cover them, so
GitHub's late or dropped deliveries delay them (accepted, 2026-11-15 audit, FEED-WF-4). A delay loses nothing: the
late-ComCat refresh asks again for every frozen day 12–45 days old, so a day stays in its window for 33 daily runs; the
refill queue and the saturated days persist in `remediation.json` until a run takes them; a re-merge month waits for
the next run; and a statistics index more than 3 days behind is `feed:stats-through` (P3, below). Covering them from
the Worker would need a free minute for each (`workflowFor` is hour-aware since the state jobs moved to it, but `:41` is
backfill's and `:43` would sit beside it).

### Dependency updates (`.github/dependabot.yml`)

Dependabot proposes version updates every Monday for npm (the root `package.json`, the only one: `heartbeat/` and
`state/` have none and bundle from the root `node_modules`) and for the workflows' actions: one pull request per
ecosystem holding every minor and patch update, a pull request of its own for each major, at most 3 open per
ecosystem, and nothing released less than 7 days ago (`cooldown`; security updates are never delayed). Actions stay
pinned by full commit SHA: Dependabot moves the SHA and the `# vX.Y.Z` comment together, in every workflow at once,
which the pin test (`tests/workflow-actions.test.ts`) requires. It leaves `@theshelter/signing` alone (re-pinned by
hand, `.npmrc`) and `@types/node` majors (they follow `.nvmrc`'s Node 22). A Dependabot pull request runs
`validate.yml` like any other, under the same `.npmrc` (`ignore-scripts=true`): a new dependency with an install
script fails `tests/npm-install.test.ts` on purpose. Merge only a green one, after reading the release notes of a
major; nothing deploys from a pull request. This file schedules version updates only. Dependabot alerts, Dependabot
security updates, secret scanning and push protection are switches in the repository's settings (Settings → Advanced
Security), which only the owner changes; nothing in this repository turns them on or relies on them. Their state is read
there, not here: `gh api repos/TheShelterApp/earthquakes-feed` shows it under `security_and_analysis`, and
`gh api repos/TheShelterApp/earthquakes-feed/vulnerability-alerts` answers 204 when the alerts are on, 404 when off.

`package.json` has one `overrides` entry, `ws` `^8.23.4`: `miniflare` (part of `wrangler`) asks for one exact earlier
release. Remove the override once `miniflare` asks for 8.23.4 or later itself. `tests/npm-install.test.ts` holds the
lowest versions of `ws` and `fast-uri` the lockfile may have.

## Health watchdogs (`.github/workflows/health.yml`)

The heartbeat Worker dispatches `health.yml` every 15 minutes (:07, :22, :37, :52). The workflow's own `:25` cron is
the fallback for a Worker outage: it runs its checks only when no dispatched health run was created in the last 20
minutes (one that was cancelled or skipped does not count). One health run runs at a time (concurrency group
`health`). Every threshold is in one table, `RULES` in [`scripts/lib/findings.mjs`](scripts/lib/findings.mjs)
(alerting plan of 2026-10-22, Phase 1a). `health-liveness.yml` watches health itself from outside (*Liveness*, below).

- **`gate`** ([`scripts/reconcile.mjs`](scripts/reconcile.mjs) `--gate`): the fallback cron's skip, and the selftest.
- **Three evaluators**, run from GitHub on purpose, so they keep working when Cloudflare is the thing that broke. Each
  writes one findings document (the artifact `findings-<evaluator>`) and stays green whatever it judged; only a crash,
  or a findings file it cannot write, turns its job red.
  - `feed` ([`scripts/feed-health.mjs`](scripts/feed-health.mjs)): the live `v1` and `v2` manifests, `v1/status.json`,
    the files on `data`, the repository size, the walks' blocked markers, the writer queue and the Pages token's expiry
    marker (`cf-token-expiry`, from the aggregate runs) (a GitHub read that fails
    is `watcher:feed-github`; a truncated listing of the `data` tree is a warning, and leaves `feed:size` as it was when
    it shows no file over the line).
  - `alerts` ([`scripts/alerts-watchdog.mjs`](scripts/alerts-watchdog.mjs)): The Shelter's alert pipeline, from the
    alerts-gateway's public `https://data.theshelter.app/alerts/status.json`, the USGS `4.5_hour` canary and, with the
    `CF_ANALYTICS_TOKEN` secret, the account's usage of every free limit (with the platform's quota breaker status,
    `https://data.theshelter.app/status/quota-breaker.json`; only shares of account totals are logged, and an API error
    is redacted of the token and the account id: the run logs are public) and how long that token itself has left
    (`platform:cf-token-expiry:analytics`). The gateway constants it mirrors (polling,
    backoff, providers, free-tier caps) are checked against `tests/fixtures/platform-constants.json`: when the gateway
    changes one, update the mirror and that snapshot (`tests/platform-constants.test.ts` compares the snapshot with a
    platform checkout when one is at hand).
  - `platform` ([`scripts/platform-watchdog.mjs`](scripts/platform-watchdog.mjs)): `https://api.theshelter.app/v1/health`,
    `https://config.theshelter.app/healthz` and the config bundle's age; the staging and dev bundles' expiry, from
    `config-staging.theshelter.app/healthz` and `config-dev.theshelter.app/healthz`.
- **`usage-alarm.yml`** ([`scripts/usage-alarm.mjs`](scripts/usage-alarm.mjs), guard G11 of the 2026-11-27 server-content
  plan): outside the findings pipeline, two crons a day (idempotent) and a manual run. It reads the account's usage of
  every free limit from the GraphQL Analytics API (secret `CF_ANALYTICS_TOKEN`, variable `CF_ANALYTICS_ACCOUNT_ID`) and
  the quota breaker's status file, and fails the run, which GitHub emails, when R2 Class B passes 60 % of the month (or
  projects over 80 %), Class A passes 60 % (or projects to 100 %), Workers requests yesterday pass 70,000, D1 rows
  written yesterday pass 60,000, anything else (D1 rows read, Durable Object requests and rows written, KV reads and
  writes, R2 storage) reaches 80 %, the two feed-state Workers alone took 10,000 requests, or the breaker holds hosts.
  95 % (feed-state: 25,000 requests) is marked P1: [state/README.md](state/README.md#a-usage-line-at-p1). A dataset the
  plan cannot read fails by name, never as zero (an empty KV answer is zero: the account may not touch KV on a day).
  Public logs: shares in percent only. On a failure the order is: remove `learn`
  from ios-config, then switch `quiz_compare` off; core is never switched off by it. Offline check:
  `node scripts/usage-alarm.mjs --file tests/fixtures/usage-alarm/healthy.json --now 2026-11-16T12:00:00Z`.
- **`moderation-alarm.yml`** ([`scripts/moderation-alarm.mjs`](scripts/moderation-alarm.mjs), server move 2, section 2.6):
  outside the findings pipeline (no board issue; `health.yml`, `reconcile` and their state are not involved), one cron an
  hour at :43 and a manual run, only in `TheShelterApp/earthquakes-feed`. It reads `GET /v1/ops/moderation-flag` of the
  production api (`https://api.theshelter.app`) with the secret `MODERATION_FLAG_TOKEN` as a bearer token and fails the
  run, which GitHub emails, while a complaint waits. The log and the run summary hold one word, `ok` or `waiting`, or the
  name of a failure: `401` (token refused), `403` (refused at the edge: check Browser Integrity Check and the WAF rules),
  `404` (the route is off: the api Worker has no valid token), `503` (the api's store), `network`, `timeout`,
  `unreadable answer`, `token malformed`. Never the token, a header or the body. A network error, a timeout, 429 and 5xx
  are tried again (3 attempts, 5 s and 20 s apart); everything else fails at once. **While the secret is unset** (before
  the owner sets it, or when it is lost) a scheduled run is **green and sends no email**: it checks nothing and says
  `not configured` in the log and the run summary only. The repository variable
  `MODERATION_ALARM_REQUIRED` set to `true` makes it red, so GitHub emails
  (`gh variable set MODERATION_ALARM_REQUIRED --body true -R TheShelterApp/earthquakes-feed`, together with the secret); a
  manual run without the secret is always red. Set the secret as in `docs/runbooks/community.md` of the platform
  repository. Anyone can turn this alarm red by posting a complaint: that is its purpose. Offline check:
  `node scripts/moderation-alarm.mjs --file tests/fixtures/moderation-alarm/ok.json`.
- **`reconcile`** ([`scripts/reconcile.mjs`](scripts/reconcile.mjs)): the only job that writes issues. It applies each
  rule's holds, resolves, inhibitions, escalation and the silences, writes the boards and sets the run's conclusion. It
  runs after a failed evaluator too (its rows freeze), but not in a run cancelled by hand. Exit 1 is red for a finding;
  exit 3 is red because alerting itself is broken: the boards unreadable, a board body not created, not saved or too
  long even shrunk, a new board that cannot be labelled, board comments failing on two runs in a row, or no
  `GH_TOKEN`.

**Severity ladder.**

| Level | Meaning | Run | Board |
|---|---|---|---|
| P1 page | Alerts are not reaching users, or will stop within hours or days | Red on every run while it holds | With `HEALTH_MENTION`: a comment that mentions the owner when it opens, rises or escalates, one without a mention when it resolves; else a silent row |
| P2 urgent | Redundancy lost, or a symptom a fallback still covers | Red during its first hour, then green with `::error::` | As P1 |
| P3 ticket | Act within days, or one external source has been out long enough to matter | Green with `::warning::` | One comment when it enters, one when it escalates |
| P4 info | Normal churn, or a condition below its line | Green | The job summary only; `platform:cf-token-expiry:*` also keeps a row ("no expiry set"), without a comment |

Red only on evidence: a P1 or P2 entry held open only by its resolve count, or by a P4 sample below its line (two
providers still down after all three were), is not red. A single external source, a maintenance walk and the watcher
itself never turn a run red. The shadow rules (`alerts:canary`, `alerts:provider-silent:<id>`, `alerts:latency:<id>`,
`feed:systemic`) only log "would notify" until a pull request promotes them.

**Boards.** Three permanent issues, `[health] alert pipeline`, `[health] feed` and `[health] platform` (label
`health-board`), all three created by the first `reconcile` run (a one-time "issue opened" notification to the
repository's watchers), then pinned and locked; they are never closed. Their numbers are kept in
`scripts/health-boards.json` (#124, #125, #126) and each board is read by its number: on 2026-10-22 the label listing
of two runs answered without the boards made minutes earlier, and each of them made another set. A numbered board that
was deleted makes every run red (exit 3) until it is restored or its replacement's number is put in the file, and so
does a missing or broken file; a board marked `null` there (still to be made) is created only when the REST and GraphQL
label listings both answered without it. Two issues
with a board's title: the numbered one (else the lower number) is the board, it continues from the newer state marker
of the two, and the other is retired (renamed "… (duplicate of #N)", unlabelled, unpinned and closed). Once a day the pins and locks are checked again (`GITHUB_TOKEN` may lack the right to pin, which is a warning; the
three boards take all three of the repository's pin slots). Each body lists the open rows, the rows still confirming or
holding, the shadow rules and a "Last 7 days" table (red runs, comments, mentions, shadow would-notify), and
the alert-pipeline board the last selftest; it ends in a hidden `<!-- health-state v1 … -->` marker: the memory across
runs, so do not edit a body by hand (a broken marker starts the board empty). A body that would pass GitHub's limit
drops its log rows first, then shortens texts and lists fewer rows; the marker keeps every open row (over about a
hundred, the board is not written at all: exit 3). The label `health:p1` … `health:ok` is the board's worst open row.
- **Comments**, at most one per board per run with one item per key: when a P3 enters and when it stays open past its
  rule's age line (the escalation, on a run where its finding is present). P1/P2 (owner decision 2026-11-19): with the
  repository variable `HEALTH_MENTION`, a key that opens at P1/P2, rises into P1/P2 (`config:bundle` by age, the
  promotion below) or escalates while P1/P2 gets an item too, and the comment's first line mentions the owner
  (``@login P1 `alerts:degraded` opened``: what GitHub Mobile shows). Once per key per transition, never per run; a
  silence or an inhibition holds it back like any comment. A mentioned key that resolves gets one item without a
  mention. Without `HEALTH_MENTION`, P1/P2 rows and rises are silent edits and the red run is their alarm, as before.
  Members leaving and the other resolutions are silent edits. A comment goes out before the body that records it: one
  GitHub refuses is an `::error::`, rolled back (its mention too) and posted by the next run (`watcher:reconcile`), and
  a body that is not saved afterwards can repeat a comment, never lose one. A board locked against the bot is unlocked
  around its comment or body edit and locked again.
- **Holds.** A condition below its line is a P4 sample. Depending on the rule, a key enters after 2 runs in a row, on 4
  of the last 8 runs or after a 24 h hold, and resolves after 2 healthy runs (4 when it entered on the ratio). Runs
  count by time: a run less than 10 minutes after the previous one (a rerun, an extra dispatch) shares its sample slot,
  confirms nothing and is no healthy run of its own. A resolved key starts its samples afresh, so its next outage is a
  new episode. A finding whose start is unknown (a feed source that never fetched successfully) is held for its rule's
  line from the first run that saw it. While `status.json` is stale or unreadable every other `alerts:*` row is frozen,
  and so are the rows of an evaluator whose findings are missing; `status.json` unreadable for 60 minutes becomes a P1.
- **Inhibition.** While `feed:freshness` is open, `feed:source:*` and `alerts:provider:feed` send nothing; while
  `alerts:provider:usgs|emsc|gfz` is open, `feed:source:usgs|emsc|geofon` sends nothing; a coverage row mutes its
  providers. A held-back comment goes out once the parent resolves, only if the row's own finding is still present.

**Runbook**, one line per key (the row says since when and why):

| Key | Sev | When | First step |
|---|---|---|---|
| `alerts:status:stale` | P1 | `generatedAtMs` over 300 s old | The detector stopped ticking or publishing: the gateway Worker's logs and its last deploy |
| `alerts:status:unreadable` | P2 (2nd run); P1 after 60 min | 3 tries within 60 s fail; open for 60 min it is a P1 (`gh-detect`), since every other `alerts:*` row is frozen meanwhile | `data.theshelter.app` (edge, object), then the gateway's publishing |
| `alerts:coverage:all` | P1 | `usgs`, `emsc` and `gfz` all `ok: false` (or not polled) together for 60 s | Three agencies at once points at the gateway (egress, DNS, a deploy): its logs first |
| `alerts:coverage:two` | P2 | Two of them together for 180 s | One direct source and the feed backstop are left: which two, and their `lastError` |
| `alerts:provider:<id>` | P3 | `usgs` 30 min, `emsc` and `gfz` 60 min (15 min for `invalid` bodies), or 4 of the last 8 runs; escalates at 2 h (`usgs`, `invalid`) or 12 h | Usually the agency: act when it escalates; `invalid` means its format changed |
| `alerts:provider:<id>` (not polled) | P3 (2nd run) | `usgs`, `emsc` or `gfz` missing from `detector.providers` (all three when the list is empty); the coverage rows count it as failing | The gateway's last deploy and its provider configuration |
| `alerts:usgs:primary` | P3 | ComCat FDSN failing 6 h while the summary feed serves | Live USGS events arrive up to about 2 min later; ComCat's FDSN service |
| `alerts:usgs:deletions` | P3 | The deletions query failing 24 h; escalates at 5 d | Deleted quakes are not withdrawn: fix it inside the gateway's 7-day withdrawal window |
| `alerts:provider:feed` | P3 | The gateway's feed backstop `ok: false` 30 min | Muted while `feed:freshness` is open; else the gateway's read of `v2/manifest.json` |
| `alerts:budget` | P2 | The tightest of the gateway's six daily free-tier ratios projected to 0.75 of the day (from 02:00 UTC); resolves under 0.65 | What spends rows or requests (`budget` in `status.json`), before the degradation ladder sheds tiers (for `d1RowsWritten`: before the gateway skips its optional D1 writes) |
| `alerts:degraded` | P1; P3 when forced | The degradation ladder is active | Relieve the budget cause; a forced override is a reminder to lift it |
| `alerts:policy` | P1 | The compiled fallback policy runs instead of the signed one | Republish or repair the signed alerts policy |
| `alerts:apns` | P1 / P2 / P3 | P1: APNs not configured, `apns.problems` not empty, or split mode without production; also when today's fan-out jobs sent 0 with 3 or more pushes failed or queued for retry. P2: at least 20 pushes failed today and they are half or more of today's sent + failed (queued retries left out), or today's last fan-out job ended failed (its deadline passed before every shard reported). P3: today's `skipped_no_key` or `retry_dropped_budget` above 0 | The gateway's APNs keys for the environment named; for the delivery rules, the APNs provider key, Apple's status and the gateway's fan-out shards |
| `alerts:selftest` | P1 | The selftest (below) | Expected; never stored on a board (with `HEALTH_MENTION`, its comment mentions the owner: the push works) |
| `feed:writer-queue` | P2 | More than 3 runs wait for (or are about to enter) the `earthquakes-feed-writer` group, or the older live manifest is over 15 min old while any does (unfinished runs older than 6 h are GitHub's ghosts and do not count; neither do runs that were not scheduled or dispatched in this repository) | [Writer group](#writer-group): cancel the surplus runs (`gh run cancel <id>`), pace the dispatches; usually a burst dispatched with `force=true` |
| `feed:freshness` | P2 (unreachable: 2nd run) | The older of the live `v1` and `v2` manifests past `stale_after_seconds` (1,800 s), confirmed by a re-read 60 s later; or a manifest unreachable | The aggregate runs, the heartbeat Worker and its `GH_PAT`, the Pages deploy; `v1` fresh and `v2` stale means signing stopped |
| `feed:status` | P3 (2nd run) | `v1/status.json` unreadable | The per-source rows are frozen meanwhile: the aggregate runs' Pages publish |
| `feed:source:<id>` | P3 | Its fetch failing from `lastSuccessAt` for 3 h (`usgs`, `emsc`, `geofon`), 12 h (the others) or 2 h (HTTP 401/403/404/410, a schema error, a certificate), or silent or frozen past its activity budget; for a source that never fetched successfully, that line counts from the first run that saw it; escalates at 24 h (core sources, definite errors) | Usually the agency; a certificate: [providers/tls/README.md](providers/tls/README.md); a 404 or a schema error: the adapter |
| `feed:breaker:<id>` | P3 (P4 below 6 h) | The aggregate's circuit breaker has kept the source from being asked for 6 h or more (`providers.<id>.breaker.open_since`): no answer at all on 5 runs in a row and on every probe since (one every 15–20 min); resolves when a probe gets an answer | The source's own `feed:source:<id>` row; `curl` its query from outside (a host down, or one blocking the runner); nothing to reset: the next answering probe closes it |
| `feed:cert:<id>` | P3 | A pinned leaf with under 7 days left; escalates at 2 days left | Pin the new leaf's intermediate if its issuer changed ([providers/tls/README.md](providers/tls/README.md)) |
| `feed:size` | P3 | A status-history day file over 5 MB, or any other file on `data` over 45 MB | Slim what grows ([APIs.md](APIs.md#run-logs)): GitHub rejects a pushed file above 100 MiB |
| `feed:repo-size` | P3 | The repository over 8,000,000 KB | [APIs.md](APIs.md#repository-size) |
| `feed:stats` | P2 (after 30 min) | `providers/stats.json` says `derive_publish: "on"` and the live v1 manifest has no `stats` pointer | derive's `::warning::stats dropped: …` says why; the live feed is unaffected and the app keeps its last verified statistics |
| `feed:stats-through` | P3 | With `history_enabled`, the statistics index's `through` null or more than 3 days behind the last frozen day | The stats builder's runs (`stats.yml`) and its ComCat gate |
| `feed:stats-days` | P3 | The statistics index names `missing_days` | A window day with neither an event-map day nor a partition on `data`; today only once 30 min past 00:00 UTC without an event (ingest stalled or every provider failing: see `feed:freshness` and the `feed:source:<id>` rows) |
| `feed:state-shadow` | P2 | (Title "feed run stopped at the state store"; the key keeps its phase-3a name. This row and the four below are always judged since phase 3b: no workflow reads phase 3a's kill switch, the repository variable `FEED_STATE_BACKEND`, any more.) Storage phase 3b: a state step that did not succeed in one of the newest 3 aggregate (or `derive.yml`) runs of the last 2 h (artifact `state-shadow`, the job's last step, uploaded by failed runs too; derive-publish's re-hydrate after the push included, as `hydrate-publish`): the hydrate could not read or verify the generation's days (a store request failed: token, budget, the Worker down; a blob missing or corrupt; batches of at most 2.5 MB, each retried on its own, a 60 s deadline), persist could not upload (the generation stays as it was), or a step was killed by its timeout. Each is a feed run that stopped before its push | The run's "State hydrate" / "State persist" step and its summary; the next run retries 5 minutes later, and a failure that lasts stops the feed: `feed:freshness`'s text then starts with "the newest feed runs stopped at the state store" (only while the newest run's marker failed) ([APIs.md](APIs.md#repository-size), Outage budget, Restore) |
| `feed:state-gc` | P2 | No completed `state-gc.yml` run (dry or not) in 3 days, or none on record; the newest run was held, so it deleted nothing (member `hold`; the text has the reason); or over 500 old blobs have no verified copy in a published Release and are kept (member `unverified`) | The reason and what to do: [APIs.md](APIs.md#repository-size), "Reading a GC run" and "When GC is held"; for a missing run dispatch `state-gc.yml` (`dry_run` first) |
| `feed:state-backup` | P2; P1 past 7 days | The newest daily state in a `state-YYYY-MM` Release is over 36 h old (its 00:00 UTC), a newest marker that names no day (no generation yet, or the store off) over 36 h old itself, or no backup on record | `state-backup.yml`'s run; it catches up to the first day it has not copied (at most 120 days), and GC keeps every such day |
| `feed:state-versions` | P2; P1 past 7 days or on a failed restore check | The versions of the state between the midnights are copied to Releases only through a day whose end is over 36 h ago (not while a run of the last 24 h sealed days: it is catching up), no marker on record, versions of the last 7 copied days that the store no longer had (member `missing`), or a run could not put a minute of a day it copied together from the Releases, and no later check of that day has passed (member `restore-check`, P1) | `state-backup.yml`'s step "Copy the versions between the midnights": it goes on from the first day it has not copied, oldest first ([APIs.md](APIs.md#repository-size)) |
| `feed:state-budget` | P2 / P1 | The state Worker's `GET /v1/budget`: today's Class A or B operations, bytes written or stored bytes over 60 % of its free-tier ceiling (where background work starts being refused), over 192 MiB written that day or the newest aggregate run having waited (member `pace`: the feed's runs wait, or soon will, for the store's write pace, state/README.md), or the Worker over 10,000 requests a day; P1 when the stored bytes pass 80 % (only GC lowers them), when a request of the feed itself (aggregate, derive, restore: refused only above 95 %) was refused today, or when a ref swap found its reflog slot taken (member `reflog`: an integrity alarm, state/README.md) | What spends them (the Worker's request log); at a daily ceiling the store refuses until 00:00 UTC; for the stored bytes `feed:state-gc` |
| `feed:state-quota` | P1 | Health's own `GET /v1/budget`, or a job's state step in the last 2 h (artifact `state-shadow`, `error_kind` `quota`), met a Cloudflare error 1027 (the account's 100,000 Workers requests a day are used up) or a platform 429 | The account's request use (`platform:cf-usage`); the store answers again at 00:00 UTC (APIs.md outage table) |
| `feed:state-edge-block` | P1 | Health's own `GET /v1/budget`, or a job's state step in the last 2 h (`error_kind` `edge-block`), got Cloudflare's block page instead of the state Worker's answer: a security rule of the `theshelter.app` zone refused it | The rule named in the zone's security events: `feed-state-callers` (switch it off) or `worker-hosts-allowlist` (a route is missing), [state/README.md](state/README.md#edge-rules) |
| `feed:repo-growth` | P3 | The repository's `size` grew more than 11 MB a day (the current storage phase's budget: phase 3b grows 8–10.7; it was 16 through phase 2 and phase 3a) since the newest daily sample at least 6 days old (artifact `repo-size-samples`) | What grows ([APIs.md](APIs.md#repository-size)): the data tree notes of `feed:size` |
| `walks:<workflow>:<source>` | P3 | A line of the newest blocked marker of `history`, `first-solutions`, `backfill`, `archive`, `remerge` or `stats` (a year that failed its ComCat gate or its build, a failed verify, a month that cannot be re-rolled or merged, a source failing for days), if under 26 h old (`run` for a line about the walk itself) | The walk run's warning; the row resolves with the walk's next run that names it no more (each run states every standing block), at the latest 26 h after the last marker |
| `platform:api` | P2 | `/v1/health` not 200 `ok: true` after 3 tries over 60 s, or `sessionKeySource: "ephemeral"` | The API Worker; an ephemeral key means its session signing secret is missing (random 401s in the app) |
| `platform:api:envelope` | P3 | `providerTokenEnvelope: "missing"` | Account deletion cannot revoke at Apple until the envelope key is set |
| `platform:config-worker` | P3 | `/healthz` not 200 `ok: true`; escalates at 6 h | Apps read the data copy first and keep their last good config: the config Worker |
| `config:bundle` | P3 / P2 / P1 | The older of the config bundle's data copy and the signed policy over 5 / 10 / 25 days (the bundle expires at 30); or the copy's version behind `/healthz` for 24 h (a partial publish) | Rerun the config bundle's refresh, then check the copy reaches the host's version |
| `config:bundle:staging`, `config:bundle:dev` | P3 | That environment's bundle, by the `expiresAt` its config Worker's `/healthz` serves: under 25 days left (no refresh for over 5 of its 30), or expired; a host without `expiresAt` is not judged | Rerun the config refresh for that environment (the config repo's `publish.yml`, which refreshes every environment twice a week) |
| `platform:cf-usage` | P2 / P1 | Only with `CF_ANALYTICS_TOKEN`: a free limit of the account (Workers requests; D1 rows written and read; Durable Object requests and rows written; KV reads and writes; R2 Class A and B this month and storage) at 80 % (or a projected 100 %) / 95 %; the two feed-state Workers alone at 10,000 / 25,000 requests in a day; the quota breaker at stage 1 or with R2 writes high / at stage 2 or holding R2 reads closed | What spends it; daily limits reset at 00:00 UTC, monthly ones with the month. At P1: [state/README.md](state/README.md#a-usage-line-at-p1) |
| `platform:cf-token-expiry:<token>` | P4 / P2 / P1 | One of the feed's own Cloudflare tokens (`api`: `CF_API_TOKEN`, from the newest aggregate marker; `analytics`: `CF_ANALYTICS_TOKEN`, asked by the `alerts` job): P2 at 21 days or less, P1 at 7 or less or when Cloudflare reports it as not active; P4 "no expiry set" for a token without a date, listed on the board without a comment | Create a new token (with an expiry), verify it, put it into the repository secret, then delete the old one |
| `watcher:cf-token-marker` | P3 (2nd run) | No marker of `CF_API_TOKEN` younger than 24 h (with none on record at all, 24 h after the first run that saw that); `platform:cf-token-expiry:api` is not judged meanwhile | The "Check the Pages token's expiry" step of the aggregate runs: it warns when the secret is unset or Cloudflare does not answer |
| `watcher:<name>` | P3 (2nd run) | The monitoring itself: an evaluator without findings, a refused token, a usage query that failed, the analytics token's expiry not answered (`cf-token-expiry-analytics`), a GitHub read of the feed job (`feed-github`), the state Worker's budget unreadable (`feed-state`), board comments `reconcile` could not post (`reconcile`), no selftest for 35 days (`selftest-overdue`), a `HEALTH_MENTION` that is set but names no user, so no push goes out (`mention`) | The job's log; the frozen rows wait for it; `selftest-overdue`: run the selftest; `mention`: set `HEALTH_MENTION` to the owner's user login |

**Silences.** The repository variable `HEALTH_SILENCES` mutes a key's comments and mentions until a date, with no commit:
`key=until,reason;…`, where `key` is exact or a prefix ending in `*` and `until` is `YYYY-MM-DD` (the end of that UTC day)
or an ISO time with a zone (at most 20 entries). A silence lifts early when the key's severity rises, and it does not
change a red run; an expired or malformed entry is named in the run's warnings. For example
`gh variable set HEALTH_SILENCES --body 'feed:source:tmd=2026-11-01,new certificate chain' -R TheShelterApp/earthquakes-feed`. The key
`health:liveness` silences the liveness check (below): no dispatch and no "health is down" comment until then.

**Who is told** (owner decision 2026-11-19: Healthchecks.io is dropped, its sign-up email never arrived; the push
channel is GitHub Mobile, free and already on the owner's phone).
- **A P1/P2 mention**: with `HEALTH_MENTION` set to the owner's GitHub login, the board comment of a P1/P2 that opens,
  rises or escalates, the selftest's comment and the liveness check's outage comment start with `@<login>`, and GitHub
  Mobile pushes the mention. The comments are posted with the workflow's `GITHUB_TOKEN` (author `github-actions[bot]`),
  never with the owner's PAT: GitHub never notifies a user of their own comment, so a mention posted as the owner would
  push nothing. The variable must be one user's login: a team, a list, an organization or a login that does not exist
  (a typo, an account renamed later) mentions no one, so every push is off: a warning on each run, `watcher:mention` (a
  P3 comment on the platform board) and, on a selftest run, an `::error::` that the push path is not proven. The boards are public, so a mention shows the login on a public issue; it carries only what the board
  already shows (severity, key, condition, the run's link).
- **A red run** sends GitHub's failed-workflow email (Settings → Notifications → Actions) to whoever GitHub notifies for
  that run: for the runs the heartbeat dispatches, the account that owns its `GH_PAT` (another account's PAT reroutes the
  email); for the cron runs, the last person who edited the cron line.
- **A board comment** notifies whoever subscribed to that board or watches the repository (subscribe to the three
  boards to get the P3 comments too). Once mentioned, the owner is
  subscribed to that board (participating), so its later comments, P3 ones too, reach the owner's GitHub inbox; GitHub
  Mobile pushes only what its push settings allow (below).

**Owner setup** (once; the owner runs these, not a workflow):
1. `gh variable set HEALTH_MENTION --body nickaroot -R TheShelterApp/earthquakes-feed` (the owner's user login, without
   `@`; `gh variable delete HEALTH_MENTION -R TheShelterApp/earthquakes-feed` turns the mentions off).
2. GitHub Mobile, signed in as that user: Profile → Settings → Notifications → push notifications on, with **Direct
   mentions** on; if "Working hours" is set, a P1 outside them waits until they start, so leave it off for a P1 to wake
   the owner. On the phone itself (iOS Settings → Notifications → GitHub) notifications must be allowed, and allowed by
   any Focus the owner sleeps in.
3. On github.com: Settings → Notifications → "Participating, @mentions and custom": "On GitHub" on (the inbox GitHub
   Mobile reads), email optional; under Actions, "Only notify for failed workflows" keeps the red-run email.
4. Prove it: `gh workflow run health.yml -f watchdog_selftest=true -R TheShelterApp/earthquakes-feed`. The run must be
   red, the "[health] alert pipeline" board gets ``@nickaroot P1 `alerts:selftest` (the selftest)``, and the phone shows
   the push within a minute or two. The liveness path: `gh workflow run health-liveness.yml -R
   TheShelterApp/earthquakes-feed` is a dry run that prints what it would do (`-f dry_run=false` acts, which only
   matters while health is down).

**Liveness** ([`scripts/health-liveness.mjs`](scripts/health-liveness.mjs), `health-liveness.yml`): the dead-man switch.
When health stops (the Worker down or its `GH_PAT` refused, and GitHub not delivering the `:25` cron), nothing turns red
and the boards just stop changing; when its runs start but never reconcile (the gate failing at checkout, `reconcile`
exiting 3 before it saves), each run is red but no P1/P2 can be mentioned either. `health-liveness.yml` runs on a GitHub
cron of its own (every 10 minutes, never at minute 0; GitHub delivers this repository's crons late or not at all, so it
is frequent and idempotent; about 20 deliveries in 6.5 days to 2026-11-26), and the heartbeat Worker also dispatches it
at :28 and :58 (`tick=1`; between its cron's slots, never on one): two paths, the cron sharing nothing with the Worker. It measures what health wrote, not how
its runs ended: the newest hidden state of the three boards (`updatedMs`, rewritten by every reconcile; the same time
`reconcile` measures its own gap from). No reconcile
for 45 minutes dispatches `health.yml` once (not again while a health run created in the last 45 minutes exists); over
90 minutes, one comment on the "[health] platform" board mentions `HEALTH_MENTION`, once per outage (the outage is
everything since the last reconcile: a bot comment with the hidden `<!-- health-liveness v1 outage=<ms> -->` marker since
then means it was said; nothing in the board body), and that run is red (the failed-run email). The mention waits up to
20 minutes while a health run created in that window has not completed (this check's own dispatch after a late cron
delivery, which usually heals it); a run that finished without reconciling holds nothing. Only scheduled and dispatched
runs on this repository's `main` count, for health's runs and for this check's own red ones. With `health.yml` disabled
(`gh workflow disable health.yml`, or by GitHub) the check is quiet and green (a warning on each run; `gh workflow enable
health.yml` resumes it), and a `HEALTH_SILENCES` entry `health:liveness=<until>,<reason>` turns it off until then. A
failure of the check itself (a board or the runs unreadable, the dispatch or the comment refused) is an `::error::` on
every run and red at most once a day (no run of it red in the last 24 hours), not on each of the 144 deliveries. The
first health run after a gap over 45 minutes warns (`Health liveness`); when the liveness check said that outage on the
platform board (its marker since the last reconcile), that run adds a "Health runs again" item there, without a mention
and whether or not `HEALTH_MENTION` is set, so every "health is down" gets its answer and nothing else does (if the
comments cannot be read, a gap over 90 minutes decides). If GitHub delivers neither health's nor this cron while the
Worker is down, nothing is said: the two paths share nothing but GitHub Actions itself.

**Selftest.** The monthly cron (09:17 UTC on the 1st) and `gh workflow run health.yml -f watchdog_selftest=true` force the
P1 `alerts:selftest`: the run must be red, which proves the red path and the email, and with `HEALTH_MENTION` its comment
on the alert-pipeline board mentions the owner, which proves the GitHub Mobile push. `reconcile` records the last selftest
on the boards; GitHub can drop a scheduled run, so 35 days without one opens `watcher:selftest-overdue`.

**Walks and writers.** `history`, `first-solutions`, `backfill`, `archive`, `remerge` and `stats` keep a blocked run green: a `::warning::`,
and the marker as the artifact `walk-blocked-<workflow>`, which the `feed` job files as `walks:<workflow>:<source>`.
Only the newest marker of a walk counts, and only from a scheduled or dispatched run of that walk's own workflow file on
`main` (`scripts/lib/trusted-runs.mjs`, the check every job that reads another run's artifact shares). A search for it
that fails, or that its bounds end before it is settled, leaves the walk's rows as they are (unjudged), never cleared.
The same search finds the state store's markers and the repository-size samples: unsettled, their rows are unjudged too
(not "none on record"), and no new sample series is started.
Every line of a marker is read, up to 2,000 characters each; a block is written as one line of at most that length
(`markerText` in `src/actions-log.ts`). A marker file over 1 MB is not read at all: like any failed
read it leaves the walk's rows unjudged and is named in `watcher:feed-github`.
Every walk states every standing block on every run, scheduled and
nothing-to-do runs included (SHLTR-151): `backfill` an open dispatched window, a stalled walk, an unreadable archive and
a saturated day no remediation edition has completed yet; `stats` a year whose ledger entry failed its ComCat gate;
`history` a source month failing for a day or more and a stopped walk (from `history-state.json`) and its re-merge
blocks; `first-solutions` each source failing 72 runs or more in a row (from its cursor); `archive` a month it cannot
re-roll and `remerge` a month it cannot merge (both stay flagged, so every run tries them again). A run that evaluated
every standing block and found none uploads a marker with only a `#` line: the entry resolves on the next health run,
no hand clearing. A run that could not evaluate them all (`history` and `remerge` cut by their time budget, `archive`
stopped by one of its per-run caps, a `remerge` dispatch naming months) uploads no `#` marker: with nothing blocked of
its own the previous marker stands; with a block of its own its marker names only what it reached, so a standing block
it never reached leaves the board until the next complete run names it again (a P3 that resolves and reopens, never a
lost block). The 26 h hold is only the fallback, for a walk that stops running (switched off, a schedule GitHub
dropped). A dispatched
backfill window that overflowed, failed or held back a day stays open in `knowledge/index/backfill.json` (`dispatched`)
until dispatched ranges of that provider that answered in full cover it (dispatch narrower ranges inside it).
`aggregate` and `derive` still go red on a failed publish (owner decision 2026-10-22); `feed:freshness` is the symptom
either way.

**Locally.** `npm test` covers every rule with fixtures and never calls the network.

```bash
node scripts/alerts-watchdog.mjs        # annotations and exit codes: 0 healthy, 1 a P1/P2, 2 unreadable, 3 misconfigured
node scripts/platform-watchdog.mjs      # the same for the API and config Workers: 0 healthy, 1 a host down, 3 misconfigured
node scripts/feed-health.mjs            # prints its findings document (without GH_TOKEN, no GitHub parts)
node scripts/alerts-watchdog.mjs --findings findings/alerts.json   # likewise feed-health.mjs and platform-watchdog.mjs
node scripts/reconcile.mjs --findings-dir findings --dry-run         # what the boards would say; writes and comments nothing
GH_TOKEN=$(gh auth token) GITHUB_REPOSITORY=TheShelterApp/earthquakes-feed DRY_RUN=1 node scripts/health-liveness.mjs   # is health alive?
```

## Licensing & takedowns

The compilation is [CDLA-Permissive-2.0](LICENSE); each record carries its source's
own license in `provenance[].license`. We publish factual seismic parameters (not
copyrightable expression) and honor removal requests reactively — see
[TAKEDOWN.md](TAKEDOWN.md) and [SECURITY.md](SECURITY.md).

## Status

Live end-to-end: 42 sources, stateful field-level dedup (superset model — every source
field preserved), bitemporal log, 20 rolling feeds, per-day partitions + Pages day
files, manifest, CI, and Cloudflare Pages serving. `event_map` is one file per event-day, held in the state store (storage
phase 3b: git tracks only its generation and two sentinels; the jobs hydrate it), and pruned to a 45-day dedup horizon,
with older identity preserved in the day partitions.

Running in production: `updatedafter` revision + `includedeleted` tombstone sweeps (the
ComCat revision sweep also adds events ComCat published days after their origin, inside the
7-day hot window — see [APIs.md](APIs.md#late-publications); each sweep keeps its own cursor in
`knowledge/index/sweeps.json`, which only a complete sweep advances, and ran a one-time 7-day
catch-up, `SWEEP_EPOCH`),
`op:merge` survivor selection (a large quake whose preliminary epicentres scattered across
agencies folds into one feed id once the solutions converge; the loser is published
superseded; two ids fold only when each is the other's best match), a one-time heal of the
hot window (`HEAL_EPOCH`, marker `knowledge/index/heal.json`), coordinate-less reports
(NCEDC's `0, 0` / M0 placeholders) dropped at ingest and retracted where already published (a
zeroed report of a known SCEDC / NCEDC id is that provider's withdrawal), `@sha` immutable partition URLs, paced historical **backfill** (~3-yr target) with
monthly **Release archival** of cold months (and re-roll when a new source backfills
into one), automatic **new-source onboarding** of the recent window, an external
5-minute Cloudflare-Worker **heartbeat**, and a monthly source **discovery-assist**.

**Roadmap:** knowledge-time snapshots; empirical swarm-guard calibration. Contributions
welcome.
