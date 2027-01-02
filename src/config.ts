import { join } from 'node:path';

export const REPO = 'TheShelterApp/earthquakes-feed';
export const DOMAIN = 'earthquakes-feed.theshelter.app';
export const JSDELIVR_BASE = `https://cdn.jsdelivr.net/gh/${REPO}`;

export const SCHEMA_VERSION = 1;
export const FEED_ID_PREFIX = 'efd_';

/** Directory of the checked-out `data` branch (worktree in CI, plain dir locally). */
export const DATA_DIR = process.env.DATA_DIR ?? '.data';
/** Directory uploaded to Cloudflare Pages by derive.yml (not committed). */
export const PUBLIC_DIR = process.env.PUBLIC_DIR ?? 'public';
export const REGISTRY_PATH = process.env.REGISTRY_PATH ?? 'providers/registry.json';
export const SCHEMA_DIR = process.env.SCHEMA_DIR ?? 'schema';

/**
 * A number from the environment: unset, empty or whitespace-only gives `def` (a blank workflow_dispatch input means
 * the default, never 0); anything else must be a finite number of at least `min` (default 1), and an integer unless
 * `integer` is false, or it throws an error naming the variable. `Number(process.env.X ?? def)` read an empty value as
 * 0 and a typo as NaN, and a NaN limit compares false everywhere, so a cap such as HISTORY_MAX_UNITS became no cap.
 */
export function envNumber(name: string, def: number, opts: { min?: number; integer?: boolean } = {}, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[name]?.trim();
  if (!raw) return def;
  const { min = 1, integer = true } = opts;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || (integer && !Number.isInteger(n))) {
    throw new Error(`${name}=${JSON.stringify(env[name])} is not ${integer ? 'an integer' : 'a number'} >= ${min}`);
  }
  return n;
}

// --- dedup / identity (base windows held identical to the iOS/web clients) ---
export const SPATIAL_KM = 10;
export const TEMPORAL_MS = 60_000;
/** Fixed-degree grid cell size for the spatial index (~22 km at the equator). */
export const GRID_CELL_DEG = 0.2;
/** Swarm guard: a grid cell holding this many live events disables proximity-merge. */
export const SWARM_CELL_ABSOLUTE = 50;
export const MAG_MERGE_MAX_DELTA = 0.8;
/** Large-event proximity. Preliminary epicentres of one M6–7 quake scatter by tens of km
 *  across agencies (Loyalty Islands M7.0, 2026-09-25: 22–62 km, six feed ids), so when BOTH
 *  solutions are ≥ LARGE_EVENT_MAG the spatial window is
 *  clamp(LARGE_EVENT_BASE_KM + LARGE_EVENT_KM_PER_MAG · (min(mag) − LARGE_EVENT_MAG), LARGE_EVENT_BASE_KM, LARGE_EVENT_MAX_KM)
 *  (M5.5 → 20 km, M6.0 → 30, M6.5 → 40, M7.0 → 50; the cap is the alerts gateway's own fold
 *  window) before the usual ΔM shrink. On that widened path a hard |ΔM| ≤ LARGE_EVENT_MAX_DELTA
 *  keeps a large aftershock out of the mainshock's window.
 *  The base was 10 km (= SPATIAL_KM) until 2026-09-28; agencies scatter by 15–35 km at M5.5–5.8
 *  (the Loyalty aftershock M5.5, USGS vs EMSC 16.5 km; Tonga M5.7, 18.7 km). 20 km was measured
 *  by replaying the whole observation log (2026-07-05 … 09-28, 184,629 lines): 57 more groups
 *  folded, 55 fewer live duplicates, no false merge (tests/fixtures/replay-report-pf2.md). */
export const LARGE_EVENT_MAG = 5.5;
export const LARGE_EVENT_BASE_KM = 20;
export const LARGE_EVENT_KM_PER_MAG = 20;
export const LARGE_EVENT_MAX_KM = 50;
export const LARGE_EVENT_MAX_DELTA = 1.0;
/** Moderate-event identity (FEED-1). Agencies' solutions of one M4–5.5 quake scatter by 15–40 km too (GEOFON vs
 *  EMSC/USGS, KAGSR, NCS, BMKG, RéNaSS), and below M5.5 the windows above stop at 10 km, so on 2026-10-02 42 of the 58
 *  live M ≥ 4.5 events had another live event within 60 s and 50 km. When BOTH magnitudes are ≥ MODERATE_EVENT_MAG, a
 *  pair the windows above keep apart is still one event when all of these hold:
 *  - distance ≤ clamp(MODERATE_EVENT_BASE_KM + MODERATE_EVENT_KM_PER_MAG · (min(M) − MODERATE_EVENT_MAG),
 *    MODERATE_EVENT_BASE_KM, LARGE_EVENT_MAX_KM), shrunk by ΔM like the others (M4.0 → 20 km, M4.5 → 30, M5.0 → 40,
 *    M5.5 → 50; the cap is the alerts gateway's own fold window); since round 15 LARGE_EVENT_MAX_KM unshrunk from
 *    MODERATE_EVENT_FULL_KM_MAG on;
 *  - origin times ≤ MODERATE_EVENT_MAX_DT_MS apart and |ΔM| ≤ MODERATE_EVENT_MAX_DELTA;
 *  - no provider on both sides, none of MODERATE_EVENT_EXCLUDED_PROVIDERS on either (Earthquakes Canada's splits with
 *    ComCat are left alone: owner decision 2026-10-02), neither cell dense;
 *  - mutual best: at first sight the report goes to its best-scored such event only when no mergeable neighbour of
 *    that event scores better; in the merge pass every such pair ranks behind every pair the windows above accept.
 *  It applies at first sight only when the windows above find nothing, and in the merge pass (Resolver.whyNotMerged).
 *  Chosen by replaying the whole observation log (2026-07-05..10-04, 202,575 lines) against the rules before it, with
 *  slopes 10 / 20 / 30 per magnitude unit and bases 15 / 20 km: base 20 and slope 20 folded 138 of the 200 pairs of live
 *  M ≥ 4.5 events within 60 s and 50 km in the event map of 2026-09-24..10-04 (slope 10: 114, base 15: 123, slope 30:
 *  138 with 12 more folds to review) and took the share of live M ≥ 4.5 events of those days with such a sibling from
 *  69 % to 31 %. On the event map of 2026-10-04 the merge pass over the hot window folds 91 such pairs (every one
 *  ≤ 15.6 s and ≤ 43.7 km apart, |ΔM| ≤ 0.46). Excluded on purpose: KAGSR's magnitudes run 0.6–0.8 above the others'
 *  (|ΔM| > 0.5 keeps those pairs apart), PHIVOLCS's and JMA's minute-rounded times beyond 20 s, and the same provider
 *  under two ids (SSN, CSN). Known residual: EMSC re-points its own event id to another quake now and then (2026-09-07
 *  off Oregon, M5.3 → its M3.9 foreshock 24 s earlier); a GEOFON row the window had joined to EMSC's then goes along. */
export const MODERATE_EVENT_MAG = 4.0;
export const MODERATE_EVENT_BASE_KM = 20;
export const MODERATE_EVENT_KM_PER_MAG = 20;
export const MODERATE_EVENT_MAX_DT_MS = 20_000;
/** From this smaller magnitude on, the moderate-event window reaches LARGE_EVENT_MAX_KM whatever |ΔM| (round 15, PF-5h
 *  (5)), instead of 40–50 km shrunk by up to 15 % for |ΔM| ≤ 0.5. Regional agencies locate distant M5 quakes 38–48 km from
 *  where USGS, EMSC and GFZ put them, within a few seconds and a few tenths (GeoNet, Geoscience Australia, RéNaSS /
 *  RESIF, USP, IGP, BMKG, SSN), beyond the window's 37–42 km at M5.0–5.2: on 2026-10-06 the hot window held 7 such pairs
 *  as two live events each (2026-09-29 Tonga, GeoNet's M5.1 47.4 km from the M5.4; 2026-10-03 Sumbawa, USP's M5.44
 *  45.4 km from the M5.9; three of the Kamchatka sequence of 2026-10-02/03, GA's or RéNaSS's solution against USGS's). Every other condition of the window holds (both ≥ M5.0, ≤ MODERATE_EVENT_MAX_DT_MS,
 *  |ΔM| ≤ MODERATE_EVENT_MAX_DELTA, no provider on both sides, no NRCan, neither cell dense, mutual best).
 *  Measured by replaying the observation log (2026-07-05..10-06, 204,665 lines; a fresh Resolver every 6 h with the
 *  production hot window, each followed by the regular heal): 34 groups fold (32 fewer events per connected group of
 *  ids, 0 more, 3 regroupings), each side's providers disjoint; every fold the 50 km window made was ≤ 49.7 km,
 *  ≤ 12.8 s and |ΔM| ≤ 0.5 apart when made; live M ≥ 4.5 events of the last 10 days with a sibling within 60 s / 50 km
 *  91/287 → 84/283; 0 rows in two live events. The regular heal folds the 7 pairs of the hot window in one run, then
 *  nothing. */
export const MODERATE_EVENT_FULL_KM_MAG = 5.0;
export const MODERATE_EVENT_MAX_DELTA = 0.5;
export const MODERATE_EVENT_EXCLUDED_PROVIDERS: ReadonlySet<string> = new Set(['nrcan']);
/** TMD's identity window (round 14). The Thai Meteorological Department locates the region's moderate quakes 20–50 km
 *  from where USGS, EMSC and GFZ put them (Myanmar, Yunnan, Vietnam, northern Sumatra; origin times within a few
 *  seconds, magnitudes within a few tenths), beyond the moderate-event window's 20–30 km at M4.0–4.5, so such a TMD
 *  report stood beside the other agencies' event of the quake (2026-09-30, Vietnam: TMD's M4.7 34 km and 3.4 s from
 *  USGS's M4.4). A pair whose one side holds TMD's rows only and whose other side holds a USGS, EMSC or GFZ row and no
 *  TMD row gets the moderate-event window with its distance raised to TMD_WINDOW_KM (no ΔM shrink below it): both
 *  magnitudes ≥ MODERATE_EVENT_MAG, origin times ≤ MODERATE_EVENT_MAX_DT_MS apart, |ΔM| ≤ MODERATE_EVENT_MAX_DELTA,
 *  neither cell dense, mutual best, ranked with the moderate-event pairs.
 *  Measured 2026-10-06 by replaying the observation log (2026-07-05..10-06, 204,335 lines; a fresh Resolver every 6 h
 *  with the production hot window, each followed by the regular heal): 20 live M ≥ 4.0 events held TMD's rows only, 17
 *  of them beside another live event within 60 s and 150 km. 9 lay within 20 s and |ΔM| ≤ 0.5 of a USGS, EMSC or GFZ
 *  event: 7 at 18.5–45.6 km and 1.0–5.2 s, which now fold (none split; live M ≥ 4.5 events of the last 10 days with a
 *  sibling 86 → 85), and 2 at 87 and 124 km (2026-07-23 M4.2, 07-17 M5.2), which stay apart. In each of the 7 the
 *  partner is the only quake any agency reports within 60 s and 100 km of TMD's row (2026-07-11: ComCat's M4.5 and EMSC's
 *  copy of BMKG's M4.2 stand as two events of one quake, and TMD's row joins the nearer, its mutual best; 2026-08-05: NCS's
 *  M5.0 of the same quake stands 99 km off). Also apart: |ΔM| > 0.5 (2026-07-14 M5.2, 10-05 M4.7) and TMD beside another
 *  agency (2026-10-04, TMD + NCS 61 km from ComCat). 50 km is LARGE_EVENT_MAX_KM, the alerts gateway's fold window. */
export const TMD_PROVIDER = 'tmd';
export const TMD_WINDOW_PARTNERS: ReadonlySet<string> = new Set(['usgs', 'emsc', 'geofon']);
export const TMD_WINDOW_KM = 50;
/** USP's identity window (round 21). USP (Centro de Sismologia, Universidade de São Paulo) locates moderate quakes of
 *  South America and the world from Brazil, with origin times and magnitudes close to the other agencies' but places
 *  that scatter, and its USP-only event stood beside the other agencies' event of the quake. A pair whose one side holds
 *  USP's rows only and whose other side holds a USGS, EMSC or GFZ row and no USP row gets the moderate-event window with
 *  its distance raised to USP_WINDOW_KM, exactly as TMD's (REGIONAL_WINDOWS): both magnitudes ≥ MODERATE_EVENT_MAG,
 *  origin times ≤ MODERATE_EVENT_MAX_DT_MS apart, |ΔM| ≤ MODERATE_EVENT_MAX_DELTA, neither cell dense, mutual best.
 *  USP's SeisComP ids share GEOFON's suffix (usp2026toln / gfz2026toln): it is no identity and the rule never reads it.
 *  The four letters number a time slot of about 70 s (26⁴ a year) of each system's first origin, so one quake's two ids
 *  mostly share it, and so do two quakes in one slot anywhere on Earth.
 *  Measured 2026-10-06 (origin/data f91d92f2b0):
 *  - The day partitions of 2026-06-01..10-06 hold 464 USP rows in live events; 282 have a GEOFON row of the same suffix,
 *    242 of them in another event (212 alone). ComCat's and EMSC's worldwide lists of ±4 min around each USP row
 *    (asked that day): 239 of the 242 are one quake (237 by ComCat, 2 by EMSC; 146 of the 148 of M ≥ 5), 3 are two
 *    quakes 14,500–17,100 km and 18–128 s apart (2026-06-13, 06-22, 08-03: the suffix named a quake on the other side of
 *    the Earth).
 *  - USP's place against ComCat's for the 382 USP rows of M ≥ 4.0 with exactly one ComCat quake within 60 s and 300 km:
 *    26 km at the median, 75 % within 52 km, 90 % within 120 km (South America, 199 rows: 30 / 70 / 136 km; elsewhere,
 *    183: 23 / 40 / 96 km), the mean offset 2.3 km: a scatter, not TMD's regional shift. Origin times within 20 s in
 *    95 %, |ΔM| ≤ 0.7, both closer from M5 on (median 23 km at M5.0–5.5, 18 km above).
 *  - Replaying the observation log (2026-07-05..10-06, 207,888 lines; a fresh Resolver every 6 h with the production hot
 *    window, each followed by the regular heal): under the rules before, 75 of the 189 same-suffix pairs stand in two
 *    events, 56 of them kept apart by the moderate-event window's distance (20–40 km below M5.0). With USP_WINDOW_KM = 50
 *    33 groups fold, none split (per connected group of ids 33 fewer events, 0 more): every USP row 21.7–60.3 km from
 *    ComCat's solution, ≤ 50 km from the other event, and ComCat (32) or EMSC (1) lists that event's quake and no other
 *    within 60 s and 300 km of the USP row. Live M ≥ 4.5 events of the last 10 days with a sibling 78/271 → 75/270; rows
 *    in two live events 0; same-suffix pairs in two events 75 → 52 (39 beyond 50 km, 4 by magnitude, 2 in a dense cell
 *    or the large-event window, 6 with USP's row beside another agency's, 1 two quakes). 27 of the 33 are in South
 *    America; the other 6 lie on the Mid-Atlantic Ridge (2), near the South Sandwich Islands (2), Saint Helena and off
 *    Chiapas.
 *  - 50 km is LARGE_EVENT_MAX_KM, the alerts gateway's fold window, as for TMD. Wider was replayed too and checked the
 *    same way, without a wrong fold: 75 km folds 54 groups, 100 km 64, 150 km 76, but each regroups 2–3 events of the
 *    2026-07/08 Chiapas offshore sequence (USP's row leaves SSN's for the partner event, SSN's row then stands alone). */
