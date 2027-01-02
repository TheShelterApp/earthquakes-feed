import {
  AUTHORITY_WINDOW,
  CLEARTEXT_PROVIDERS,
  COMCAT_CLAIM_DT_MS,
  COMCAT_CLAIM_KM,
  COMCAT_ID_PREFIX,
  COMCAT_ID_PROVIDERS,
  COMCAT_LIFECYCLE_PROVIDERS,
  COMCAT_PROVIDER,
  DENSITY_AS_OF_PAIR_MAX_DT_MS,
  EMSC_AUTHORED_COPIES,
  EMSC_COMCAT_NETWORK_COPIES,
  EMSC_COPIES_KEPT_IN_PLACE,
  EMSC_PROVIDER,
  EMSC_STRANDED_MIN_DT_MS,
  GRID_CELL_DEG,
  HOT_WINDOW_DAYS,
  ISC_COPY_DT_MS,
  ISC_COPY_KM,
  ISC_COPY_UNNAMED_MAX_DM,
  ISC_ORIGIN_COPIES,
  LARGE_EVENT_BASE_KM,
  LIVE_IDENTITY_RULES,
  LARGE_EVENT_KM_PER_MAG,
  LARGE_EVENT_MAG,
  LARGE_EVENT_MAX_DELTA,
  LARGE_EVENT_MAX_KM,
  LATE_TWIN_MAG,
  LOCATION_JOIN_DT_MS,
  LOCATION_JOIN_MAX_DM,
  MAG_MERGE_MAX_DELTA,
  MERGE_MAX_ROUNDS,
  MODERATE_EVENT_BASE_KM,
  MODERATE_EVENT_EXCLUDED_PROVIDERS,
  MODERATE_EVENT_KM_PER_MAG,
  MODERATE_EVENT_MAG,
  MODERATE_EVENT_MAX_DELTA,
  MODERATE_EVENT_FULL_KM_MAG,
  MODERATE_EVENT_MAX_DT_MS,
  NEW_ID_PER_REVISION_PROVIDERS,
  REID_DT_MS,
  REID_KM,
  REID_MAG_DELTA,
  REID_MAG_TOLERANCE,
  REPRESENTATIVE_MAX_DM,
  REVISED_ID_WINDOWS,
  REVIEWED_ID_WINDOWS,
  SPATIAL_KM,
  SWARM_CELL_ABSOLUTE,
  TEMPORAL_MS,
  REGIONAL_WINDOWS,
  REGION_RULES,
  SOURCE_NETWORK_COPIES,
  STATS_GLOBAL_PROVIDERS,
  STRAY_FOLD_DT_MS,
  STRAY_MAX_KM,
  type IdentityRules,
  type RegionalLargeKm,
  type RegionalLowMag,
  type OutOfRegionWindow,
  type RegionBox,
  type RegionRule,
} from './config.js';
import { usableStamp } from './admit.js';
import { authorityCatalogue, outsideAuthority, regionalProvider } from './authority.js';
import { qualityCount } from './canonical.js';
import { ISC_PROVIDER } from './fdsn.js';
import { gatherCellKeys, gridKey, haversineKm } from './geo.js';
import { finalsIndex, isPreliminary, supersedingFinal } from './preliminary.js';
import { isCoordinateless } from './quality.js';
import { AliasMap, CellIndex, FoldedInto, ReviewedTwins, type TimeRange } from './resolver-index.js';
import { rowLicense } from './row-license.js';
import type { DayBudget } from './budget.js';
import type { EventNode, Extra, Op, ProvenanceRow, ProviderConfig, RawObs } from './types.js';
import { deterministicFeedId } from './ulid.js';
import { catalogueIdOf, catalogueOf, comcatIdOf, isoFromMs, knownAliasIdsOf, minOf, mirrorKeys, nativeIdOfComcat, sameCatalogueEvent, statusRank } from './util.js';

const REVIEWED_DT_HARD_MS = 30_000;
/** How far lateTwin looks for the event a late report duplicates: the widest identity window. */
const LATE_TWIN_KM = LARGE_EVENT_MAX_KM;
/** Bound on Resolver.heal's passes over the hot window (each pass after the first only picks up
 *  pairs whose mutual best formed during the previous one). */
const HEAL_MAX_PASSES = 4;
/** Added to the merge-pass score of a pair that is one event only through the moderate-event window (FEED-1), so
 *  every pair the base and large-event windows accept (score < 2) ranks ahead of it: the tier only adds folds. */
const MODERATE_SCORE_OFFSET = 2;
/** A regional window (config REGIONAL_WINDOWS) a pair gets: its provider, its distance, whether the pair's first side
 *  (`a` of regionalWindow and of every call that passes the window on) is the one holding the provider's rows, the
 *  provider's magnitude allowance against a large partner (USP, round 22) and its distance against one (USP, round 26),
 *  if any. */
type RegionalWindow = { provider: string; km: number; providerIsA: boolean; lowMag: RegionalLowMag | null; largeKm: RegionalLargeKm | null };
/** The widest regional window, and the widest against a large partner (`largeKm`): part of the candidate gather radius
 *  (maxWindowKm). A pair gets a regional window wider than `km` only when its partner side reaches `largeKm.fromMag`, and
 *  the provider's side is then within the window's |ΔM| of it (at most the `lowMag` allowance), so only a node from
 *  REGIONAL_LARGE_GATHER_MAG on gathers that far. */
const REGIONAL_WINDOW_BASE_KM = Math.max(0, ...[...REGIONAL_WINDOWS.values()].map((w) => w.km));
const REGIONAL_WINDOW_MAX_KM = Math.max(REGIONAL_WINDOW_BASE_KM, ...[...REGIONAL_WINDOWS.values()].map((w) => w.largeKm?.maxKm ?? 0));
const REGIONAL_LARGE_GATHER_MAG = Math.min(
  Infinity,
  ...[...REGIONAL_WINDOWS.values()].flatMap((w) => (w.largeKm ? [w.largeKm.fromMag - Math.max(MODERATE_EVENT_MAX_DELTA, w.lowMag?.maxDelta ?? 0)] : [])),
);
/** An out-of-region window (config REGION_RULES `window`, round 26) a pair gets: its provider, its distance (set by the
 *  partner side's magnitude), its time and magnitude limits, and whether the pair's first side holds the provider's
 *  rows. */
type FarWindow = { provider: string; km: number; ms: number; maxDelta: number; providerIsA: boolean; speed: { fromKm: number; min: number; max: number; slackMs: number } | null };
/** The authoritative-region window (config AUTHORITY_WINDOW, epoch 2) a pair gets: its distance, time and magnitude
 *  limits, and whether the pair's first side is the regional agencies' side. */
type AuthorityWin = { km: number; ms: number; maxDelta: number; regionalIsA: boolean };
/** The widest authoritative-region window, and the smallest magnitude its global side may have (the floor less the
 *  window's |ΔM|): the gather radius and floor of Resolver.authorityCandidates. */
const AUTHORITY_MAX_KM = Math.max(AUTHORITY_WINDOW.km, AUTHORITY_WINDOW.great.km);
const AUTHORITY_PARTNER_MIN_MAG = AUTHORITY_WINDOW.minMag - Math.max(AUTHORITY_WINDOW.maxDeltaMag, AUTHORITY_WINDOW.great.maxDeltaMag);
const FAR_WINDOWS = [...REGION_RULES.values()].flatMap((r) => (r.window ? [r.window] : []));
/** The smallest partner magnitude an out-of-region window takes (its `low` partner floor, round 27, else minPartnerMag). */
const farMinPartnerMag = (w: OutOfRegionWindow): number => Math.min(w.minPartnerMag, w.low?.fromMag ?? Infinity);
/** The widest out-of-region window and the smallest partner magnitude any of them takes: the gather radius of a node
 *  that may be either side of one (Resolver.farCandidates). */
const FAR_WINDOW_MAX_KM = Math.max(0, ...FAR_WINDOWS.map((w) => Math.max(w.maxKm, w.low?.km ?? 0)));
const FAR_MIN_PARTNER_MAG = Math.min(Infinity, ...FAR_WINDOWS.map(farMinPartnerMag));
/** The reason of the op:tombstone line that keeps a held solution out of the live set (Resolver.retractHeld). */
export const HELD_REASON = "held: a regional agency's solution outside its own region that no other agency's event takes (automatic, or without a magnitude)";
/** The op:tombstone reason of a row withdrawn because its event holds no row of an https source (retractCleartextOnly). */
export const CLEARTEXT_ONLY_REASON = 'held: only a source asked over plain http reports this event; its row joins again once an https source does';
const clamp = (n: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, n));
/** |a − b| > limit for two magnitudes, with REID_MAG_TOLERANCE of floating-point slack: a difference of exactly the
 *  limit in published steps passes whatever its float error (5.4 − 4.6 = 0.8000000000000007, 8.3 − 7.3 =
 *  1.0000000000000009, 2.2 − 0.7 = 1.5000000000000002). Every magnitude limit of the identity rules reads it (PF-5h (4)). */
const magsApart = (a: number, b: number, limit: number): boolean => Math.abs(a - b) > limit + REID_MAG_TOLERANCE;
/** How the op:tombstone line of a re-homed EMSC copy (Resolver.rehomeCopy, FEED-2) starts its reason. */
export const REHOMED_REASON_PREFIX = 're-homed:';

/** The ComCat ids a report or row names when it comes from ComCat itself: its own id and every id in its `ids`
 *  (`us7000abc` with ids ",us7000abc,aka2026xyz," names both). Empty for any other provider. */
function comcatIdsNamed(provider: string, nativeId: string, fields: Record<string, unknown> | null | undefined): string[] {
  if (provider !== COMCAT_PROVIDER) return [];
  const prefix = `${COMCAT_PROVIDER}:`;
  return [nativeId, ...knownAliasIdsOf(provider, nativeId, fields).map((k) => k.slice(prefix.length))];
}

/** The alias keys of the ComCat ids a stored ComCat row names (comcatIdsNamed), empty for any other row: a
 *  COMCAT_ID_PROVIDERS report of one of them joins its event (Resolver.findById). */
export function comcatKeysOf(row: ProvenanceRow): string[] {
  return comcatIdsNamed(row.provider, row.nativeId, row.fields).map((id) => `${COMCAT_PROVIDER}:${id}`);
}

/** The alias keys besides its own that a report joins an event by (Resolver.findById), in the order they are tried: the
 *  ids it names, its catalogue mirror's twin and, for a ComCat report, the COMCAT_ID_PROVIDERS rows of the ComCat ids it
 *  names (`ncedc:75438707` for nc75438707, `aec:aka2026…` for aka2026…). */
export function namedKeys(raw: RawObs): string[] {
  const out = [...raw.knownAliasIds, ...mirrorKeys(raw.provider, raw.providerEventId)];
  for (const id of comcatIdsNamed(raw.provider, raw.providerEventId, raw.fields)) {
    for (const p of COMCAT_ID_PROVIDERS) {
      const native = nativeIdOfComcat(p, id);
      if (native) out.push(`${p}:${native}`);
    }
  }
  return out;
}

/** A stored provenance row as the report it was: what an op:tombstone line records for a withdrawn row, and what a
 *  replay feeds back to tombstoneProvider. */
export function rowAsReport(row: ProvenanceRow): RawObs {
  return {
    provider: row.provider,
    providerEventId: row.nativeId,
    eventTimeMs: row.eventTimeMs,
    providerUpdatedMs: row.providerUpdatedMs,
    status: row.status,
    lat: row.lat,
    lon: row.lon,
    depth: row.depth,
    mag: row.mag,
    magType: row.magType,
    place: row.place,
    knownAliasIds: knownAliasIdsOf(row.provider, row.nativeId, row.fields),
    fields: row.fields,
  };
}

function richness(r: ProvenanceRow): number {
  let n = 0;
  if (r.mag != null) n++;
  if (r.magType != null) n++;
  n += qualityCount(r.fields);
  return n;
}

/** What the proximity gates read: a fresh report (first sight) or a node's chosen solution
 *  (the merge pass). RawObs, EventNode and ProvenanceRow all have this shape. */
interface Solution {
  eventTimeMs: number;
  lat: number;
  lon: number;
  mag: number | null;
  status: string | null;
}

/** A report or a stored row, as authoredCopy and lifecycleLocationBlocks read it. */
interface SourcedSolution extends Solution {
  provider: string;
  fields: Extra;
  /** A stored row's native id (ProvenanceRow). */
  nativeId?: string;
  /** A report's native id (RawObs). */
  providerEventId?: string;
  /** A stored row's mark (ProvenanceRow). */
  stray?: true;
}

const nativeIdOf = (r: SourcedSolution): string => r.nativeId ?? r.providerEventId ?? '';
const rowKey = (r: SourcedSolution): string => `${r.provider}:${nativeIdOf(r)}`;
/** The rows that stand, which may link their event to another report or event: all but the strays (ProvenanceRow `stray`). */
const linkingRows = <T extends { stray?: true }>(rows: readonly T[]): readonly T[] => (rows.some((r) => r.stray) ? rows.filter((r) => !r.stray) : rows);
/** Whether two solutions lie within `km` and the widest origin-time window. */
const isNear = (a: Solution, b: Solution, km: number): boolean => Math.abs(a.eventTimeMs - b.eventTimeMs) <= TEMPORAL_MS && haversineKm(a.lat, a.lon, b.lat, b.lon) <= km;
/** The origin times within `ms` of `at`. */
const around = (at: number, ms: number): TimeRange => [at - ms, at + ms];
const inBoxes = (boxes: readonly RegionBox[], lat: number, lon: number): boolean =>
  boxes.some(([latMin, latMax, lonMin, lonMax]) => lat >= latMin && lat <= latMax && lon >= lonMin && lon <= lonMax);
/** The widest time window of any REVIEWED_ID_WINDOWS provider: how far apart in time two twins can be. */
const REVIEWED_MAX_DT_MS = Math.max(0, ...[...REVIEWED_ID_WINDOWS.values()].map((w) => Math.max(w.near.dtMs, w.far.dtMs)));

/** Where a heal stopped at its time limit: the last event it looked at, by the pass's order (event time, then feed id), so
 *  the next heal finds its place even when that event has folded, moved or left the window since. */
export interface HealPosition {
  feed_id: string;
  event_time: string;
}

/** A heal's time limit (config HEAL_TIME_LIMIT_MS): `ms` from its start by `now`, and where to start (`after`). */
export interface HealLimit {
  ms: number;
  now: () => number;
  after: HealPosition | null;
}

/** What a fold pass did: the folds in order, the live survivors, whether it stopped before its end, and where when its
 *  time limit stopped it. */
export interface FoldResult {
  merges: MergeRecord[];
  survivors: EventNode[];
  capped: boolean;
  stoppedAt: HealPosition | null;
}

/** One op:merge — `loser` folded into `survivor` because of `reason`. */
export interface MergeRecord {
  survivor: EventNode;
  loser: EventNode;
  reason: string;
}

/** Two events that are one quake by a marked row of `node` (Resolver.strayLink), a lower `score` the better match; `key`
 *  decides a tie. */
interface StrayLink {
  node: EventNode;
  other: EventNode;
  key: string;
  score: number;
  reason: string;
}

/** The folds of one ingest or one pass, in order, with the record of each loser kept beside them (repointRetired). */
class Folds {
  readonly list: MergeRecord[] = [];
  private readonly byLoser = new Map<EventNode, MergeRecord>();

  add(m: MergeRecord): void {
    this.list.push(m);
    this.byLoser.set(m.loser, m);
  }

  of(loser: EventNode): MergeRecord | undefined {
    return this.byLoser.get(loser);
  }
}

export interface IngestResult {
  /** The node the report lives in — after any merge this is the final survivor. */
  node: EventNode;
  changed: boolean;
  revision: number;
  /** Post-revision folds this ingest caused (one op:merge line each), oldest first. */
  merges: MergeRecord[];
  /** Set when a COMCAT_LIFECYCLE_PROVIDERS report was not minted because another agency's live event sits beside it
   *  (Resolver.ingest, PF-5b); `node` is that event, `changed` false. */
  withheld?: { km: number; dtMs: number };
  /** Set when this report, a revision of EMSC's copy of an agency solution, left the event it was in for the event
   *  holding the agency row it now copies (Resolver.rehomeCopy, FEED-2): `from` is that withdrawal (its node is the old
   *  event, or what it folded into), `old` the withdrawn row as a report, `reason` the op:tombstone line's reason.
   *  LogBuffer.record writes that line (and its op:merge lines) before this report's own line. */
  rehomed?: { from: IngestResult; old: RawObs; reason: string };
  /** Set, with `changed` false, when the report revised a row that represents nothing in its event: the stored row is
   *  now the report's solution while the event's representative and revision stay. LogBuffer.recordRow writes its line
   *  (an op:observe line with ROW_REVISED_REASON at the event's revision), so a replay of the log reproduces the row;
   *  before round 15 such a revision was stored without a line (PF-5h (2)). */
  rowOnly?: boolean;
  /** Set, with `changed` false, when the report was left out over its source's budget for an event day (budget.ts
   *  DayBudget); with a new id and no event, `node` is then not in the map. */
  overBudget?: boolean;
  /** Set, with `changed` false, when the report would take a plain http source's row away from every https row of its
   *  event (Resolver.strays): the stored row stays. */
  moveHeld?: boolean;
}

/** What reviseOrMintInHotWindow did with one sweep row of a late-publishing catalog. */
export type LateSweepOutcome =
  | { kind: 'revised' | 'minted'; result: IngestResult }
  /** Unknown, inside the hot window, and beside another provider's live event: not minted. */
  | { kind: 'withheld'; near: EventNode; km: number; dtMs: number }
  /** Unknown and below the hot floor (plus one identity window): not minted. */
  | { kind: 'skipped' };

export class Resolver {
  private readonly alias = new AliasMap();
  /** The superseded events each event took over (repointRetired). */
  private readonly foldedInto: FoldedInto;
  /** The live events of the hot window by grid cell and time. A caller asks for the times its own gates can pass, and
   *  these judge what comes back. */
  private readonly geo = new CellIndex();
  private readonly hotFloor: number;
  /** The time stored update stamps are judged at (stampOf). */
  private readonly stampNowMs: number;
  /** When set, a cell's density counts only live events at or after it (isDense). */
  private readonly denseFloor: number | null;
  private readonly mergePass: boolean;
  /** Provider keys of tombstoned nodes (the alias map holds live nodes only), so a COMCAT_LIFECYCLE_PROVIDERS report
   *  of an id ComCat deleted is recognised in later runs too (retiredComcatNode). */
  private readonly retired = new Map<string, string>();
  /** ComCat id → the live node whose ComCat row names it (comcatIdsNamed), built on first use: a
   *  COMCAT_ID_PROVIDERS report resolves through it when ComCat prefers another network's id (PF-5b). */
  private comcatIndex: Map<string, string> | null = null;
  /** FEED-2 (rehomeCopy), in order: the EMSC copies this resolver moved to another event. */
  readonly rehomedCopies: string[] = [];
  /** Round 14 (rehomeStranded), in order: the EMSC rows this resolver moved after EMSC re-pointed their id. */
  readonly rehomedStranded: string[] = [];
  /** REVIEWED_ID_WINDOWS (round 27): the live rows of such providers and their mutual-best twins, built on first use
   *  (reviewedTwins) and then kept in step with every event whose rows or state changed. */
  private reviewed: ReviewedTwins | null = null;
  /** The offline re-merge's context (src/remerge.ts; live passes neither): `pinned` events (the newer neighbour, an older
   *  unit's anchored survivors) may survive a fold but never lose one; `frozen` events (the older neighbour) count for
   *  density only and never fold. Neither is ever a heal's starting node, a rehome's source or a rehome's home. */
  private readonly pinned: ReadonlySet<string>;
  private readonly frozen: ReadonlySet<string>;
  /** The most rows of one provider an event holds (aggregate only, config MAX_PROVIDER_ROWS_PER_EVENT); Infinity: no
   *  limit. */
  private readonly maxProviderRows: number;
  /** The reports (`provider:id`) not stored because their event holds maxProviderRows rows of their provider. */
  readonly rowsHeld = new Set<string>();
  /** The rows this resolver marked as strays, and the revisions of plain http sources it did not take (strays). */
  readonly strayed: string[] = [];
  readonly movesHeld: string[] = [];
  private strayIds: Set<string> | null = null;
  /** The joins by a ComCat id this resolver refused, the report too far from the row that names the id (claimHolds). */
  readonly claimsRefused = new Set<string>();
  /** What each source may take up in an event day (aggregate only): asked before a row is stored or two events fold, and
   *  told of every event that changed. */
  private readonly budget: DayBudget | null;
  /** When set (MAX_PAIR_DT_MS; aggregate and src/remerge.ts), mergeableNeighbours skips a candidate whose rows' origin
   *  times are all more than this far from the node's (no gate can pass beyond the widest pair-time window). */
  private readonly pairPrefilterMs: number | null;
  /** The identity rules beyond the ones every epoch has (config IdentityRules): the live ones (LIVE_IDENTITY_RULES) by
   *  default, the re-merge's epoch's in src/remerge.ts. */
  private readonly rules: IdentityRules;
  /** With `densityAsOfPair` (the offline re-merge, src/remerge.ts): whether a cell is a swarm cell as of a time, counted
   *  over the unit's input (the merge pass's pairs only; Resolver.denseAt). */
  private readonly densityAt: ((lat: number, lon: number, atMs: number) => boolean) | null;
  /** The indexed events that may be the regional side of an authoritative-region window (authoritySide, M4.5+), kept in
   *  step with the geo index (indexGeo, deindexGeo, reposition) so a global side reads them without a scan of the index;
   *  their state is checked where they are read (authorityCandidates). */
  private readonly authoritySideIds = new Set<string>();

  constructor(
    readonly eventMap: Map<string, EventNode>,
    private readonly priority: Map<string, number>,
    private readonly cfg: Map<string, ProviderConfig>,
    nowMs: number,
    opts: {
      hotFloorMs?: number;
      denseFloorMs?: number;
      merge?: boolean;
      pinned?: ReadonlySet<string>;
      frozen?: ReadonlySet<string>;
      pairPrefilterMs?: number;
      maxProviderRows?: number;
      budget?: DayBudget;
      rules?: IdentityRules;
      densityAt?: (lat: number, lon: number, atMs: number) => boolean;
      /** The time stored update stamps are judged at (admit.ts usableStamp), `nowMs` when not given. A caller whose
       *  `nowMs` is not the time of its data (a history period's end, a re-merge window's end) passes it. */
      stampNowMs?: number;
    } = {},
  ) {
    this.stampNowMs = opts.stampNowMs ?? nowMs;
    this.rules = opts.rules ?? LIVE_IDENTITY_RULES;
    this.densityAt = this.rules.densityAsOfPair ? (opts.densityAt ?? null) : null;
    this.pinned = opts.pinned ?? new Set();
    this.frozen = opts.frozen ?? new Set();
    this.pairPrefilterMs = opts.pairPrefilterMs ?? null;
    this.maxProviderRows = opts.maxProviderRows ?? Infinity;
    this.budget = opts.budget ?? null;
    // Backfill passes hotFloorMs=0 to index events by event-time window (not wall-clock
    // recency), so historical reports dedup against the transient partition index (C2).
    this.hotFloor = opts.hotFloorMs ?? nowMs - HOT_WINDOW_DAYS * 86_400_000;
    // The one-time correction reaches back past the hot window (hotFloorMs) but judges a cell's
    // density as the regular pass does, over the hot window only (denseFloorMs).
    this.denseFloor = opts.denseFloorMs ?? null;
    // Backfill and onboard pass merge=false: they never append to the observation log, so a
    // fold there would retire a published event with no op:merge line (and, on a run that
    // appended nothing, no change-log line either). Folds happen only on aggregate's logged
    // path; a duplicate those paths leave heals on its next logged revision (hot window only).
    this.mergePass = opts.merge ?? true;
    this.foldedInto = new FoldedInto(eventMap.values());
    for (const node of eventMap.values()) {
      if (node.state === 'live') {
        this.alias.set(`${node.chosenProvider}:${node.provenance.find((r) => r.chosen)?.nativeId ?? ''}`, node.feedId);
        for (const a of node.aliases) this.alias.set(a, node.feedId);
        if (node.eventTimeMs >= this.hotFloor) this.indexGeo(node);
      } else if (node.state === 'tombstoned') {
        for (const a of node.aliases) this.retired.set(a, node.feedId);
      }
    }
    // A COMCAT_LIFECYCLE_PROVIDERS report puts the ComCat id it names on its event, and that event may stand apart from
    // ComCat's own (comcatClaimFits): the id leads to the event that holds ComCat's row.
    if (this.rules.sourceTrust) {
      for (const node of eventMap.values()) {
        if (node.state !== 'live') continue;
        for (const r of node.provenance) if (r.provider === COMCAT_PROVIDER) this.alias.set(rowKey(r), node.feedId);
      }
    }
  }

  /** A context node of the offline re-merge (pinned or frozen). */
  private ctx(n: EventNode): boolean {
    return this.pinned.has(n.feedId) || this.frozen.has(n.feedId);
  }

  /** Why the re-merge's context keeps two nodes apart, or null: a frozen node never folds, two pinned nodes never fold
   *  with each other. */
  private contextBlocks(a: EventNode, b: EventNode): string | null {
    if (this.frozen.has(a.feedId) || this.frozen.has(b.feedId)) return 'frozen context';
    if (this.pinned.has(a.feedId) && this.pinned.has(b.feedId)) return 'pinned pair';
    return null;
  }

  private indexGeo(node: EventNode): void {
    this.geo.set(node.geohash, node.feedId, Resolver.timeRange(node));
    this.trackAuthoritySide(node);
  }