export const USP_PROVIDER = 'usp';
export const USP_WINDOW_PARTNERS: ReadonlySet<string> = new Set(['usgs', 'emsc', 'geofon']);
export const USP_WINDOW_KM = 50;
/** USP's magnitudes of large quakes (round 22, R21-OWNER (3)). USP reports body-wave magnitudes (mb; mB or Mw(mB) for
 *  some large quakes), which run low against ComCat's moment magnitudes from about M5.5. Measured 2026-10-06/07:
 *  - Deep history (the raw assets of 2019-01..2023-07; 7,330 USP rows, each matched to the one ComCat quake of M >= 2.5
 *    within 60 s and 300 km): USP minus ComCat at the median +0.05 / -0.01 / -0.12 for ComCat M4.0-4.5 / 4.5-5.0 /
 *    5.0-5.5, then -0.30 / -0.28 / -0.14 / -0.04 for M5.5-6.0 / 6.0-6.5 / 6.5-7.0 / 7.0+ (USP's mb alone: -0.34 / -0.52 /
 *    -0.67). USP 0.5-1.0 below ComCat: 2 % at M4.5-5.0, 6 % at M5.0-5.5, then 26 % / 29 % / 25 % / 10 %; more than 1.0 below:
 *    23 of 1,577 from M5.5; more than 0.5 above: 2 of 1,577. GEOFON measured the same way stays within 0.5 of ComCat for
 *    98-100 % of every band from M5.0. Live (the observation log 2026-07-05..10-06, 221 USP rows matched): the same
 *    pattern, less often (5 % of M5.5-6.0 and 2 of 9 at M6.0-6.5 more than 0.5 below).
 *  - So in USP's window (REGIONAL_WINDOWS), when the partner side's magnitude is at least USP_LOW_MAG_FROM and above
 *    USP's, |ΔM| may reach USP_LOW_MAG_MAX_DELTA instead of MODERATE_EVENT_MAX_DELTA (from M5.5 the share of USP rows
 *    within the limit goes from 73 % to 98.4 %). Every other guard stays (both M >= 4.0, ≤ 20 s, ≤ 50 km, a USP-only
 *    event against a USGS, EMSC or GFZ event, neither cell dense, mutual best); no other provider gets it.
 *  - Replaying the observation log (2026-07-05..10-06, 211,177 lines; a fresh Resolver per hour of ingest time over the
 *    production load window, then the feed-side steps and the capped heal): 2 groups fold, nothing else changes (live
 *    114,933 -> 114,931; rows in two live events unchanged): Papua New Guinea M6.4 of 2026-07-13 (USP Mw(mB) 5.88, 25.0 km
 *    from the event) and western China M5.7 of 2026-07-28 (USP M 4.84, 8.1 km), each the one quake ComCat and EMSC list
 *    within 60 s and 300 km of the USP row (us7000szzy, us6000tga6). The log's 3 other USP-only events kept apart by
 *    |ΔM| > 0.5 (partners M4.7-5.1) stay apart: below M5.5 such a gap is scatter, not saturation.
 *  - Only with the merge pass (Resolver.regional): the deep-history build and the backfill run without it, and there a
 *    USP event minted before its partner's reports would be a mergeable neighbour nothing folds, whose mutual-best
 *    rivalry keeps other agencies' reports out of the partner event. Rebuilt with the allowance, the 53 sealed deep
 *    months 2019-02..2023-06 joined 217 groups (each one quake by ComCat, 1,423,950 -> 1,423,780 events) but split 62
 *    groups (151 rows, 84 of them RéNaSS / RESIF) off other events, so 13 quakes were shown once more; without it in
 *    those builds they rebuild byte-identical to main. */
export const USP_LOW_MAG_FROM = LARGE_EVENT_MAG;
export const USP_LOW_MAG_MAX_DELTA = LARGE_EVENT_MAX_DELTA;
/** A regional window's magnitude allowance: against a partner side of at least `fromMag` whose magnitude is above the
 *  provider's, |ΔM| may reach `maxDelta` instead of MODERATE_EVENT_MAX_DELTA. */
export interface RegionalLowMag {
  fromMag: number;
  maxDelta: number;
}
/** USP's distance against a large partner (round 26, FIND-3 (a)): from a partner side of USP_LARGE_KM_FROM the window
 *  grows by USP_LARGE_KM_PER_MAG a magnitude unit, up to USP_LARGE_MAX_KM (M6.0 → 50 km, M6.5 → 75, M7.0 and above →
 *  100). USP's solution of the 2026-10-09 Panama M7.7 (usp2026tutw, M7.67, 1 s from ComCat's us6000u18k) lies 75 km from
 *  it and stood as a second M7.7 for days. Only with the merge pass, like `lowMag` (Resolver.regional), so the backfill
 *  and the deep-history build stay as they are. */
export const USP_LARGE_KM_FROM = 6.0;
export const USP_LARGE_KM_PER_MAG = 50;
export const USP_LARGE_MAX_KM = 100;
/** A regional window's distance against a large partner: from a partner side of `fromMag`, `km` grows by `kmPerMag` a
 *  magnitude unit up to `maxKm`. */
export interface RegionalLargeKm {
  fromMag: number;
  kmPerMag: number;
  maxKm: number;
}
/** The regional windows (Resolver.regionalWindow): a pair whose one side holds the provider's rows only and whose other
 *  side holds a row of one of its partners and none of the provider's gets the moderate-event window with its distance
 *  raised to `km`. TMD (round 14) and USP (round 21); USP's also with `lowMag` (round 22) and `largeKm` (round 26), no
 *  other provider's. */
export const REGIONAL_WINDOWS: ReadonlyMap<string, { partners: ReadonlySet<string>; km: number; lowMag?: RegionalLowMag; largeKm?: RegionalLargeKm }> = new Map([
  [TMD_PROVIDER, { partners: TMD_WINDOW_PARTNERS, km: TMD_WINDOW_KM }],
  [
    USP_PROVIDER,
    {
      partners: USP_WINDOW_PARTNERS,
      km: USP_WINDOW_KM,
      lowMag: { fromMag: USP_LOW_MAG_FROM, maxDelta: USP_LOW_MAG_MAX_DELTA },
      largeKm: { fromMag: USP_LARGE_KM_FROM, kmPerMag: USP_LARGE_KM_PER_MAG, maxKm: USP_LARGE_MAX_KM },
    },
  ],
]);
/** [latMin, latMax, lonMin, lonMax] in degrees, lonMin ≤ lonMax: the alerts gateway's `Box` (platform
 *  services/alerts-gateway/src/detect/regional.ts AUTHORITY_REGIONS). */
export type RegionBox = readonly [number, number, number, number];
/** The out-of-region window of a REGION_RULES provider (round 26, FIND-1): a pair whose one side holds the provider's
 *  rows only, every one outside its region, and whose other side holds a row of one of `partners` and none of the
 *  provider's, with a magnitude of at least `minPartnerMag`, is one quake when the origins are at most `maxDtMs` apart,
 *  the magnitudes at most `maxDeltaMag`, and the places at most
 *  clamp(`baseKm` + `kmPerMag` · (partner M − `minPartnerMag`), `baseKm`, `maxKm`) — the partner's magnitude, not the
 *  provider's, sets the distance. Mutual best, ranked with the moderate-event pairs; dense cells do not block it (the
 *  partner side's magnitude does: a large quake is no swarm member); only with the merge pass. */
export interface OutOfRegionWindow {
  partners: ReadonlySet<string>;
  minPartnerMag: number;
  baseKm: number;
  kmPerMag: number;
  maxKm: number;
  maxDtMs: number;
  maxDeltaMag: number;
  /** A partner below `minPartnerMag` (round 27): from `fromMag`, when the provider's side is reviewed, the pair is one
   *  quake within `baseKm` (and the limits above) when the time difference is at most the distance at `minKmPerS` plus
   *  `slackMs`, or up to `km` when the distance over the time difference is between `minKmPerS` and `maxKmPerS`. */
  low?: { fromMag: number; km: number; minKmPerS: number; maxKmPerS: number; slackMs: number };
}
/** What the feed does with a regional agency's solutions outside its own region (Resolver, round 26): `boxes` is the
 *  region; `window` the out-of-region window, if any; `hold` the solutions outside it that no event takes and that are
 *  kept out of the live set (Resolver.retractHeld): automatic ones from `automaticFromMag`, and ones without a
 *  magnitude when `magless`. */
export interface RegionRule {
  boxes: readonly RegionBox[];
  window?: OutOfRegionWindow;
  hold: { automaticFromMag?: number; magless?: boolean };
}
export const OVSICORI_PROVIDER = 'ovsicori';
export const NOA_PROVIDER = 'noa';
/** OVSICORI-UNA's region, Costa Rica: the alerts gateway's AUTHORITY_REGIONS box (latitude 8–11.5, longitude -86–-82.5). */
export const OVSICORI_REGION: readonly RegionBox[] = [[8, 11.5, -86, -82.5]];
/** NOA's region, Greece: the alerts gateway's AUTHORITY_REGIONS box. */
export const NOA_REGION: readonly RegionBox[] = [[34, 42, 19, 30]];
/** OVSICORI's out-of-region window (REGION_RULES). `low` (round 27): OVSICORI's reviewed solutions outside its box lie
 *  35–135 km from where ComCat places the quake, and beyond 50 km the time difference matches the distance at the P-wave
 *  speed (7.3–9.6 km/s: OVSICORI fits its stations' arrivals with a place too near or too far, and the origin time moves
 *  with it), whatever the quake's size. Below M5.5 the window stopped at the partner floor, so of the Panama sequence's
 *  aftershocks 1450391 (reviewed M6.0, ComCat's M5.0 us6000u1ax 63.5 km and 7.9 s away), 1450323 (M5.2, us6000u194,
 *  81 km, 9.9 s), 1450348 (M4.9, us6000u1a5, 74 km, 7.7 s), 1450633 (M5.1, us6000u1w7 M4.5, 105 km, 13.5 s),
 *  1450636 (M5.1, us6000u1x2 M4.6, 35 km, 4.5 s) and 1450629 (M4.8, us6000u1w6 M4.5, 39 km, 5.3 s) stood as events of
 *  their own beside ComCat's. Each partner is the only quake ComCat or EMSC lists within 30 s and 300 km of OVSICORI's
 *  solution. Of OVSICORI's 38 reviewed solutions of M ≥ 4.0 outside its box from 2026-10-09 17:00 on, 20 have no quake
 *  in ComCat or EMSC within 60 s and 300 km (aftershocks no other agency listed, or none): no global event is within
 *  reach of them, so none is folded into another quake's event. Replaying the whole log, the floor adds 5 folds (those
 *  above; 1450629 joined its automatic twin 1450622 first, whose EMSC copy keeps that event apart), 0 splits and 0
 *  regroupings. Only for reviewed solutions: OVSICORI's automatic ones outside its box are often phantoms or hundreds of
 *  km off (the hold). After the M7.7 ComCat listed 24 quakes of M ≥ 4.5 in 3–15 N, 92–76 W in 7 h; at 100 km the speed
 *  band leaves 10–17 s of the 30 s, so another aftershock rarely meets it, and mutual best decides between two.
 *  Round 27 review: within 50 km the time difference is capped too, at the distance at 6 km/s plus 2 s (`slackMs`, for
 *  OVSICORI's whole-second origin times): the two folds within 50 km are 4.5 s for 35 km and 5.3 s for 39 km, and of the
 *  14 reviewed solutions outside the box with a partner of M4.5–5.5 in the window (whole log) the cap keeps all 14. A
 *  distinct aftershock is what a time shift measures: OVSICORI's reviewed solutions outside its box moved by ±2–60 min
 *  (118 shifts) against the USGS, EMSC and GFZ rows of M ≥ 4.5 in 0–18 N, 95–72 W find a partner 0.71 times a shift
 *  without the cap (a free 30 s within 50 km) and 0.27 times with it. */
export const OVSICORI_WINDOW: OutOfRegionWindow = {
  partners: new Set(['usgs', 'emsc', 'geofon']),
  minPartnerMag: LARGE_EVENT_MAG,
  baseKm: LARGE_EVENT_MAX_KM,
  kmPerMag: 100,
  maxKm: 200,
  maxDtMs: 30_000,
  maxDeltaMag: 2.0,
  low: { fromMag: 4.5, km: 120, minKmPerS: 6, maxKmPerS: 10, slackMs: 2_000 },
};
/** From this magnitude an OVSICORI automatic solution outside its region that no event takes is held. In the day
 *  partitions of 2026-07-05..10-08, before the Panama sequence, 83 of the 85 OVSICORI automatic solutions of M ≥ 4.0
 *  outside its region stood as events of their own, 72 of them with no other agency's event within 60 s and 150 km and
 *  75 of them 150–500 km from the box (El Salvador's and Nicaragua's coasts, the open Pacific; some a distant
 *  large quake's coda, the M7.4 of 2026-07-17 among them); a real M4+ quake there is listed by EMSC or ComCat. Below
 *  M4.0 they lie mostly within 150 km of the box, where EMSC copies many of them (auth UNA): kept as before. */
export const OVSICORI_HOLD_FROM_MAG = 4.0;
/** The regional agencies whose solutions outside their own region the Resolver treats apart (round 26, FIND-1 / FIND-3):
 *  - OVSICORI: its out-of-region window (OVSICORI_WINDOW) and the hold of its automatic solutions from
 *    OVSICORI_HOLD_FROM_MAG. The 2026-10-09 Panama sequence (ComCat us6000u18k, M7.7, 17:56:06 UTC) was located by
 *    OVSICORI from outside its network: its reviewed solutions 45–135 km and up to 17 s from ComCat's, 0.5–0.8 higher
 *    (1450322 M8.2 for the M7.7, 1450349 M7.1 for the M6.6 us6000u19w, 1450632 M6.8 for the M6.1 us6000u1wn), its
 *    automatic ones 100–400 km off, many with no quake behind them (1450556, M6.7, 2026-10-11 21:18:30, 4.78 N 78.93 W:
 *    nothing in ComCat or EMSC within 90 s and 400 km). Nothing joined them (the widest window is LARGE_EVENT_MAX_KM),
 *    so 86 OVSICORI-only events of M ≥ 4.5 stood live from 10-09 to 10-14, 63 of them automatic, 16 of the 27 live
 *    events of significant_week, and the day's max_mag read 8.2.
 *  - NOA: the hold of its solutions without a magnitude outside Greece (FIND-3 (c)): NOA's automatic teleseismic
 *    locations (`scautoloc`), which stood beside the Panama M6.6 (11.6 km) and M6.1 (31 km) and beside large quakes
 *    from Kamchatka to Peru (28 such events in the replayed log below, 25 more rows joined to the quake's event).
 *  Measured by replaying the whole observation log (2026-07-05..10-14, 232,188 lines; a fresh Resolver per hour of
 *  ingest time over the production load, then the feed-side steps with the regular heal) against the rules before:
 *  - 6 groups fold (per connected group of ids 7 fewer events, 0 more; rows in two live events 0): OVSICORI's 1450322,
 *    1450349, 1450632, 1450473 (M6.6, 46.5 km and 5.1 s from us6000u18x M5.8) and 1450399 (automatic M6.3, 61.9 km and
 *    3.2 s from us6000u1cf M6.0) into ComCat's events, with SCEDC's NEIC copy of the M6.1 (SOURCE_NETWORK_COPIES) and
 *    USP's solutions of the M7.7 (74.7 km) and of the Chiapas M7.3 of 2026-07-17 (73 km, USP_LARGE_KM_FROM), where SSN's
 *    solution, which had joined USP's event, now stands alone (one regrouping). Each joined row's nearest ComCat quake is
 *    the survivor's, with no second ComCat quake within 30 s and 200 km. No OVSICORI row outside the Panama sequence
 *    meets the window.
 *  - 161 solutions held (131 OVSICORI, 30 NOA): 85 beside another live event within 60 s and 300 km; for the other 76
 *    ComCat lists no quake within 90 s and 300 km and EMSC (asked about the 69 ComCat lists nothing for within 400 km)
 *    none within 170 km.
 *  - On the event map of origin/data 4549baf6e8 (2026-10-14 11:22) the first run folds 7 events into 5 and holds 76
 *    (72 OVSICORI, 4 NOA); a second run changes nothing. OVSICORI's 1450630 (automatic M6.5, 159 km and 20 s from the
 *    M6.1) lies inside its region and stays, as do its reviewed solutions of aftershocks ComCat did not list (since round
 *    27 1450630 joins the M6.1 as 1450632's automatic twin, REVIEWED_ID_WINDOWS).
 *  - The other regional agencies' lone events of M ≥ 4.5 outside their gateway boxes in the replayed state are almost
 *    never automatic (IG-EPN and IMO one each); 17 lie within such a window of a large partner (INGV 6, GeoNet 5, GA 2,
 *    CENC 2, JMA 1, SSN 1), splits of real quakes 4–82 km apart that the windows themselves leave: not given these rules. */
export const REGION_RULES: ReadonlyMap<string, RegionRule> = new Map<string, RegionRule>([
  [OVSICORI_PROVIDER, { boxes: OVSICORI_REGION, window: OVSICORI_WINDOW, hold: { automaticFromMag: OVSICORI_HOLD_FROM_MAG } }],
  [NOA_PROVIDER, { boxes: NOA_REGION, hold: { magless: true } }],
]);
/** A provider re-publishing ONE solution under a second native id (INGV 46714321 / 47246702,
 *  2026-09-25) is a re-id, not a distinct event: rows this close fold instead of minting. */
export const REID_DT_MS = 2_000;
export const REID_KM = 2;
export const REID_MAG_DELTA = 0.1;
/** Floating-point slack on the REID_MAG_DELTA test (Resolver.sameSolution: |ΔM| ≤ REID_MAG_DELTA + REID_MAG_TOLERANCE),
 *  and since round 15 (PF-5h (4)) on every other magnitude limit of the identity rules too: MODERATE_EVENT_MAX_DELTA,
 *  the REVISED_ID_WINDOWS `maxDeltaMag`, LARGE_EVENT_MAX_DELTA (the widened window and Resolver.lateTwin),
 *  MAG_MERGE_MAX_DELTA (the reviewed-vs-reviewed guard) and LOCATION_JOIN_MAX_DM (Resolver.magsApart).
 *  Magnitudes are published in 0.1 or 0.01 steps but held as binary floats, so a difference of exactly 0.1 lands on
 *  either side of 0.1: 1.5 − 1.4 = 0.10000000000000009 failed the bare `≤ 0.1` while 2.3 − 2.2 = 0.09999999999999964
 *  passed (PF-5g). 1e-9 is far above the rounding error of a difference of two magnitudes (about 1e-15) and far below
 *  any published magnitude step (0.01), so every pair 0.1 apart is now one solution and every pair 0.11 apart is not. */
export const REID_MAG_TOLERANCE = 1e-9;
/** Providers that publish a revised solution of a quake under a new native id and drop the old id from their list:
 *  two of their rows within REID_DT_MS and REID_KM are one quake whatever their magnitudes (Resolver.sameSolution
 *  skips its magnitude test for two rows of such a provider). Earthquakes Canada's id is the origin minute and a
 *  sequence number (20260720.0647001, Mw' 4.84; then 20260720.0647002, Mw' 4.73, same origin and place), and its list
 *  keeps the newest version only (on 2026-10-01: 46 of its 47 ids of the last 7 days end in 001). The feed sees no
 *  delete, so the older id stays beside the newer one. Until PF-5h every NRCan row was stored without a magnitude, which
 *  passed the magnitude test for every such pair (none and none), so the versions were one event; with magnitudes,
 *  replaying the whole observation log (2026-07-05..10-01: 44 version pairs within 2 s and 2 km, magnitudes up to 0.6
 *  apart) split 9 events in two. */
export const NEW_ID_PER_REVISION_PROVIDERS: ReadonlySet<string> = new Set(['nrcan']);
/** Providers that re-locate a quake under a new native id (round 14): two of their rows of different ids are one quake when
 *  their origin times are at most `dtMs` apart, their places at most `km`, their magnitudes at most `maxDeltaMag` and
 *  their ids, both whole numbers, at most `maxIdGap` apart (Resolver.revisedIdPair). The pair is then not "the same provider under distinct native ids" (sameProviderDistinct,
 *  nodesDistinct): a report of the new id joins the live event holding the old one ahead of any proximity match
 *  (findRevisedTwin), and the merge pass folds two events holding such a pair whatever their representatives' distance,
 *  ranked behind every pair the base and large-event windows accept (neither cell dense in either case).
 *
 *  CSN (Chile) publishes a revised solution as a new informe numbered right after the one it replaces and, mostly, drops
 *  the old one from its day page; the feed sees no delete, so the old row stays, and since the moderate-event window keeps
 *  the same provider's two ids apart, the two stood as two events, EMSC's copy (auth CSN, which follows CSN's newest id)
 *  moving between them (FEED-2). Measured 2026-10-06 over the observation log (2026-07-05..10-06): 24 pairs of CSN ids
 *  within 60 s and 100 km. CSN's day pages (read 2026-10-06) list only one id of 14 of them: a revision, 0–3 s, 2.1–41.5
 *  km, |ΔM| ≤ 0.4 apart, the two informe numbers adjacent in every one. Both ids stay listed for the other 10: 4 are 9–57
 *  s apart (outside the window); 377064/377065 are 85 km apart; 377265/377266, 376152/376154 and 376495/376497 (0–2 s,
 *  11–32 km, informes 1–2 apart) are one quake CSN lists twice (EMSC's one event id copied both ids of the first and the
 *  third in turn, and the copy of 376154 is EMSC's only event there; no agency reports a second quake), and they fold;
 *  377484/377490 and 378915/378921 (informes 6 apart, the second published 85 and 30 minutes after the first; CSN now
 *  lists 378915 12 s before 378921) stay apart. Replaying the log (a fresh Resolver every 6 h with the production hot window
 *  and the regular heal) against the rules before: the 17 pairs fold, 2 quakes keep two events with their rows grouped
 *  otherwise (2026-07-30 and 08-22: CSN's two ids now share an event, while EMSC's own solution with INPRES's, or ComCat's,
 *  45 and 52 km from CSN's newer one, stays the quake's second event as before); per connected group of ids 15 fewer events, 0 more; rows in two live
 *  events 0.
 *
 *  PHIVOLCS (Philippines; FEED-PROV-L1 follow-up) ids are the bulletin's UTC origin stamp, `YYYY_MMDD_HHMM` or, for most
 *  bulletins since about 2026-10-29, `YYYY_MMDD_HHMMSS` (src/custom.ts parsePhivolcs). A quake's B1 can carry the minute
 *  stamp and its later B2 the seconds stamp, and the page then lists only the B2: on the page of 2026-11-16, 10 of the
 *  70 minute-stamped events the feed held from 2026-10-31 on were re-issued that way, 12–15 km and 0.1–0.5 M apart
 *  (2026_1114_0919, 18.71/121.16 M2.8 → 2026_1114_091912_B2, 18.76/121.05 M3.3; 2026_1112_0142). For PHIVOLCS the pair is
 *  a minute stamp and a seconds stamp of that same minute (`maxIdGap` is unused); two seconds stamps never pair, so two
 *  quakes of one minute keep apart, and a minute row pairs only with a seconds row of its minute within 50 km and 0.6 M. */
export const REVISED_ID_WINDOWS: ReadonlyMap<string, { dtMs: number; km: number; maxDeltaMag: number; maxIdGap: number }> = new Map([
  ['csn', { dtMs: 3_000, km: 45, maxDeltaMag: 0.5, maxIdGap: 2 }],
  ['phivolcs', { dtMs: 60_000, km: 50, maxDeltaMag: 0.6, maxIdGap: 0 }],
]);
/** A REVIEWED_ID_WINDOWS provider's two windows (round 27, Resolver.reviewedPairScore). `near`: origin times, places and
 *  magnitudes at most this far apart. `far`, only when the reviewed solution lies outside the provider's region
 *  (`boxes`): origin times and places at most this far apart, magnitudes at most `maxDeltaMag`, the distance over the
 *  time difference between `minKmPerS` and `maxKmPerS`, and the automatic solution's origin time the later one. */
export interface ReviewedIdWindow {
  boxes: readonly RegionBox[];
  near: { dtMs: number; km: number; maxDeltaMag: number };
  far: { dtMs: number; km: number; maxDeltaMag: number; minKmPerS: number; maxKmPerS: number };
}
/** Providers that publish their analyst's review of a quake under a new id and keep listing the automatic solution
 *  (round 27): an automatic row and a reviewed row of such a provider under a higher numeric id are one quake when
 *  they are within the provider's window (Resolver.reviewedPairScore) and each is the other's best such row among the
 *  live rows (mutual best, `near` pairs ranked first). Such a pair is not "the same provider under distinct native ids"
 *  (sameProviderDistinct, nodesDistinct): the reviewed report joins the live event holding its automatic twin ahead of
 *  any proximity match, in a dense cell too (findReviewedTwin), and the merge pass folds two events holding such a pair
 *  whatever their representatives' distance, ranked behind every pair the base and large-event windows accept. The
 *  automatic row never represents an event that holds its reviewed twin (Resolver.preferred), and places nothing for
 *  the out-of-region window (Resolver.outsideRegionSide). Only with the merge pass.
 *
 *  OVSICORI (Costa Rica): its automatic locator's solutions carry `Autor` "olDbg…" and `Revisado` "-", its analysts'
 *  "UNA:<analyst>…" and "y". The review comes hours later under a new id, and both ids stay on OVSICORI's page (read
 *  2026-10-14 18:51 UTC: 536 ids since 09-30, 408 automatic and 128 reviewed, both ids of every pair below listed). The
 *  moderate-event window keeps one provider's two ids apart, so each such quake stood as two live events, the automatic
 *  one beside its EMSC copy (author UNA) when EMSC had copied it. Measured over the observation log (2026-07-05..10-14,
 *  233,118 lines; the latest version of each of 2,380 OVSICORI ids), mutual best, against every quake ComCat and EMSC
 *  list in 3–15 N, 92–76 W since 07-01 (M ≥ 2; EMSC's copies of OVSICORI left out):
 *  - `near` (4 s, 45 km, |ΔM| 0.5): 61 pairs, 55 of them within 2 s and 21 km. For 15 ComCat or EMSC (IGC, INET, UCR,
 *    NEIC) lists a quake within 20 s and 60 km, every time one quake near both solutions. No two automatic solutions lie
 *    within 4 s and 45 km of each other anywhere in the log. Beyond 4 s two solutions at one place are two quakes
 *    (1449447 and 1449465, 33 s apart: UCR lists the first; 1448720 and 1448729, 30 s); |ΔM| above 0.5 leaves 3 pairs of
 *    frozen days apart (an automatic M5.7 for IGC's M4.0 on 2026-08-15 among them).
 *  - `far`: outside its network OVSICORI's automatic locator moves a quake toward its stations, and the origin time
 *    moves later by about the P-wave travel time over that distance. 11 pairs, the reviewed solution outside the box,
 *    63–293 km and 8–38 s apart, 6.8–8.4 km/s, |ΔM| 0.1–1.8, the automatic solution 8–38 s later every time; neither
 *    ComCat nor EMSC lists another quake within 40 s and 120 km of any of those automatic solutions. The window asks
 *    for the later automatic origin time (round 27 review): with OVSICORI's reviewed solutions outside its box moved by
 *    ±2–60 min (118 shifts), an automatic solution meets the window 0.60 times a shift without that sign and 0.26
 *    times with it, against the 11 real pairs, which all keep it. Six of them lie inside the box: 1450630 (automatic M6.5, 2026-10-12
 *    23:20:56) for 1450632 (reviewed M6.8, 195 km, 27 s; ComCat's M6.1 us6000u1wn), 1450622 and 1450624 (M3.9, for
 *    ComCat's M4.5 us6000u1w6 and us6000u1w7), 1450340 (M3.5, for ComCat's M5.0 us6000u197) and two of July and August
 *    (INET's quakes). With the reviewed solution inside the box (the quake inside the network) 13 mutual-best pairs lie
 *    46–282 km and 11–54 s apart, at 1.9–12.7 km/s and |ΔM| up to 2.6, unlike the far pairs: not folded.
 *  Replaying the whole log (a fresh Resolver per hour of ingest time over the production load, then the feed-side steps
 *  with the regular heal) against the rules before: 62 groups fold (63 fewer events per connected group of ids, 0 more;
 *  rows in two live events 0; the held solutions unchanged), and one regroups with the same count (2026-09-20 12:37:36,
 *  two reviewed solutions of one quake, 1450004 and 1450012, beside the automatic 1449989: two events either way). In 20
 *  of the 62 every row's nearest ComCat or EMSC quake is one and the same, with no second quake within 30 s; ComCat and
 *  EMSC list nothing near the other 42 (in-network M1–3 quakes, and OVSICORI's reviewed solutions of aftershocks no other
 *  agency listed). */