  private deindexGeo(hash: string, feedId: string): void {
    if (this.geo.delete(hash, feedId)) this.authoritySideIds.delete(feedId);
  }

  /** Keep authoritySideIds in step with an indexed node's solution as it is now. */
  private trackAuthoritySide(node: EventNode): void {
    if (!this.rules.authorityWindow) return;
    if (node.mag != null && node.mag >= AUTHORITY_WINDOW.minMag - 0.005 && this.authoritySide(node)) this.authoritySideIds.add(node.feedId);
    else this.authoritySideIds.delete(node.feedId);
  }

  private isDense(lat: number, lon: number): boolean {
    const cell = gridKey(lat, lon, GRID_CELL_DEG);
    if (this.denseFloor == null) return this.geo.size(cell) >= SWARM_CELL_ABSOLUTE;
    let n = 0;
    for (const fid of this.geo.idsIn(cell)) if ((this.eventMap.get(fid)?.eventTimeMs ?? -Infinity) >= this.denseFloor && ++n >= SWARM_CELL_ABSOLUTE) return true;
    return false;
  }

  /** Id-level linkage ONLY (design §8.4): in a dense cell the sole trustworthy evidence
   *  that two reports are one event is a shared identifier — never bare provider equality. An
   *  authored copy (authoredCopy: EMSC re-publishing an agency's own solution, or since round 26 SCEDC re-publishing
   *  NEIC's) counts as one. */
  private sharesIdentity(raw: RawObs, node: EventNode): boolean {
    return (
      raw.knownAliasIds.some((a) => node.aliases.includes(a)) ||
      linkingRows(node.provenance).some((r) => Resolver.authoredCopy(raw, r) || Resolver.authoredCopy(r, raw) || this.iscCopy(raw, r) || this.iscCopy(r, raw))
    );
  }

  /** Node-to-node form of sharesIdentity: one node's own report names the other's id (USGS `ids`), one node holds the
   *  catalogue mirror's twin of a row of the other (config CATALOGUE_MIRRORS), or one node holds an authored copy of a
   *  row of the other. */
  private static nodesShareIdentity(a: EventNode, b: EventNode): boolean {
    const named = (n: EventNode): string[] => linkingRows(n.provenance).flatMap((r) => [...knownAliasIdsOf(r.provider, r.nativeId, r.fields), ...mirrorKeys(r.provider, r.nativeId)]);
    if (named(a).some((k) => b.aliases.includes(k)) || named(b).some((k) => a.aliases.includes(k))) return true;
    return linkingRows(a.provenance).some((ra) => linkingRows(b.provenance).some((rb) => Resolver.authoredCopy(ra, rb) || Resolver.authoredCopy(rb, ra)));
  }

  /** `copy` is EMSC's copy of `original`: an EMSC row whose `auth` names the provider `original` is the solution of
   *  (config EMSC_AUTHORED_COPIES, authorsRow), or the ComCat network whose id `original`, a ComCat row, carries
   *  (config EMSC_COMCAT_NETWORK_COPIES, FEED-4), with the same solution (sameSolution). EMSC re-publishes the authoring
   *  agency's origin, so the two rows are one agency's one solution, as good as a shared id (PF-5e, PF-5f). */
  private static authoredCopy(copy: SourcedSolution, original: SourcedSolution): boolean {
    if (copy.provider !== EMSC_PROVIDER) return Resolver.sourceCopy(copy, original);
    const auth = copy.fields['auth'];
    if (typeof auth !== 'string') return false;
    const author = EMSC_AUTHORED_COPIES.get(auth);
    const network = EMSC_COMCAT_NETWORK_COPIES.get(auth);
    const authors = author != null ? Resolver.authorsRow(author, original) : network != null && Resolver.networkRow(network, original);
    return authors && Resolver.sameSolution(copy, original);
  }

  /** `copy` is another source's copy of ComCat's row `original` of a network (config SOURCE_NETWORK_COPIES, round 26):
   *  the source names the network as the row's author (SCEDC's `Author` "US" on a distant quake: NEIC's solution), and
   *  the two rows are the same solution. */
  private static sourceCopy(copy: SourcedSolution, original: SourcedSolution): boolean {
    const c = SOURCE_NETWORK_COPIES.get(copy.provider);
    const network = c?.networks.get(String(copy.fields[c.field]));
    return network != null && Resolver.networkRow(network, original) && Resolver.sameSolution(copy, original);
  }

  /** `row` is ComCat's row of the network with ComCat id prefix `network` (`hv75048812` for `hv`). */
  private static networkRow(network: string, row: SourcedSolution): boolean {
    const id = nativeIdOf(row);
    return row.provider === COMCAT_PROVIDER && id.length > network.length && id.startsWith(network);
  }

  /** Epoch 2 (`iscCopies`, config ISC_ORIGIN_COPIES): `copy`, an ISC row, is ISC's copy of `original`, an agency's own
   *  row, as good as a shared id: the origins within ISC_COPY_DT_MS and ISC_COPY_KM, and `original` a row of the agency
   *  ISC's `Author` names (NEIC: ComCat's `us…` row; GFZ: GEOFON's; AUST: GA's; RSPR: ComCat's `pr…` row), whatever the
   *  magnitudes (ISC's preferred magnitude is often another agency's); or, for an ISC row of another author, a row of
   *  an `unnamed` agency (NEIC, GFZ; not AUST or RSPR) with the magnitudes within ISC_COPY_UNNAMED_MAX_DM (or one of
   *  them unknown). */
  private iscCopy(copy: SourcedSolution, original: SourcedSolution): boolean {
    if (!this.rules.iscCopies || copy.provider !== ISC_PROVIDER || original.provider === ISC_PROVIDER) return false;
    if (Math.abs(copy.eventTimeMs - original.eventTimeMs) > ISC_COPY_DT_MS) return false;
    const agencyRow = (t: { catalogue: string; network?: string }): boolean =>
      catalogueOf(original.provider) === t.catalogue && (t.network == null || Resolver.networkRow(t.network, original));
    const named = ISC_ORIGIN_COPIES.get(String(copy.fields?.['Author'] ?? '').trim().toUpperCase());
    if (named ? !agencyRow(named) : ![...ISC_ORIGIN_COPIES.values()].some((t) => t.unnamed && agencyRow(t))) return false;
    if (haversineKm(copy.lat, copy.lon, original.lat, original.lon) > ISC_COPY_KM) return false;
    return named != null || copy.mag == null || original.mag == null || !magsApart(copy.mag, original.mag, ISC_COPY_UNNAMED_MAX_DM);
  }

  /** The ISC copies (iscCopy) between two nodes' rows, either way round, as [copy, original]. */
  private iscCopyPairs(a: EventNode, b: EventNode): [ProvenanceRow, ProvenanceRow][] {
    if (!this.rules.iscCopies) return [];
    const out: [ProvenanceRow, ProvenanceRow][] = [];
    for (const ra of linkingRows(a.provenance)) {
      for (const rb of linkingRows(b.provenance)) {
        if (this.iscCopy(ra, rb)) out.push([ra, rb]);
        else if (this.iscCopy(rb, ra)) out.push([rb, ra]);
      }
    }
    return out;
  }

  /** The best-scored ISC copy between two nodes (row distance over ISC_COPY_KM plus time difference over
   *  ISC_COPY_DT_MS, so 0 to 2, the base windows' range), or null when there is none. */
  private iscCopyScore(a: EventNode, b: EventNode): number | null {
    let best: number | null = null;
    for (const [c, o] of this.iscCopyPairs(a, b)) {
      const s = haversineKm(c.lat, c.lon, o.lat, o.lon) / ISC_COPY_KM + Math.abs(c.eventTimeMs - o.eventTimeMs) / ISC_COPY_DT_MS;
      if (best == null || s < best) best = s;
    }
    return best;
  }

  /** `row` is `author`'s own solution: a row of that provider, or, when the provider has a ComCat network prefix
   *  (COMCAT_ID_PREFIX: NCEDC `nc`, SCEDC `ci`), ComCat's row whose own id is of that network (`nc75441981` is the NC
   *  network's origin NCEDC publishes as 75441981). ComCat's row of another network (`us…`, `nn…`) is not. */
  private static authorsRow(author: string, row: SourcedSolution): boolean {
    if (row.provider === author) return true;
    if (row.provider !== COMCAT_PROVIDER || !COMCAT_ID_PREFIX.get(author)) return false;
    return nativeIdOfComcat(author, nativeIdOf(row)) != null;
  }

  /** One solution re-published under a second native id (INGV 46714321 / 47246702 on
   *  2026-09-25: byte-identical origin, depth and magnitude): the same event, not a distinct one.
   *  The magnitude test carries REID_MAG_TOLERANCE, so a difference of exactly 0.1 passes whatever its float error
   *  (PF-5g). Two rows of a NEW_ID_PER_REVISION_PROVIDERS provider skip it: that provider re-publishes a quake with a
   *  revised magnitude under a new id (NRCan, PF-5h). */
  private static sameSolution(a: SourcedSolution, b: SourcedSolution): boolean {
    if (Math.abs(a.eventTimeMs - b.eventTimeMs) > REID_DT_MS) return false;
    if (haversineKm(a.lat, a.lon, b.lat, b.lon) > REID_KM) return false;
    if (a.provider === b.provider && NEW_ID_PER_REVISION_PROVIDERS.has(a.provider)) return true;
    if (a.mag == null || b.mag == null) return a.mag == null && b.mag == null;
    return Math.abs(a.mag - b.mag) <= REID_MAG_DELTA + REID_MAG_TOLERANCE;
  }

  /** Two rows of a REVISED_ID_WINDOWS provider under different ids within its window (time, place, magnitude and the
   *  numeric ids' gap): one quake re-located under a new id (CSN, round 14). For PHIVOLCS the ids are a bulletin's
   *  minute stamp and a later bulletin's seconds stamp of the same minute (config REVISED_ID_WINDOWS). */
  private static revisedIdPair(a: SourcedSolution, b: SourcedSolution): boolean {
    if (a.provider !== b.provider) return false;
    const w = REVISED_ID_WINDOWS.get(a.provider);
    if (!w || nativeIdOf(a) === nativeIdOf(b)) return false;
    if (a.provider === 'phivolcs') {
      const [x, y] = [nativeIdOf(a), nativeIdOf(b)].sort((p, q) => p.length - q.length) as [string, string];
      if (!/^\d{4}_\d{4}_\d{4}$/.test(x) || !/^\d{4}_\d{4}_\d{6}$/.test(y) || !y.startsWith(x)) return false;
    } else {
      const ia = Number(nativeIdOf(a));
      const ib = Number(nativeIdOf(b));
      if (!Number.isSafeInteger(ia) || !Number.isSafeInteger(ib) || Math.abs(ia - ib) > w.maxIdGap) return false;
    }
    if (Math.abs(a.eventTimeMs - b.eventTimeMs) > w.dtMs) return false;
    if (haversineKm(a.lat, a.lon, b.lat, b.lon) > w.km) return false;
    return a.mag != null && b.mag != null && Math.abs(a.mag - b.mag) <= w.maxDeltaMag + REID_MAG_TOLERANCE;
  }

  /** The best-scored revised-id pair between the two nodes' rows, or null: a revisedIdPair (d/km + |dt|/dtMs of the twin
   *  rows) when neither cell is dense, or a REVIEWED_ID_WINDOWS twin pair (reviewedTwin, its reviewedPairScore) in any
   *  cell: the provider's own two ids of one quake, which the dense-cell rule counts as a shared id. */
  private revisedScore(a: EventNode, b: EventNode): number | null {
    let best: number | null = null;
    let dense: boolean | null = null;
    for (const ra of linkingRows(a.provenance)) {
      const w = REVISED_ID_WINDOWS.get(ra.provider);
      const reviewed = REVIEWED_ID_WINDOWS.has(ra.provider);
      if (!w && !reviewed) continue;
      for (const rb of linkingRows(b.provenance)) {
        let s: number | null = null;
        if (w && Resolver.revisedIdPair(ra, rb) && !(dense ??= this.denseAt(a.lat, a.lon, a, b) || this.denseAt(b.lat, b.lon, a, b))) {
          s = haversineKm(ra.lat, ra.lon, rb.lat, rb.lon) / w.km + Math.abs(ra.eventTimeMs - rb.eventTimeMs) / w.dtMs;
        } else if (reviewed && this.reviewedTwin(ra, rb)) s = Resolver.reviewedPairScore(ra, rb);
        if (s != null && (best == null || s < best)) best = s;
      }
    }
    return best;
  }

  /** Whether the merge pass may fold two nodes through a revised-id pair of their rows (revisedScore). */
  private revisedPair(a: EventNode, b: EventNode): boolean {
    return this.revisedScore(a, b) != null;
  }

  /** Two rows of a REVIEWED_ID_WINDOWS provider that may be one quake its analyst re-published under a new id (round
   *  27): one automatic, the other reviewed under a higher numeric id, within the provider's `near` window (score
   *  d/km + |dt|/dtMs), or its `far` window when the reviewed one lies outside the provider's region and the automatic
   *  one's origin time is the later (the same plus MODERATE_SCORE_OFFSET, so a `near` pair always ranks first); else
   *  null. Whether they are one quake is mutual best (ReviewedTwins). */
  private static reviewedPairScore(a: SourcedSolution, b: SourcedSolution): number | null {
    if (a.provider !== b.provider) return null;
    const w = REVIEWED_ID_WINDOWS.get(a.provider);
    if (!w) return null;
    const auto = a.status === 'automatic' ? a : b.status === 'automatic' ? b : null;
    const rev = auto === a ? b : a;
    if (!auto || rev.status !== 'reviewed' || auto.mag == null || rev.mag == null) return null;
    const ia = Number(nativeIdOf(auto));
    const ir = Number(nativeIdOf(rev));
    if (!Number.isSafeInteger(ia) || !Number.isSafeInteger(ir) || ir <= ia) return null;
    const dt = Math.abs(auto.eventTimeMs - rev.eventTimeMs);
    const d = haversineKm(auto.lat, auto.lon, rev.lat, rev.lon);
    const { near, far } = w;
    if (dt <= near.dtMs && d <= near.km && !magsApart(auto.mag, rev.mag, near.maxDeltaMag)) return d / near.km + dt / near.dtMs;
    if (inBoxes(w.boxes, rev.lat, rev.lon) || dt > far.dtMs || d > far.km || magsApart(auto.mag, rev.mag, far.maxDeltaMag)) return null;
    // The automatic locator moved the quake toward the provider's stations: its origin time is the later one.
    if (auto.eventTimeMs <= rev.eventTimeMs) return null;
    const kmPerS = dt > 0 ? d / (dt / 1000) : Infinity;
    if (kmPerS < far.minKmPerS || kmPerS > far.maxKmPerS) return null;
    return MODERATE_SCORE_OFFSET + d / far.km + dt / far.dtMs;
  }

  /** REVIEWED_ID_WINDOWS (round 27): the live rows of such providers and their mutual-best twins (reviewedPairScore).
   *  Empty without the merge pass (the backfill and the deep-history build stay as they are). */
  private reviewedTwins(): ReviewedTwins {
    return (this.reviewed ??= new ReviewedTwins(this.mergePass ? this.eventMap.values() : [], {
      counts: (r) => REVIEWED_ID_WINDOWS.has(r.provider) && !r.stray,
      score: (a, b) => Resolver.reviewedPairScore(a, b),
      spanMs: REVIEWED_MAX_DT_MS,
      placeOf: (id) => this.foldedInto.placeOf(id),
    }));
  }

  /** Keeps the reviewed twins, once built, in step with an event whose rows or state changed. */
  private trackReviewed(node: EventNode): void {
    if (this.mergePass) this.reviewed?.update(node);
  }

  /** Whether two stored rows are REVIEWED_ID_WINDOWS twins: one quake its provider published twice, automatic and
   *  reviewed (reviewedPairScore, mutual best among the live rows). */
  private reviewedTwin(a: SourcedSolution, b: SourcedSolution): boolean {
    if (a.provider !== b.provider || !REVIEWED_ID_WINDOWS.has(a.provider)) return false;
    return this.reviewedTwins().twinOf(rowKey(a)) === rowKey(b);
  }

  /** Whether one node holds a REVIEWED_ID_WINDOWS twin of a row of the other. */
  private reviewedTwinNodes(a: EventNode, b: EventNode): boolean {
    return a.provenance.some((ra) => REVIEWED_ID_WINDOWS.has(ra.provider) && b.provenance.some((rb) => this.reviewedTwin(ra, rb)));
  }

  /** The key of the live row a report of a REVIEWED_ID_WINDOWS provider is the twin of, counting the report in place of
   *  its own stored row (a revision), or null. */
  private reportTwinKey(raw: RawObs): string | null {
    return REVIEWED_ID_WINDOWS.has(raw.provider) && this.mergePass ? this.reviewedTwins().twinOfReport(raw) : null;
  }

  /** The live node holding the stored row `key` of a REVIEWED_ID_WINDOWS provider (its alias, else the node that holds
   *  it among the reviewed twins), or undefined. */
  private liveNodeOfRow(key: string): EventNode | undefined {
    const holds = (n: EventNode | undefined): n is EventNode => n?.state === 'live' && n.provenance.some((r) => rowKey(r) === key);
    for (const fid of [this.alias.get(key), this.reviewedTwins().holderOf(key)]) {
      const node = fid ? this.resolveLive(fid) : undefined;
      if (holds(node)) return node;
    }
    return undefined;
  }

  /** The live nodes holding a REVIEWED_ID_WINDOWS twin of a row of `node` (mergeableNeighbours' candidates). */
  private reviewedTwinNodesOf(node: EventNode): EventNode[] {
    const out: EventNode[] = [];
    for (const r of node.provenance) {
      if (!REVIEWED_ID_WINDOWS.has(r.provider)) continue;
      const twin = this.reviewedTwins().twinOf(rowKey(r));
      const other = twin ? this.liveNodeOfRow(twin) : undefined;
      if (other && other !== node && !out.includes(other)) out.push(other);
    }
    return out;
  }

  /** A provider re-reporting the SAME event resolves via alias; the same provider using a
   *  DIFFERENT native id means its pipeline considers these distinct events — never merge —
   *  unless the provider itself links the two ids (USGS `ids`, read from either side: the
   *  report's own list, or a node row that names the report) or the two rows are one solution
   *  under two ids (sameSolution) or one quake re-located under a new id (revisedIdPair). "The same provider" is the
   *  same catalogue (config CATALOGUE_MIRRORS, round 17): a RESIF report is distinct from a node holding RéNaSS's row of
   *  another id, as from one holding RESIF's; and an id is compared in the catalogue's own form (util.ts catalogueIdOf,
   *  round 20), so AusPass's `smi:local/<id>` is GA's `<id>`, not another of GA's quakes. */
  private sameProviderDistinct(raw: RawObs, node: EventNode): boolean {
    const key = `${raw.provider}:${raw.providerEventId}`;
    const catalogue = catalogueOf(raw.provider);
    const catalogueId = catalogueIdOf(raw.provider, raw.providerEventId);
    return node.provenance.some(
      (r) =>
        catalogueOf(r.provider) === catalogue &&
        catalogueIdOf(r.provider, r.nativeId) !== catalogueId &&
        !raw.knownAliasIds.includes(`${r.provider}:${r.nativeId}`) &&
        !knownAliasIdsOf(r.provider, r.nativeId, r.fields).includes(key) &&
        !Resolver.sameSolution(r, raw) &&
        !Resolver.revisedIdPair(r, raw) &&
        !(r.provider === raw.provider && raw.status === 'reviewed' && this.reportTwinKey(raw) === rowKey(r)),
    );
  }

  /** Node-to-node form of sameProviderDistinct: a provider present in both nodes under
   *  different native ids blocks the fold, unless its own `ids` link them or the two rows
   *  are one re-published solution. Two ComCat rows are linked when any ComCat row of either node lists the other's id
   *  (round 15): every id a ComCat event lists is that one event, so Utah's uu80158431 and NEIC's us6000tzcn, both
   *  listed by Nevada's nn00925220, are one quake although neither lists the other. A provider is its catalogue here too
   *  (config CATALOGUE_MIRRORS): RESIF's row in one node and RéNaSS's row of another id in the other block the fold, and
   *  AusPass's `smi:local/<id>` against GA's `<id>` is one id (util.ts sameCatalogueEvent, round 20). Two events whose
   *  rows together pass maxProviderRows stay apart as well (foldOverfills), and so do two whose fold would take a source
   *  over its budget for an event day (DayBudget.mayFold). */
  private nodesDistinct(a: EventNode, b: EventNode): boolean {
    if (this.foldOverfills(a, b)) return true;
    if (this.budget && !this.budget.mayFold(...this.survivorFirst(a, b))) return true;
    const comcatNamed = (n: EventNode): Set<string> => new Set(n.provenance.flatMap((r) => comcatIdsNamed(r.provider, r.nativeId, r.fields)));
    let namedA: Set<string> | null = null;
    let namedB: Set<string> | null = null;
    for (const ra of a.provenance) {
      const linked = knownAliasIdsOf(ra.provider, ra.nativeId, ra.fields);
      for (const rb of b.provenance) {
        if (catalogueOf(rb.provider) !== catalogueOf(ra.provider) || sameCatalogueEvent(ra.provider, ra.nativeId, rb.provider, rb.nativeId)) continue;
        if (linked.includes(`${rb.provider}:${rb.nativeId}`)) continue;
        if (ra.provider === COMCAT_PROVIDER && ((namedA ??= comcatNamed(a)).has(rb.nativeId) || (namedB ??= comcatNamed(b)).has(ra.nativeId))) continue;
        if (knownAliasIdsOf(rb.provider, rb.nativeId, rb.fields).includes(`${ra.provider}:${ra.nativeId}`)) continue;
        if (Resolver.sameSolution(ra, rb) || Resolver.revisedIdPair(ra, rb) || this.reviewedTwin(ra, rb)) continue;
        if (this.iscCopyIn(ra, a, b) || this.iscCopyIn(rb, a, b)) continue;
        return true;
      }
    }
    return false;
  }

  /** Whether `node` holds as many rows of `provider` as an event may (maxProviderRows). */
  private isFull(node: EventNode, provider: string): boolean {
    if (node.provenance.length < this.maxProviderRows) return false;
    return node.provenance.filter((r) => r.provider === provider).length >= this.maxProviderRows;
  }

  /** Whether folding two events would give one more than maxProviderRows rows of a provider both hold. */
  private foldOverfills(a: EventNode, b: EventNode): boolean {
    if (a.provenance.length + b.provenance.length <= this.maxProviderRows) return false;
    const shared = Resolver.providersOf(a).filter((p) => b.provenance.some((r) => r.provider === p));
    return shared.some((p) => new Set([...a.provenance, ...b.provenance].filter((r) => r.provider === p).map(rowKey)).size > this.maxProviderRows);
  }

  /** Epoch 2: `row`, an ISC row, is ISC's copy (iscCopy) of a row of one of `nodes`. Such a row is that agency's
   *  solution, not a claim of ISC's own that its event is another quake: ISC's preliminary bulletin lists one quake under
   *  several ids, one per contributing agency's origin (2025-08-09 14:04, Kamchatka M6.0: NEIC's origin and IDC's under
   *  two ISC ids; 2025-08-03 04:57, South Pacific M6.3: GA's and IDC's), so such an id does not keep two events apart
   *  (nodesDistinct). */
  private iscCopyIn(row: ProvenanceRow, ...nodes: EventNode[]): boolean {
    return this.rules.iscCopies && row.provider === ISC_PROVIDER && nodes.some((n) => n.provenance.some((o) => this.iscCopy(row, o)));
  }

  /** ±60 s / ±10 km, shrunk by the magnitude difference. When BOTH solutions are large the
   *  spatial base first widens with the smaller magnitude (config LARGE_EVENT_*): agencies'
   *  preliminary epicentres of one M6–7 quake scatter by tens of km. */
  private windows(a: Solution, b: Solution, dense: boolean): { km: number; ms: number; widened: boolean } {
    let km = SPATIAL_KM;
    let ms = TEMPORAL_MS;
    let widened = false;
    if (a.mag != null && b.mag != null) {
      if (a.mag >= LARGE_EVENT_MAG && b.mag >= LARGE_EVENT_MAG) {
        widened = true;
        km = Resolver.largeEventKm(Math.min(a.mag, b.mag));
      }
      const dM = Math.abs(a.mag - b.mag);
      km *= clamp(1 - 0.3 * dM, 0.3, 1);
      ms *= clamp(1 - 0.25 * dM, 0.4, 1);
    }
    if (dense) {
      km = Math.min(km, 3);
      ms = Math.min(ms, 20_000);
    }
    return { km, ms, widened };
  }

  /** The widest spatial window `s` can get against any neighbour — the candidate gather radius. */
  private static maxWindowKm(s: Solution): number {
    if (s.mag == null) return SPATIAL_KM;
    const regional = s.mag >= REGIONAL_LARGE_GATHER_MAG - REID_MAG_TOLERANCE ? REGIONAL_WINDOW_MAX_KM : REGIONAL_WINDOW_BASE_KM;
    const moderate = s.mag >= MODERATE_EVENT_MAG ? Math.max(Resolver.moderateEventKm(s.mag), regional) : 0;
    return Math.max(s.mag < LARGE_EVENT_MAG ? SPATIAL_KM : Resolver.largeEventKm(s.mag), moderate);
  }

  /** The moderate-event spatial base for a pair whose smaller magnitude is `minMag` (≥ MODERATE_EVENT_MAG). */
  private static moderateEventKm(minMag: number): number {
    return clamp(MODERATE_EVENT_BASE_KM + MODERATE_EVENT_KM_PER_MAG * (minMag - MODERATE_EVENT_MAG), MODERATE_EVENT_BASE_KM, LARGE_EVENT_MAX_KM);
  }