export const REVIEWED_ID_WINDOWS: ReadonlyMap<string, ReviewedIdWindow> = new Map([
  [
    OVSICORI_PROVIDER,
    {
      boxes: OVSICORI_REGION,
      near: { dtMs: 4_000, km: 45, maxDeltaMag: 0.5 },
      far: { dtMs: 40_000, km: 300, maxDeltaMag: 2.0, minKmPerS: 6, maxKmPerS: 9 },
    },
  ],
]);
/** Bound on the post-revision merge chain one ingest may trigger (each round retires a node). The folds of a run's reports
 *  have no limit of their own beside it: a fold costs the ids and retired events of the one that goes
 *  (src/resolver-index.ts), and a source's reports are at most its row limit (src/row-cap.ts). Measured 2027-01-02: 5,000
 *  folds among 35,000 events take 0.3 s. A limit would hold back true ones: on 2026-09-30, when AFAD's times were
 *  corrected, one run folded 442 pairs. status.json counts a run's folds (`merged`). */
export const MERGE_MAX_ROUNDS = 8;
/** A retired event (superseded by an op:merge, or tombstoned: an upstream delete, a provider's
 *  zeroed withdrawal or the feed's own retraction) stays published, compact and flagged
 *  non-live, for this long after its last ingest, so a poller that treats absence as "still
 *  there" sees the removal. Tombstones joined on 2026-09-28, once every consumer that reads the
 *  Pages files without the state filter was fixed (the alerts gateway's pages_url path). */
export const RETIRED_VISIBLE_MS = 48 * 3600_000;
/** The one-time heal (src/heal.ts). aggregate runs it once when the data branch's
 *  knowledge/index/heal.json holds a lower epoch (or none): the op:merge pass over every live
 *  node in the hot window (Resolver.heal) and the coordinate-less retraction over the whole
 *  event-map horizon, logged like any other change, then the marker records this epoch in the
 *  same commit. Bump it only to run a new heal on purpose. Epoch 1 (2026-09-28): events split under the pre-PF-1
 *  rules. Epoch 2 (PF-5f): EMSC's copies of IGN, NC and SCSN solutions count as the agency's identity since then
 *  (EMSC_AUTHORED_COPIES), and the ones minted beside the agency's event in a dense cell before (the Granada and The
 *  Geysers cells: 18 IGN and 2 NC pairs in the hot window on 2026-09-30) fold into it; nothing else changed, so the
 *  pass folds only what the current rules already call one event (on 2026-09-30 a heal under the old rules folded one
 *  group). PF-5g (2026-10-01: more EMSC codes in EMSC_AUTHORED_COPIES, REID_MAG_TOLERANCE) keeps epoch 2 on purpose:
 *  a heal under its rules folded 3 groups of the hot window on 2026-10-01 (one IPMA and two AFAD ids published twice,
 *  |ΔM| = 0.1), and a heal run loads the whole event-map horizon, where the sweeps' revisions reach frozen days. */
export const HEAL_EPOCH = 2;
/** The offline re-merge (src/remerge.ts; APIs.md, Re-merged history): the epoch every published history edition,
 *  archive month and remediation edition is merged to. 0 = off: no history edition, archive or remediation edition is
 *  re-merged, `buildEdition` and `buildDayEdition` build as before, and `remerge.yml` selects nothing (the kill switch).
 *  Epoch 1 replays today's feed-side identity steps (heal.ts feedSideSteps, withdrawals off) over the published events
 *  in sliding 7-day windows; a later rule round is epoch 2. Raise it only together with REMERGE_INGEST_TIME. Epoch 1 since
 *  2026-11-08 (dry runs reviewed in the platform plan 2026-11-08-feed-statistics/remerge-dryrun.md). Epoch 2 (the
 *  identity rules of identityRules(2), SHLTR-148) since 2026-11-14; a rollback sets it back to 1 (APIs.md, Re-merged
 *  history). */
export const REMERGE_EPOCH: number = 2;
/** The ingest time every re-merged event's changed lines carry (never the wall clock, so a rebuild is byte-identical);
 *  fixed when REMERGE_EPOCH is raised (epoch 1: 2026-11-08T00:00:00.000Z). */
export const REMERGE_INGEST_TIME: string = '2026-11-14T00:00:00.000Z';
/** The version of the re-merge's input normalization (src/remerge.ts normalizeUnit) within an epoch: a unit merged under
 *  an older value is merged again (a new edition / asset; nothing replaced). 1: none. 2 (2026-11-08): AFAD rows the
 *  pre-2026-10-01 parser stored 3 h early are re-timed with the PF-5e rule (correction.ts afadCorrections) before the
 *  windows, so they fold with the agencies' events of the same quake (the archives were frozen before the correction).
 *  3 (2026-11-08): row-normalize.ts normalizeRows on the unit and both context windows (AFAD as in 2, plus ISC
 *  magnitudes by untrusted authors dropped, the representatives re-derived). */
export const REMERGE_RULES = 3;
/**
 * The identity rules of each re-merge epoch beyond the ones every epoch replays (APIs.md, Re-merged history; SHLTR-148).
 * One switch for the live feed and the re-merge: the live Resolver (aggregate, backfill, the deep-history build, the
 * remediation editions, onboarding, the one-time correction) runs the rules of REMERGE_EPOCH, and the re-merge of a unit
 * runs the rules of the epoch it merges the unit to, so a dry run (REMERGE_EPOCH_OVERRIDE, HISTORY_REMERGE_EPOCH) shows
 * what raising REMERGE_EPOCH would do to both before it is raised. Epoch 2:
 *  - `iscCopies`: ISC's copies of NEIC's, GFZ's, GA's (AUST) and the Puerto Rico network's (RSPR) origins are those
 *    agencies' solutions, as good as a shared id (ISC_ORIGIN_COPIES; Resolver.iscCopy);
 *  - `authorityWindow`: a regional agency's solution of M4.5+ outside its authoritative region joins the global
 *    agencies' event of the quake (AUTHORITY_WINDOW; Resolver.authorityJoin), by the region test the statistics use
 *    (src/authority.ts);
 *  - `densityAsOfPair` (the offline re-merge only, src/remerge.ts): a pair's grid-cell density is counted over the seven
 *    days (HOT_WINDOW_DAYS) up to the later of its two origins, not up to the window's end (Resolver.isDense), close to
 *    what live saw when the reports arrived: a quake's own aftershocks no longer turn its cell into a swarm cell that
 *    keeps its agencies' solutions apart. Somewhat looser than live, which counts every loaded event of the cell
 *    (LIVE_INDEX_DAYS, ten days, and any aftershock already in when the pair is judged); the re-merge's older context
 *    holds seven days, so ten could not be counted at a unit's start. Capped in time (DENSITY_AS_OF_PAIR_MAX_DT_MS): a
 *    pair the rule alone lets through must be less than 15 s apart;
 *  - `largeQuakesInSwarms`: two events both of LARGE_EVENT_MAG or more are judged in a dense cell as in any other cell —
 *    the base and large-event windows without the dense caps, the moderate-event window and a regional window (USP's
 *    large-quake window) — without the swarm guard's shared-id demand (Resolver.largePair): a swarm is made of small
 *    quakes, and a large quake in a cell its foreshocks or a swarm had filled stayed one event per agency (the Sındırgı
 *    M6.1 of 2025-08-10, in a cell with 64 events in the week before it, stood as ten events of the archive after
 *    epoch 1).
 */
export interface IdentityRules {
  iscCopies: boolean;
  authorityWindow: boolean;
  densityAsOfPair: boolean;
  largeQuakesInSwarms: boolean;
  /** A CLEARTEXT_PROVIDERS row only adds to an event another source reports: it never represents one that holds a row of
   *  an https source, and an event left with such rows alone leaves the live set (Resolver.retractCleartextOnly). Only
   *  aggregate's Resolver has it (LIVE_RESOLVER_OPTIONS); no epoch does yet, so the offline builders write the same
   *  bytes as before. */
  cleartextAddsOnly: boolean;
  /** How far a source's own claims go in an event other agencies report too (APIs.md, *What one source decides in an
   *  event*): a row that disagrees with a higher-priority source's magnitude (REPRESENTATIVE_MAX_DM) or that a revision
   *  took away from the other agencies' rows (Resolver.strays) does not represent the event, an id names a ComCat event
   *  only within COMCAT_CLAIM_KM and COMCAT_CLAIM_DT_MS of it, and a late report is withheld only beside an event an
   *  https source reports from its own region. Where it is on follows `cleartextAddsOnly`, for the same reason. */
  sourceTrust: boolean;
}
export function identityRules(epoch: number): IdentityRules {
  const on = epoch >= 2;
  return { iscCopies: on, authorityWindow: on, densityAsOfPair: on, largeQuakesInSwarms: on, cleartextAddsOnly: false, sourceTrust: false };
}
/**
 * The time cap of `densityAsOfPair` (epoch 2, the offline re-merge only; Resolver.densityCapBlocks). A pair whose two
 * cells are swarm cells by the count every epoch uses (the re-merge window's loaded events, Resolver.isDense) and sparse
 * only as of the pair, which that count's swarm guard would keep apart (no shared id, or the dense windows reject it),
 * folds only when its two events' origin times (the representatives') are less than this apart. A pair the merge pass
 * joins without the as-of-pair count (a sparse cell by both counts, a shared id or an ISC copy, two large quakes,
 * the out-of-region or the authoritative-region window) is not capped. Over the epoch-2 dry runs (2026-11-14: 1,752
 * archive and 299 history folds by this rule), 21 were 15 s or more apart, the swarm cases the guard exists for: 7 of
 * them attached a small non-ComCat solution (M3.2 or less) to the wrong small quake, its own report 0.2–1.4 s from
 * another event. Capped, 20 of the 21 stay apart (NOA's M1.9 of 2024-05-15, 30.5 s, folds in a later window by the
 * epoch-1 windows of a cell sparse there), GEOFON's M5.06 of 2023-12-03 and EMSC's M4.6 of 2024-04-22 join ComCat's event
 * 1.3 / 1.7 s from them instead of one 18.2 / 32.7 s away, and EMSC's M4.8 of 2024-04-22 (30.1 s) stays a duplicate: a
 * wrong fold loses a distinct quake, a missed one keeps a duplicate.
 */
export const DENSITY_AS_OF_PAIR_MAX_DT_MS = 15_000;
/** The rules a live (ingesting) Resolver runs at `epoch`: that epoch's, the offline-only density rule left out. */
export function liveIdentityRules(epoch: number): IdentityRules {
  return { ...identityRules(epoch), densityAsOfPair: false };
}
/** The rules a live Resolver runs unless it is given others: the current epoch's, the offline-only density rule left out.
 *  aggregate's adds `cleartextAddsOnly` and `sourceTrust` (LIVE_RESOLVER_OPTIONS). */
export const LIVE_IDENTITY_RULES: IdentityRules = liveIdentityRules(REMERGE_EPOCH);
/**
 * ISC's copies of other agencies' origins (epoch 2, `iscCopies`; APIs.md, *ISC*), by the ISC `Author` code: the
 * catalogue the copied row is from (util.ts catalogueOf: GA's rows reach the feed through AusPass) and, for ComCat, the
 * network prefix its own id carries. ISC's preliminary bulletin re-publishes a contributing agency's hypocentre under
 * ISC's own event id, with that agency in `Author`. Over the archives 2025-08 and 2025-09: of the 2,026 ISC rows authored
 * `NEIC`, 1,773 lie at 0.0 s / 0.0 km of a ComCat `us…` row (97 more within 1 s and 5 km, most of the rest have no
 * ComCat `us…` row); all 246 authored `GFZ` at 0.0 s / 0.0 km of a GEOFON row; 34 of the 62 authored `AUST` at 0.0 s /
 * 0.0 km of GA's row (AusPass), and all 35 authored `RSPR` (the Puerto Rico network) of ComCat's `pr…` row. The magnitude
 * is often another agency's (more than 1.0 apart in 123 of the NEIC and 47 of the GFZ copies), so it is not compared.
 * Such a row and the agency's row within ISC_COPY_DT_MS and ISC_COPY_KM are one solution, as good as a shared id, also
 * in a dense cell (Resolver.iscCopy). `unnamed`: an ISC row of another author whose origin equals such an agency's row
 * within the same limits counts too, when the magnitudes are within ISC_COPY_UNNAMED_MAX_DM (or one is unknown): two
 * solutions that close are one quake (23 IDC and 6 ISK rows of those archives against ComCat's `us…` rows).
 */
export const ISC_ORIGIN_COPIES: ReadonlyMap<string, { catalogue: string; network?: string; unnamed: boolean }> = new Map([
  ['NEIC', { catalogue: 'usgs', network: 'us', unnamed: true }],
  ['GFZ', { catalogue: 'geofon', unnamed: true }],
  ['AUST', { catalogue: 'ga', unnamed: false }],
  ['RSPR', { catalogue: 'usgs', network: 'pr', unnamed: false }],
]);
export const ISC_COPY_DT_MS = 1_000;
export const ISC_COPY_KM = 5;
export const ISC_COPY_UNNAMED_MAX_DM = 1.0;
/**
 * The authoritative-region window (epoch 2, `authorityWindow`; APIs.md, *Regional agencies outside their own region*).
 * An event whose rows are all regional agencies' (none of STATS_GLOBAL_PROVIDERS), of at least `minMag`, whose place lies
 * outside the authoritative region of every one of them (src/authority.ts outsideAuthority: AUTHORITY_REGIONS plus
 * STATS_REGION_MARGIN_DEG, the test the statistics' reconciliation rule v3 leaves such rows out by), and an event holding
 * a global agency's own solution (not EMSC's copy of the regional agency's) and no row of the regional side's
 * catalogues, are one quake when the origins are at most `maxDtMs` apart, the places at most `km` and the magnitudes at
 * most `maxDeltaMag`; `great` widens both when the larger magnitude reaches its `fromMag`. Mutual best, ranked with the
 * moderate-event pairs; a dense cell does not block it; merge pass only. A provider with its own out-of-region window
 * (REGION_RULES `window`: OVSICORI) keeps that one. Measured over the published history of 2013 and the archives
 * 2025-08/09 (epoch 1): of 895 such live events of M4.5+, 597 have a global agency's event within the window (60 s
 * would add 11, at twice the chance rate); moved ±10–30 min, where the quake's own event is gone, one finds a partner
 * 0.01 times a shift (at 60 s 0.02: a RESIF M5.1 joined ComCat's M4.2 55 s away instead of its M5.0 262 km away).
 */
export const AUTHORITY_WINDOW = {
  minMag: 4.5,
  maxDtMs: 30_000,
  km: 200,
  maxDeltaMag: 1.0,
  great: { fromMag: 7.0, km: 300, maxDeltaMag: 1.5 },
} as const;
/** Archive months `remerge.yml` merges per run, newest first (src/remerge-archives.ts). */
export const REMERGE_MONTHS_PER_RUN = envNumber('REMERGE_MONTHS_PER_RUN', 4);
/** The widest pair-time window any merge gate accepts: two events whose rows' origin times are all further apart can
 *  never fold, so the offline re-merge (src/remerge.ts) skips such candidates before whyNotMerged (Resolver
 *  `pairPrefilterMs`). Every window, for tests/remerge.test.ts to keep this at or above each one:
 *  - TEMPORAL_MS 60 s (20 s in a dense cell, Resolver.windows);
 *  - MODERATE_EVENT_MAX_DT_MS 20 s (the regional windows share it);
 *  - OVSICORI_WINDOW.maxDtMs 30 s (the out-of-region window);
 *  - REVISED_ID_WINDOWS csn 3 s, phivolcs 60 s; REVIEWED_ID_WINDOWS near 4 s / far 40 s;
 *  - LOCATION_JOIN_DT_MS 8 s; REVIEWED_DT_HARD_MS (the reviewed-vs-reviewed guard only blocks);
 *  - epoch 2: AUTHORITY_WINDOW.maxDtMs 30 s; ISC_COPY_DT_MS 1 s.
 *  ComCat exact-id twins (Resolver.comcatTwin) have no time gate here (COMCAT_CLAIM_DT_MS with `sourceTrust`) and are
 *  not pre-filtered. Live passes it too since 2026-12 (LIVE_RESOLVER_OPTIONS): `scripts/replay-dedup.ts --live` over the
 *  observation log writes the same change lines byte for byte with and without it. */
export const MAX_PAIR_DT_MS = 60_000;
/** The most rows of one provider one event holds on the live path (Resolver `maxProviderRows`). A report under a new id
 *  that would be one more is not stored and mints nothing (status `rows_held`), and two events whose rows together
 *  would pass it do not fold. The largest count in the published days of 2026-08-01 to 12-10 is 4 (USGS, IPMA). */
export const MAX_PROVIDER_ROWS_PER_EVENT = 16;
/** What aggregate builds its Resolver with. Live only: backfill, onboarding, the history build and the re-merge share the
 *  identity rules but not the row limit, so what they publish does not depend on it. */
export const LIVE_RESOLVER_OPTIONS = {
  pairPrefilterMs: MAX_PAIR_DT_MS,
  maxProviderRows: MAX_PROVIDER_ROWS_PER_EVENT,
  rules: { ...LIVE_IDENTITY_RULES, cleartextAddsOnly: true, sourceTrust: true } as IdentityRules,
} as const;
/** `sourceTrust`: a row more than this many magnitude units from the magnitude of a higher-priority source's row, or with
 *  none beside it, does not represent the event (Resolver.disagreeingRows). */
export const REPRESENTATIVE_MAX_DM = 1.0;
/** `sourceTrust`: from this magnitude on, an event without a magnitude withholds no late report (Resolver.lateTwin). */
export const LATE_TWIN_MAG = LARGE_EVENT_MAG;
/** The most withheld late reports kept for the next run (src/late-withheld.ts). In December 2026 a run
 *  withheld at most 2, a day at most 22. */
export const LATE_WITHHELD_MAX = 200;
/** `sourceTrust`: the farthest a COMCAT_ID_PROVIDERS row and the ComCat row that names its id may lie apart to be one
 *  event by that id (Resolver.comcatClaimFits). On the published days 2026-09-01 to 12-21, 18,982 events hold both rows:
 *  99.8 % within 100 km and 30 s, and the farthest pair of one quake 426 km and 7 s apart (`aka2026twkxbj`, an automatic
 *  M1.3), the one farthest in time 47 s and 348 km (NCEDC 75466187). Beyond the bound are two AEC ids, each listed in
 *  ComCat's `ids` of a quake 1,413 and 3,063 km away and 170 s or more earlier. */
export const COMCAT_CLAIM_KM = 500;
export const COMCAT_CLAIM_DT_MS = 60_000;
/** `sourceTrust`: the farthest a revision may take a row that matched none of the other agencies' rows before it (one a
 *  wider identity window joined): the widest of those windows (Resolver.strays). */
export const STRAY_MAX_KM = Math.max(AUTHORITY_WINDOW.km, AUTHORITY_WINDOW.great.km);
/** The regular heal (FEED-6): every aggregate run that is not an epoch heal runs the same op:merge pass over every live
 *  event of the hot window (Resolver.heal, heal.ts runFeedSideSteps), so a rule change, or a pair a report's merge pass
 *  did not reach (a mint folds nothing; a moderate-event join waits for mutual best), folds on the next run instead of on
 *  a revision that may never come, and HEAL_EPOCH no longer needs a bump for a rule change: an epoch heal is only for a
 *  run that must load the whole event-map horizon (a parser re-read goes through CORRECTION_EPOCH). It is idempotent: a
 *  run whose reports changed nothing folds nothing. At most this many folds a run, so a rule that suddenly folds
 *  hundreds of events spreads them over several runs, each logged and reviewable, instead of rewriting the hot window
 *  in one commit; the rest fold in the next runs (status `heal_capped`). Measured 2026-10-04 on the event map of
 *  origin/data 47f0ed5696: the first run after FEED-1 folds 105 pairs (0.4 s with the coordinate-less retraction and the
 *  copy re-home pass); the next folds none (0.2 s). */
export const HEAL_MAX_FOLDS_PER_RUN = 100;
/** The regular heal's time in one run. A heal that reaches it stops before the next event (status `heal_capped`) and keeps
 *  where it stopped in knowledge/index/heal-position.json; the next run starts after that event and wraps around. The
 *  Aggregate step has 4 minutes in all (aggregate.yml), and a usual heal takes well under a second. The one-time epoch
 *  heal has no limit. */
export const HEAL_TIME_LIMIT_MS = 45_000;
/** The one-time correction (src/correction.ts). aggregate runs it once when the data branch's
 *  knowledge/index/correction.json holds a lower epoch (or none), before the run's reports, over the days the manifest
 *  does not call frozen (event days from now − LIVE_INDEX_DAYS on; partitions.ts FROZEN_AFTER_DAYS), logged like any
 *  other change; the marker records this epoch in the same commit. Frozen days are never touched: the feed does not
 *  rewrite history. A run makes only the steps of the epochs above the marker's. Epoch 1 (2026-10-01): AFAD rows stored
 *  3 h early are read again with the fixed parser and re-timed (PF-5e), and NCEDC / SCEDC events standing beside
 *  ComCat's row of the same id are folded into it (PF-5d). Epoch 2 (PF-5h): NRCan rows stored without the magnitude,
 *  magnitude type and place their own fields carry (the FDSN text parser read NRCan's 8 columns at the standard
 *  positions) are read again with the fixed parser and filled. Epoch 3 (round 15, PF-5h (2)): the stored rows whose
 *  version no log line carries (a revision of a row that represented nothing was stored without a line until then) get
 *  a line each, so a replay of the log reproduces the stored rows; nothing else changes. Bump it only to run a new
 *  correction on purpose, with that correction's code. */
export const CORRECTION_EPOCH = 3;
/** Only events within this many days are kept in the in-memory dedup index. */
export const HOT_WINDOW_DAYS = 7;
/** aggregate loads only this many days of event_map shards (fast hot path). */
export const LIVE_INDEX_DAYS = envNumber('LIVE_INDEX_DAYS', 10);
/** derive loads this many days (covers the 30-day month summary + revision tail);
 *  event_map shards older than this are pruned (their identity lives in frozen partitions). */
export const EVENT_MAP_HORIZON_DAYS = envNumber('EVENT_MAP_HORIZON_DAYS', 45);

// --- fetching ---
export const FETCH_TIMEOUT_MS = envNumber('FETCH_TIMEOUT_MS', 8000);
/** A custom source whose answer took longer than this to read (status.json `parse_ms`) is named in a warning. */
export const PARSE_WARN_MS = 500;
/** Backfill/onboarding tolerate slower nodes (hourly, not the 5-min hot path). */
export const BACKFILL_FETCH_TIMEOUT_MS = envNumber('BACKFILL_FETCH_TIMEOUT_MS', 20000);
/** Each run asks providers for events in [now - lookback, now]; dedup absorbs overlap. */
export const QUERY_LOOKBACK_MS = envNumber('QUERY_LOOKBACK_MS', 2 * 24 * 3600 * 1000);
/** Providers whose `updatedafter` revision sweep may mint (PF-5a, src/sweep.ts). ComCat publishes
 *  many events days after their origin, once analysts release them, past the live query's
 *  lookback: 184 of 693 M ≥ 2.5 events with origins 2026-09-10..20 never reached the feed (a
 *  sample of 21 had been published 2.1–16.8 days after origin), because the sweep, which does
 *  return them, only revised known events. An unknown sweep row of these providers is minted when
 *  its origin is inside the hot window (Resolver.reviseOrMintInHotWindow). */
export const LATE_MINT_PROVIDERS: ReadonlySet<string> = new Set(['usgs']);
/** The provider that reads ComCat, the USGS ANSS catalog (PF-5b). */
export const COMCAT_PROVIDER = 'usgs';
/** Providers whose native event id names the ComCat event id, with the ComCat catalog prefix that turns one into the
 *  other (util.ts comcatIdOf). AEC's `event_name` (`aka2026…`) IS the id ComCat gives the same event once AEC sends
 *  it there (PF-5b). NCEDC's and SCEDC's event ids are the NC and CI networks' own ids, which ComCat carries as
 *  `nc<id>` / `ci<id>` (PF-5d, 2026-10-01: NCEDC 75438707 is ComCat nc75438707, SCEDC 41341119 is ci41341119, the two
 *  rows identical to the millisecond and the metre). Identity with the `usgs` row is exact, however dense the cell and,
 *  on the live path within COMCAT_CLAIM_KM and COMCAT_CLAIM_DT_MS, whatever the distance: a report of theirs names `usgs:<ComCat id>`
 *  (util.ts knownAliasIdsOf), a ComCat report finds their row through the ComCat ids it names, and a node whose
 *  ComCat row lists the id in `ids` claims it even when ComCat prefers another network's id (`us7000…`). Until
 *  PF-5d the NCEDC and SCEDC rows had no link to ComCat's: in a dense cell (The Geysers) a location join needs a
 *  shared id, so 286 NCEDC and 18 SCEDC events stood beside ComCat's copy in the 10 days to 2026-10-01. */
export const COMCAT_ID_PREFIX: ReadonlyMap<string, string> = new Map([
  ['aec', ''],
  ['ncedc', 'nc'],
  ['scedc', 'ci'],
]);
export const COMCAT_ID_PROVIDERS: ReadonlySet<string> = new Set(COMCAT_ID_PREFIX.keys());
/** What a native id must start with to be read as a ComCat id, for a COMCAT_ID_PROVIDERS source that publishes whole
 *  ComCat ids: the Alaska network's. Every AEC id on the data branch starts with it (9,310 rows of the published days
 *  2026-09-01 to 12-21 and 16,134 lines of the observation log to 2027-01-01, all `aka2026…`; the stale block of AEC's
 *  file holds `ak2025…`). An AEC report under any other id is a report like another source's (util.ts comcatIdOf). */