  /** The moderate-event window of a pair (FEED-1), or null when its magnitudes keep it out of the tier. `regional`: the
   *  pair's regional window (config REGIONAL_WINDOWS, regionalWindow), whose distance it gets when that is wider. From
   *  MODERATE_EVENT_FULL_KM_MAG on the distance is LARGE_EVENT_MAX_KM, not shrunk by ΔM (round 15). */
  private static moderateWindow(a: Solution, b: Solution, regional: RegionalWindow | null = null): { km: number; ms: number } | null {
    if (a.mag == null || b.mag == null || a.mag < MODERATE_EVENT_MAG || b.mag < MODERATE_EVENT_MAG) return null;
    const dM = Math.abs(a.mag - b.mag);
    if (dM > Resolver.moderateMaxDelta(a.mag, b.mag, regional) + REID_MAG_TOLERANCE) return null;
    const km = Math.min(a.mag, b.mag) >= MODERATE_EVENT_FULL_KM_MAG ? LARGE_EVENT_MAX_KM : Resolver.moderateEventKm(Math.min(a.mag, b.mag)) * clamp(1 - 0.3 * dM, 0.3, 1);
    return { km: regional ? Math.max(km, Resolver.regionalKm(regional, a.mag, b.mag)) : km, ms: MODERATE_EVENT_MAX_DT_MS };
  }

  /** A regional window's distance for two magnitudes (`a` on its first side): its `km`, or, with a distance against a
   *  large partner (config REGIONAL_WINDOWS `largeKm`: USP's, round 26), that distance grown with the partner side's
   *  magnitude from `fromMag` on, up to `maxKm`. */
  private static regionalKm(regional: RegionalWindow, a: number, b: number): number {
    const large = regional.largeKm;
    if (!large) return regional.km;
    const partner = regional.providerIsA ? b : a;
    return clamp(regional.km + large.kmPerMag * (partner - large.fromMag), regional.km, Math.max(regional.km, large.maxKm));
  }

  /** The |ΔM| the moderate-event window allows two magnitudes (`a` on the regional window's first side):
   *  MODERATE_EVENT_MAX_DELTA, or, in a regional window with a magnitude allowance (config REGIONAL_WINDOWS `lowMag`:
   *  USP's, round 22), its `maxDelta` when the provider's magnitude is the lower one and the partner's reaches `fromMag`. */
  private static moderateMaxDelta(a: number, b: number, regional: RegionalWindow | null): number {
    const low = regional?.lowMag;
    if (!low) return MODERATE_EVENT_MAX_DELTA;
    const [own, partner] = regional.providerIsA ? [a, b] : [b, a];
    return own < partner && partner >= low.fromMag ? Math.max(MODERATE_EVENT_MAX_DELTA, low.maxDelta) : MODERATE_EVENT_MAX_DELTA;
  }

  /** The regional window two sides (their providers) get (config REGIONAL_WINDOWS), or null: one side holds a listed
   *  provider's rows only, the other a row of one of that provider's partners and none of its rows. TMD (round 14) and
   *  USP (round 21), each against USGS, EMSC or GFZ. */
  private static regionalWindow(a: readonly string[], b: readonly string[]): RegionalWindow | null {
    for (const [provider, w] of REGIONAL_WINDOWS) {
      const only = (s: readonly string[]): boolean => s.length > 0 && s.every((p) => p === provider);
      const partner = (s: readonly string[]): boolean => !s.includes(provider) && s.some((p) => w.partners.has(p));
      const lowMag = w.lowMag ?? null;
      const largeKm = w.largeKm ?? null;
      if (only(a) && partner(b)) return { provider, km: w.km, providerIsA: true, lowMag, largeKm };
      if (only(b) && partner(a)) return { provider, km: w.km, providerIsA: false, lowMag, largeKm };
    }
    return null;
  }

  private static providersOf(n: EventNode): string[] {
    return [...new Set(n.provenance.map((r) => r.provider))];
  }

  /** regionalWindow for this Resolver: a magnitude allowance (`lowMag`, USP's large quakes, round 22) and a distance
   *  against a large partner (`largeKm`, round 26) only while the merge pass is on. Without it (the backfill and the
   *  deep-history build, merge: false) a USP event minted before
   *  its partner's reports arrived is a mergeable neighbour that nothing folds, and the first-sight mutual-best check
   *  (findNearModerate) then keeps the partner's other reports out of the partner event: rebuilt with the allowance,
   *  the 53 sealed deep months 2019-02..2023-06 joined 217 groups (each one quake by ComCat) but split 62 groups off
   *  other events, so 13 quakes were shown once more. */
  private regional(a: readonly string[], b: readonly string[]): RegionalWindow | null {
    const w = Resolver.regionalWindow(a, b);
    return w && (w.lowMag || w.largeKm) && !this.mergePass ? { ...w, lowMag: null, largeKm: null } : w;
  }

  /** regional of two nodes. */
  private regionalNodes(a: EventNode, b: EventNode): RegionalWindow | null {
    return this.regional(Resolver.providersOf(a), Resolver.providersOf(b));
  }

  /** The REGION_RULES rule of a row's provider when the row lies outside that provider's region, else null. */
  private static outsideRegion(r: { provider: string; lat: number; lon: number }): RegionRule | null {
    const rule = REGION_RULES.get(r.provider);
    if (!rule) return null;
    return rule.boxes.some(([latMin, latMax, lonMin, lonMax]) => r.lat >= latMin && r.lat <= latMax && r.lon >= lonMin && r.lon <= lonMax) ? null : rule;
  }

  /** A solution a REGION_RULES hold keeps out of the live set unless an event takes it (round 26): outside its
   *  provider's region, and automatic from the rule's `automaticFromMag`, or without a magnitude when the rule says
   *  `magless`. */
  static heldSolution(r: { provider: string; lat: number; lon: number; mag: number | null; status: string | null }): boolean {
    const rule = Resolver.outsideRegion(r);
    if (!rule) return false;
    const { automaticFromMag, magless } = rule.hold;
    if (r.mag == null) return magless === true;
    return automaticFromMag != null && r.status === 'automatic' && r.mag >= automaticFromMag - REID_MAG_TOLERANCE;
  }

  /** The out-of-region window two sides get (config REGION_RULES `window`, round 26), or null: one side's rows are all
   *  one REGION_RULES provider's, every one outside its region (outsideRegionSide); the other side holds no row of that provider and a row of
   *  one of its partners that is the partner's own solution (not EMSC's copy of the provider's, EMSC_AUTHORED_COPIES),
   *  and its magnitude (`bMag` for side `b`) reaches the window's minPartnerMag, which sets the distance, or, for the
   *  provider's reviewed solutions, its `low` floor (round 27: up to `low.km`, beyond `baseKm` at the `low` speeds). Only
   *  with the merge pass: the backfill and the deep-history build stay as they are. */
  private farWindow(aRows: readonly SourcedSolution[], aMag: number | null, bRows: readonly SourcedSolution[], bMag: number | null): FarWindow | null {
    if (!this.mergePass || aMag == null || bMag == null) return null;
    for (const [own, partner, partnerMag, providerIsA] of [
      [aRows, bRows, bMag, true],
      [bRows, aRows, aMag, false],
    ] as const) {
      const provider = own[0]?.provider;
      const w = provider != null ? REGION_RULES.get(provider)?.window : undefined;
      if (!w || !this.outsideRegionSide(own, provider!)) continue;
      if (partnerMag < farMinPartnerMag(w) - REID_MAG_TOLERANCE || partner.some((r) => r.provider === provider)) continue;
      if (!partner.some((r) => w.partners.has(r.provider) && !Resolver.copyOfProvider(r, provider))) continue;
      if (partnerMag >= w.minPartnerMag - REID_MAG_TOLERANCE) {
        const km = clamp(w.baseKm + w.kmPerMag * (partnerMag - w.minPartnerMag), w.baseKm, w.maxKm);
        return { provider, km, ms: w.maxDtMs, maxDelta: w.maxDeltaMag, providerIsA, speed: null };
      }
      // A partner below minPartnerMag (`low`, round 27): only for the provider's reviewed solutions.
      const superseded = this.supersededAutomaticRows(own);
      if (!w.low || !own.every((r) => superseded.includes(r) || r.status === 'reviewed')) continue;
      return { provider, km: w.low.km, ms: w.maxDtMs, maxDelta: w.maxDeltaMag, providerIsA, speed: { fromKm: w.baseKm, min: w.low.minKmPerS, max: w.low.maxKmPerS, slackMs: w.low.slackMs } };
    }
    return null;
  }

  /** Whether `rows` are all `provider`'s and outside its region, an automatic row beside its reviewed twin aside
   *  (supersededAutomaticRows, round 27: OVSICORI's automatic solution inside its box of a quake its analyst placed
   *  outside it represents nothing and places nothing). At least one row outside. */
  private outsideRegionSide(rows: readonly SourcedSolution[], provider: string): boolean {
    if (!rows.every((r) => r.provider === provider)) return false;
    const superseded = this.supersededAutomaticRows(rows);
    const own = rows.filter((r) => !superseded.includes(r));
    return own.length > 0 && own.every((r) => Resolver.outsideRegion(r) != null);
  }

  /** null when two solutions are within an out-of-region window, else why not. */
  private static rejectFar(a: Solution, b: Solution, d: number, w: FarWindow): string | null {
    const label = `${w.provider} out-of-region`;
    const dt = Math.abs(a.eventTimeMs - b.eventTimeMs);
    if (dt > w.ms) return `${label}: dt ${(dt / 1000).toFixed(1)} s > ${(w.ms / 1000).toFixed(1)} s`;
    if (d > w.km) return `${label}: d ${d.toFixed(1)} km > ${w.km.toFixed(1)} km`;
    if (magsApart(a.mag!, b.mag!, w.maxDelta)) return `${label}: dM ${Math.abs(a.mag! - b.mag!).toFixed(2)} > ${w.maxDelta}`;
    if (w.speed && d > w.speed.fromKm) {
      const kmPerS = dt > 0 ? d / (dt / 1000) : Infinity;
      if (kmPerS < w.speed.min || kmPerS > w.speed.max) return `${label}: d ${d.toFixed(1)} km over dt ${(dt / 1000).toFixed(1)} s is ${kmPerS.toFixed(1)} km/s, outside ${w.speed.min}–${w.speed.max} km/s`;
    } else if (w.speed && dt > (d / w.speed.min) * 1000 + w.speed.slackMs) {
      // Within `fromKm` the time difference is at most what the distance explains at the slowest speed (round 27 review).
      return `${label}: dt ${(dt / 1000).toFixed(1)} s > ${d.toFixed(1)} km at ${w.speed.min} km/s + ${(w.speed.slackMs / 1000).toFixed(0)} s`;
    }
    return null;
  }

  /** The out-of-region window of two nodes when it joins them (farWindow, rejectFar, no AEC location-join veto, no
   *  provider under two ids), else null. Dense cells do not count here. */
  private farJoin(a: EventNode, b: EventNode): FarWindow | null {
    const w = this.farWindow(a.provenance, a.mag, b.provenance, b.mag);
    if (!w) return null;
    if (Resolver.rejectFar(a, b, haversineKm(a.lat, a.lon, b.lat, b.lon), w)) return null;
    if (Resolver.lifecycleLocationBlocks(a.provenance, a, b.provenance, b)) return null;
    if (this.nodesDistinct(a, b)) return null;
    return w;
  }

  /** Live feed ids within the widest out-of-region window of `node`, with an origin time in `within`, that may be the
   *  other side of one with it (merge pass only): for a node that may be a window's provider side (farOwnSide), the nodes
   *  of a magnitude a partner side may have; for a node of such a magnitude, the nodes that may be a provider side.
   *  farWindow decides; this only keeps the gather small (the 200 km radius around each of OVSICORI's hundreds of events
   *  inside its region had tripled the feed-side steps of a run). */
  private farCandidates(node: EventNode, within: TimeRange): Set<string> {
    const out = new Set<string>();
    if (!this.mergePass || !FAR_WINDOW_MAX_KM || node.mag == null) return out;
    const own = this.farOwnSide(node);
    const partner = node.mag >= FAR_MIN_PARTNER_MAG - REID_MAG_TOLERANCE;
    if (!own && !partner) return out;
    for (const fid of this.geo.near(gatherCellKeys(node.lat, node.lon, FAR_WINDOW_MAX_KM, GRID_CELL_DEG), within)) {
      const other = this.eventMap.get(fid);
      if (!other || other.mag == null) continue;
      if ((own && other.mag >= FAR_MIN_PARTNER_MAG - REID_MAG_TOLERANCE) || (partner && this.farOwnSide(other))) out.add(fid);
    }
    return out;
  }

  /** A node that may be the provider side of an out-of-region window (farWindow): its rows all one REGION_RULES
   *  provider's with a window, every one outside the provider's region (outsideRegionSide), and a magnitude within the
   *  window's |ΔM| of its smallest partner magnitude. */
  private farOwnSide(node: EventNode): boolean {
    const p = node.provenance[0]?.provider;
    const w = p != null ? REGION_RULES.get(p)?.window : undefined;
    if (!w || node.mag == null || node.mag < farMinPartnerMag(w) - w.maxDeltaMag - 2 * REID_MAG_TOLERANCE) return false;
    return this.outsideRegionSide(node.provenance, p!);
  }

  /** Whether two sides (their providers) may use the moderate-event window: no provider on both, none excluded. */
  private static moderateProviders(a: readonly string[], b: readonly string[]): boolean {
    if (a.some((p) => MODERATE_EVENT_EXCLUDED_PROVIDERS.has(p)) || b.some((p) => MODERATE_EVENT_EXCLUDED_PROVIDERS.has(p))) return false;
    return !a.some((p) => b.includes(p));
  }

  /** null when the pair is one event through the moderate-event window, else why not. */
  private rejectModerate(a: Solution, b: Solution, d: number, regional: RegionalWindow | null = null): string | null {
    const w = Resolver.moderateWindow(a, b, regional);
    if (!w) return 'moderate: magnitudes';
    const dt = Math.abs(a.eventTimeMs - b.eventTimeMs);
    if (dt > w.ms) return `moderate: dt ${(dt / 1000).toFixed(1)} s > ${(w.ms / 1000).toFixed(1)} s`;
    if (d > w.km) return `moderate: d ${d.toFixed(1)} km > ${w.km.toFixed(1)} km`;
    if (this.magGuardBlocks(a, b)) return 'moderate: reviewed-vs-reviewed mag/time guard';
    return null;
  }

  /** Whether the moderate-event window may judge the two nodes: neither cell dense, providers allowed. */
  private moderatePair(a: EventNode, b: EventNode): boolean {
    if (!this.largePair(a, b) && (this.denseAt(a.lat, a.lon, a, b) || this.denseAt(b.lat, b.lon, a, b))) return false;
    return Resolver.moderateProviders(Resolver.providersOf(a), Resolver.providersOf(b));
  }

  /** The widened spatial base for a pair whose smaller magnitude is `minMag` (≥ LARGE_EVENT_MAG). */
  private static largeEventKm(minMag: number): number {
    return clamp(LARGE_EVENT_BASE_KM + LARGE_EVENT_KM_PER_MAG * (minMag - LARGE_EVENT_MAG), LARGE_EVENT_BASE_KM, LARGE_EVENT_MAX_KM);
  }

  private magGuardBlocks(a: Solution, b: Solution): boolean {
    if (statusRank(a.status) >= 3 && statusRank(b.status) >= 3) {
      if (a.mag != null && b.mag != null && magsApart(a.mag, b.mag, MAG_MERGE_MAX_DELTA)) return true;
      if (Math.abs(a.eventTimeMs - b.eventTimeMs) > REVIEWED_DT_HARD_MS) return true;
    }
    return false;
  }

  /** The proximity gates shared by first-sight matching and the merge pass: null when `a`
   *  and `b` are one event, else the gate that says otherwise (the replay report's wording). */
  private reject(a: Solution, b: Solution, d: number, dense: boolean): string | null {
    const { km, ms, widened } = this.windows(a, b, dense);
    const dt = Math.abs(a.eventTimeMs - b.eventTimeMs);
    if (dt > ms) return `dt ${(dt / 1000).toFixed(1)} s > ${(ms / 1000).toFixed(1)} s`;
    if (d > km) return `d ${d.toFixed(1)} km > ${km.toFixed(1)} km${widened ? ' (widened)' : ''}`;
    if (widened && magsApart(a.mag!, b.mag!, LARGE_EVENT_MAX_DELTA)) {
      return `dM ${Math.abs(a.mag! - b.mag!).toFixed(2)} > ${LARGE_EVENT_MAX_DELTA} on the widened window`;
    }
    if (this.magGuardBlocks(a, b)) return 'reviewed-vs-reviewed mag/time guard';
    return null;
  }

  /** PF-5b review (weld / masking): a location join between a COMCAT_LIFECYCLE_PROVIDERS solution (AEC) and an
   *  event that holds no row of that provider needs origin times within LOCATION_JOIN_DT_MS and, when both magnitudes
   *  are known, |ΔM| ≤ LOCATION_JOIN_MAX_DM. Each side is its rows and its representative: a report is both, a node's
   *  representative is its chosen solution. True when such a row on one side is outside the limits against the other
   *  side's representative. First sight and the merge pass alike; exact-id joins never come here.
   *  A row whose own side also holds ComCat's row of its id (its own id or one in `ids`) does not count: that event is
   *  ComCat's by exact id, not a location join, and joins other agencies' reports by the usual rules, as it did before
   *  AEC was a source. Otherwise the automatic AEC solution would keep vetoing them after ComCat's arrival and split the
   *  quake in two: another agency's solution of one Alaska quake can lie more than 8 s from the Alaska network's
   *  (GEOFON's of us7000tgk1, M4.5 on 2026-09-11, is 15.6 s from ComCat's reviewed one), and an automatic magnitude of
   *  a great quake can run far below the final one. */
  private static lifecycleLocationBlocks(aRows: readonly SourcedSolution[], a: Solution, bRows: readonly SourcedSolution[], b: Solution): boolean {
    const far = (r: Solution, s: Solution): boolean =>
      Math.abs(r.eventTimeMs - s.eventTimeMs) > LOCATION_JOIN_DT_MS || (r.mag != null && s.mag != null && magsApart(r.mag, s.mag, LOCATION_JOIN_MAX_DM));
    const confirmed = (r: SourcedSolution, rows: readonly SourcedSolution[]): boolean => {
      const id = comcatIdOf(r.provider, nativeIdOf(r));
      return id != null && rows.some((o) => comcatIdsNamed(o.provider, nativeIdOf(o), o.fields).includes(id));
    };
    const blocks = (rows: readonly SourcedSolution[], others: readonly SourcedSolution[], rep: Solution): boolean =>
      rows.some((r) => COMCAT_LIFECYCLE_PROVIDERS.has(r.provider) && !r.stray && !others.some((o) => o.provider === r.provider) && !confirmed(r, rows) && far(r, rep));
    return blocks(aRows, bRows, b) || blocks(bRows, aRows, a);
  }

  /** Live feed ids with an origin time in `within` (any row's or the representative's) in every grid cell the widest
   *  window of `s` can reach. */
  private candidates(s: Solution, within: TimeRange): string[] {
    return this.geo.near(gatherCellKeys(s.lat, s.lon, Resolver.maxWindowKm(s), GRID_CELL_DEG), within);
  }

  /** Live feed ids whose representative is close enough to hold a revisedIdPair of `row` (a REVISED_ID_WINDOWS provider's
   *  row): within the provider's window plus the widest identity window (an event's rows lie within that of its
   *  representative), and with an origin time in `within`. Empty for any other provider. */
  private revisedCandidates(row: SourcedSolution, within: TimeRange): string[] {
    const w = REVISED_ID_WINDOWS.get(row.provider);
    return w ? this.geo.near(gatherCellKeys(row.lat, row.lon, w.km + LARGE_EVENT_MAX_KM, GRID_CELL_DEG), within) : [];
  }

  /** Resolve to an existing feed_id (alias → cross-alias → spatial), or null. Never mints. */
  private findExisting(raw: RawObs): string | null {
    return this.findById(raw) ?? this.findNear(raw);
  }

  /** The id half of findExisting: the report's own alias, then the ids it names (USGS `ids`, the ComCat id of a
   *  COMCAT_ID_PROVIDERS report) and its catalogue mirror's twin (`renass:<id>` for a RESIF report and back, config
   *  CATALOGUE_MIRRORS), then, for a ComCat report, the COMCAT_ID_PROVIDERS rows of the ComCat ids it names
   *  (NCEDC 75438707 for nc75438707, PF-5d), then, for a COMCAT_ID_PROVIDERS report, the live node whose ComCat row
   *  lists its ComCat id. */
  private findById(raw: RawObs): string | null {
    const key = `${raw.provider}:${raw.providerEventId}`;
    const accept = (fid: string | undefined): string | null => {
      if (!fid) return null;
      const node = this.resolveLive(fid);
      return node && (this.comcatClaimConflicts(raw, node) || !this.claimHolds(raw, node)) ? null : fid;
    };
    const hit = accept(this.alias.get(key));
    if (hit) return hit;
    for (const alt of namedKeys(raw)) {
      const h = accept(this.alias.get(alt));
      if (h) {
        this.alias.set(key, h);
        return h;
      }
    }
    const comcatId = comcatIdOf(raw.provider, raw.providerEventId);
    if (comcatId) {
      const lister = this.comcatListing(comcatId);
      if (lister && this.claimHolds(raw, lister)) {
        this.alias.set(key, lister.feedId);
        return lister.feedId;
      }
    }
    return null;
  }

  /** PF-5b review (weld): a ComCat report that reaches `node` only through a COMCAT_ID_PROVIDERS row of it (the AEC
   *  row of the report's id, or the `usgs:` alias that row put there) while the node's own ComCat row is another event
   *  by ComCat's ids (sameProviderDistinct: another id, unlinked in `ids` either way, another solution) does not join
   *  it. ComCat publishing the two ids apart outranks the location join that put the AEC row there: an AEC report
   *  joined an AVO event by location, then ComCat published the AEC id as a quake of its own, and it welded into the
   *  AVO event. The report then goes on to the space match like any unknown one (where the same-provider rule keeps it
   *  off that event), and the AEC row stays where it joined. */
  private comcatClaimConflicts(raw: RawObs, node: EventNode): boolean {
    if (raw.provider !== COMCAT_PROVIDER) return false;
    const named = new Set(comcatIdsNamed(raw.provider, raw.providerEventId, raw.fields));
    if (node.provenance.some((r) => comcatIdsNamed(r.provider, r.nativeId, r.fields).some((id) => named.has(id)))) return false;
    if (!node.provenance.some((r) => named.has(comcatIdOf(r.provider, r.nativeId) ?? ''))) return false;
    return this.sameProviderDistinct(raw, node);
  }

  /** Whether a COMCAT_ID_PROVIDERS solution and the ComCat solution that names its id are close enough to be one event by
   *  that id (config COMCAT_CLAIM_KM, COMCAT_CLAIM_DT_MS). Every join and fold by such an id asks it: a report's
   *  (claimHolds), the alias a report puts on its event (comcatKeyOf) and the exact-id fold (comcatTwin). */
  private comcatClaimFits(a: Solution, b: Solution): boolean {
    if (!this.rules.sourceTrust) return true;
    return Math.abs(a.eventTimeMs - b.eventTimeMs) <= COMCAT_CLAIM_DT_MS && haversineKm(a.lat, a.lon, b.lat, b.lon) <= COMCAT_CLAIM_KM;
  }

  /** Whether an event the report's ids lead to may take it. False when only a ComCat id links the two, named on one side by
   *  ComCat and on the other by a COMCAT_ID_PROVIDERS row, and no such row fits (comcatClaimFits). The report's own row,
   *  and two ComCat rows, need no distance. */
  private claimHolds(raw: RawObs, node: EventNode): boolean {
    if (!this.rules.sourceTrust || node.provenance.some((r) => rowKey(r) === rowKey(raw))) return true;
    let linked: ProvenanceRow[] = [];
    if (raw.provider === COMCAT_PROVIDER) {
      const named = new Set(comcatIdsNamed(raw.provider, raw.providerEventId, raw.fields));
      if (node.provenance.some((r) => comcatIdsNamed(r.provider, r.nativeId, r.fields).some((id) => named.has(id)))) return true;
      linked = node.provenance.filter((r) => named.has(comcatIdOf(r.provider, r.nativeId) ?? ''));
    } else {
      const id = comcatIdOf(raw.provider, raw.providerEventId);
      if (id) linked = node.provenance.filter((r) => comcatIdsNamed(r.provider, r.nativeId, r.fields).includes(id));
    }
    if (!linked.length || linked.some((r) => this.comcatClaimFits(raw, r))) return true;
    const r = linked[0]!;
    this.claimsRefused.add(
      `${rowKey(raw)} and ${rowKey(r)} of ${node.feedId}: ${haversineKm(raw.lat, raw.lon, r.lat, r.lon).toFixed(0)} km, ${(Math.abs(raw.eventTimeMs - r.eventTimeMs) / 1000).toFixed(0)} s`,
    );
    return false;
  }

  /** The `usgs:` alias a COMCAT_LIFECYCLE_PROVIDERS report puts on its event (applyIngest), or null: another source's
   *  report, an id that is no ComCat id, or one whose ComCat row stands in another event too far off (comcatClaimFits). */
  private comcatKeyOf(raw: RawObs, node: EventNode | undefined): string | null {
    const id = COMCAT_LIFECYCLE_PROVIDERS.has(raw.provider) ? comcatIdOf(raw.provider, raw.providerEventId) : null;
    if (!id) return null;
    const lister = this.rules.sourceTrust ? this.comcatListing(id) : undefined;
    const row = lister && lister !== node ? lister.provenance.find((r) => comcatIdsNamed(r.provider, r.nativeId, r.fields).includes(id)) : undefined;
    return row && !this.comcatClaimFits(raw, row) ? null : `${COMCAT_PROVIDER}:${id}`;
  }

  /** Whether the feed has this very report's row, or had it in an event since retired: it is then no unknown report. */
  knows(raw: RawObs): boolean {
    const fid = this.alias.get(rowKey(raw));
    const node = fid ? this.resolveLive(fid) : undefined;
    return node?.provenance.some((r) => rowKey(r) === rowKey(raw)) === true || this.retired.has(rowKey(raw));
  }

  /** The spatial half of findExisting (hot window only): the nearest event within the base / large-event windows,
   *  else an event holding the report's own solution under another provider (findTwinRow), else the moderate-event
   *  window's mutual best (findNearModerate, FEED-1), else the out-of-region window's (findNearFar, round 26), else an
   *  event whose marked row it confirms (findNearStray). */
  private findNear(raw: RawObs): string | null {
    const key = `${raw.provider}:${raw.providerEventId}`;
    if (raw.eventTimeMs >= this.hotFloor) {
      const revised = this.findRevisedTwin(raw);
      if (revised) {
        this.alias.set(key, revised);
        return revised;
      }
      const dense = this.isDense(raw.lat, raw.lon);
      let best: string | null = null;
      let bestKm = Infinity;
      for (const fid of this.candidates(raw, around(raw.eventTimeMs, TEMPORAL_MS))) {
        const node = this.eventMap.get(fid);
        if (!node || node.state !== 'live') continue;
        const d = haversineKm(raw.lat, raw.lon, node.lat, node.lon);
        if (this.reject(raw, node, d, dense)) continue;
        if (Resolver.lifecycleLocationBlocks([raw], raw, node.provenance, node)) continue;
        if (this.sameProviderDistinct(raw, node)) continue;
        if (dense && !this.sharesIdentity(raw, node)) continue;
        if (d < bestKm) {
          bestKm = d;
          best = fid;
        }
      }
      if (!best) best = this.findTwinRow(raw) ?? this.findNearModerate(raw) ?? this.findNearFar(raw) ?? this.findNearStray(raw);
      if (best) {
        this.alias.set(key, best);
        return best;
      }
    }
    return null;
  }

  /** The twin-row half of findNear (FEED-1), asked only when no event is within the base windows: the live event
   *  (neither cell dense) holding another provider's row with the report's own solution (sameSolution: 2 s, 2 km, 0.1 M),
   *  the nearest such row first, unless that event holds another id of the report's provider (sameProviderDistinct) or
   *  an AEC row the location-join limits keep apart. A row can sit far from its event's representative once a wider
   *  window joined it there (RéNaSS's M5.34 beside a USGS M6.0, 2026-08-12), and the representative is all the windows
   *  see: without this, RESIF's report of the same RéNaSS solution, M5.24 and 0.76 below the event, minted a second
   *  event. Measured over the whole log, it keeps 5 groups together that the moderate-event window alone would split.
   *  The row may also be the report's own provider's under another id, the re-id sameSolution already calls one event
   *  (FEED-1 review): the moderate-event window skips an event holding the report's provider, so without this INGV's
   *  re-id 46561932 of 46085191 (M5.8 south of Fiji, 2026-07-15; one solution, 31 km from the event's USGS
   *  representative) joined GeoNet's event 45 km away instead, and SSN's second item of its M4.7 of 2026-07-18 (1.4 km
   *  from the first, which the moderate window had joined to USGS's event 25 km away) minted an event of its own. Not
   *  for a NEW_ID_PER_REVISION_PROVIDERS provider (NRCan), whose new id is a revision: its rows join as before. Whole log:
   *  those two and one IPMA re-id join their twin's event, nothing else changes. */
  private findTwinRow(raw: RawObs): string | null {
    if (this.isDense(raw.lat, raw.lon)) return null;
    let best: EventNode | null = null;
    let bestKm = Infinity;
    for (const fid of this.geo.near(gatherCellKeys(raw.lat, raw.lon, LARGE_EVENT_MAX_KM, GRID_CELL_DEG), around(raw.eventTimeMs, REID_DT_MS))) {
      const node = this.eventMap.get(fid);
      if (!node || node.state !== 'live' || this.isDense(node.lat, node.lon)) continue;
      const twin = linkingRows(node.provenance).find((r) => (r.provider !== raw.provider || !NEW_ID_PER_REVISION_PROVIDERS.has(r.provider)) && Resolver.sameSolution(r, raw));
      if (!twin) continue;
      if (this.sameProviderDistinct(raw, node)) continue;
      if (Resolver.lifecycleLocationBlocks([raw], raw, node.provenance, node)) continue;
      const km = haversineKm(raw.lat, raw.lon, twin.lat, twin.lon);
      if (km < bestKm || (km === bestKm && best && node.feedId < best.feedId)) {
        best = node;
        bestKm = km;
      }
    }
    return best?.feedId ?? null;
  }

  /** The first step of findNear for a REVISED_ID_WINDOWS provider (round 14): the live event (neither cell dense) holding
   *  a row of the report's provider under another id that the report re-locates (revisedIdPair), the nearest such row
   *  first, unless that event holds another id of the provider the report is not a revision of (sameProviderDistinct).
   *  Identity before proximity: the old id's event may sit beyond the windows (its representative is another agency's
   *  solution), and a nearer event of another quake must not take the report. */
  private findRevisedTwin(raw: RawObs): string | null {
    if (REVIEWED_ID_WINDOWS.has(raw.provider)) return this.findReviewedTwin(raw);
    const w = REVISED_ID_WINDOWS.get(raw.provider);
    if (!w || this.isDense(raw.lat, raw.lon)) return null;
    let best: EventNode | null = null;
    let bestKm = Infinity;
    for (const fid of this.revisedCandidates(raw, around(raw.eventTimeMs, w.dtMs))) {
      const node = this.eventMap.get(fid);
      if (!node || node.state !== 'live' || this.isDense(node.lat, node.lon)) continue;
      for (const r of linkingRows(node.provenance)) {
        if (!Resolver.revisedIdPair(r, raw)) continue;
        const km = haversineKm(raw.lat, raw.lon, r.lat, r.lon);
        if (km > bestKm || (km === bestKm && best && node.feedId >= best.feedId)) continue;
        if (this.sameProviderDistinct(raw, node)) continue;
        if (Resolver.lifecycleLocationBlocks([raw], raw, node.provenance, node)) continue;
        best = node;
        bestKm = km;
      }
    }
    return best?.feedId ?? null;
  }

  /** findRevisedTwin for a REVIEWED_ID_WINDOWS provider (round 27): for a reviewed report, the live event holding the
   *  automatic row the report is the twin of (reportTwinKey: mutual best, counting the report), in any cell, unless that
   *  event holds another id of the provider the report is not one quake with (sameProviderDistinct) or an AEC row the
   *  location-join limits keep apart. The provider publishes the automatic solution first and the review hours later,
   *  so the reviewed report sees every automatic candidate; an automatic report that comes after its reviewed twin (two
   *  new ids in one run) does not join at first sight, and the merge pass folds the pair that is mutual best once both
   *  are stored (sameProviderDistinct exempts a reviewed report only, for the same reason). */
  private findReviewedTwin(raw: RawObs): string | null {
    if (raw.status !== 'reviewed') return null;
    const twin = this.reportTwinKey(raw);
    const node = twin ? this.liveNodeOfRow(twin) : undefined;
    if (!node || this.sameProviderDistinct(raw, node)) return null;
    if (Resolver.lifecycleLocationBlocks([raw], raw, node.provenance, node)) return null;
    return node.feedId;
  }

  /** The moderate-event half of findNear (FEED-1), asked only when no event is within the base windows: the live
   *  event the report is one quake with through the moderate-event window (neither cell dense, the event holds no
   *  row of the report's provider, no excluded provider on either side), best score first; and only when the report
   *  is that event's own best match too: an event with a better mergeable neighbour is left to the merge pass. */
  private findNearModerate(raw: RawObs): string | null {
    if (raw.mag == null || raw.mag < MODERATE_EVENT_MAG) return null;
    if (this.isDense(raw.lat, raw.lon)) return null;
    let best: EventNode | null = null;
    let bestScore = Infinity;
    for (const fid of this.candidates(raw, around(raw.eventTimeMs, MODERATE_EVENT_MAX_DT_MS))) {
      const node = this.eventMap.get(fid);
      if (!node || node.state !== 'live') continue;
      if (this.isDense(node.lat, node.lon)) continue;
      const providers = Resolver.providersOf(node);
      if (!Resolver.moderateProviders([raw.provider], providers)) continue;
      // A catalogue mirror's row of another id (config CATALOGUE_MIRRORS) is that catalogue's other quake.
      if (this.sameProviderDistinct(raw, node)) continue;
      const regional = this.regional([raw.provider], providers);
      const d = haversineKm(raw.lat, raw.lon, node.lat, node.lon);
      if (this.rejectModerate(raw, node, d, regional)) continue;
      if (Resolver.lifecycleLocationBlocks([raw], raw, node.provenance, node)) continue;
      const w = Resolver.moderateWindow(raw, node, regional)!;
      const score = d / w.km + Math.abs(raw.eventTimeMs - node.eventTimeMs) / w.ms;
      if (score < bestScore || (score === bestScore && best && node.feedId < best.feedId)) {
        best = node;
        bestScore = score;
      }
    }
    if (!best) return null;
    const rival = this.mergeableNeighbours(best)[0];
    if (rival && rival.score < MODERATE_SCORE_OFFSET + bestScore) return null;
    return best.feedId;
  }

  /** The out-of-region half of findNear (round 26), asked only when nothing else placed the report: for a report of a
   *  REGION_RULES provider with an out-of-region window, from outside its region, the live event the window joins it
   *  to (farWindow, rejectFar; another provider's id, no AEC location-join veto; dense cells do not count), best score
   *  first; and only when the report is that event's own best match too, as in findNearModerate. */
  private findNearFar(raw: RawObs): string | null {
    const w0 = Resolver.outsideRegion(raw)?.window;
    if (!w0 || !this.mergePass || raw.mag == null) return null;
    let best: EventNode | null = null;
    let bestScore = Infinity;
    for (const fid of this.geo.near(gatherCellKeys(raw.lat, raw.lon, Math.max(w0.maxKm, w0.low?.km ?? 0), GRID_CELL_DEG), around(raw.eventTimeMs, w0.maxDtMs))) {
      const node = this.eventMap.get(fid);
      if (!node || node.state !== 'live') continue;
      const w = this.farWindow([raw], raw.mag, node.provenance, node.mag);
      if (!w || !w.providerIsA) continue;
      const d = haversineKm(raw.lat, raw.lon, node.lat, node.lon);
      if (Resolver.rejectFar(raw, node, d, w)) continue;
      if (this.sameProviderDistinct(raw, node)) continue;
      if (Resolver.lifecycleLocationBlocks([raw], raw, node.provenance, node)) continue;
      const score = d / w.km + Math.abs(raw.eventTimeMs - node.eventTimeMs) / w.ms;
      if (score < bestScore || (score === bestScore && best && node.feedId < best.feedId)) {
        best = node;
        bestScore = score;
      }
    }
    if (!best) return null;
    const rival = this.mergeableNeighbours(best)[0];
    if (rival && rival.score < MODERATE_SCORE_OFFSET + bestScore) return null;
    return best.feedId;
  }

  /** The stray half of findNear (`sourceTrust`), asked only when nothing else placed the report: the live event (neither
   *  cell dense) with a row marked as a stray that the report confirms, the nearest such row first. The report is another
   *  https agency's, lies within the base or large-event window of that row (reject) and matches it, so the join lifts the
   *  mark, and it lies within STRAY_MAX_KM and TEMPORAL_MS of a row the event had beside it: a source that moves its row
   *  farther off takes no other quake's reports to the event. Without this the agencies that confirm a better solution
   *  start a second event beside the one that holds it: GEOFON's first M5.4 of the M6.7 of 2026-10-13 05:44 stood with
   *  RéNaSS's M5.3, its M6.5 left that 100 km behind, and EMSC's, ComCat's and GA's M6.5 to M6.7 came next. */
  private findNearStray(raw: RawObs): string | null {
    if (!this.rules.sourceTrust || this.addsOnly(raw) || this.isDense(raw.lat, raw.lon)) return null;
    let best: EventNode | null = null;
    let bestKm = Infinity;
    for (const fid of this.strayEvents()) {
      const node = this.eventMap.get(fid);
      if (!node || node.state !== 'live' || node.eventTimeMs < this.hotFloor || this.isDense(node.lat, node.lon)) continue;
      for (const r of node.provenance) {
        if (!r.stray || !this.otherAgency(raw, r) || !Resolver.matches(raw, r)) continue;
        const km = haversineKm(raw.lat, raw.lon, r.lat, r.lon);
        if (km > bestKm || (km === bestKm && best && node.feedId >= best.feedId) || this.reject(raw, r, km, false)) continue;
        if (!this.witnesses(r, node).some((o) => !o.stray && isNear(raw, o, STRAY_MAX_KM))) continue;
        if (this.sameProviderDistinct(raw, node) || Resolver.lifecycleLocationBlocks([raw], raw, node.provenance, node)) continue;
        best = node;
        bestKm = km;
      }
    }
    return best?.feedId ?? null;
  }

  /** The events that may hold a stray: those stored with one, and those that got one since. */
  private strayEvents(): Set<string> {
    this.strayIds ??= new Set([...this.eventMap.values()].filter((n) => n.provenance.some((r) => r.stray)).map((n) => n.feedId));
    return this.strayIds;
  }

  /** The ComCat index (comcatIndex), built from every live node on first use. */
  private comcat(): Map<string, string> {
    if (!this.comcatIndex) {
      this.comcatIndex = new Map();
      for (const node of this.eventMap.values()) {
        if (node.state !== 'live') continue;
        for (const r of node.provenance) for (const id of comcatIdsNamed(r.provider, r.nativeId, r.fields)) this.comcatIndex.set(id, node.feedId);
      }
    }
    return this.comcatIndex;
  }

  /** The live node whose ComCat row names `id` (its own id or one in `ids`), or undefined. The index can lag a row
   *  whose `ids` changed, so the hit is checked against the node's rows. */
  private comcatListing(id: string): EventNode | undefined {
    const fid = this.comcat().get(id);
    const node = fid ? this.resolveLive(fid) : undefined;
    if (!node || node.state !== 'live') return undefined;
    return node.provenance.some((r) => comcatIdsNamed(r.provider, r.nativeId, r.fields).includes(id)) ? node : undefined;
  }

  /** The tombstoned node a COMCAT_LIFECYCLE_PROVIDERS report belongs to when nothing live claims it by id: its own id, or
   *  the ComCat id it names, retired with a node (ComCat deleted the event, and withdrawComcatTwins withdrew the
   *  report's row with it). Such a report is not ingested: the provider still listing a deleted id must not bring
   *  the event back, neither into the tombstoned node nor as a new one beside the other agencies' copies. */
  private retiredComcatNode(raw: RawObs): EventNode | undefined {
    if (!COMCAT_LIFECYCLE_PROVIDERS.has(raw.provider)) return undefined;
    const id = comcatIdOf(raw.provider, raw.providerEventId);
    for (const k of [`${raw.provider}:${raw.providerEventId}`, ...(id ? [`${COMCAT_PROVIDER}:${id}`] : [])]) {
      const node = this.eventMap.get(this.retired.get(k) ?? '');
      if (node?.state === 'tombstoned') return node;
    }
    return undefined;
  }

  /** A COMCAT_LIFECYCLE_PROVIDERS report `node` must not take: the node is tombstoned (ComCat deleted the event), or it
   *  held this very report once and lost it to a ComCat delete (withdrawComcatTwins; no other path withdraws such a
   *  row), while other agencies keep the node live. */
  private static withdrawnFrom(node: EventNode, raw: RawObs): boolean {
    if (node.state === 'tombstoned') return true;
    const key = `${raw.provider}:${raw.providerEventId}`;
    return node.aliases.includes(key) && !node.provenance.some((r) => r.provider === raw.provider && r.nativeId === raw.providerEventId);
  }

  /** A fresh feed id for a report findExisting could not place, registered under its alias. */
  private mintId(raw: RawObs): string {
    let fid = deterministicFeedId(raw.eventTimeMs, raw.lat, raw.lon);
    for (let salt = 1; this.eventMap.has(fid); salt++) {
      fid = deterministicFeedId(raw.eventTimeMs, raw.lat, raw.lon, salt);
    }
    this.alias.set(`${raw.provider}:${raw.providerEventId}`, fid);
    return fid;
  }

  /** The live node behind a feed id. The alias map only ever points at live nodes (it is
   *  re-pointed on merge and rebuilt from live nodes per run), so a superseded hit cannot
   *  happen; should one ever surface, follow the chain rather than grow a retired node. */
  private resolveLive(fid: string): EventNode | undefined {
    let node = this.eventMap.get(fid);
    for (let hops = 0; node && node.state === 'superseded' && node.supersededBy && hops < MERGE_MAX_ROUNDS; hops++) {
      const next = this.eventMap.get(node.supersededBy);
      if (!next) break;
      node = next;
    }
    return node;
  }

  /** A stored row's update stamp as the rules read it: none when it lies after stampNowMs (admit.ts usableStamp). Rows
   *  stored before admission checked stamps keep theirs. */
  private stampOf(row: ProvenanceRow): number | null {
    return usableStamp(row.providerUpdatedMs, this.stampNowMs);
  }

  private makeRow(raw: RawObs): ProvenanceRow {
    const c = this.cfg.get(raw.provider);
    return {
      provider: raw.provider,
      nativeId: raw.providerEventId,
      eventTimeMs: raw.eventTimeMs,
      mag: raw.mag,
      magType: raw.magType,
      status: raw.status,
      providerUpdatedMs: raw.providerUpdatedMs,
      lat: raw.lat,
      lon: raw.lon,
      depth: raw.depth,
      place: raw.place,
      chosen: false,
      ...rowLicense(raw, c),
      fields: raw.fields,
      ...(this.rules.sourceTrust && CLEARTEXT_PROVIDERS.has(raw.provider) ? { cleartext: true as const } : {}),
    };
  }

  /** A report or row read over plain http: of a source asked that way now, or stored when its source was. */
  private static readOverHttp(r: { provider: string; cleartext?: true }): boolean {
    return CLEARTEXT_PROVIDERS.has(r.provider) || r.cleartext === true;
  }

  /** A row that only adds to an event (config IdentityRules `cleartextAddsOnly`): one read over plain http. */
  private addsOnly(r: { provider: string; cleartext?: true }): boolean {
    return this.rules.cleartextAddsOnly && Resolver.readOverHttp(r);
  }

  /** Whether row `o` of an event is another agency's word on the quake beside `r`: another catalogue's, not read over
   *  plain http, and not the one of the two that EMSC copied from the other. A plain http source's row has EMSC's copy of
   *  it as another agency's, since the copy came over https. */
  private otherAgency(r: SourcedSolution, o: ProvenanceRow): boolean {
    if (this.addsOnly(o) || catalogueOf(o.provider) === catalogueOf(r.provider)) return false;
    return this.addsOnly(r) || (!Resolver.copyOfProvider(o, r.provider) && !Resolver.copyOfProvider(r, o.provider));
  }

  /** The rows of `node` that `r`, a row of it or its revision, is judged against: the other agencies' (otherAgency), but
   *  for those a region rule ranks behind a partner's solution (outrankedRows: OVSICORI's outside its region). */
  private witnesses(r: SourcedSolution, node: EventNode): ProvenanceRow[] {
    const behind = Resolver.outrankedRows(node.provenance);
    return node.provenance.filter((o) => !behind.has(o) && this.otherAgency(r, o));
  }

  /** `sourceTrust`: whether `raw`, a revision of the row `stored` of `node`, leaves the other agencies' rows (witnesses)
   *  behind: it matches none of them (TEMPORAL_MS, LARGE_EVENT_MAX_KM and, both magnitudes known, LARGE_EVENT_MAX_DELTA)
   *  while the stored row matched one that stands (is no stray itself) or had left them already. A stored row that matched
   *  none was joined by a wider window or an id, and may move within STRAY_MAX_KM of those that stand. A source whose row
   *  has no such row beside it moves the event freely: a row another source took away holds nobody back. ComCat's
   *  revisions always apply. applyIngest keeps the stored row of a plain http source and marks another source's new row
   *  (ProvenanceRow `stray`): it does not represent the event (outranked) nor link it to another (linkingRows; the heal's
   *  foldStrayTwins aside), until a revision of either side makes the rows match (settleStrays) or another agency reports
   *  the quake where the row now lies (findNearStray). */
  private strays(raw: RawObs, stored: ProvenanceRow, node: EventNode): boolean {
    if (!this.rules.sourceTrust || raw.provider === COMCAT_PROVIDER) return false;
    const others = this.witnesses(raw, node);
    if (others.some((o) => Resolver.matches(raw, o))) return false;
    const standing = linkingRows(others);
    if (!standing.length) return false;
    return stored.stray === true || standing.some((o) => Resolver.matches(stored, o)) || !standing.some((o) => isNear(raw, o, STRAY_MAX_KM));
  }

  private static matches(a: Solution, b: Solution): boolean {
    return isNear(a, b, LARGE_EVENT_MAX_KM) && !(a.mag != null && b.mag != null && magsApart(a.mag, b.mag, LARGE_EVENT_MAX_DELTA));
  }

  /** Lift the mark of the event's strays that match another agency's row again, or that have none beside them that stands:
   *  of an event's rows at least one always stands (of strays alone, the one stored first). */
  private settleStrays(node: EventNode): void {
    for (const r of node.provenance) {
      if (!r.stray) continue;
      const others = this.witnesses(r, node);
      if (others.some((o) => !o.stray) && !others.some((o) => Resolver.matches(r, o))) continue;
      delete r.stray;
    }
  }

  /** An https source's row ahead of a plain http one's (addsOnly), then the rows that may represent the event ahead of
   *  those that may not (outranked), then reviewed >
   *  provisional > automatic, then richer solution, then newer, then priority, then id (total order).
   *  Two rows of a NEW_ID_PER_REVISION_PROVIDERS provider in one event are two versions of its solution, and the
   *  higher id is the newer one (NRCan: 20260720.0647002, Mw' 4.73, revises 20260720.0647001, Mw' 4.84, and only the
   *  newer stays listed), so the higher id wins there; it decides only when everything before it ties, and priorities
   *  are unique, so the order stays total (PF-5h review). */
  private preferred(rows: ProvenanceRow[]): ProvenanceRow {
    const rank = (p: string): number => this.priority.get(p) ?? 9999;
    const outranked = this.outranked(rows);
    return [...rows].sort((a, b) => {
      const ct = (this.addsOnly(a) ? 1 : 0) - (this.addsOnly(b) ? 1 : 0);
      if (ct) return ct;
      const ob = (outranked.has(a) ? 1 : 0) - (outranked.has(b) ? 1 : 0);
      if (ob) return ob;
      const sr = statusRank(b.status) - statusRank(a.status);
      if (sr) return sr;
      const ri = richness(b) - richness(a);
      if (ri) return ri;
      const up = (this.stampOf(b) ?? -Infinity) - (this.stampOf(a) ?? -Infinity);
      if (up) return up;
      const pr = rank(a.provider) - rank(b.provider);
      if (pr) return pr;
      const id = a.nativeId < b.nativeId ? -1 : a.nativeId > b.nativeId ? 1 : 0;
      return a.provider === b.provider && NEW_ID_PER_REVISION_PROVIDERS.has(a.provider) ? -id : id;
    })[0]!;
  }

  /** The rows of an event that do not represent it while it holds another: an out-of-region row beside a partner's own
   *  solution (outrankedRows), an automatic row beside its reviewed twin (supersededAutomaticRows) and, with `sourceTrust`,
   *  the strays and the rows that disagree with a higher-priority source (disagreeingRows). */
  private outranked(rows: readonly ProvenanceRow[]): Set<ProvenanceRow> {
    const out = Resolver.outrankedRows(rows);
    for (const r of this.supersededAutomaticRows(rows)) out.add(r);
    if (!this.rules.sourceTrust || rows.length < 2) return out;
    for (const r of rows) if (r.stray) out.add(r);
    for (const r of this.disagreeingRows(rows.filter((r) => !out.has(r) && !this.addsOnly(r)))) out.add(r);
    return out;
  }

  /** `sourceTrust`: the rows without a magnitude, or more than REPRESENTATIVE_MAX_DM from that of a higher-priority
   *  source's row (one that does not itself disagree with a source above it). A regional agency's row inside its own
   *  authoritative region (src/authority.ts) is exempt. Among rows that agree the status still leads (preferred). */
  private disagreeingRows(rows: readonly ProvenanceRow[]): ProvenanceRow[] {
    const rank = (r: ProvenanceRow): number => this.priority.get(r.provider) ?? 9999;
    const trusted: ProvenanceRow[] = [];
    const out: ProvenanceRow[] = [];
    for (const r of [...rows].sort((a, b) => rank(a) - rank(b))) {
      const apart = trusted.some((o) => rank(o) < rank(r) && o.mag != null && (r.mag == null || magsApart(o.mag, r.mag, REPRESENTATIVE_MAX_DM)));
      const atHome = regionalProvider(r.provider) && !outsideAuthority([r.provider], r.lat, r.lon);
      (apart && !atHome ? out : trusted).push(r);
    }
    return out;
  }