export const COMCAT_NATIVE_ID_PREFIX: ReadonlyMap<string, string> = new Map([['aec', 'ak']]);
/** Catalogue mirrors (round 17): a source whose service serves another source's catalogue under the same event ids,
 *  mapped to that catalogue's own source. RESIF's FDSN event service (ws.resif.fr) serves RéNaSS's catalogue
 *  (api.franceseisme.fr, `Contributor` RENASS, OVSG, OVSM, …): measured 2026-10-06, the 26 deep-history months both
 *  walked (2021-06 → 2023-07) hold 34,345 rows each, the same ids, every row identical but for the provider; the live
 *  log since 2026-07-05 holds 3,826 shared ids (RESIF 7 more, all from the feed's first run; RéNaSS 6 more, 2 of them
 *  its second id of a quake it lists twice) and the event partitions 4,840 events with both rows, each pair identical.
 *  One id at the two sources is one report, so the Resolver treats the twin's key (`renass:<id>` for `resif:<id>` and
 *  back, util.ts mirrorKeys) as a shared id: a report joins the event its twin is in whatever the distance and however
 *  dense the cell (findById), the merge pass may fold two events holding the twins (nodesShareIdentity),
 *  and the same-provider rule (sameProviderDistinct, nodesDistinct: another id of the same provider is another quake)
 *  reads the catalogue (util.ts catalogueOf) instead of the source, at first sight and in the moderate-event window
 *  alike. The moderate window's disjoint providers and the survivor's provider count still read the source (a pair
 *  holding the twins on its two sides may fold there; the survivor of a fold, and so its feed id, is chosen as before).
 *  Before, the swarm guard
 *  (a dense cell joins only on a shared id) kept the two rows of one id apart: in a cell of 50 or more live events
 *  (Montagne Pelée, Mayotte, the Mont Blanc massif, an aftershock zone) each became an event of its own; and a RESIF
 *  row that joined an event holding RéNaSS's other id of a quake left RéNaSS's row of its own id in a second event.
 *  Both rows stay in the event (each source's own attribution and licence), and the twin is derived, never stored
 *  (knownAliasIds go into the deep-history raw assets): nothing about the published or stored shape changes.
 *  AusPass (round 20) serves Geoscience Australia's catalogue under GA's ids with a prefix (CATALOGUE_MIRROR_ID_PREFIX):
 *  AusPass `smi:local/ga2026tgusvy` is GA `ga2026tgusvy`. Measured 2026-10-06: AusPass's 6,811 events of 2024-01 →
 *  2026-09 all carry `Author` "GA (via ANU)", `Contributor` "Geoscience Australia" and an id `smi:local/ga…`; the 214
 *  AusPass ids of 2026-07-05 → 07-28 (while GA's RSS was read) are all among GA's 219; the 12 ids the feed holds from
 *  both (origins 2026-09-29/30) are 12 events with both rows; the solutions of one id differ only where one source is a
 *  revision behind (of the 214 July pairs, GA's RSS solution against AusPass's today: 6 more than 10 km apart, up to
 *  31.7 km). */
export const CATALOGUE_MIRRORS: ReadonlyMap<string, string> = new Map([
  ['resif', 'renass'],
  ['auspass', 'ga'],
]);
/** The prefix a catalogue mirror (CATALOGUE_MIRRORS) puts before the catalogue's own event id (round 20): AusPass serves
 *  GA's `ga2026tgusvy` as `smi:local/ga2026tgusvy`. A mirror not listed uses the catalogue's ids as they are (RESIF). */
export const CATALOGUE_MIRROR_ID_PREFIX: ReadonlyMap<string, string> = new Map([['auspass', 'smi:local/']]);
/** The COMCAT_ID_PROVIDERS whose event list follows ComCat's lifecycle and is mostly automatic solutions (AEC,
 *  PF-5b). The node that holds such a report carries the alias `usgs:<its id>`; an unmatched report beside another
 *  agency's event is withheld (Resolver.lateTwin); a ComCat delete of the id withdraws their row as well, and a row
 *  of theirs withdrawn that way never comes back while the provider keeps listing the id; and a location join with
 *  another agency's event is held to LOCATION_JOIN_DT_MS / LOCATION_JOIN_MAX_DM. NCEDC and SCEDC are not in it:
 *  they publish their networks' own catalogues and withdraw an id themselves by zeroing it (Resolver.withdrawZeroed),
 *  so a ComCat delete leaves their row alone and a re-located id comes back as before. */
export const COMCAT_LIFECYCLE_PROVIDERS: ReadonlySet<string> = new Set(['aec']);
/** The origin-time and magnitude limits on a location join between a COMCAT_LIFECYCLE_PROVIDERS solution and an event
 *  that holds no row of that provider (Resolver.lifecycleLocationBlocks: first sight and the merge pass alike; exact-id
 *  joins are not affected). PF-5b review: AEC's automatic report joined by location to an AVO event 15 s away gave
 *  that node the alias of AEC's id, so ComCat's later event of the same id welded into it: two quakes shown as one
 *  where ComCat has two; and with a large magnitude gap an automatic M4.5 20 s / 2 km from a reviewed M1.5 was
 *  shown as M1.5 (the ΔM-shrunk windows still allow 3 km / 24 s). Measured 2026-10-01 over 16 days of Alaska: every
 *  same-quake AEC join was ≤ 3.4 s apart (373 exact-id joins ≤ 3.4 s and |ΔM| ≤ 0.2; 11 location joins ≤ 1.9 s and
 *  |ΔM| ≤ 1.25, AEC's automatic ML of small volcanic quakes running high against AVO's reviewed one), while the
 *  `ak` / `av` pairs ComCat keeps as distinct quakes are 13–55 s apart. An AEC report outside the limits is looked at
 *  by lateTwin like any unmatched AEC report (withheld beside a same-size event, else minted). The limits hold only
 *  while the AEC row stands without ComCat's row of its id: once ComCat's row is in the same event (an exact-id join),
 *  that event joins other agencies' reports by the usual rules again, as before AEC was a source (review of PF-5b's
 *  fix: an automatic solution must not keep splitting a quake ComCat has confirmed). */
export const LOCATION_JOIN_DT_MS = 8_000;
export const LOCATION_JOIN_MAX_DM = 1.5;
/** EMSC `auth` codes whose EMSC copy is that feed provider's own solution: EMSC re-publishes the authoring agency's
 *  origin, rounded (2026-09-30: AFAD 730046 at 19:19:18, 38.46667 / 39.21483, ML 0.9 is EMSC 20260930_0000241 at
 *  19:19:18Z, 38.4667 / 39.2148, ml 0.9, auth AFAD). An EMSC row with one of these codes and the same solution
 *  (Resolver.sameSolution: ±2 s, 2 km, |ΔM| ≤ 0.1) as a row of the mapped provider shares that row's identity, the
 *  evidence a dense cell asks for before a location join (PF-5e: without it AFAD's report and EMSC's copy stay two
 *  events in the Sındırgı cell). For a provider with a ComCat network prefix (COMCAT_ID_PREFIX: NCEDC `nc`, SCEDC
 *  `ci`) ComCat's row of that network (`nc75441981`) is the same network's solution and counts as well
 *  (Resolver.authorsRow). Add a code only after checking that EMSC copies the agency's origin unchanged.
 *
 *  Checked 2026-10-01 over the observation log (2026-07-05..09-30) and the live services (PF-5f):
 *  - NC (NCEDC, ComCat `nc`): all 368 copies have the time (to 0.01 s) and place (to EMSC's 4 decimals) of ComCat's
 *    `nc` row, 340 also its magnitude (to EMSC's 0.1), type and depth. The other 28 carry a magnitude ComCat never
 *    had (its first NC origin of nc75407577 and nc75444342 already said 4.24 and 2.51 where EMSC says 3.4 and 2.1):
 *    |ΔM| > 0.1, so they stay unlinked. ComCat's row matters: NCEDC's text service truncates the magnitude
 *    (1.27 → "1.2") where EMSC rounds (1.3), so the NCEDC row alone is 0.1 off in 150 of the 368.
 *  - SCSN (SCEDC, ComCat `ci`): 269 of 317 copies equal a ComCat revision in time, place, magnitude, type and depth.
 *    The other 48 copy CI's first automatic origin, which CI replaced before the feed first read ComCat's row;
 *    ComCat's superseded versions show it for ci40661098 and ci40662378 (EMSC's copy is CI's first origin to the
 *    0.01 s, the fourth decimal and the rounded magnitude).
 *  - IGN: 1,125 of the 1,166 copies that match an IGN row have its place to the fourth decimal and its magnitude
 *    value, a time 0–0.99 s after IGN's (the IGN file cuts the seconds' fraction off) and a depth that IGN's file
 *    rounds to whole km; EMSC labels IGN's mbLg `ml` and IGN's M(mb) `mb`, the values unchanged. In the rest IGN's
 *    row has moved since (a revision); where it moved beyond sameSolution the copy stays unlinked.
 *  Live check 2026-09-30 22:55 UTC, copies of the last 3 days: NC 13 of 14 and SCSN 4 of 5 equal the agency's row in
 *  the same way (the other two: a magnitude the agency revised after EMSC copied it); IGN 25 of 28 (one relocated by
 *  IGN, one 0.1 apart in magnitude, one no longer in IGN's file). No copy was the same solution of two different
 *  events: the only rows one could pair with twice were one agency solution published under two ids (IGN
 *  es2026nowua / es2026nowub; CI 40670850 / 40670858), which sameSolution already treats as one.
 *
 *  Checked 2026-10-01 for every other `auth` code of an agency the feed reads itself (PF-5g), over every version of
 *  each row the feed holds: the observation log (2026-07-05..10-01) and the event map's current rows (event days
 *  08-17..10-01, which also hold the revisions of a row that did not move its event; the log has no line for those).
 *  The bar is the one the four codes above meet on the same data: at least 50 copies beside an agency row; at least
 *  90 % equal to a version of the agency's solution in time (≤ 1 s) and place (to the coarser of the two precisions),
 *  at least 85 % in magnitude too (AFAD 94 / 92 %, IGN 100 / 96, NC 100 / 93, SCSN 91 / 88); no copy within
 *  sameSolution of two distinct agency events, and none linked to an agency event other than the one it equals.
 *  Copies beside an agency row, equal in time and place / and in magnitude:
 *  - CENC (cenc) 168: 100 / 95 %. CSN (csn) 2,660: 99.6 / 98.3 % (EMSC rounds CSN's place to 2 decimals and follows
 *    CSN's revisions). INGV (ingv) 321: 99.7 / 98.1 %. KOERI (koeri) 285: 99.3 / 95.8 % (KOERI's list cuts the
 *    seconds' fraction off; where KOERI also gives Mw the feed's row carries the Mw while EMSC copies KOERI's ML).
 *    NDI (ncs, India) 448: 95.5 / 91.1 %. QUI (igepn) 53: 98.1 / 96.2 %. UNA (ovsicori) 575: 99.8 / 96.2 %. UNM
 *    (mexico, SSN) 2,409: 100 / 99.3 %.
 *  - GNS (geonet) 423: 80 / 74 % against the rows the feed holds, and every one of the other 111 is an earlier GeoNet
 *    origin of the same event to the 0.01 s, the fourth decimal and the rounded magnitude (GeoNet's quake history,
 *    api.geonet.org.nz/quake/history), as SCSN's are CI's superseded origins. EMSC copies GeoNet's origin of the moment
 *    and seldom follows a revision, so a copy links only while GeoNet's row is within sameSolution of that origin.
 *  - Not added: GFZ (geofon) 91.6 / 84.4 %; ReNaSS (renass, resif) 86.8 / 85.1 %; ETHZ 79.7 %, NOA 74.9 %, IMO
 *    72.0 %; BMKG (bmkg) 14.7 % of the 197 copies beside a BMKG row (BMKG's public lists carry another solution);
 *    PIVS (phivolcs) 4.7 % and JMA (jma) 0 % (both lists give the origin to the minute); GSRAS (kagsr) 1.7 % (another
 *    agency than KAGSR); CN (nrcan) equal in time and place, but the feed's NRCan rows then carried no magnitude, so no
 *    copy could link (they do since PF-5h (1), 2026-10-02; CN has not been measured again: PF-5h (7)); fewer than 50
 *    copies beside an agency row: IPMA, LIM (igp), AUST (ga), CWA, OVSG and OVSM (ipgp), BGS, USP, KNMI, AK (aec, read
 *    since 2026-09-30). The US networks EMSC names (NEIC, PR, HV, TX, …) reach the feed only through ComCat, whose rows
 *    authorsRow maps to a network only for NC and SCSN.
 *  None of these 29 codes had a copy within sameSolution of two distinct agency events or linked to the wrong one. EMSC
 *  does point an event id at another agency event later now and then (over the versions the feed holds: CSN 27, IGN 18,
 *  UNA 6, AFAD 3, GNS 1, some of them an agency's own duplicate ids): the row stays in the event it joined, and the
 *  agency's two ids keep the two events apart (nodesDistinct; OVSICORI 1449691 / 1449690 in the PF-5g test). Live
 *  check 2026-10-01 00:30 UTC, copies of the last 2 days: CENC 5 of 5, CSN 24 of 24, INGV 7 of 7, NDI 10 of 10 (one
 *  more not in NCS's list), QUI 1 of 1, UNM 12 of 12 and UNA 4 of 5 (one relocated by OVSICORI) equal the agency's row;
 *  GNS 8 of 8 are a GeoNet origin (2 the current one, 6 earlier ones); EMSC held no KOERI copy, having replaced all 11
 *  of those 2 days with its own solution (as it does with most of them later: a replaced copy is EMSC's own solution
 *  again and no longer counts). */
export const EMSC_PROVIDER = 'emsc';
/** The EMSC re-point guard (round 14, Resolver.rehomeStranded). EMSC re-points one of its own event ids to another quake
 *  now and then; when the row stays in the event it joined, that event shows the other quake while the quake it was
 *  stands apart. An EMSC row FEED-2 does not move (no copy code, or one of EMSC_COPIES_KEPT_IN_PLACE) and is reported
 *  again unchanged (by EMSC's listing, or by the every-run pass rehomeStrandedRows) moves to another live event when it
 *  is not one quake with any other row of its event (the identity windows, the moderate-event window, an authored copy,
 *  the same solution), its origin is more than EMSC_STRANDED_MIN_DT_MS from every other row's, and the first-sight
 *  identity windows place it in that other event, which holds a row it is one quake with. A revision itself never
 *  moves: the merge pass after it may still fold the other quake's event into this one (EMSC switching from JMA's
 *  minute-rounded copy to NEIC's solution of the same quake, 2026-08-20, is 41 s and 36 km from JMA's row). The time gap
 *  keeps relocations out: a row that one agency re-locates stays within seconds of the quake's other rows.
 *
 *  Designed from the observation log (2026-07-05..10-06, 204,335 lines; replayed with a fresh Resolver every 6 h, the
 *  production hot window and the regular heal) and the event map of origin/data f66de1e570:
 *  - round 13's guard (move a row out whenever a revision leaves every window) split 643 groups;
 *  - moving an EMSC row at its revision when the origin moved more than 10 s moved 7 rows, at least one of them wrongly
 *    (the JMA case above); without the time gap, 27, most of them EMSC taking one quake's solution from another agency
 *    (the Chiapas M4.5 of 2026-08-22: SSN's, then NEIC's);
 *  - moving any provider's row that is one quake with no other row of its event but with another event would move 30
 *    rows, most of them between two events of one quake (GFZ's and INGV's solutions of the Kermadec M5.9 of 2026-07-29 and
 *    the Chiapas M5.3 of 09-06, JMA's minute-rounded rows);
 *  - this rule moves 3 rows in the replay (EMSC copies of JMA's 20260728201106 and of INPRES's 20260814203051 and
 *    20260820173334, 38–90 s from the other quake left in their event, which the agency itself lists under its own id;
 *    per connected group of ids 0 more events, rows in two live events 0) and, on the event map's hot window, 5 more on the next run (2026-10-02 to 10-05: an EMSC id re-pointed 16–32 s
 *    and 11–329 km to a quake NOA, KAGSR, ComCat, AFAD/KOERI or BMKG holds), then none.
 *  Not covered: the Oregon residual of round 13 (2026-09-07, EMSC's M5.3 re-pointed to its M3.9 foreshock), where the
 *  foreshock's own event did not exist yet at the revision, so EMSC's row took the event with it and GFZ's row of the
 *  mainshock is the one left behind. */