  /** The rows of an event that never represent it while it holds a partner's own solution (round 26 review): a
   *  REGION_RULES provider's rows outside its region, when the rule has an out-of-region window and the event holds a
   *  row of one of the window's partners that is not EMSC's copy of the provider's (copyOfProvider). OVSICORI's rows
   *  carry a status ("reviewed" / "automatic") where EMSC's and GFZ's carry none and ComCat's reads "automatic" until
   *  its review, so by status alone a window-joined OVSICORI solution (45–200 km off, magnitude up to 2.0 higher)
   *  represented the event: an EMSC-only M6.1 that OVSICORI's automatic M6.6 100 km south joined moved there, and
   *  ComCat's and GFZ's reports of the quake, 100 km from it, then minted a second event. Outside its network
   *  OVSICORI's solution is the worse one (its reviewed M8.2 for the M7.7, 135 km off). Without such a partner row (an
   *  event of OVSICORI's rows and EMSC's copies of them, or with another regional agency's) the order is as before. */
  private static outrankedRows(rows: readonly ProvenanceRow[]): Set<ProvenanceRow> {
    const out = new Set<ProvenanceRow>();
    for (const r of rows) {
      const w = Resolver.outsideRegion(r)?.window;
      if (w && rows.some((o) => o.provider !== r.provider && w.partners.has(o.provider) && !Resolver.copyOfProvider(o, r.provider))) out.add(r);
    }
    return out;
  }

  /** The automatic rows of a REVIEWED_ID_WINDOWS provider whose reviewed twin (reviewedTwin) is among `rows` (round 27):
   *  the provider's analyst replaced that solution, so it never represents the event, whatever the other rows are (an
   *  automatic solution inside OVSICORI's box of a quake outside it lies hundreds of km off). The twins are asked for only
   *  when `rows` hold two rows of such a provider. */
  private supersededAutomaticRows<T extends SourcedSolution>(rows: readonly T[]): T[] {
    const own = rows.filter((r) => REVIEWED_ID_WINDOWS.has(r.provider));
    if (own.length < 2) return [];
    const keys = new Set(own.map(rowKey));
    return own.filter((r) => {
      const twin = r.status === 'automatic' ? this.reviewedTwins().twinOf(rowKey(r)) : undefined;
      return twin !== undefined && keys.has(twin);
    });
  }

  /** `r` is EMSC's copy of `provider`'s own solution (its `auth` code maps to the provider, EMSC_AUTHORED_COPIES). */
  private static copyOfProvider(r: SourcedSolution, provider: string): boolean {
    return r.provider === EMSC_PROVIDER && EMSC_AUTHORED_COPIES.get(String(r.fields['auth'])) === provider;
  }

  private applyRepr(node: EventNode): void {
    const chosen = this.preferred(node.provenance);
    for (const r of node.provenance) r.chosen = r === chosen;
    node.eventTimeMs = chosen.eventTimeMs;
    node.lat = chosen.lat;
    node.lon = chosen.lon;
    node.depth = chosen.depth;
    node.mag = chosen.mag;
    node.magType = chosen.magType;
    node.status = chosen.status;
    node.place = chosen.place;
    node.chosenProvider = chosen.provider;
  }

  /** Re-derive a node's representative from its rows as they are now, with nothing logged and no revision: rows a
   *  caller corrected in place offline (src/row-normalize.ts). */
  rederive(node: EventNode): void {
    this.reposition(node);
  }

  /** Re-derive the representative solution and keep the spatial index in step with it. */
  private reposition(node: EventNode): void {
    const beforeHash = node.geohash;
    // First: which row represents the event depends on its rows' twins (supersededAutomaticRows).
    this.trackReviewed(node);
    this.applyRepr(node);
    node.geohash = gridKey(node.lat, node.lon, GRID_CELL_DEG);
    if (beforeHash !== node.geohash) {
      this.deindexGeo(beforeHash, node.feedId);
      if (node.eventTimeMs >= this.hotFloor) this.indexGeo(node);
    } else if (this.geo.has(node.geohash, node.feedId)) {
      // Every change of an event's rows ends here (or in deindexGeo), so its cell holds its times as they are now.
      this.indexGeo(node);
    }
    this.budget?.update(node);
  }

  /** Whether a report gives the solution its stored row holds: ingesting it then stores nothing. */
  static solutionEqual(a: ProvenanceRow, r: RawObs): boolean {
    return (
      a.mag === r.mag &&
      a.magType === r.magType &&
      a.status === r.status &&
      a.lat === r.lat &&
      a.lon === r.lon &&
      a.depth === r.depth &&
      a.eventTimeMs === r.eventTimeMs &&
      a.place === r.place
    );
  }

  private static sig(node: EventNode): string {
    return [node.mag, node.magType, node.status, node.lat.toFixed(4), node.lon.toFixed(4), node.depth, node.chosenProvider, node.eventTimeMs, node.place].join('|');
  }

  /** Ingest a fresh observation (mints a new event if unknown). Two exceptions for a COMCAT_LIFECYCLE_PROVIDERS report
   *  (PF-5b), both changing nothing: an id ComCat deleted (retiredComcatNode), and a report that would mint beside
   *  another agency's live event (lateTwin: ±60 s, ≤ 50 km, |ΔM| ≤ 1, no row of its own provider). The regional
   *  network lists every Alaska quake once, so when it has no row in that event, its unmatched solution is most likely
   *  the same quake located differently (an automatic AEC solution 15 km from AVO's reviewed one), which the feed
   *  already shows; it is withheld (`withheld` on the result) and looked at again every run, and ComCat publishing
   *  its id joins it by id at once. */
  ingest(raw: RawObs, ingestTime: string): IngestResult {
    const byId = this.findById(raw);
    if (byId) return this.applyIngest(byId, raw, ingestTime);
    const retired = this.retiredComcatNode(raw);
    if (retired) return { node: retired, changed: false, revision: retired.revision, merges: [] };
    const near = this.findNear(raw);
    if (near) return this.applyIngest(near, raw, ingestTime);
    if (COMCAT_LIFECYCLE_PROVIDERS.has(raw.provider)) {
      const twin = this.lateTwin(raw);
      if (twin) return { node: twin.near, changed: false, revision: twin.near.revision, merges: [], withheld: { km: twin.km, dtMs: twin.dtMs } };
    }
    // A held solution (round 26) whose event retractHeld tombstoned: while it is still held it changes nothing (the
    // provider keeps listing it); once it is not (reviewed, or given a magnitude) it brings its event back.
    const held = this.retiredHeldNode(raw);
    if (held) return Resolver.heldSolution(raw) ? { node: held, changed: false, revision: held.revision, merges: [] } : this.applyIngest(held.feedId, raw, ingestTime);
    const revived = this.retiredById(raw);
    if (revived) return this.applyIngest(revived, raw, ingestTime);
    return this.applyIngest(this.mintId(raw), raw, ingestTime);
  }

  /** The tombstoned event whose own id this report carries, for a report nothing live claims (2026-11-15 audit,
   *  dedup MEDIUM 1). Within one run the alias map still holds a tombstoned node's ids, so a later located report of
   *  the id un-hides it (withdrawRow); a new Resolver builds the alias map from live nodes only, and without this the
   *  report minted a second feed id (mintId salts past the tombstoned node's identical deterministic id) while the old
   *  id, the one share links and alert deep links name, stayed deleted. The exceptions stay as they are:
   *  a COMCAT_LIFECYCLE_PROVIDERS id ComCat deleted never comes back (retiredComcatNode, checked before), a held
   *  solution keeps its tombstone while held (retiredHeldNode, checked before), and a context node of the offline
   *  re-merge (pinned or frozen) is never revived. Its ids go back on the alias map, as for any live node. */
  private retiredById(raw: RawObs): string | null {
    if (COMCAT_LIFECYCLE_PROVIDERS.has(raw.provider)) return null;
    const fid = this.retired.get(`${raw.provider}:${raw.providerEventId}`);
    const node = fid ? this.eventMap.get(fid) : undefined;
    if (!node || node.state !== 'tombstoned' || this.ctx(node)) return null;
    // ComCat restoring the id lifts what its delete withdrew with it: the COMCAT_LIFECYCLE_PROVIDERS row of the same
    // ComCat id (withdrawComcatTwins) may join again. Its alias leaves the node, so withdrawnFrom no longer refuses the
    // provider's next report of the id, which then finds the revived node through the `usgs:` id it names.
    if (raw.provider === COMCAT_PROVIDER) {
      const lifted = new Set<string>();
      for (const id of comcatIdsNamed(raw.provider, raw.providerEventId, raw.fields)) {
        for (const p of COMCAT_LIFECYCLE_PROVIDERS) {
          const native = nativeIdOfComcat(p, id);
          if (native) lifted.add(`${p}:${native}`);
        }
      }
      const gone = node.aliases.filter((a) => lifted.has(a) && !node.provenance.some((r) => `${r.provider}:${r.nativeId}` === a));
      if (gone.length) {
        node.aliases = node.aliases.filter((a) => !gone.includes(a));
        for (const a of gone) this.retired.delete(a);
      }
    }
    for (const a of node.aliases) if (!this.alias.has(a)) this.alias.set(a, node.feedId);
    return node.feedId;
  }

  /** The tombstoned event retractHeld left behind for this report's id (a REGION_RULES provider's, its node with no row
   *  left), or undefined. */
  private retiredHeldNode(raw: RawObs): EventNode | undefined {
    if (!REGION_RULES.has(raw.provider)) return undefined;
    const node = this.eventMap.get(this.retired.get(`${raw.provider}:${raw.providerEventId}`) ?? '');
    return node?.state === 'tombstoned' && node.provenance.length === 0 ? node : undefined;
  }

  /** Ingest an `updatedafter` observation as a revision ONLY — never mints a new event
   *  (H2). A revision to an event outside the loaded index is skipped, not duplicated. */
  reviseExisting(raw: RawObs, ingestTime: string): IngestResult | null {
    const fid = this.findExisting(raw);
    return fid ? this.applyIngest(fid, raw, ingestTime) : null;
  }

  /** The live event a report of a source asked over plain http may add its row to (src/cleartext.ts): the one its ids lead
   *  to, else the one the space match finds, when it holds a row of an https source. Like findExisting, it registers
   *  the report's id under what the space match found. */
  private httpsEventOf(raw: RawObs): EventNode | undefined {
    const held = (fid: string | null): EventNode | undefined => {
      const node = fid ? this.resolveLive(fid) : undefined;
      return node?.state === 'live' ? node : undefined;
    };
    const node = held(this.findById(raw)) ?? held(this.findNear(raw));
    return node?.provenance.some((r) => !Resolver.readOverHttp(r)) ? node : undefined;
  }

  /** Whether joinHttpsEvent would find an event for the report as the map is now; changes nothing. */
  findsHttpsEvent(raw: RawObs): boolean {
    const key = `${raw.provider}:${raw.providerEventId}`;
    const before = this.alias.get(key);
    const found = this.httpsEventOf(raw) !== undefined;
    if (before === undefined) this.alias.delete(key);
    else this.alias.set(key, before);
    return found;
  }

  /** Ingest a report of a source asked over plain http (src/cleartext.ts): its row joins, or revises its row in, a live
   *  event that holds a row of an https source. Never mints and never brings a retired event back; null when there is no
   *  such event, and then nothing changed. */
  joinHttpsEvent(raw: RawObs, ingestTime: string): IngestResult | null {
    const node = this.httpsEventOf(raw);
    return node ? this.applyIngest(node.feedId, raw, ingestTime) : null;
  }

  /** One-time correction (src/correction.ts), first step: `corrected` is a report the feed already holds, read again
   *  with a fixed parser (PF-5e: AFAD's times, stored 3 h early). The provider sent nothing new, so the stored row is
   *  found by its id only, and nothing happens when the id is unknown, retired or already holds this solution. When
   *  every row of the node is this provider's, the row is replaced like a revision and the node moves with it (an
   *  op:observe entry). When the node holds other providers' rows, the row joined them at its wrong time, so it leaves:
   *  withdrawn from that node (an op:tombstone entry, `raw` the old row), its id taken off the node, and placed in an
   *  event of its own at the right time (an op:observe entry). Nothing folds here: the caller corrects every row first
   *  and then runs foldAround over the events it touched, so a fold never picks a partner while that partner's own
   *  twin is still at its wrong time (AFAD 729259 and 729260, 20 s apart at one place: EMSC copied 729260, and folding
   *  in time order gave EMSC's copy to 729259). The entries come back in log order. */
  correctReport(corrected: RawObs, ingestTime: string): { raw: RawObs; result: IngestResult; op: Op }[] {
    const key = `${corrected.provider}:${corrected.providerEventId}`;
    const fid = this.alias.get(key);
    const node = fid ? this.resolveLive(fid) : undefined;
    if (!node || node.state !== 'live') return [];
    const idx = node.provenance.findIndex((r) => r.provider === corrected.provider && r.nativeId === corrected.providerEventId);
    if (idx < 0 || Resolver.solutionEqual(node.provenance[idx]!, corrected)) return [];
    if (node.provenance.every((r) => r.provider === corrected.provider)) {
      return [{ raw: corrected, result: this.applyIngest(node.feedId, corrected, ingestTime, false), op: 'observe' }];
    }
    const old = rowAsReport(node.provenance[idx]!);
    const withdrawn = this.withdrawRow(node, idx, ingestTime, false);
    node.aliases = node.aliases.filter((a) => a !== key);
    this.alias.delete(key);
    return [
      { raw: old, result: withdrawn, op: 'tombstone' },
      { raw: corrected, result: this.applyIngest(this.mintId(corrected), corrected, ingestTime), op: 'observe' },
    ];
  }

  /** One-time correction (src/correction.ts), PF-5h: `corrected` is a report the feed already holds, read again with a
   *  fixed parser that fills columns the old one missed (NRCan's magnitude, magnitude type and place) and leaves what
   *  places the event (time, location, depth) as stored. The provider sent nothing new, so the stored row is found by
   *  its id only and replaced where it is, like a revision; nothing happens when the id is unknown or retired, when the
   *  row already holds this solution, or when the re-read moves it (that is not a fill). The node's revision moves
   *  even when its representative stays another provider's row: the row is published in `feed.provenance`, and an
   *  event's place falls back to it, so every fill gets its own log line. Nothing folds here: the caller runs
   *  foldAround over the events it touched. */
  fillReport(corrected: RawObs, ingestTime: string): IngestResult | null {
    const fid = this.alias.get(`${corrected.provider}:${corrected.providerEventId}`);
    const node = fid ? this.resolveLive(fid) : undefined;
    if (!node || node.state !== 'live') return null;
    const idx = node.provenance.findIndex((r) => r.provider === corrected.provider && r.nativeId === corrected.providerEventId);
    const row = node.provenance[idx];
    if (!row || Resolver.solutionEqual(row, corrected)) return null;
    if (row.eventTimeMs !== corrected.eventTimeMs || row.lat !== corrected.lat || row.lon !== corrected.lon || row.depth !== corrected.depth) return null;
    // Our own re-read: the row stays marked, and read over plain http, as it was.
    node.provenance[idx] = { ...this.makeRow(corrected), ...(row.stray ? { stray: true as const } : {}), ...(row.cleartext ? { cleartext: true as const } : {}) };
    this.settleStrays(node);
    this.reposition(node);
    node.revision += 1;
    node.lastIngestTime = ingestTime;
    return { node, changed: true, revision: node.revision, merges: [] };
  }

  /** True when the feed already holds this provider's report of the event (found by id only) with
   *  a later update stamp than `raw`'s: `raw` is an older copy. The sweeps are issued before the
   *  live fetches (PF-5c), so a sweep's answer can predate the live query's in the same run, and
   *  applying it after the live row would roll the event back for a run. */
  isOlderThanStored(raw: RawObs): boolean {
    if (raw.providerUpdatedMs == null) return false;
    const fid = this.alias.get(`${raw.provider}:${raw.providerEventId}`);
    const node = fid ? this.resolveLive(fid) : undefined;
    const row = node?.provenance.find((r) => r.provider === raw.provider && r.nativeId === raw.providerEventId);
    const stored = row ? this.stampOf(row) : null;
    return stored != null && raw.providerUpdatedMs < stored;
  }

  /** What a report is to the feed before it is ingested, by its id alone: `new` when no event holds or held the id,
   *  `same` when its stored row gives the same solution, `revised` otherwise (another solution, or the id of a retired
   *  event or of a row withdrawn since). */
  reportKind(raw: RawObs): 'new' | 'same' | 'revised' {
    const key = `${raw.provider}:${raw.providerEventId}`;
    const fid = this.alias.get(key);
    const node = fid ? this.resolveLive(fid) : undefined;
    if (!node) return this.retired.has(key) ? 'revised' : 'new';
    const row = node.provenance.find((r) => r.provider === raw.provider && r.nativeId === raw.providerEventId);
    return row && Resolver.solutionEqual(row, raw) ? 'same' : 'revised';
  }

  /** An `updatedafter` observation from a catalog that may publish an event days after its
   *  origin (ComCat, PF-5a). A report findExisting places is a revision, exactly as in
   *  reviseExisting. An unknown one is minted, like a live report, when its origin is inside the
   *  hot window, where findExisting has just matched it by space against every live event; below
   *  the hot floor only ids match, so a mint could duplicate another provider's copy: skipped, as
   *  before. Inside the window one more check: the identity windows (±60 s / ±10 km below M5.5)
   *  leave agencies' solutions of one quake 15–20 km apart as two events, a split the live path
   *  shares; days later the other agencies' copy is all the feed shows of the quake, so a late
   *  report beside it is withheld rather than minted (lateTwin). */
  reviseOrMintInHotWindow(raw: RawObs, ingestTime: string): LateSweepOutcome {
    const fid = this.findExisting(raw);
    if (fid) return { kind: 'revised', result: this.applyIngest(fid, raw, ingestTime) };
    // The floor keeps one identity window (TEMPORAL_MS) of margin: only live events at or above
    // the hot floor are in the spatial index, so a copy of this quake less than 60 s older than
    // a row at the floor itself would be invisible to findExisting and lateTwin alike.
    if (raw.eventTimeMs < this.hotFloor + TEMPORAL_MS) return { kind: 'skipped' };
    // ComCat restoring an id it deleted: the event comes back under its own feed id (retiredById), not a second one.
    const revived = this.retiredById(raw);
    if (revived) return { kind: 'revised', result: this.applyIngest(revived, raw, ingestTime) };
    const twin = this.lateTwin(raw);
    if (twin) return { kind: 'withheld', ...twin };
    return { kind: 'minted', result: this.applyIngest(this.mintId(raw), raw, ingestTime) };
  }

  /** The live event a late report (or an unmatched COMCAT_LIFECYCLE_PROVIDERS report, see ingest) most likely duplicates,
   *  or null: within ±TEMPORAL_MS and
   *  LATE_TWIN_KM (the widest identity window, and the alerts gateway's fold window), with no row
   *  of the report's own provider (one would be a distinct event by that provider's own ids, like
   *  two small quakes seconds apart in a Southern California swarm) and, when both magnitudes are
   *  known, |ΔM| ≤ LARGE_EVENT_MAX_DELTA (a much smaller or larger event is a different one).
   *  The nearest in space wins. With `sourceTrust` only an event some agency can speak for counts: without its plain http
   *  rows and its strays it still holds a row, of a global network or of an agency inside its own region (src/authority.ts
   *  outsideAuthority); and one without a magnitude withholds no report of LATE_TWIN_MAG or more. */
  private lateTwin(raw: RawObs): { near: EventNode; km: number; dtMs: number } | null {
    let best: { near: EventNode; km: number; dtMs: number } | null = null;
    for (const fid of this.geo.near(gatherCellKeys(raw.lat, raw.lon, LATE_TWIN_KM, GRID_CELL_DEG), around(raw.eventTimeMs, TEMPORAL_MS))) {
      const node = this.eventMap.get(fid);
      if (!node || node.state !== 'live') continue;
      const dtMs = node.eventTimeMs - raw.eventTimeMs;
      if (Math.abs(dtMs) > TEMPORAL_MS) continue;
      const km = haversineKm(raw.lat, raw.lon, node.lat, node.lon);
      if (km > LATE_TWIN_KM) continue;
      if (node.provenance.some((r) => r.provider === raw.provider)) continue;
      if (raw.mag != null && node.mag != null && magsApart(raw.mag, node.mag, LARGE_EVENT_MAX_DELTA)) continue;
      if (this.rules.sourceTrust) {
        if (raw.mag != null && raw.mag >= LATE_TWIN_MAG - REID_MAG_TOLERANCE && node.mag == null) continue;
        const providers = new Set(linkingRows(node.provenance).filter((r) => !this.addsOnly(r)).map((r) => r.provider));
        if (!providers.size || outsideAuthority(providers, node.lat, node.lon)) continue;
      }
      if (!best || km < best.km || (km === best.km && node.feedId < best.near.feedId)) best = { near: node, km, dtMs };
    }
    return best;
  }

  /** `fold` false skips the fold passes after a change (correctReport; the caller folds afterwards). A report whose row
   *  is not in its event yet, while the event holds maxProviderRows rows of its provider, changes nothing and mints
   *  nothing (rowsHeld), and neither does one over its source's budget for an event day (`overBudget`; `placed`: the
   *  caller asked already). */
  private applyIngest(fid: string, raw: RawObs, ingestTime: string, fold = true, placed = false): IngestResult {
    const key = `${raw.provider}:${raw.providerEventId}`;
    let node = this.resolveLive(fid);
    // A COMCAT_LIFECYCLE_PROVIDERS report also puts the ComCat id it names on the node (PF-5b), so a later ComCat row
    // of that id, or one whose `ids` carry it under another preferred id, resolves here by alias. (A ComCat report
    // finds any COMCAT_ID_PROVIDERS row by the row's own alias as well: findById, namedKeys.)
    const comcatKey = this.comcatKeyOf(raw, node);
    if (node && COMCAT_LIFECYCLE_PROVIDERS.has(raw.provider) && Resolver.withdrawnFrom(node, raw)) return { node, changed: false, revision: node.revision, merges: [] };
    if (node && fold && this.mergePass) {
      const moved = this.rehomeCopy(node, raw, ingestTime) ?? this.rehomeStranded(node, raw, ingestTime);
      if (moved) return moved;
    }

    if (!node) {
      const row = this.makeRow(raw);
      node = {
        feedId: fid,
        aliases: comcatKey ? [key, comcatKey] : [key],
        eventTimeMs: raw.eventTimeMs,
        firstIngestTime: ingestTime,
        lastIngestTime: ingestTime,
        lat: raw.lat,
        lon: raw.lon,
        depth: raw.depth,
        mag: raw.mag,
        magType: raw.magType,
        status: raw.status,
        place: raw.place,
        chosenProvider: raw.provider,
        provenance: [row],
        revision: 1,
        firstSeenSeq: -1,
        lastSeq: -1,
        state: 'live',
        geohash: gridKey(raw.lat, raw.lon, GRID_CELL_DEG),
      };
      this.applyRepr(node);
      node.geohash = gridKey(node.lat, node.lon, GRID_CELL_DEG);
      if (!placed && this.budget && !this.budget.takes(undefined, raw)) {
        this.budget.refuse(raw);
        this.alias.delete(key);
        return { node, changed: false, revision: 0, merges: [], overBudget: true };
      }
      this.eventMap.set(fid, node);
      this.foldedInto.minted(fid);
      this.trackReviewed(node);
      this.budget?.update(node);
      if (node.eventTimeMs >= this.hotFloor) this.indexGeo(node);
      if (comcatKey && !this.alias.has(comcatKey)) this.alias.set(comcatKey, fid);
      this.indexComcat(raw, node);
      // A fresh mint already failed the gates against every neighbour, and every id it names
      // resolved nowhere, so no merge pass.
      return { node, changed: true, revision: 1, merges: [] };
    }

    const hadAlias = node.aliases.includes(key);
    const needsComcatAlias = comcatKey != null && !node.aliases.includes(comcatKey);
    const idx = node.provenance.findIndex((r) => r.provider === raw.provider && r.nativeId === raw.providerEventId);
    if (idx < 0 && this.isFull(node, raw.provider)) {
      this.rowsHeld.add(key);
      return { node, changed: false, revision: node.revision, merges: [] };
    }
    const same = idx >= 0 && Resolver.solutionEqual(node.provenance[idx]!, raw);
    const stray = idx >= 0 && !same && this.strays(raw, node.provenance[idx]!, node);
    if (stray && this.addsOnly(raw)) {
      this.movesHeld.push(`${key} of ${node.feedId}`);
      return { node, changed: false, revision: node.revision, merges: [], moveHeld: true };
    }
    if (!placed && this.budget && (!same || this.namesComcatTwin(raw, node)) && !this.budget.takes(node, raw)) {
      this.budget.refuse(raw);
      return { node, changed: false, revision: node.revision, merges: [], overBudget: true };
    }
    let structural = false;
    let rowRevised = false;
    if (idx < 0) {
      this.rowsHeld.delete(key);
      node.provenance.push(this.makeRow(raw));
      structural = true;
    } else if (same) {
      // Unchanged re-report: a pure no-op — no unlogged mutation, replay stays
      // reproducible from the log and cold partitions stay byte-stable (M2).
      if (!hadAlias || needsComcatAlias) {
        if (!hadAlias) node.aliases.push(key);
        structural = true;
      } else if (this.namesComcatTwin(raw, node)) {
        // Same solution, but ComCat's `ids` now carry the id of an AEC report that minted its own event: store the
        // row (its `ids` changed) and let foldComcatTwins join the two (PF-5b).
        node.provenance[idx] = { ...this.makeRow(raw), ...(node.provenance[idx]!.stray ? { stray: true as const } : {}) };
        structural = true;
      } else if (node.provenance[idx]!.cleartext && !CLEARTEXT_PROVIDERS.has(raw.provider)) {
        // The source is asked over https now and gives the solution stored from plain http: the row counts in full.
        node.provenance[idx] = { ...this.makeRow(raw), ...(node.provenance[idx]!.stray ? { stray: true as const } : {}) };
        rowRevised = true;
      } else {
        return { node, changed: false, revision: node.revision, merges: [] };
      }
    } else {
      const before = node.provenance[idx]!;
      const row = this.makeRow(raw);
      if (stray) {
        row.stray = true;
        this.strayIds?.add(node.feedId);
        if (!before.stray) this.strayed.push(`${key} of ${node.feedId}: ${haversineKm(before.lat, before.lon, row.lat, row.lon).toFixed(0)} km, ${(Math.abs(before.eventTimeMs - row.eventTimeMs) / 1000).toFixed(0)} s from its last solution, M${before.mag ?? '?'} -> M${row.mag ?? '?'}`);
      }
      node.provenance[idx] = row;
      rowRevised = true;
    }
    this.settleStrays(node);
    if (!hadAlias && !node.aliases.includes(key)) node.aliases.push(key);
    if (comcatKey && needsComcatAlias) {
      node.aliases.push(comcatKey);
      structural = true;
    }
    if (comcatKey && !this.alias.has(comcatKey)) this.alias.set(comcatKey, node.feedId);
    this.indexComcat(raw, node);

    // A live observation to a retired event un-hides it (design §8.6) — a tombstoned one by
    // design; a superseded one only on the cannot-happen path resolveLive() describes.
    const unhidden = node.state !== 'live';
    if (unhidden) {
      node.state = 'live';
      if (node.supersededBy) this.foldedInto.delete(node.supersededBy, node.feedId);
      delete node.supersededBy;
    }

    const beforeSig = Resolver.sig(node);
    this.reposition(node);
    // A retired node left the spatial index; back on the map it must be findable again.
    if (unhidden && node.eventTimeMs >= this.hotFloor) this.indexGeo(node);

    if (structural || unhidden || Resolver.sig(node) !== beforeSig) {
      node.revision += 1;
      node.lastIngestTime = ingestTime;
      if (!fold) return { node, changed: true, revision: node.revision, merges: [] };
      const merges = new Folds();
      const survivor = this.mergeAround(this.foldComcatTwins(node, ingestTime, merges), ingestTime, merges);
      return { node: survivor, changed: true, revision: survivor.revision, merges: merges.list };
    }
    // A revision of a row that represents nothing: the event is unchanged, the row is not (rowOnly).
    return { node, changed: false, revision: node.revision, merges: [], ...(rowRevised ? { rowOnly: true } : {}) };
  }

  /** FEED-2: EMSC's copy of an agency's solution (authoredCopy) that copies no other row of its event, while another
   *  live event holds the agency row it copies. EMSC sometimes points an event id at another agency event (2026-10-03,
   *  Valencia: EMSC 20261003_0000060 copied IGN es2026tiyjb at 05:09:14, then es2026tiyjg at 05:09:28, then
   *  es2026tiyil at 05:08:31); left where it joined, the row carries its event to the other quake's solution while the
   *  agency's own row of that quake stands beside it as a second event, and the quake the event was vanishes from the
   *  map. Such a report (a revision, or an unchanged report of a row left in the wrong event before this rule) of a row
   *  stored in an event with other rows, none of which it copies, moves the row to the event holding the agency row it
   *  copies (the nearest such row): it leaves its event (an op:tombstone line with a reason, its id taken off the
   *  event, which re-derives its solution from the rows left and may fold) and joins that event like any report.
   *  When no live event holds that agency row yet, the report is applied where it stands, as before; the next run,
   *  which lists it again, or rehomeMisplacedCopies moves it once the agency's row is in. (Holding such a revision
   *  back instead was measured and dropped: where the feed's agency row lags EMSC's copy, the held event kept the old
   *  solution and other agencies' reports of the quake no longer joined it.) A report that copies a row of its event,
   *  or a row alone in its event (the merge pass folds that event into the agency's), stays as before. Only on the
   *  logged path (fold, merge pass on): backfill and onboard write no log line. null when the report is none of these. */
  private rehomeCopy(node: EventNode, raw: RawObs, ingestTime: string): IngestResult | null {
    if (raw.provider !== EMSC_PROVIDER || !Resolver.copyCode(raw)) return null;
    const idx = node.provenance.findIndex((r) => r.provider === raw.provider && r.nativeId === raw.providerEventId);
    const stored = node.provenance[idx];
    if (!stored) return null;
    const others = node.provenance.filter((_, i) => i !== idx);
    if (!others.length || others.some((r) => Resolver.authoredCopy(raw, r))) return null;
    const home = this.copyHome(raw, node);
    // A full event takes no further row, nor does one on a day where the source is over its budget, so the copy stays
    // where it is stored.
    if (!home || this.isFull(home.node, raw.provider) || (this.budget && !this.budget.takes(home.node, raw))) return null;
    const key = `${raw.provider}:${raw.providerEventId}`;
    const old = rowAsReport(stored);
    const copied = home.row;
    node.aliases = node.aliases.filter((a) => a !== key);
    this.alias.delete(key);
    const from = this.withdrawRow(node, idx, ingestTime);
    const to = this.applyIngest(home.node.feedId, raw, ingestTime, true, true);
    // The row's id now resolves to its new event, in this run too: the revision sweep's copy of the same report, which
    // comes after the live one, must find the row by id (isOlderThanStored, findById), not by space, where a nearer
    // event could take it and the row would stand in two events.
    this.alias.set(key, to.node.feedId);
    const reason = `${REHOMED_REASON_PREFIX} EMSC ${raw.providerEventId} (auth ${String(raw.fields['auth'])}) copies ${copied.provider} ${copied.nativeId}, held by ${to.node.feedId}`;
    this.rehomedCopies.push(`emsc:${raw.providerEventId} ${node.feedId} -> ${to.node.feedId} (${copied.provider}:${copied.nativeId})`);
    return { ...to, rehomed: { from, old, reason } };
  }

  /** The EMSC re-point guard (round 14, config EMSC_STRANDED_MIN_DT_MS): `raw`, an unchanged report of an EMSC row that
   *  rehomeCopy does not move (copyCode null: no copy code, or one of EMSC_COPIES_KEPT_IN_PLACE), stored in `node` with
   *  other rows, moves to another live event when it is stranded there:
   *  one quake with none of the node's other rows (sameQuakeRow both ways), more than EMSC_STRANDED_MIN_DT_MS from
   *  every one of them, and placed by the first-sight identity windows in another live event (repointHome) that holds a
   *  row it is one quake with. Same lines and alias handling as rehomeCopy. Only on the logged path (fold, merge pass
   *  on). null when the report is none of these. */
  private rehomeStranded(node: EventNode, raw: RawObs, ingestTime: string): IngestResult | null {
    if (raw.provider !== EMSC_PROVIDER || Resolver.copyCode(raw)) return null;
    const idx = node.provenance.findIndex((r) => r.provider === raw.provider && r.nativeId === raw.providerEventId);
    const stored = node.provenance[idx];
    if (!stored || !Resolver.solutionEqual(stored, raw)) return null;
    const others = node.provenance.filter((_, i) => i !== idx);
    if (!others.length || !others.every((r) => Math.abs(r.eventTimeMs - raw.eventTimeMs) > EMSC_STRANDED_MIN_DT_MS)) return null;
    if (others.some((r) => this.sameQuakeRow(raw, r) || this.sameQuakeRow(rowAsReport(r), stored))) return null;
    const home = this.repointHome(raw, node);
    if (!home || this.isFull(home, raw.provider) || (this.budget && !this.budget.takes(home, raw)) || !home.provenance.some((r) => this.sameQuakeRow(raw, r))) return null;
    const key = `${raw.provider}:${raw.providerEventId}`;
    const old = rowAsReport(stored);
    node.aliases = node.aliases.filter((a) => a !== key);
    this.alias.delete(key);
    const from = this.withdrawRow(node, idx, ingestTime);
    const to = this.applyIngest(home.feedId, raw, ingestTime, true, true);
    this.alias.set(key, to.node.feedId);
    const dt = minOf(others.map((r) => Math.abs(r.eventTimeMs - raw.eventTimeMs)))! / 1000;
    const reason = `${REHOMED_REASON_PREFIX} EMSC ${raw.providerEventId} re-pointed, ${dt.toFixed(1)} s or more from every other row of ${node.feedId}; one quake with ${to.node.feedId}`;
    this.rehomedStranded.push(`emsc:${raw.providerEventId} ${node.feedId} -> ${to.node.feedId} (${dt.toFixed(1)} s)`);
    return { ...to, rehomed: { from, old, reason } };
  }

  /** Whether `raw` and the row `r` are one quake by the rules that put rows in one event: an authored copy, the same
   *  solution, the identity windows, or the moderate-event window (outside dense cells, another provider, not one the
   *  moderate-event window leaves out). */
  private sameQuakeRow(raw: RawObs, r: ProvenanceRow): boolean {
    if (Resolver.authoredCopy(raw, r) || Resolver.sameSolution(raw, r)) return true;
    const d = haversineKm(raw.lat, raw.lon, r.lat, r.lon);
    const dense = this.isDense(raw.lat, raw.lon);
    if (!this.reject(raw, r, d, dense)) return true;
    if (dense || raw.provider === r.provider) return false;
    return Resolver.moderateProviders([raw.provider], [r.provider]) && !this.rejectModerate(raw, r, d);
  }

  /** The live event other than `from` the first-sight identity windows place `raw` in (findNear's first step: the
   *  nearest event within the windows, no other id of the report's provider, a shared id in a dense cell), or null. */
  private repointHome(raw: RawObs, from: EventNode): EventNode | null {
    if (raw.eventTimeMs < this.hotFloor) return null;
    const dense = this.isDense(raw.lat, raw.lon);
    let best: EventNode | null = null;
    let bestKm = Infinity;
    for (const fid of this.candidates(raw, around(raw.eventTimeMs, TEMPORAL_MS))) {
      const node = this.eventMap.get(fid);
      if (!node || node.state !== 'live' || node === from || this.ctx(node)) continue;
      const d = haversineKm(raw.lat, raw.lon, node.lat, node.lon);
      if (this.reject(raw, node, d, dense)) continue;
      if (Resolver.lifecycleLocationBlocks([raw], raw, node.provenance, node)) continue;
      if (this.sameProviderDistinct(raw, node)) continue;
      if (dense && !this.sharesIdentity(raw, node)) continue;
      if (d < bestKm || (d === bestKm && best && node.feedId < best.feedId)) {
        best = node;
        bestKm = d;
      }
    }
    return best;
  }

  /** The guard's every-run pass (heal.ts runFeedSideSteps): each EMSC row that is not an authored copy, in a live event
   *  of the hot window with other rows all more than EMSC_STRANDED_MIN_DT_MS from it, is presented again as its own
   *  unchanged report, so rehomeStranded moves it when it is stranded (rows older than the live query's lookback, which
   *  no listing presents again). Event-time order, then feed id and native id, so the lines replay. A no-op when nothing
   *  is stranded, or when merge=false. */
  rehomeStrandedRows(ingestTime: string): { raw: RawObs; result: IngestResult }[] {
    const out: { raw: RawObs; result: IngestResult }[] = [];
    if (!this.mergePass) return out;
    const far = (row: ProvenanceRow, node: EventNode): boolean =>
      node.provenance.every((o) => o === row || Math.abs(o.eventTimeMs - row.eventTimeMs) > EMSC_STRANDED_MIN_DT_MS);
    const pick = (node: EventNode): ProvenanceRow[] =>
      node.provenance.filter((r) => r.provider === EMSC_PROVIDER && !Resolver.copyCode(r) && far(r, node));
    const nodes = [...this.eventMap.values()]
      .filter((n) => n.state === 'live' && n.eventTimeMs >= this.hotFloor && n.provenance.length > 1 && !this.ctx(n) && pick(n).length > 0)
      .sort((a, b) => a.eventTimeMs - b.eventTimeMs || (a.feedId < b.feedId ? -1 : a.feedId > b.feedId ? 1 : 0));
    for (const node of nodes) {
      for (const row of pick(node).sort((a, b) => (a.nativeId < b.nativeId ? -1 : a.nativeId > b.nativeId ? 1 : 0))) {
        if (node.state !== 'live' || !node.provenance.includes(row)) break;
        const raw = rowAsReport(row);
        const result = this.applyIngest(node.feedId, raw, ingestTime);
        if (result.rehomed) out.push({ raw, result });
      }
    }
    return out;
  }

  /** FEED-2, every run (heal.ts runFeedSideSteps): each EMSC copy in a live event of the hot window that holds other
   *  rows, none of which it copies, is presented again as its own unchanged report, so rehomeCopy moves it to the event
   *  holding the agency row it copies (rows left in the wrong event before the rule, and rows older than the live
   *  query's lookback, which no listing presents again). Event-time order, then feed id and native id, so the lines
   *  replay. A no-op when nothing is misplaced, or when merge=false. */
  rehomeMisplacedCopies(ingestTime: string): { raw: RawObs; result: IngestResult }[] {
    const out: { raw: RawObs; result: IngestResult }[] = [];
    if (!this.mergePass) return out;
    const nodes = [...this.eventMap.values()]
      .filter((n) => n.state === 'live' && n.eventTimeMs >= this.hotFloor && n.provenance.length > 1 && !this.ctx(n) && n.provenance.some((r) => r.provider === EMSC_PROVIDER && Resolver.copyCode(r)))
      .sort((a, b) => a.eventTimeMs - b.eventTimeMs || (a.feedId < b.feedId ? -1 : a.feedId > b.feedId ? 1 : 0));
    for (const node of nodes) {
      const copies = node.provenance
        .filter((r) => r.provider === EMSC_PROVIDER && Resolver.copyCode(r) && !node.provenance.some((o) => o !== r && Resolver.authoredCopy(r, o)))
        .sort((a, b) => (a.nativeId < b.nativeId ? -1 : a.nativeId > b.nativeId ? 1 : 0));
      for (const row of copies) {
        if (node.state !== 'live' || !node.provenance.includes(row)) break;
        const raw = rowAsReport(row);
        const result = this.applyIngest(node.feedId, raw, ingestTime);
        if (result.rehomed) out.push({ raw, result });
      }
    }
    return out;
  }

  /** The EMSC `auth` code of a report when it names an agency or a ComCat network whose copies count (authoredCopy) and
   *  move to the row they copy (rehomeCopy; not EMSC_COPIES_KEPT_IN_PLACE). */
  private static copyCode(raw: SourcedSolution): string | null {
    const auth = raw.fields['auth'];
    if (typeof auth !== 'string' || EMSC_COPIES_KEPT_IN_PLACE.has(auth)) return null;
    return EMSC_AUTHORED_COPIES.has(auth) || EMSC_COMCAT_NETWORK_COPIES.has(auth) ? auth : null;
  }

  /** The live event other than `from` holding a row `copy` is an authored copy of (the nearest row, then the smaller
   *  feed id) and taking `copy` (no EMSC row of another id that is another solution), or null. Searched within
   *  LATE_TWIN_KM of the copy, the widest identity window, among the hot window's events. */
  private copyHome(copy: RawObs, from: EventNode): { node: EventNode; row: ProvenanceRow } | null {
    let best: { node: EventNode; row: ProvenanceRow; km: number } | null = null;
    for (const fid of this.geo.near(gatherCellKeys(copy.lat, copy.lon, LATE_TWIN_KM, GRID_CELL_DEG), around(copy.eventTimeMs, REID_DT_MS))) {
      const node = this.eventMap.get(fid);
      if (!node || node.state !== 'live' || node === from || this.ctx(node)) continue;
      for (const row of linkingRows(node.provenance)) {
        if (row.provider === EMSC_PROVIDER || !Resolver.authoredCopy(copy, row)) continue;
        const km = haversineKm(copy.lat, copy.lon, row.lat, row.lon);
        if (best && (km > best.km || (km === best.km && node.feedId >= best.node.feedId))) continue;
        if (this.sameProviderDistinct(copy, node)) continue;
        best = { node, row, km };
      }
    }
    return best;
  }

  /** A ComCat report whose ids name a COMCAT_ID_PROVIDERS report held by another live node, or (round 15) ComCat's own
   *  row of another id of its event held by another live event (comcatSibling), that foldComcatTwins may join to
   *  `node` (merge pass on only). */
  private namesComcatTwin(raw: RawObs, node: EventNode): boolean {
    if (!this.mergePass) return false;
    for (const id of comcatIdsNamed(raw.provider, raw.providerEventId, raw.fields)) {
      for (const p of COMCAT_ID_PROVIDERS) {
        const native = nativeIdOfComcat(p, id);
        const fid = native ? this.alias.get(`${p}:${native}`) : undefined;
        const other = fid ? this.resolveLive(fid) : undefined;
        if (!other || other === node || other.state !== 'live') continue;
        if (other.provenance.some((r) => r.provider === p && r.nativeId === native && this.comcatClaimFits(raw, r)) && !this.nodesDistinct(node, other)) return true;
      }
      if (raw.provider === COMCAT_PROVIDER && id !== raw.providerEventId) {
        const other = this.comcatSibling(node, id);
        // Judged with the report in place of its stored row: its `ids` are what changed.
        const after = { ...node, provenance: node.provenance.map((r) => (r.provider === raw.provider && r.nativeId === raw.providerEventId ? this.makeRow(raw) : r)) };
        if (other && !this.nodesDistinct(after, other)) return true;
      }
    }
    return false;
  }

  /** Round 15: the live event other than `node` holding ComCat's own row of `id`, another id of a ComCat event a ComCat
   *  row of `node` lists in its `ids`, when both events are inside the hot window; else undefined. ComCat publishes one
   *  quake under several ids when several networks located it, and associates them into one event later: the event's
   *  `ids` then list every id (nn00925220 lists uu80158431 and us6000tzcn), while the feed may already hold an id as an
   *  event of its own, minted before the association (Utah's automatic uu80158431, 148 km and 22.9 s from Nevada's
   *  reviewed nn00925220, 2026-10-03). ComCat's `ids` are authoritative for ComCat's own rows. */
  private comcatSibling(node: EventNode, id: string): EventNode | undefined {
    if (node.eventTimeMs < this.hotFloor) return undefined;
    const fid = this.alias.get(`${COMCAT_PROVIDER}:${id}`);
    const other = fid ? this.resolveLive(fid) : undefined;
    if (!other || other === node || other.state !== 'live' || other.eventTimeMs < this.hotFloor) return undefined;
    return other.provenance.some((r) => r.provider === COMCAT_PROVIDER && r.nativeId === id) ? other : undefined;
  }

  /** Keep the ComCat index (once built) in step with a ComCat report that landed in `node`. */
  private indexComcat(raw: RawObs, node: EventNode): void {
    if (!this.comcatIndex) return;
    for (const id of comcatIdsNamed(raw.provider, raw.providerEventId, raw.fields)) this.comcatIndex.set(id, node.feedId);
  }

  /** PF-5b: fold into `node` every live node that is the same event by exact ComCat id — one holds a
   *  COMCAT_ID_PROVIDERS row whose ComCat id (comcatIdOf) a ComCat row of the other names (its own id or one in
   *  `ids`) — unless a provider present in both under distinct ids says otherwise (nodesDistinct). Exact identity, so
   *  neither the proximity windows nor the dense-cell rule apply: an automatic AEC solution can sit tens of km from the
   *  solution ComCat prefers. It heals the one split first sight cannot prevent: ComCat listing the AEC id in a node's
   *  `ids` only after the AEC report had minted its own node (and, once, the NCEDC / SCEDC events minted beside
   *  ComCat's copy before PF-5d: foldExactIdTwins). Since round 15 also a live event holding ComCat's own row of
   *  another id of the same ComCat event (comcatSibling: a ComCat row of one lists the other's ComCat id in `ids`), both
   *  inside the hot window. `hotOnly` (the heal): every fold needs both events inside the hot window. Bounded like
   *  mergeAround; off when merge=false. */
  private foldComcatTwins(node: EventNode, ingestTime: string, merges: Folds, hotOnly = false): EventNode {
    if (!this.mergePass) return node;
    let cur = node;
    for (let round = 0; round < MERGE_MAX_ROUNDS && cur.state === 'live'; round++) {
      const twin = this.comcatTwin(cur, hotOnly);
      if (!twin) break;
      cur = this.mergeNodes(cur, twin.node, twin.reason, ingestTime, merges);
    }
    return cur;
  }

  /** The first live node linked to `node` by an exact ComCat id (foldComcatTwins), with its op:merge reason. */
  private comcatTwin(node: EventNode, hotOnly = false): { node: EventNode; reason: string } | null {
    if (hotOnly && node.eventTimeMs < this.hotFloor) return null;
    const seen = new Set<string>([node.feedId]);
    const consider = (fid: string | undefined, id: string): { node: EventNode; reason: string } | null => {
      const other = fid ? this.resolveLive(fid) : undefined;
      if (!other || other.state !== 'live' || seen.has(other.feedId)) return null;
      if (hotOnly && other.eventTimeMs < this.hotFloor) return null;
      if (this.contextBlocks(node, other)) return null;
      seen.add(other.feedId);
      const link = this.comcatLink(node, other, id) ?? this.comcatLink(other, node, id);
      if (!link || this.nodesDistinct(node, other)) return null;
      return { node: other, reason: `exact id: ComCat ${link} names ${id}, the id of the ${Resolver.comcatHolder(node, other, id)} report` };
    };
    for (const r of node.provenance) {
      const own = comcatIdOf(r.provider, r.nativeId);
      if (own) {
        const hit = consider(this.alias.get(`${COMCAT_PROVIDER}:${own}`), own) ?? consider(this.comcat().get(own), own);
        if (hit) return hit;
      }
      for (const id of comcatIdsNamed(r.provider, r.nativeId, r.fields)) {
        for (const p of COMCAT_ID_PROVIDERS) {
          const native = nativeIdOfComcat(p, id);
          const hit = native ? consider(this.alias.get(`${p}:${native}`), id) : null;
          if (hit) return hit;
        }
        if (r.provider === COMCAT_PROVIDER && id !== r.nativeId) {
          const other = this.comcatSibling(node, id);
          if (other && !this.contextBlocks(node, other) && !this.nodesDistinct(node, other)) {
            return { node: other, reason: `exact id: ComCat ${r.nativeId} lists ${id}, ComCat's own row of the other event` };
          }
        }
      }
    }
    return null;
  }

  /** The native id of `lister`'s ComCat row that names `id` while `holder` holds a COMCAT_ID_PROVIDERS row of the
   *  ComCat id `id` that fits it (comcatClaimFits), or null. */
  private comcatLink(holder: EventNode, lister: EventNode, id: string): string | null {
    const held = holder.provenance.filter((r) => comcatIdOf(r.provider, r.nativeId) === id);
    if (!held.length) return null;
    return lister.provenance.find((r) => comcatIdsNamed(r.provider, r.nativeId, r.fields).includes(id) && held.some((h) => this.comcatClaimFits(h, r)))?.nativeId ?? null;
  }

  private static comcatHolder(a: EventNode, b: EventNode, id: string): string {
    return [...a.provenance, ...b.provenance].find((r) => comcatIdOf(r.provider, r.nativeId) === id)?.provider ?? 'aec';
  }

  /** Upstream delete signal for one provider's contribution. Drops that provenance row;
   *  tombstones the event if no provider is left, else recomputes the preferred solution.
   *  Never mints — a delete for an unknown event is a no-op. */
  tombstoneProvider(raw: RawObs, ingestTime: string): IngestResult | null {
    const fid = this.findExisting(raw);
    if (!fid) return null;
    const node = this.eventMap.get(fid);
    if (!node || node.state !== 'live') return null;
    const idx = node.provenance.findIndex((r) => r.provider === raw.provider && r.nativeId === raw.providerEventId);
    if (idx < 0) return null;
    return this.withdrawRow(node, idx, ingestTime);
  }

  /** PF-5b: a ComCat delete (the usgs `includedeleted` sweep) also withdraws the COMCAT_LIFECYCLE_PROVIDERS rows of the
   *  same id: AEC's id is the ComCat id, and AEC is where an `ak` delete comes from (NCEDC and SCEDC withdraw their own
   *  rows by zeroing them, withdrawZeroed). Found by id only (the provider's own
   *  alias), never mints; the node is tombstoned when no row is left, else re-derives its solution, like
   *  tombstoneProvider. A later report of the id from the same provider changes nothing (withdrawnFrom,
   *  retiredComcatNode), so a file that keeps listing a deleted id cannot bring the event back. Each entry's `raw` is
   *  the withdrawn row as a report: what its op:tombstone line records and what a replay feeds back to
   *  tombstoneProvider. Idempotent: a repeated delete finds no row. */
  withdrawComcatTwins(raw: RawObs, ingestTime: string): { raw: RawObs; result: IngestResult }[] {
    if (raw.provider !== COMCAT_PROVIDER) return [];
    const out: { raw: RawObs; result: IngestResult }[] = [];
    for (const p of [...COMCAT_LIFECYCLE_PROVIDERS].sort()) {
      const native = nativeIdOfComcat(p, raw.providerEventId);
      const fid = native ? this.alias.get(`${p}:${native}`) : undefined;
      const node = fid ? this.resolveLive(fid) : undefined;
      if (!node || node.state !== 'live') continue;
      const idx = node.provenance.findIndex((r) => r.provider === p && r.nativeId === native);
      if (idx < 0) continue;
      const withdrawn = rowAsReport(node.provenance[idx]!);
      out.push({ raw: withdrawn, result: this.withdrawRow(node, idx, ingestTime) });
    }
    return out;
  }