export const EMSC_STRANDED_MIN_DT_MS = 10_000;
/** `sourceTrust`: how far in time a marked row may lie from another agency's row that stands beside it and still show that
 *  its event and the one it lies in are one quake (Resolver.strayLink): the distance from which an EMSC row counts as
 *  pointed at another quake (EMSC_STRANDED_MIN_DT_MS). */
export const STRAY_FOLD_DT_MS = EMSC_STRANDED_MIN_DT_MS;
export const EMSC_AUTHORED_COPIES: ReadonlyMap<string, string> = new Map([
  ['AFAD', 'afad'],
  ['CENC', 'cenc'],
  ['CSN', 'csn'],
  ['GNS', 'geonet'],
  ['IGN', 'ign'],
  ['INGV', 'ingv'],
  ['KOERI', 'koeri'],
  ['NC', 'ncedc'],
  ['NDI', 'ncs'],
  ['QUI', 'igepn'],
  ['SCSN', 'scedc'],
  ['UNA', 'ovsicori'],
  ['UNM', 'mexico'],
]);
/** Another source's copies of a ComCat network's solution (round 26, FIND-3 (b)): a row of the source whose `field` names
 *  one of `networks` (the code, mapped to that network's ComCat id prefix) and that is the same solution
 *  (Resolver.sameSolution) as ComCat's row of the network is that row's copy, an authored copy (Resolver.authoredCopy):
 *  one solution, as good as a shared id, also in a dense cell. SCEDC lists distant large quakes (`GT` "t") with NEIC's
 *  solution and `Author` / `MagAuthor` "US": SCEDC 10256694 is ComCat's us6000u1wn (the 2026-10-12 Panama M6.1) to the
 *  second, the km and the tenth, yet stood as a second M6.1 for days in the aftershocks' dense cell, where only a shared
 *  id joins. Checked over the observation log (2026-07-05..10-14): 49 SCEDC ids carry `Author` "US"; 48 equal a version of
 *  a ComCat `us…` row (2 s, 2 km, 0.1), none another network's row or two `us` ids; the other (10248406, Hawaii M5.3 of
 *  2026-08-12) matches no ComCat version the log holds. No other source names an author network this way (NCEDC's rows
 *  all name NC). */
export const SOURCE_NETWORK_COPIES: ReadonlyMap<string, { field: string; networks: ReadonlyMap<string, string> }> = new Map([
  ['scedc', { field: 'Author', networks: new Map([['US', 'us']]) }],
]);
/** EMSC `auth` codes of the US networks the feed reads only through ComCat (FEED-4), each with that network's ComCat id
 *  prefix: an EMSC row with one of these codes and the same solution (Resolver.sameSolution) as ComCat's row whose own
 *  id has the prefix shares that row's identity, as an EMSC_AUTHORED_COPIES copy does with its agency's row
 *  (Resolver.authoredCopy). EMSC re-publishes the network's origin rounded: 2026-10-03, EMSC 20261003_0000049 (auth HV)
 *  is 04:01:12.66Z, 19.4118 / -155.2803, depth -0.5, ml 2.0, and ComCat hv75048812 is 04:01:12.66Z,
 *  19.4118328 / -155.2803347, depth -0.54, ml 2.04; in the dense Kilauea cell the two stood as two events, because a
 *  location join there needs a shared id. ComCat's row of another network (`us…` for an HV quake) is another solution
 *  and does not count.
 *
 *  Checked 2026-10-04 over every version of each row in the observation log (2026-07-05..10-04): EMSC versions with the
 *  code beside a ComCat row of the network (within 60 s and 50 km), how many equal a version of that row in time
 *  (≤ 1 s) and place (≤ 1 km), and how many in magnitude too (|ΔM| ≤ 0.1):
 *  HV 654: 99.8 / 98.6 %. PR 704: 100 / 99.3 %. AK 604: 99.3 / 98.8 %. TX 533: 99.1 / 95.7 %. NN 117: 100 / 100 %.
 *  UU 101: 100 / 98.0 %. UW 74: 100 / 98.6 %. OK 35: 100 / 97.1 %. MB 11: 100 / 100 % (OK and MB below the 50 copies
 *  the codes above were held to, kept because every copy is the network's ComCat row).
 *  No copy is within sameSolution of two distinct ComCat events except TX's: 20 versions match two TexNet ids that are
 *  one solution published twice (tx2026nbcmeq / tx2026nbcmvr, 22 ms and 1 km apart, both M2.3), which sameSolution
 *  already treats as one. In the event map's live events of 2026-09-24..10-04 the copies stood beside their ComCat row
 *  as a separate event 10 times for HV and twice for TX (all in dense cells), and joined it everywhere else.
 *  Not added: AV, SE, NM (fewer than 30 versions each).
 *
 *  NEIC (`us`, round 14): the National Earthquake Information Center's solution is ComCat's `us…` row, and EMSC copies it
 *  like a network's (2026-08-19, EMSC 20260819_0000150, auth NEIC, is 00:11:39.549Z, -8.264 / 121.4067, 35 km, mb 4.8,
 *  as ComCat us6000tls7; in the dense cell of the Flores sequence the two stood as two events). Checked 2026-10-06 over the
 *  observation log (2026-07-05..10-06, 204,335 lines): 2,107 EMSC versions with the code stand beside a ComCat `us` row
 *  (within 60 s and 50 km); 2,105 (99.9 %) equal a version of that row in time (≤ 1 s) and place (≤ 1 km), 1,959
 *  (93.0 %) in magnitude too (the rest carry a magnitude ComCat has replaced: they stay unlinked, as before). No version
 *  is within sameSolution of two distinct `us` ids. No other source carries NEIC as an author. Replaying the log (a fresh
 *  Resolver every 6 h with the production hot window and the regular heal) against the rules before: 29 groups fold,
 *  every one an EMSC copy and ComCat's row of one quake (≤ 22.9 km, ≤ 7.2 s; all in the Flores swarm of
 *  2026-08-16..22); live events 112,499 → 112,469; 2 Flores groups regroup in the dense cell (GFZ's and BMKG's rows had
 *  reached EMSC's event through a cell boundary; per connected group of ids 31 fewer events, 1 more); rows in two live
 *  events 0. NEIC copies are not re-homed (EMSC_COPIES_KEPT_IN_PLACE). */
export const EMSC_COMCAT_NETWORK_COPIES: ReadonlyMap<string, string> = new Map([
  ['AK', 'ak'],
  ['HV', 'hv'],
  ['MB', 'mb'],
  ['NN', 'nn'],
  ['OK', 'ok'],
  ['PR', 'pr'],
  ['TX', 'tx'],
  ['UU', 'uu'],
  ['UW', 'uw'],
  ['NEIC', 'us'],
]);
/** Copy codes whose copies count as the original's identity (authoredCopy: the dense-cell join, the merge pass) but are
 *  never moved to the event holding the row they copy (Resolver.rehomeCopy, FEED-2). EMSC often takes an event's
 *  solution first from the regional agency and then from NEIC: the same quake, under two agencies' solutions. Moving
 *  the row then left the regional agency's row behind as an event of its own whenever the two solutions lie beyond
 *  each other's windows (round 14 replay: SSN's M4.3 of 2026-08-22 off Chiapas 33 km from ComCat's, JMA's M4.2 of
 *  2026-08-20 with its minute-rounded time, CENC's M3.9 of 2026-08-01 in Qinghai: each one event without the move, two
 *  with it). Left in place, the row moves its event to NEIC's solution and the merge pass folds ComCat's event in.
 *  The re-point guard (Resolver.rehomeStranded, EMSC_STRANDED_MIN_DT_MS) still moves such a copy when it is one quake
 *  with none of its event's rows (Nevada, 2026-10-03: EMSC 20261003_0000160 copied Utah's automatic uu80158431, then
 *  NEIC's us6000tzcn 148 km and 23.6 s away, and stayed with the uu row). */
export const EMSC_COPIES_KEPT_IN_PLACE: ReadonlySet<string> = new Set(['NEIC']);
/** Rolling-file sources whose ids are watched for disappearing (PF-5b, log only): a row younger than
 *  ABSENCE_WATCH_DAYS that the feed holds and a complete file no longer lists is counted in status `absent`. AEC's
 *  file spans ~14 days, so a younger id that vanishes was most likely deleted upstream; whether to retract on absence
 *  is decided after a week of these counts. 10 days, the event map's default load (LIVE_INDEX_DAYS), because AEC
 *  deletes late: of the 22 `ak` events ComCat deleted from 2026-09-15 to 09-30, 10 went 5.5 to 9.5 days after origin
 *  (AEC's analyst review runs about 8 to 9 days behind), which a 5-day watch never saw. Still well inside the file's
 *  span (its oldest rows were 14.5 to 15.8 days old on 2026-09-30), so a row aging out is never counted.
 *  Mexico (FEED-5, 2026-10-04): SSN's RSS lists only its last 15 items (about half a day), and a preliminary item
 *  leaves it when the reviewed one arrives; only ids younger than the oldest item listed are counted
 *  (ABSENCE_LAST_ITEMS_PROVIDERS), so an item that merely aged out is never counted. */
export const ABSENCE_WATCH_PROVIDERS: readonly string[] = ['aec', 'mexico'];
/** Watched sources whose file is their last N items rather than a time span (absence.ts). */
export const ABSENCE_LAST_ITEMS_PROVIDERS: ReadonlySet<string> = new Set(['mexico']);
export const ABSENCE_WATCH_DAYS = 10;
/** Records a live or sweep query asks for, and the most rows of one source's live answer a run ingests unless the
 *  registry gives the source its own `maxRows` (src/row-cap.ts). The largest answer of 2026-11-01 to 12-20 (14,335 runs)
 *  had 2,503 rows (AEC). */
export const FETCH_LIMIT = envNumber('FETCH_LIMIT', 5000);

// --- what one source may add (src/budget.ts) ---
/** The sources asked over plain http (their `base` in providers/registry.json; no https host serves the same data), the
 *  only ones loadRegistry accepts such a base for. Nothing vouches for what arrives from them, so on the live path they
 *  only add rows to events an https source reports (src/cleartext.ts); they also have the smaller day budget. */
export const CLEARTEXT_PROVIDERS: ReadonlySet<string> = new Set(['koeri', 'mexico']);
/** The most bytes the events and rows of one source take up in one UTC event day of the event map (the day of the event
 *  that holds a row, not of the row), for a source on https and for a CLEARTEXT_PROVIDERS one. On 2026-12-20, the largest day so far, the largest share is about
 *  0.7 MB (USGS, 329 rows). */
export const PROVIDER_DAY_BYTES = 3 * 1024 * 1024;
export const CLEARTEXT_PROVIDER_DAY_BYTES = 1024 * 1024;
/** A new report of an https source from this magnitude on, and a revision of a report the feed holds, may use up to
 *  PROVIDER_DAY_EXTRA times the day budget. */
export const PROVIDER_DAY_EXTRA_MAG = 3;
export const PROVIDER_DAY_EXTRA = 1.5;
/** The most log lines revisions of one source's known reports may bring a run, and a UTC day. The most any source wrote
 *  on 2026-12-29, new reports included, is 652 in the day (EMSC) and 21 in a run. */
export const REVISIONS_PER_RUN = 2_000;
export const REVISIONS_PER_DAY = 20_000;
/** The bytes one source may write to the observation log in a UTC day, all its lines counted. Past them its reports wait
 *  for the next day, and what is still written (withdrawals, folds) goes without its text, usually at 350 to 480 bytes a
 *  line (budget.ts LogLimit). A row leaves its event once, and the day budgets above leave a source at most about 13,400
 *  rows in an event day: the smallest rows (353 bytes), MAX_PROVIDER_ROWS_PER_EVENT to an event, in events another source
 *  represents, which cost it no EVENT_BYTES (about 11,000 in events of its own). So a source that filled each of the 11
 *  days a run loads and withdrew every row within the hour would bring that hour's file to at most about 88 MiB
 *  (tests/size-budget.test.ts); GitHub takes no file over 100 MiB. On 2026-12-20 and 12-29 the most any source wrote is 0.5 MB in the day (EMSC) and 16 KB in
 *  a run. */
export const SOURCE_LOG_BYTES_PER_DAY = 20 * 1024 * 1024;
/** Revisions of known reports wait from this share of SOURCE_LOG_BYTES_PER_DAY on: the rest is for new reports. */
export const REVISION_LOG_SHARE = 0.75;

// --- the state store's write pace (src/state-pace.ts) ---
/** The bytes the state store may have been written today before a scheduled aggregate run waits: a line that rises
 *  through the UTC day from STATE_WRITE_BURST_BYTES at 00:00 to STATE_WRITE_DAY_BYTES at 24:00. A run that starts at or
 *  above it ingests nothing, so the feed slows down in proportion to the excess and continues, far below the Worker's
 *  own ceiling (state/wrangler.toml BYTES_WRITTEN_PER_DAY, refused until 00:00 UTC). From 2026-12-02 to 12-31 a day's
 *  uploads were 101 MB on average and 191 MB at most, and no run would have waited
 *  (tests/fixtures/state-writes-2026-12.json). The day's total stays within STATE_WRITE_DAY_BYTES plus one run, which
 *  leaves the Worker's background lane (60 % of its ceiling: GC, backup) open. It also bounds what the GC's minimum age
 *  (src/state-gc.ts GC_MIN_AGE_DAYS) keeps: (age + 1) days of writes have to fit under STORED_BYTES_MAX. */