  /** A provider's own withdrawal by zeroing: SCEDC and NCEDC retract an event (deleted, or
   *  folded into another of their ids) by re-publishing its id with no location — exactly lat 0 /
   *  lon 0 with magnitude 0 or none (quality.ts `isCoordinateless`, magType `un` / `MU`). They have
   *  no `includedeleted` sweep, so this is the only delete signal they send (2026-07..09: nine ids
   *  located first and zeroed later, none ever located again). The ingest screen keeps such a
   *  report off the map; for an id the feed already holds it withdraws that provider's row
   *  exactly like tombstoneProvider does for an upstream delete (the node is tombstoned when no
   *  row is left, else re-derives its solution). Found by id only — the provider's own id through
   *  the alias map, never the spatial match (a report at 0,0 has no position to match on) — and
   *  never mints, so an unknown placeholder stays a no-op and changes nothing. null when the
   *  report is not coordinate-less, the id is unknown, or its row is already gone (idempotent).
   *  A later located report of the same id un-hides the node, as after any tombstone. */
  withdrawZeroed(raw: RawObs, ingestTime: string): IngestResult | null {
    if (!isCoordinateless(raw)) return null;
    const fid = this.alias.get(`${raw.provider}:${raw.providerEventId}`);
    if (!fid) return null;
    const node = this.resolveLive(fid);
    if (!node || node.state !== 'live') return null;
    const idx = node.provenance.findIndex((r) => r.provider === raw.provider && r.nativeId === raw.providerEventId);
    if (idx < 0) return null;
    return this.withdrawRow(node, idx, ingestTime);
  }

  /** FEED-5: withdraw every preliminary row (preliminary.ts `isPreliminary`, Mexico's SSN) whose reviewed solution is
   *  known: a live row or one of `reports` (the run's answers, not applied yet), of the same provider under another id,
   *  origin within 60 s and position within 150 km. aggregate calls it before the reports of plain http sources join
   *  (src/cleartext.ts), since an event that still holds the preliminary row takes no other id of its source. Same path
   *  as an upstream delete (the event is tombstoned when no row is left, else re-derives its solution and runs the merge
   *  pass). Only events at or after `floorMs` (the first day the manifest does not call frozen), so a frozen day never
   *  changes. Idempotent; deterministic order (event time, feed id, then row), so the log lines replay through
   *  tombstoneProvider. Each entry's `raw` is the withdrawn row as a report, `by` the superseding id. */
  withdrawSupersededPreliminaries(floorMs: number, ingestTime: string, reports: readonly RawObs[] = []): { raw: RawObs; result: IngestResult; by: string }[] {
    const out: { raw: RawObs; result: IngestResult; by: string }[] = [];
    const live = [...this.eventMap.values()].filter((n) => n.state === 'live');
    const finals = finalsIndex<ProvenanceRow | RawObs>([...live.flatMap((n) => n.provenance), ...reports]);
    if (!finals.length) return out;
    const nodes = live
      .filter((n) => n.eventTimeMs >= floorMs && n.provenance.some(isPreliminary))
      .sort((a, b) => a.eventTimeMs - b.eventTimeMs || (a.feedId < b.feedId ? -1 : a.feedId > b.feedId ? 1 : 0));
    for (const node of nodes) {
      const rows = node.provenance.filter(isPreliminary).sort((a, b) => (a.nativeId < b.nativeId ? -1 : a.nativeId > b.nativeId ? 1 : 0));
      for (const row of rows) {
        if (node.state !== 'live') break;
        // A reviewed report under the row's own id is a revision of it.
        const final = supersedingFinal(row, finals.filter((f) => nativeIdOf(f) !== row.nativeId));
        if (!final) continue;
        const idx = node.provenance.indexOf(row);
        if (idx < 0) continue;
        out.push({ raw: rowAsReport(row), result: this.withdrawRow(node, idx, ingestTime), by: nativeIdOf(final) });
      }
    }
    return out;
  }

  /** The feed's own retraction of coordinate-less rows (quality.ts `isCoordinateless`: exactly
   *  lat 0 / lon 0 with magnitude 0 or none — NCEDC's unlocated placeholders), through the same
   *  path as an upstream delete: the row leaves its live node, a node left with no row is
   *  tombstoned (the summaries and the Pages day files carry it only as a non-live marker, for
   *  48 h), one with other rows re-derives its solution. Ingest drops such reports at the door
   *  (a zeroed report of a KNOWN id withdraws that row through withdrawZeroed instead of
   *  replacing it), so this only clears what was published before the rule; it is idempotent
   *  (a retired node is never revisited). Deterministic order (event time, feed id, then row),
   *  so the log lines replay. Each entry's `raw` is the withdrawn row as a report — what the
   *  op:tombstone line records and what a replay feeds back to tombstoneProvider. */
  retractCoordinateless(ingestTime: string): { raw: RawObs; result: IngestResult }[] {
    const out: { raw: RawObs; result: IngestResult }[] = [];
    const nodes = [...this.eventMap.values()]
      .filter((n) => n.state === 'live' && n.provenance.some(isCoordinateless))
      .sort((a, b) => a.eventTimeMs - b.eventTimeMs || (a.feedId < b.feedId ? -1 : a.feedId > b.feedId ? 1 : 0));
    for (const node of nodes) {
      const rows = node.provenance
        .filter(isCoordinateless)
        .sort((a, b) => (a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : 0) || (a.nativeId < b.nativeId ? -1 : a.nativeId > b.nativeId ? 1 : 0));
      for (const row of rows) {
        // A fold triggered by an earlier withdrawal can retire this node; its rows then live on
        // the survivor, which the next retraction pass (the next run) clears.
        if (node.state !== 'live') break;
        const idx = node.provenance.indexOf(row);
        if (idx < 0) continue;
        out.push({ raw: rowAsReport(row), result: this.withdrawRow(node, idx, ingestTime) });
      }
    }
    return out;
  }

  /** Round 26 (config REGION_RULES `hold`), every run (heal.ts runFeedSideSteps, after the heal): each live event of the
   *  hot window whose rows are all held solutions (heldSolution: a regional agency's solution outside its own region,
   *  automatic or without a magnitude) and that has no neighbour the merge pass may fold it with leaves the live set:
   *  its rows are withdrawn (one op:tombstone line each, HELD_REASON) and it is tombstoned. Such a solution then joins
   *  an event that takes it when it is reported again (findNear), stays out while it is still held, and brings its
   *  event back once it is not (ingest). A new held report is minted by ingest and withdrawn here in the same run, so
   *  no derive publishes it live. A row that only adds to its event (addsOnly) does not count: an event is judged by its
   *  other rows, and such a row leaves with them. Event-time order, then feed id, then the rows by provider and native
   *  id, so the lines replay through tombstoneProvider. A no-op when nothing is held, or when merge=false. */
  retractHeld(ingestTime: string): { raw: RawObs; result: IngestResult }[] {
    const out: { raw: RawObs; result: IngestResult }[] = [];
    if (!this.mergePass) return out;
    const held = (n: EventNode): boolean => {
      const rows = n.provenance.filter((r) => !this.addsOnly(r));
      return n.state === 'live' && rows.length > 0 && rows.every((r) => Resolver.heldSolution(r));
    };
    const nodes = [...this.eventMap.values()]
      .filter((n) => n.eventTimeMs >= this.hotFloor && held(n))
      .sort((a, b) => a.eventTimeMs - b.eventTimeMs || (a.feedId < b.feedId ? -1 : a.feedId > b.feedId ? 1 : 0));
    for (const node of nodes) if (held(node) && !this.mergeableNeighbours(node).length) out.push(...this.withdrawEvent(node, ingestTime));
    return out;
  }

  /** Every run, after retractHeld: each live event left with rows of CLEARTEXT_PROVIDERS alone leaves the live set, beside
   *  a mergeable neighbour too (config IdentityRules `cleartextAddsOnly`; one op:tombstone line per row,
   *  CLEARTEXT_ONLY_REASON). That is an event whose last https row was withdrawn, and one stored before such sources
   *  stopped minting events. Over the hot window, and over the older events this run changed. A later report of the
   *  source joins the event an https source mints. The order is retractHeld's; a no-op once none is left. */
  retractCleartextOnly(ingestTime: string): { raw: RawObs; result: IngestResult }[] {
    if (!this.mergePass || !this.rules.cleartextAddsOnly) return [];
    return [...this.eventMap.values()]
      .filter((n) => n.state === 'live' && (n.eventTimeMs >= this.hotFloor || n.lastIngestTime === ingestTime))
      .filter((n) => n.provenance.length > 0 && n.provenance.every((r) => this.addsOnly(r)))
      .sort((a, b) => a.eventTimeMs - b.eventTimeMs || (a.feedId < b.feedId ? -1 : a.feedId > b.feedId ? 1 : 0))
      .flatMap((n) => this.withdrawEvent(n, ingestTime));
  }

  /** Withdraw every row of an event, by provider and native id, with no fold in between: the event is tombstoned. */
  private withdrawEvent(node: EventNode, ingestTime: string): { raw: RawObs; result: IngestResult }[] {
    const out: { raw: RawObs; result: IngestResult }[] = [];
    const rows = [...node.provenance].sort((a, b) => (a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : 0) || (a.nativeId < b.nativeId ? -1 : a.nativeId > b.nativeId ? 1 : 0));
    for (const row of rows) {
      const idx = node.provenance.indexOf(row);
      if (idx < 0) continue;
      out.push({ raw: rowAsReport(row), result: this.withdrawRow(node, idx, ingestTime, false) });
    }
    return out;
  }

  /** The live events of the hot window whose stored representative is a row the current rules never let represent
   *  them while they hold another (outranked, or a row that only adds to its event beside an https source's, addsOnly). An
   *  event keeps its representative until one of its rows changes, so such an event, positioned before the rule, kept
   *  it (efd_01M4W5P9F0ZAGGCN86AH8ZGDTR, 2026-10-14 03:00: OVSICORI's automatic M4.2 174 km from EMSC's own M4.7).
   *  Each is re-derived (preferred) and moves a revision; event-time order, then feed id. Run before the heal (heal.ts
   *  runFeedSideSteps), so the merge pass sees the representative the rules give. A no-op once nothing is left, and
   *  when merge=false. Every other event keeps its stored representative (a priority or richness change is not
   *  re-applied here). */
  rederiveOutranked(ingestTime: string): EventNode[] {
    const out: EventNode[] = [];
    if (!this.mergePass) return out;
    const nodes = [...this.eventMap.values()]
      .filter((n) => n.state === 'live' && n.eventTimeMs >= this.hotFloor && n.provenance.length > 1 && !this.ctx(n))
      .sort((a, b) => a.eventTimeMs - b.eventTimeMs || (a.feedId < b.feedId ? -1 : a.feedId > b.feedId ? 1 : 0));
    for (const node of nodes) {
      const chosen = node.provenance.find((r) => r.chosen);
      if (!chosen) continue;
      if (!this.addsOnly(chosen) && !this.outranked(node.provenance).has(chosen)) continue;
      if (this.preferred(node.provenance) === chosen) continue;
      this.reposition(node);
      node.revision += 1;
      node.lastIngestTime = ingestTime;
      out.push(node);
    }
    return out;
  }

  /** Drop one provenance row from a live node: tombstone it when none is left, else re-derive
   *  the representative and run the merge pass (the solution may have moved; not when `fold` is false). */
  private withdrawRow(node: EventNode, idx: number, ingestTime: string, fold = true): IngestResult {
    node.provenance.splice(idx, 1);
    this.settleStrays(node);
    node.revision += 1;
    node.lastIngestTime = ingestTime;
    if (node.provenance.length === 0) {
      // Keep the alias so a later re-report can un-hide via the same id.
      node.state = 'tombstoned';
      this.deindexGeo(node.geohash, node.feedId);
      this.trackReviewed(node);
      this.budget?.update(node);
      for (const a of node.aliases) this.retired.set(a, node.feedId);
      return { node, changed: true, revision: node.revision, merges: [] };
    }
    this.reposition(node);
    if (!fold) return { node, changed: true, revision: node.revision, merges: [] };
    const merges = new Folds();
    const survivor = this.mergeAround(node, ingestTime, merges);
    return { node: survivor, changed: true, revision: survivor.revision, merges: merges.list };
  }

  // --- op:merge — post-revision re-evaluation (design §8.6) ---

  /** Diagnostic: why two live nodes are not one event, or null when the merge pass may fold
   *  them. Symmetric, so the mutual-best check reads the same pair the same way from both
   *  sides: the dense-cell rule applies when BOTH nodes sit in dense cells (never stricter than
   *  judging from the non-dense side — an M6.8 mainshock's second id must still fold after its
   *  own aftershocks filled the cell, Kumamoto 2026-07-28). */
  whyNotMerged(a: EventNode, b: EventNode): string | null {
    const context = this.contextBlocks(a, b);
    if (context) return context;
    const why = this.whyNotMergedByWindows(a, b);
    return why != null && (this.farJoin(a, b) || this.authorityJoin(a, b)) ? null : why;
  }

  /** whyNotMerged without the out-of-region window (round 26). */
  private whyNotMergedByWindows(a: EventNode, b: EventNode): string | null {
    const dense = this.pairDense(a, b);
    const why = this.whyNotMergedWhere(a, b, dense);
    if (why != null || !this.densityCapBlocks(a, b, dense)) return why;
    return `cell density as of the pair only, events ${(Math.abs(a.eventTimeMs - b.eventTimeMs) / 1000).toFixed(1)} s apart (cap ${DENSITY_AS_OF_PAIR_MAX_DT_MS / 1000} s)`;
  }

  /** Epoch 2, the time cap of `densityAsOfPair` (config DENSITY_AS_OF_PAIR_MAX_DT_MS): whether a pair the windows accept
   *  (judged with `dense`, the as-of-pair count) is one only that count lets through — its cells sparse as of the pair,
   *  both swarm cells by the window's count (isDense), no large pair (largePair judges it as sparse by either count), and
   *  that count's judgement rejecting it — while its origins are the cap or more apart. Never with live (no densityAt). */
  private densityCapBlocks(a: EventNode, b: EventNode, dense: boolean): boolean {
    if (dense || !this.densityAt || Math.abs(a.eventTimeMs - b.eventTimeMs) < DENSITY_AS_OF_PAIR_MAX_DT_MS) return false;
    if (this.largePair(a, b) || !this.isDense(a.lat, a.lon) || !this.isDense(b.lat, b.lon)) return false;
    return this.whyNotMergedWhere(a, b, true) != null;
  }

  /** whyNotMergedByWindows with the pair's cells judged dense or not as `dense` says. */
  private whyNotMergedWhere(a: EventNode, b: EventNode, dense: boolean): string | null {
    const d = haversineKm(a.lat, a.lon, b.lat, b.lon);
    const gate = this.reject(a, b, d, dense);
    // An ISC copy of an agency's row in the other node (epoch 2) is the pair's identity: no window, no dense-cell veto.
    const copy = this.iscCopyPairs(a, b).length > 0;
    if (gate && !copy && !this.revisedPair(a, b)) {
      if (!this.moderatePair(a, b)) return gate;
      const moderate = this.rejectModerate(a, b, d, this.regionalNodes(a, b));
      if (moderate) return `${gate}; ${moderate}`;
    }
    if (Resolver.lifecycleLocationBlocks(a.provenance, a, b.provenance, b)) {
      return `AEC solution beyond ±${LOCATION_JOIN_DT_MS / 1000} s or |dM| ${LOCATION_JOIN_MAX_DM} of a location join`;
    }
    if (this.nodesDistinct(a, b)) return 'same provider under distinct native ids';
    if (dense && !copy && !Resolver.nodesShareIdentity(a, b) && !this.reviewedTwinNodes(a, b)) return 'dense cell without a shared id';
    return null;
  }

  private pairDense(a: EventNode, b: EventNode): boolean {
    if (this.largePair(a, b)) return false;
    return this.denseAt(a.lat, a.lon, a, b) && this.denseAt(b.lat, b.lon, a, b);
  }

  /** Epoch 2 (`largeQuakesInSwarms`): both events of at least LARGE_EVENT_MAG, a pair the swarm guard does not judge (no
   *  swarm member is that large): its cells count as sparse for every window, the base and large-event windows without
   *  the dense caps, the moderate-event and regional windows too (moderatePair; over the dry runs one fold of 65 units
   *  used one, USP's M5.5 solution of the Cook Strait M6.5 of 2013-07-21 at 20.9 km / 0.2 s). */
  private largePair(a: EventNode, b: EventNode): boolean {
    return this.rules.largeQuakesInSwarms && a.mag != null && b.mag != null && a.mag >= LARGE_EVENT_MAG - REID_MAG_TOLERANCE && b.mag >= LARGE_EVENT_MAG - REID_MAG_TOLERANCE;
  }

  /** isDense for a pair of the merge pass: with the re-merge's `densityAt` (epoch 2, `densityAsOfPair`) the cell's density
   *  as of the later of the pair's two origins, else isDense. */
  private denseAt(lat: number, lon: number, a: EventNode, b: EventNode): boolean {
    return this.densityAt ? this.densityAt(lat, lon, Math.max(a.eventTimeMs, b.eventTimeMs)) : this.isDense(lat, lon);
  }

  /** How far apart two solutions are relative to the windows their pair gets: d/km + |dt|/ms
   *  (0 = one solution, < 2 inside both windows). It ranks a neighbour that matches in space AND
   *  time ahead of one that is merely near. */
  private score(a: EventNode, b: EventNode): number {
    const d = haversineKm(a.lat, a.lon, b.lat, b.lon);
    const far = this.farOnly(a, b);
    if (far) return MODERATE_SCORE_OFFSET + d / far.km + Math.abs(a.eventTimeMs - b.eventTimeMs) / far.ms;
    // The authoritative-region window ranks by the magnitudes too: of a regional agency's distant solution's global
    // partners, the one of its size first (an ISC-only event of IDC's smaller magnitude beside ComCat's event of the quake
    // is no better a partner for being a little nearer).
    const auth = this.authorityOnly(a, b);
    if (auth) return MODERATE_SCORE_OFFSET + d / auth.km + Math.abs(a.eventTimeMs - b.eventTimeMs) / auth.ms + Math.abs(a.mag! - b.mag!) / auth.maxDelta;
    const dense = this.pairDense(a, b);
    // An ISC copy the windows reject (or a dense cell keeps apart) ranks with the base windows, by the copy's own rows.
    const copy = this.reject(a, b, d, dense) || dense ? this.iscCopyScore(a, b) : null;
    if (copy != null) return copy;
    const revised = this.revisedOnly(a, b, d, dense);
    if (revised != null) return MODERATE_SCORE_OFFSET + revised;
    const moderate = this.reject(a, b, d, dense) ? Resolver.moderateWindow(a, b, this.regionalNodes(a, b)) : null;
    const { km, ms } = moderate ?? this.windows(a, b, dense);
    return (moderate ? MODERATE_SCORE_OFFSET : 0) + d / km + Math.abs(a.eventTimeMs - b.eventTimeMs) / ms;
  }

  /** The out-of-region window of a pair the merge pass accepts only through it (round 26: whyNotMergedByWindows rejects
   *  the pair, farJoin joins it), else null. Such a pair ranks with the moderate-event pairs. */
  private farOnly(a: EventNode, b: EventNode): FarWindow | null {
    if (!FAR_WINDOW_MAX_KM) return null;
    // farJoin first: it rules out almost every pair at once (neither side an out-of-region provider side), where the
    // windows' check would repeat whyNotMerged's work for every pair the merge pass scores.
    const far = this.farJoin(a, b);
    return far && this.whyNotMergedByWindows(a, b) != null ? far : null;
  }

  /** The authoritative-region window of a pair the merge pass accepts only through it (epoch 2: whyNotMergedByWindows
   *  rejects the pair, no out-of-region window joins it, authorityJoin does), else null. Ranked with the moderate-event
   *  pairs. */
  private authorityOnly(a: EventNode, b: EventNode): AuthorityWin | null {
    if (!this.rules.authorityWindow || !this.mergePass) return null;
    const w = this.authorityJoin(a, b);
    return w && !this.farJoin(a, b) && this.whyNotMergedByWindows(a, b) != null ? w : null;
  }

  /** Epoch 2 (`authorityWindow`): whether a node may be the regional side of an authoritative-region window (config
   *  AUTHORITY_WINDOW): its magnitude at least `minMag` (in the statistics' hundredths), its rows all regional agencies'
   *  (authority.ts regionalProvider) and none of a provider with its own out-of-region window (REGION_RULES `window`),
   *  and its place outside the authoritative region of every one of them (authority.ts outsideAuthority, the statistics'
   *  test). */
  private authoritySide(n: EventNode): boolean {
    if (!this.rules.authorityWindow || n.mag == null || Math.round(n.mag * 100) < Math.round(AUTHORITY_WINDOW.minMag * 100)) return false;
    const providers = Resolver.providersOf(n);
    if (!providers.every((p) => regionalProvider(p) && !REGION_RULES.get(p)?.window)) return false;
    return outsideAuthority(providers, n.lat, n.lon);
  }

  /** The authoritative-region window two nodes get, or null: one is a regional side (authoritySide), the other holds a
   *  global agency's own solution (STATS_GLOBAL_PROVIDERS; not EMSC's copy of a regional side's agency, copyOfProvider),
   *  no row of the regional side's catalogues and a magnitude. The limits widen when the larger magnitude reaches
   *  `great.fromMag`. Merge pass only. */
  private authorityWindowOf(a: EventNode, b: EventNode): AuthorityWin | null {
    if (!this.rules.authorityWindow || !this.mergePass || a.mag == null || b.mag == null) return null;
    for (const [own, partner, regionalIsA] of [
      [a, b, true],
      [b, a, false],
    ] as const) {
      if (!this.authoritySide(own)) continue;
      const ownProviders = Resolver.providersOf(own);
      const ownCatalogues = new Set(ownProviders.map(authorityCatalogue));
      if (partner.provenance.some((r) => ownCatalogues.has(authorityCatalogue(r.provider)))) continue;
      if (!partner.provenance.some((r) => STATS_GLOBAL_PROVIDERS.has(r.provider) && !ownProviders.some((p) => Resolver.copyOfProvider(r, p)))) continue;
      const great = Math.max(a.mag, b.mag) >= AUTHORITY_WINDOW.great.fromMag - REID_MAG_TOLERANCE;
      return {
        km: great ? AUTHORITY_WINDOW.great.km : AUTHORITY_WINDOW.km,
        ms: AUTHORITY_WINDOW.maxDtMs,
        maxDelta: great ? AUTHORITY_WINDOW.great.maxDeltaMag : AUTHORITY_WINDOW.maxDeltaMag,
        regionalIsA,
      };
    }
    return null;
  }

  /** The authoritative-region window of two nodes when it joins them (within its limits, no AEC location-join veto, no
   *  provider under two ids), else null. Dense cells do not count here. */
  private authorityJoin(a: EventNode, b: EventNode): AuthorityWin | null {
    const w = this.authorityWindowOf(a, b);
    if (!w) return null;
    if (Math.abs(a.eventTimeMs - b.eventTimeMs) > w.ms) return null;
    if (haversineKm(a.lat, a.lon, b.lat, b.lon) > w.km) return null;
    if (magsApart(a.mag!, b.mag!, w.maxDelta)) return null;
    if (Resolver.lifecycleLocationBlocks(a.provenance, a, b.provenance, b)) return null;
    if (this.nodesDistinct(a, b)) return null;
    return w;
  }

  /** Live feed ids that may be the other side of an authoritative-region window with `node` (merge pass, epoch 2): for a
   *  regional side, the events of a magnitude a global side may have within the widest window; for an event that may be
   *  a global side, the regional sides within it (a short list kept in step with the index: authoritySideIds). */
  private authorityCandidates(node: EventNode): Set<string> {
    const out = new Set<string>();
    if (!this.rules.authorityWindow || !this.mergePass || node.mag == null) return out;
    const near = (other: EventNode): boolean =>
      Math.abs(other.eventTimeMs - node.eventTimeMs) <= AUTHORITY_WINDOW.maxDtMs && haversineKm(node.lat, node.lon, other.lat, other.lon) <= AUTHORITY_MAX_KM;
    if (this.authoritySide(node)) {
      for (const fid of this.geo.near(gatherCellKeys(node.lat, node.lon, AUTHORITY_MAX_KM, GRID_CELL_DEG), around(node.eventTimeMs, AUTHORITY_WINDOW.maxDtMs))) {
        const other = this.eventMap.get(fid);
        if (other && other.mag != null && other.mag >= AUTHORITY_PARTNER_MIN_MAG - REID_MAG_TOLERANCE && near(other)) out.add(fid);
      }
      return out;
    }
    if (node.mag < AUTHORITY_PARTNER_MIN_MAG - REID_MAG_TOLERANCE || !node.provenance.some((r) => STATS_GLOBAL_PROVIDERS.has(r.provider))) return out;
    for (const fid of this.authoritySideIds) {
      const other = this.eventMap.get(fid);
      if (other && other.state === 'live' && near(other)) out.add(fid);
    }
    return out;
  }

  /** Every live neighbour `node` may fold with (whyNotMerged passes), best score first, ties
   *  by feed id. Empty outside the hot window. */
  private mergeableNeighbours(node: EventNode): { node: EventNode; score: number }[] {
    if (node.eventTimeMs < this.hotFloor) return [];
    const out: { node: EventNode; score: number }[] = [];
    const [first, last] = Resolver.timeRange(node);
    const gapMs = this.pairPrefilterMs ?? Infinity;
    const within: TimeRange = [first - gapMs, last + gapMs];
    const cands = new Set(this.candidates(node, within));
    for (const r of node.provenance) for (const fid of this.revisedCandidates(r, within)) cands.add(fid);
    for (const fid of this.farCandidates(node, within)) cands.add(fid);
    for (const fid of this.authorityCandidates(node)) cands.add(fid);
    for (const other of this.reviewedTwinNodesOf(node)) cands.add(other.feedId);
    for (const fid of cands) {
      if (fid === node.feedId) continue;
      const other = this.eventMap.get(fid);
      if (!other || other.state !== 'live') continue;
      if (this.pairPrefilterMs != null && Resolver.timeGapMs(node, other) > this.pairPrefilterMs) continue;
      if (this.whyNotMerged(node, other)) continue;
      out.push({ node: other, score: this.score(node, other) });
    }
    return out.sort((x, y) => x.score - y.score || (x.node.feedId < y.node.feedId ? -1 : x.node.feedId > y.node.feedId ? 1 : 0));
  }

  /** The gap between two nodes' origin-time ranges (every row and the representative), 0 when they overlap: every
   *  pair-time gate compares the representatives or two rows, each inside its node's range. */
  private static timeGapMs(a: EventNode, b: EventNode): number {
    const [alo, ahi] = Resolver.timeRange(a);
    const [blo, bhi] = Resolver.timeRange(b);
    return Math.max(0, blo - ahi, alo - bhi);
  }

  /** The origin-time range of an event: its representative's and every row's. */
  private static timeRange(n: EventNode): TimeRange {
    let lo = n.eventTimeMs;
    let hi = n.eventTimeMs;
    for (const r of n.provenance) {
      if (r.eventTimeMs < lo) lo = r.eventTimeMs;
      if (r.eventTimeMs > hi) hi = r.eventTimeMs;
    }
    return [lo, hi];
  }

  /** The next fold the merge pass around `node` makes, with the reason string its op:merge
   *  line carries. Only mutual best matches fold: `node` with a mergeable neighbour whose own
   *  best partner is `node`; or, when that neighbour's best is a third node that returns the
   *  favour, that neighbour pair first (they are one event; `node` is looked at again against
   *  the result). A neighbour with a better partner is never folded into `node`: that would weld
   *  two events together while the twin stays apart (Puerto Rico, 2026-09-27: EMSC's M2.0 at
   *  06:06:03 is USGS pr71534788 to the millisecond, yet it was also the nearest node to USGS's
   *  M1.2 22.6 s earlier, and the nearest-only rule folded it there). */
  private nextFold(node: EventNode): { a: EventNode; b: EventNode; reason: string } | null {
    for (const { node: other } of this.mergeableNeighbours(node)) {
      const best = this.mergeableNeighbours(other)[0]?.node;
      if (best === node) return { a: node, b: other, reason: this.foldReason(node, other) };
      if (best && this.mergeableNeighbours(best)[0]?.node === other) return { a: other, b: best, reason: this.foldReason(other, best) };
    }
    return null;
  }

  /** The revisedScore of a pair the merge pass accepts only through a revisedIdPair of its rows (the windows and the
   *  moderate-event window reject it), else null. */
  private revisedOnly(a: EventNode, b: EventNode, d: number, dense: boolean): number | null {
    if (!this.reject(a, b, d, dense) || !this.revisedPair(a, b)) return null;
    if (this.moderatePair(a, b) && !this.rejectModerate(a, b, d, this.regionalNodes(a, b))) return null;
    return this.revisedScore(a, b);
  }

  private foldReason(a: EventNode, b: EventNode): string {
    const d = haversineKm(a.lat, a.lon, b.lat, b.lon);
    const dense = this.pairDense(a, b);
    if (this.revisedOnly(a, b, d, dense) != null) {
      const pairs = linkingRows(a.provenance).flatMap((ra) => linkingRows(b.provenance).filter((rb) => Resolver.revisedIdPair(ra, rb) || this.reviewedTwin(ra, rb)).map((rb) => [ra, rb] as const));
      const [ra, rb] = pairs.find(([x, y]) => Resolver.revisedIdPair(x, y)) ?? pairs[0]!;
      const rd = haversineKm(ra.lat, ra.lon, rb.lat, rb.lon);
      const rdt = Math.abs(ra.eventTimeMs - rb.eventTimeMs) / 1000;
      if (!Resolver.revisedIdPair(ra, rb)) {
        const [auto, rev] = ra.status === 'automatic' ? [ra, rb] : [rb, ra];
        return `reviewed id: ${ra.provider} ${auto.nativeId} automatic / ${rev.nativeId} reviewed d=${rd.toFixed(1)} km dt=${rdt.toFixed(1)} s (events ${d.toFixed(1)} km apart)`;
      }
      return `revised id: ${ra.provider} ${ra.nativeId} / ${rb.nativeId} d=${rd.toFixed(1)} km dt=${rdt.toFixed(1)} s (events ${d.toFixed(1)} km apart)`;
    }
    const dt = Math.abs(a.eventTimeMs - b.eventTimeMs) / 1000;
    const dM = a.mag != null && b.mag != null ? Math.abs(a.mag - b.mag).toFixed(2) : 'n/a';
    if (this.reject(a, b, d, dense) || dense) {
      const copies = this.iscCopyPairs(a, b);
      if (copies.length) {
        const [c, o] = copies.reduce((x, y) =>
          haversineKm(y[0].lat, y[0].lon, y[1].lat, y[1].lon) / ISC_COPY_KM + Math.abs(y[0].eventTimeMs - y[1].eventTimeMs) / ISC_COPY_DT_MS <
          haversineKm(x[0].lat, x[0].lon, x[1].lat, x[1].lon) / ISC_COPY_KM + Math.abs(x[0].eventTimeMs - x[1].eventTimeMs) / ISC_COPY_DT_MS
            ? y
            : x,
        );
        const author = String(c.fields?.['Author'] ?? '').trim() || 'n/a';
        return `ISC copy: isc ${c.nativeId} (Author ${author}) of ${o.provider} ${o.nativeId} d=${haversineKm(c.lat, c.lon, o.lat, o.lon).toFixed(1)} km dt=${(Math.abs(c.eventTimeMs - o.eventTimeMs) / 1000).toFixed(1)} s (events ${d.toFixed(1)} km apart${dense ? ', dense cell' : ''})`;
      }
    }
    const auth = this.farOnly(a, b) ? null : this.authorityOnly(a, b);
    if (auth) {
      const regional = auth.regionalIsA ? a : b;
      return `proximity: d=${d.toFixed(1)} km dt=${dt.toFixed(1)} s dM=${dM} authoritative-region window (${Resolver.providersOf(regional).sort().join('+')} outside its region)=${auth.km.toFixed(1)} km/${(auth.ms / 1000).toFixed(0)} s`;
    }
    const far = this.farOnly(a, b);
    if (far) {
      const speed = far.speed ? ` (beyond ${far.speed.fromKm} km at ${far.speed.min}–${far.speed.max} km/s)` : '';
      return `proximity: d=${d.toFixed(1)} km dt=${dt.toFixed(1)} s dM=${dM} ${far.provider.toUpperCase()} out-of-region window=${far.km.toFixed(1)} km/${(far.ms / 1000).toFixed(0)} s${speed}`;
    }
    const regional = this.regionalNodes(a, b);
    const moderate = this.reject(a, b, d, dense) ? Resolver.moderateWindow(a, b, regional) : null;
    const { km, ms } = moderate ?? this.windows(a, b, dense);
    // A regional window names itself only where it widened the moderate-event window (from M5.0 on both are 50 km), and
    // says so where only its magnitude allowance let the pair in (USP's large quakes, round 22).
    const base = moderate && regional ? Resolver.moderateWindow(a, b) : null;
    const widenedBy = moderate && regional && (!base || moderate.km > base.km) ? regional.provider : null;
    const label = moderate ? (widenedBy ? `${widenedBy.toUpperCase()} ${base ? 'window' : 'large-quake window'}` : 'moderate window') : 'window';
    // Epoch 2: say when only the swarm-cell exemptions let the pair be judged by these windows (the audit trail).
    const cellsDense = (at: (lat: number, lon: number) => boolean): boolean => at(a.lat, a.lon) && at(b.lat, b.lon);
    const exempt = !dense && (this.rules.largeQuakesInSwarms || this.densityAt)
      ? this.largePair(a, b) && cellsDense((lat, lon) => this.denseAt(lat, lon, a, b))
        ? ' (large quakes in a swarm cell)'
        : this.densityAt && cellsDense((lat, lon) => this.isDense(lat, lon))
          ? ' (cell density as of the pair)'
          : ''
      : '';
    return `proximity: d=${d.toFixed(1)} km dt=${dt.toFixed(1)} s dM=${dM} ${label}=${km.toFixed(1)} km/${(ms / 1000).toFixed(0)} s${exempt}`;
  }

  /** After a live node changed, match it against its live neighbours with the first-sight
   *  gates; a match folds the pair into one survivor and the chain continues from the
   *  survivor. Bounded: every round retires one node. Returns the node the caller's report
   *  now lives in. Identity is otherwise pinned at first sight, so this is the only place a
   *  duplicate minted from scattered preliminary solutions is ever healed — and only while
   *  the node is inside the hot window (HOT_WINDOW_DAYS of event time, mergeableNeighbours):
   *  a duplicate whose next revision comes later stays two ids. Off when merge=false. */
  private mergeAround(node: EventNode, ingestTime: string, merges: Folds): EventNode {
    if (!this.mergePass) return node;
    let cur = node;
    for (let round = 0; round < MERGE_MAX_ROUNDS && cur.state === 'live'; round++) {
      const fold = this.nextFold(cur);
      if (!fold) break;
      const survivor = this.mergeNodes(fold.a, fold.b, fold.reason, ingestTime, merges);
      if (fold.a === cur || fold.b === cur) cur = survivor;
    }
    return cur;
  }

  /** The one-time heal (aggregate, `HEAL_EPOCH`): the op:merge pass over EVERY live node inside
   *  the hot window, not only the one a report just moved. Events split under the pre-PF-1
   *  rules otherwise heal only on a revision that may never come (the Loyalty Islands M7.0,
   *  2026-09-25: six live ids). Same gates, survivor rule and bounded chain as after a report;
   *  nodes in event-time order (then feed id), so the pass is deterministic. One `merges` list
   *  for the whole pass, so a node folded early whose survivor folds later has its pending
   *  op:merge re-aimed instead of logged twice. Returns the folds (in order) and the live
   *  survivors whose revision moved, in event-time order. A no-op when merge=false. Since FEED-6 the same pass runs
   *  every run as the regular heal, with `maxFolds` (config HEAL_MAX_FOLDS_PER_RUN): once that many folds are made
   *  no further node is visited (a chain already started may add up to MERGE_MAX_ROUNDS − 1 more) and `capped` is
   *  set; the next run goes on from what is left. With `limit` it also stops before the first event past its time limit
   *  (`capped`, and `stoppedAt` for the next run's `limit.after`). A pass that came to its end is followed by the folds
   *  through marked rows (foldStrayTwins). */
  heal(ingestTime: string, maxFolds = Infinity, limit: HealLimit | null = null): FoldResult {
    return this.foldPasses(() => [...this.eventMap.values()].filter((n) => n.state === 'live' && n.eventTimeMs >= this.hotFloor && !this.ctx(n)), ingestTime, maxFolds, limit, true);
  }

  /** The heal's pass over the live events behind `feedIds` only (each id followed to its live survivor): the
   *  one-time correction's second step, after correctReport moved their rows. Same gates, survivor rule, passes and
   *  single `merges` list as heal. A no-op when merge=false. */
  foldAround(feedIds: Iterable<string>, ingestTime: string): { merges: MergeRecord[]; survivors: EventNode[] } {
    const ids = [...new Set(feedIds)];
    return this.foldPasses(
      () => [...new Set(ids.map((f) => this.resolveLive(f)))].filter((n): n is EventNode => n != null && n.state === 'live' && n.eventTimeMs >= this.hotFloor),
      ingestTime,
    );
  }

  /** foldComcatTwins over every live event in the window that holds a COMCAT_ID_PROVIDERS row (event-time order, then
   *  feed id): the one-time correction's fold of the NCEDC / SCEDC events minted beside ComCat's row of the same id
   *  before PF-5d, when nothing linked the two ids and a dense cell (The Geysers) joins only on a shared id. One
   *  `merges` list for the pass, like heal. A no-op when merge=false. */
  foldExactIdTwins(ingestTime: string): { merges: MergeRecord[]; survivors: EventNode[] } {
    const merges = new Folds();
    if (!this.mergePass) return { merges: merges.list, survivors: [] };
    const byTimeThenId = (a: EventNode, b: EventNode): number =>
      a.eventTimeMs - b.eventTimeMs || (a.feedId < b.feedId ? -1 : a.feedId > b.feedId ? 1 : 0);
    const nodes = [...this.eventMap.values()]
      .filter((n) => n.state === 'live' && n.eventTimeMs >= this.hotFloor && n.provenance.some((r) => COMCAT_ID_PROVIDERS.has(r.provider)))
      .sort(byTimeThenId);
    for (const node of nodes) if (node.state === 'live') this.foldComcatTwins(node, ingestTime, merges);
    const survivors = [...new Set(merges.list.map((m) => m.survivor))].filter((n) => n.state === 'live').sort(byTimeThenId);
    return { merges: merges.list, survivors };
  }

  /** mergeAround over the nodes `pick` returns, in event-time order (then feed id), in passes until one folds
   *  nothing: a node visited before its mutual partner formed (that partner was still paired with a better match)
   *  gets another look. Bounded. With `limit.after`, each pass starts after that position and wraps around. `strays`:
   *  foldStrayTwins comes last, unless a limit stopped the passes. */
  private foldPasses(pick: () => EventNode[], ingestTime: string, maxFolds = Infinity, limit: HealLimit | null = null, strays = false): FoldResult {
    const merges = new Folds();
    if (!this.mergePass) return { merges: merges.list, survivors: [], capped: false, stoppedAt: null };
    const deadline = limit ? limit.now() + limit.ms : Infinity;
    const after = limit?.after ? { id: limit.after.feed_id, ms: Date.parse(limit.after.event_time) } : null;
    const byTimeThenId = (a: EventNode, b: EventNode): number =>
      a.eventTimeMs - b.eventTimeMs || (a.feedId < b.feedId ? -1 : a.feedId > b.feedId ? 1 : 0);
    const ordered = (nodes: EventNode[]): EventNode[] => {
      nodes.sort(byTimeThenId);
      const from = after ? nodes.findIndex((n) => n.eventTimeMs > after.ms || (n.eventTimeMs === after.ms && n.feedId > after.id)) : 0;
      return from > 0 ? [...nodes.slice(from), ...nodes.slice(0, from)] : nodes;
    };
    let capped = false;
    let stoppedAt: HealPosition | null = null;
    let last: HealPosition | null = limit?.after ?? null;
    for (let pass = 0; pass < HEAL_MAX_PASSES && !capped; pass++) {
      const before = merges.list.length;
      for (const node of ordered(pick())) {
        if (merges.list.length >= maxFolds) {
          capped = true;
          break;
        }
        if (limit) {
          if (limit.now() >= deadline) {
            capped = true;
            stoppedAt = last;
            break;
          }
          last = { feed_id: node.feedId, event_time: isoFromMs(node.eventTimeMs) };
        }
        if (node.state === 'live') this.mergeAround(this.foldComcatTwins(node, ingestTime, merges, true), ingestTime, merges);
      }
      if (merges.list.length === before) break;
    }
    if (strays && !capped) capped = this.foldStrayTwins(ingestTime, merges, maxFolds);
    const survivors = [...new Set(merges.list.map((m) => m.survivor))].filter((n) => n.state === 'live').sort(byTimeThenId);
    return { merges: merges.list, survivors, capped, stoppedAt };
  }

  /** `sourceTrust`, the heal's last step: two events that are one quake by a row marked as a stray (strayLink) fold. Such
   *  a pair is what is left when a source moves its solution from one agency's to another's: the mark keeps the row from
   *  taking its event along, and the other agency's event stands beside it. Each event folds with its best partner only,
   *  when it is that partner's best too, and the pairs are all found before the first fold, so an event folds once a run
   *  this way and never into a third one. True when `maxFolds` left a pair for the next run. */
  private foldStrayTwins(ingestTime: string, merges: Folds, maxFolds: number): boolean {
    if (!this.rules.sourceTrust) return false;
    const best = new Map<EventNode, StrayLink>();
    const better = (n: EventNode, l: StrayLink): void => {
      const o = best.get(n);
      if (!o || l.score < o.score || (l.score === o.score && l.key < o.key)) best.set(n, l);
    };
    for (const fid of this.strayEvents()) {
      const node = this.eventMap.get(fid);
      if (!node || node.state !== 'live' || node.eventTimeMs < this.hotFloor || this.ctx(node)) continue;
      for (const row of node.provenance) {
        if (!row.stray) continue;
        for (const id of this.geo.near(gatherCellKeys(row.lat, row.lon, LARGE_EVENT_MAX_KM, GRID_CELL_DEG), around(row.eventTimeMs, TEMPORAL_MS))) {
          const other = this.eventMap.get(id);
          const link = other && other !== node && other.state === 'live' && !this.ctx(other) ? this.strayLink(node, row, other) : null;
          if (!link) continue;
          better(node, link);
          better(link.other, link);
        }
      }
    }
    const pairs = [...new Set(best.values())].filter((l) => best.get(l.node) === l && best.get(l.other) === l);
    pairs.sort((a, b) => a.node.eventTimeMs - b.node.eventTimeMs || (a.key < b.key ? -1 : 1));
    for (const { node, other, reason } of pairs) {
      if (merges.list.length >= maxFolds) return true;
      this.mergeNodes(node, other, reason, ingestTime, merges);
    }
    return false;
  }

  /** Whether `row`, a stray of `node`, makes `other` the same quake, or null. The row is evidence of identity only: its
   *  source gave both solutions for one quake.
   *  - The row is one quake with the solution that represents `other`, another https source's, by the windows that put a
   *    report in an event (sameQuakeRow, matches), and no cell is dense.
   *  - The row did not go far in time: another agency's row that stands beside it is within STRAY_FOLD_DT_MS. A source
   *    points its id at another quake now and then.
   *  - The rows that stand do not contradict each other: all within STRAY_MAX_KM and TEMPORAL_MS, the two
   *    representatives within LARGE_EVENT_MAX_DELTA and the reviewed-solution guard, and neither of them OVSICORI's or
   *    NOA's from outside its region (every REGION_RULES provider, with an out-of-region window or without: located from
   *    outside its network, such a solution may be far off).
   *  - The limits of every fold: the AEC location join, two ids of one source, the row and day limits (nodesDistinct). */
  private strayLink(node: EventNode, row: ProvenanceRow, other: EventNode): StrayLink | null {
    const chosen = [node, other].map((n) => n.provenance.find((r) => r.chosen));
    const rep = chosen[1];
    if (!rep || this.addsOnly(rep) || catalogueOf(rep.provider) === catalogueOf(row.provider)) return null;
    if (!Resolver.matches(row, rep) || !this.sameQuakeRow(rowAsReport(row), rep)) return null;
    if ([node, other, row].some((s) => this.isDense(s.lat, s.lon))) return null;
    if (!this.witnesses(row, node).some((o) => !o.stray && Math.abs(o.eventTimeMs - row.eventTimeMs) <= STRAY_FOLD_DT_MS)) return null;
    const standing = linkingRows(other.provenance);
    if (!linkingRows(node.provenance).every((a) => standing.every((b) => isNear(a, b, STRAY_MAX_KM)))) return null;
    if (node.mag != null && other.mag != null && magsApart(node.mag, other.mag, LARGE_EVENT_MAX_DELTA)) return null;
    if (this.magGuardBlocks(node, other) || chosen.some((r) => r && Resolver.outsideRegion(r))) return null;
    if (Resolver.lifecycleLocationBlocks(node.provenance, node, other.provenance, other) || this.nodesDistinct(node, other)) return null;
    const km = haversineKm(row.lat, row.lon, rep.lat, rep.lon);
    const ms = Math.abs(row.eventTimeMs - rep.eventTimeMs);
    const apart = `${haversineKm(node.lat, node.lon, other.lat, other.lon).toFixed(1)} km and ${(Math.abs(node.eventTimeMs - other.eventTimeMs) / 1000).toFixed(1)} s`;
    return {
      node,
      other,
      key: `${node.feedId} ${rowKey(row)} ${other.feedId}`,
      score: km / LARGE_EVENT_MAX_KM + ms / TEMPORAL_MS,
      reason: `marked row: ${row.provider} ${row.nativeId} of ${node.feedId} d=${km.toFixed(1)} km dt=${(ms / 1000).toFixed(1)} s from ${rep.provider} ${rep.nativeId} (events ${apart} apart)`,
    };
  }

  /** Survivor = most providers → higher status → richer chosen solution → lower priority
   *  number → smaller feed id (a total order, so the pair folds the same way whichever side
   *  moved). */
  private survivorFirst(x: EventNode, y: EventNode): [EventNode, EventNode] {
    // The re-merge's pinned context never loses a fold (it is published already, or anchored by an older unit).
    if (this.pinned.has(x.feedId) !== this.pinned.has(y.feedId)) return this.pinned.has(x.feedId) ? [x, y] : [y, x];
    // With `sourceTrust` a plain http source's row and a stray do not count.
    const counts = (r: ProvenanceRow): boolean => !this.rules.sourceTrust || (!this.addsOnly(r) && !r.stray);
    const providers = (n: EventNode): number => new Set(n.provenance.filter(counts).map((r) => r.provider)).size;
    const chosenRichness = (n: EventNode): number => {
      const c = n.provenance.find((r) => r.chosen);
      return c ? richness(c) : 0;
    };
    const rank = (p: string): number => this.priority.get(p) ?? 9999;
    const cmp =
      providers(y) - providers(x) ||
      statusRank(y.status) - statusRank(x.status) ||
      chosenRichness(y) - chosenRichness(x) ||
      rank(x.chosenProvider) - rank(y.chosenProvider) ||
      (x.feedId < y.feedId ? -1 : x.feedId > y.feedId ? 1 : 0);
    return cmp <= 0 ? [x, y] : [y, x];
  }

  /** Fold two live nodes into one. The survivor takes every provenance row and alias — the
   *  loser's ids resolve to it from now on, in this run (alias map re-pointed) and every later
   *  one (the constructor registers a live node's aliases). The loser keeps a frozen COPY of
   *  its rows, so its partition line stays full-fat and says what it was, and is retired:
   *  state 'superseded', supersededBy, out of the spatial index. Both revisions bump, so a
   *  consumer keyed on (id, revision) sees both changes. The survivor's first-seen facts
   *  become the earlier of the two — the feed learned of this event when it saw either id. */
  private mergeNodes(x: EventNode, y: EventNode, reason: string, ingestTime: string, merges: Folds): EventNode {
    const [survivor, loser] = this.survivorFirst(x, y);
    const frozen = loser.provenance.map((r) => ({ ...r }));
    for (const r of loser.provenance) {
      const i = survivor.provenance.findIndex((s) => s.provider === r.provider && s.nativeId === r.nativeId);
      if (i < 0) {
        survivor.provenance.push(r);
        if (r.stray) this.strayIds?.add(survivor.feedId);
      }
      // Both hold the row (an anomaly the alias map normally prevents): the copy the provider updated last wins, as in
      // isOlderThanStored; later reports reached only the node its alias resolved to, which can be the loser. A row
      // without a stamp never replaces one (two unstamped rows keep the survivor's). reposition below re-derives `chosen`.
      else if ((this.stampOf(r) ?? -Infinity) > (this.stampOf(survivor.provenance[i]!) ?? -Infinity)) {
        survivor.provenance[i] = r;
      }
    }
    this.settleStrays(survivor);
    for (const k of loser.aliases) if (!survivor.aliases.includes(k)) survivor.aliases.push(k);
    this.alias.repoint(loser.feedId, survivor.feedId);
    if (loser.firstIngestTime < survivor.firstIngestTime) survivor.firstIngestTime = loser.firstIngestTime;
    if (loser.firstSeenSeq >= 0 && (survivor.firstSeenSeq < 0 || loser.firstSeenSeq < survivor.firstSeenSeq)) {
      survivor.firstSeenSeq = loser.firstSeenSeq;
    }
    this.reposition(survivor);
    survivor.revision += 1;
    survivor.lastIngestTime = ingestTime;

    this.deindexGeo(loser.geohash, loser.feedId);
    loser.provenance = frozen;
    loser.state = 'superseded';
    loser.supersededBy = survivor.feedId;
    this.foldedInto.add(survivor.feedId, loser.feedId);
    loser.revision += 1;
    loser.lastIngestTime = ingestTime;
    this.trackReviewed(loser);
    this.budget?.update(loser);
    merges.add({ survivor, loser, reason });
    this.repointRetired(loser, survivor, ingestTime, merges);
    return survivor;
  }

  /** `superseded_by` always names the event that is live when the line is written. When an
   *  earlier survivor retires in its turn, every node folded into it follows to the new
   *  survivor: one retired in this same ingest just has its pending op:merge re-aimed (no
   *  second revision); one retired in an earlier run moves a revision and gets its own
   *  op:merge line, so its partition line and the change-log say where it went. */
  private repointRetired(retired: EventNode, survivor: EventNode, ingestTime: string, merges: Folds): void {
    for (const id of this.foldedInto.of(retired.feedId)) {
      const n = this.eventMap.get(id)!;
      this.foldedInto.delete(retired.feedId, id);
      this.foldedInto.add(survivor.feedId, id);
      n.supersededBy = survivor.feedId;
      const pending = merges.of(n);
      if (pending) {
        pending.survivor = survivor;
        pending.reason += `; then ${retired.feedId} folded into ${survivor.feedId}`;
        continue;
      }
      n.revision += 1;
      n.lastIngestTime = ingestTime;
      merges.add({ survivor, loser: n, reason: `re-point: ${retired.feedId} folded into ${survivor.feedId}` });
    }
  }
}