export const STATE_WRITE_DAY_BYTES = 256 * 1024 * 1024;
export const STATE_WRITE_BURST_BYTES = 64 * 1024 * 1024;

// --- sweeps (src/sweep-cursor.ts, PF-5c) ---
/** Sources whose `updatedafter` revision sweep runs every aggregate: the two FDSN nodes whose rows
 *  carry an update stamp (ComCat `updated`, EMSC `lastupdate`). */
export const UPDATED_SWEEP_PROVIDERS: readonly string[] = ['usgs', 'emsc'];
/** Sources whose `includedeleted=only` delete sweep runs every aggregate. */
export const DELETE_SWEEP_PROVIDERS: readonly string[] = ['usgs'];
/** One sweep's time budget, every page included (each page's timeout is what is left of it).
 *  Measured 2026-09-30: the 7-day catch-up is one page per source (ComCat 2,337 rows in 2.0 s,
 *  EMSC 3,064 rows in 3.4 s), a normal 5-minute sweep returns tens of rows in about a second,
 *  and a cold name lookup on the runner takes up to 3.1 s with UV_THREADPOOL_SIZE=64: 30 s is
 *  about ten times the largest page. The sweeps run alongside the live fetches, which already
 *  take 12–17 s (median) and up to a minute when a custom adapter retries, so a run whose sweeps
 *  use the whole budget keeps the Aggregate step near 40 s and the job (about 100 s, most of it
 *  the data checkout) far inside its 5-minute timeout and the heartbeat's 5-minute interval.
 *  The live FDSN fetches keep FETCH_TIMEOUT_MS (or the source's own timeoutMs). */
export const SWEEP_TIMEOUT_MS = envNumber('SWEEP_TIMEOUT_MS', 30_000);
/** A sweep asks from this long before its cursor: an update can reach the provider's search index
 *  after the moment it is stamped with, and the runner's clock is not the provider's. Rows seen
 *  twice change nothing (an unchanged re-report is a no-op). */
export const SWEEP_OVERLAP_MS = 10 * 60_000;
/** Consecutive pages of one sweep overlap by this many records, so an event that leaves the
 *  result set between two page requests (an upstream delete) cannot push a row past both pages. */
export const SWEEP_PAGE_OVERLAP = 100;
/** At most this many pages per sweep and run (8 × FETCH_LIMIT = 40,000 rows, far above the ~2,300
 *  (ComCat) and ~3,100 (EMSC) of a 7-day window); a sweep that needs more stays unfinished. */
export const SWEEP_MAX_PAGES = 8;
/** The one-time sweep catch-up. A sweep whose cursor is absent or carries a lower epoch asks from
 *  now − HOT_WINDOW_DAYS instead of from its cursor, once; its first complete sweep records this
 *  epoch with the cursor (knowledge/index/sweeps.json), so the catch-up does not repeat. Epoch 1
 *  (2026-09-30): the sweeps had aborted in almost every run since they were added (PF-5c), and the
 *  live rows had moved the shared watermark past every failed window; the 7-day catch-up held 191
 *  revisions, 66 late events and 14 upstream deletes. Bump it only to run a new catch-up. */
export const SWEEP_EPOCH = 1;

// --- live-fetch circuit breaker (src/breaker.ts, SHLTR-147) ---
/** Consecutive runs whose live fetch of a source got no answer at all (a timeout, an abort, a connection failure; not
 *  an HTTP error status, not an empty answer) that open its breaker: about 25 minutes of a sustained outage. Tuned on
 *  the status history 2026-11-07 → 11-13 (2,010 runs) for freshness over run time (the feed serves the map and the
 *  alerts backstop): short streaks are common (CENC 281 single misses and 62 double ones, GEOFON 42 and 19, PHIVOLCS 29
 *  and 2), and every skip of a source that would have answered delays its rows. With 3 runs and a back-off up to 12, 84
 *  skipped source-runs of that week would have answered; with 5, the back-off below and GEOFON always asked, 5 (README, SHLTR-147). */
export const BREAKER_TRIP_RUNS = 5;
/** The runs an open breaker skips before it probes the source again, by how many times it has opened in a row: 2, then
 *  3 for every later opening (the cap: a probe at least every 20 min, so a source that comes back is read again within
 *  20 min). The jitter (src/breaker.ts breakerSkipRuns) only shortens one: 3 becomes 2 or 3, so sources that failed
 *  together do not all come back on one run. */
export const BREAKER_SKIP_RUNS: readonly number[] = [2, 3];
/** Sources the breaker never skips: the feed's core sources (health rule feed:source:core). usgs and emsc also have
 *  sweeps that ask the same host every run with a budget of their own, so a skip would save no time; GEOFON's misses
 *  come in short streaks between answers, so a skip mostly delays its rows (11 of the 16 late source-runs of the week
 *  above with 5 runs to trip). */
export const BREAKER_ALWAYS_ASKED: ReadonlySet<string> = new Set(['usgs', 'emsc', 'geofon']);
/** The aggregate's cadence: the heartbeat Worker dispatches it every 5 min. An open breaker's next probe is the first
 *  run at least (skips + 1) intervals minus half an interval after the run that opened it, so a run that starts a minute
 *  or two early or late still counts as the run it stands for. */
export const BREAKER_RUN_INTERVAL_MS = 5 * 60_000;
/** A run in which more than this share of the sources asked got no answer (at least BREAKER_MASS_MIN_ASKED of them
 *  asked) is a runner or network outage, not the sources': it neither counts toward nor re-opens any breaker. */
export const BREAKER_MASS_FAILURE_SHARE = 0.5;
export const BREAKER_MASS_MIN_ASKED = 6;

// --- derived views ---
/** The most bytes one published GeoJSON file or day partition may have: validate.ts fails the deploy above it. */
export const MAX_PUBLISHED_BYTES = 18 * 1024 * 1024;
/** What derive lets a summary or a live delta grow to: below the gate, not at it. */
export const PUBLISHED_BYTES_TARGET = Math.floor(MAX_PUBLISHED_BYTES * 0.9);
/** The most bytes the events of one UTC day take up in its partition (src/fit-days.ts). The alerts gateway reads a day
 *  of at most 8 MiB. The largest day so far is 3.2 MB (2026-12-20, 1,483 events). validate.ts warns from
 *  DAY_BYTES_WARN on. */
export const DAY_BYTES_LIMIT = 7 * 1024 * 1024;
export const DAY_BYTES_WARN = 6 * 1024 * 1024;
/** The least magnitude of an https source's event that fitDays keeps as long as it can, whoever else lists it. */
export const DAY_KEEP_MAG = 4.5;
/** The most bytes of the day's change log that are published (changes.ts mirrorChangeLog); Pages takes 25 MiB a file. */
export const CHANGE_LOG_PUBLISHED_BYTES = 20 * 1024 * 1024;
export const SUMMARY_WINDOWS: Record<string, number> = {
  hour: 3600_000,
  day: 86_400_000,
  week: 7 * 86_400_000,
  month: 30 * 86_400_000,
};
/** null threshold = "all". */
export const SUMMARY_THRESHOLDS: Record<string, number | null> = {
  all: null,
  '1.0': 1.0,
  '2.5': 2.5,
  '4.5': 4.5,
  significant: 4.5,
};

export function dataPaths(root = DATA_DIR) {
  return {
    root,
    observationsDir: join(root, 'knowledge', 'observations'),
    snapshotsDir: join(root, 'knowledge', 'snapshots'),
    indexDir: join(root, 'knowledge', 'index'),
    head: join(root, 'knowledge', 'index', 'head.json'),
    eventMapDir: join(root, 'knowledge', 'index', 'event_map'),
    eventMapLegacy: join(root, 'knowledge', 'index', 'event_map.ndjson'),
    /** The generation document (storage phase 3, src/event-map-store.ts): which content-addressed blob of the state
     *  store holds each event-map day. Committed with the commit whose event map it describes. */
    generation: join(root, 'knowledge', 'index', 'generation.json'),
    watermarks: join(root, 'knowledge', 'index', 'watermarks.json'),
    backfillCursor: join(root, 'knowledge', 'index', 'backfill.json'),
    onboardCursor: join(root, 'knowledge', 'index', 'onboard.json'),
    healMarker: join(root, 'knowledge', 'index', 'heal.json'),
    healPosition: join(root, 'knowledge', 'index', 'heal-position.json'),
    correctionMarker: join(root, 'knowledge', 'index', 'correction.json'),
    sweepCursors: join(root, 'knowledge', 'index', 'sweeps.json'),
    remediationIndex: join(root, 'knowledge', 'index', 'remediation.json'),
    archivesIndex: join(root, 'knowledge', 'index', 'archives.json'),
    logArchivesIndex: join(root, 'knowledge', 'index', 'log_archives.json'),
    partitionsIndex: join(root, 'knowledge', 'index', 'partitions.json'),
    partitionFormat: join(root, 'knowledge', 'index', 'partition-format.json'),
    providerHealth: join(root, 'knowledge', 'index', 'provider_health.json'),
    providerActivity: join(root, 'knowledge', 'index', 'provider_activity.json'),
    providerBreakers: join(root, 'knowledge', 'index', 'provider_breakers.json'),
    logCounts: join(root, 'knowledge', 'index', 'log_counts.json'),
    lateWithheld: join(root, 'knowledge', 'index', 'late-withheld.json'),
    changesCursor: join(root, 'knowledge', 'index', 'changes.json'),
    changesDir: join(root, 'changes'),
    eventsDir: join(root, 'events'),
    feedDir: join(root, 'v1'),
    manifest: join(root, 'manifest.json'),
    status: join(root, 'status.json'),
    statusHistoryDir: join(root, 'status', 'history'),
  };
}

/** [latMin, latMax, lonMin, lonMax] in degrees; lonMin <= lonMax (no box crosses the antimeridian). */
export type AuthorityBox = readonly [number, number, number, number];

/**
 * Global networks for the statistics' authoritative-region filter (APIs.md, Statistics, Reconciliation): a solution
 * from one of them is authoritative anywhere. The alerts gateway's GLOBAL_PROVIDERS (platform
 * services/alerts-gateway/src/detect/regional.ts; `gfz` is GEOFON's id there).
 */
export const STATS_GLOBAL_PROVIDERS: ReadonlySet<string> = new Set(['usgs', 'emsc', 'isc', 'geofon', 'gfz', 'gcmt']);

/**
 * The region each regional agency's catalogue is authoritative for, keyed by catalogue (catalogueOf; IPGP's solutions
 * are carried by RéNaSS's catalogue). Copied from the alerts gateway's AUTHORITY_REGIONS (platform
 * services/alerts-gateway/src/detect/regional.ts, generous national boxes), plus the catalogues the gateway leaves
 * authoritative nowhere (it never lets them alert alone), which the statistics need a region for, in the same coarse
 * national style: RéNaSS (metropolitan France with Corsica, the Lesser Antilles, Réunion and Mayotte: the observatories
 * whose solutions it carries), ETHZ (Switzerland), KNMI (the Netherlands and the Caribbean Netherlands), LMU (Germany),
 * USP (Brazil), GeoSphere (Austria). A provider with no entry here and not in STATS_GLOBAL_PROVIDERS is treated as
 * global (never excluded). The filter adds STATS_REGION_MARGIN_DEG on every side.
 */
export const AUTHORITY_REGIONS: Readonly<Record<string, readonly AuthorityBox[]>> = {
  kagsr: [[46, 62, 150, 175]],
  cenc: [[18, 54, 73, 135]],
  jma: [[24, 46, 122, 154]],
  cwa: [[21, 26.5, 119, 123]],
  bmkg: [[-11, 6, 95, 141]],
  phivolcs: [[4.5, 21.5, 116, 127]],
  geonet: [[-48, -34, 165, 179.99]],
  ingv: [[35, 48, 6, 19]],
  noa: [[34, 42, 19, 30]],
  afad: [[35.5, 42.5, 25.5, 45]],
  koeri: [[35.5, 42.5, 25.5, 45]],
  ign: [[27, 44, -19, 5]],
  ipma: [[36, 42.5, -10, -6], [36, 40, -32, -24], [32, 33.5, -17.5, -16]],
  imo: [[63, 67, -25, -13]],
  csn: [[-56, -17, -76, -66]],
  igp: [[-18.5, 0, -82, -68]],
  igepn: [[-5, 2, -92, -75]],
  mexico: [[14, 33, -118, -86]],
  ovsicori: [[8, 11.5, -86, -82.5]],
  inpres: [[-55, -21, -73.5, -53]],
  nrcan: [[41, 84, -141, -52]],
  ncedc: [[36, 42, -125, -119]],
  scedc: [[32, 36.5, -121, -114]],
  aec: [[51, 72, -180, -129]],
  ga: [[-44, -10, 112, 154]],
  ncs: [[6, 37, 68, 98]],
  tmd: [[5.5, 21, 97, 106]],
  egypt: [[22, 32, 24, 37]],
  bgs: [[49, 61, -9, 2]],
  // Not in the gateway's table (authoritative nowhere there):
  renass: [[41, 51.5, -5.5, 10], [14, 18.5, -63, -60], [-22, -11, 43, 57]],
  ethz: [[45.5, 48, 5.5, 10.8]],
  knmi: [[50.5, 54, 3, 7.5], [17, 18.5, -63.5, -62.5]],
  lmu: [[47, 55.5, 5.5, 15.5]],
  usp: [[-34, 6, -74, -34]],
  geosphere: [[46, 49.5, 9.5, 17.5]],
};
/** IPGP's solutions are carried by RéNaSS's catalogue (the gateway's CATALOGUE_COPIES): judged by RéNaSS's region. */
export const STATS_REGION_CATALOGUE: ReadonlyMap<string, string> = new Map([['ipgp', 'renass']]);
/** Degrees added on every side of an authority box, so a near-border event stays. */
export const STATS_REGION_MARGIN_DEG = 5;
