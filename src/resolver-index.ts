import type { EventNode, ProvenanceRow, RawObs } from './types.js';

/**
 * The reverse indexes of the Resolver (src/dedup.ts): what it would otherwise look for by a scan of the whole alias map
 * or event map. Each answers exactly what the scan it stands for does, in the same order where the order shows in the
 * change log (tests/resolver-index.test.ts), and each is rebuilt from the event map by every Resolver: nothing is stored.
 */

/** Alias key (`provider:id`) → the feed id it leads to, with the keys of each feed id kept beside it. */
export class AliasMap {
  private readonly feedIds = new Map<string, string>();
  private readonly keys = new Map<string, Set<string>>();

  get(key: string): string | undefined {
    return this.feedIds.get(key);
  }

  has(key: string): boolean {
    return this.feedIds.has(key);
  }

  set(key: string, feedId: string): void {
    const before = this.feedIds.get(key);
    if (before === feedId) return;
    if (before !== undefined) this.unlink(key, before);
    this.feedIds.set(key, feedId);
    const own = this.keys.get(feedId);
    if (own) own.add(key);
    else this.keys.set(feedId, new Set([key]));
  }

  delete(key: string): void {
    const before = this.feedIds.get(key);
    if (before === undefined) return;
    this.feedIds.delete(key);
    this.unlink(key, before);
  }

  /** The keys that lead to `feedId`. */
  keysOf(feedId: string): ReadonlySet<string> {
    return this.keys.get(feedId) ?? new Set();
  }

  /** Every key of `from` leads to `to` from now on. */
  repoint(from: string, to: string): void {
    for (const key of [...this.keysOf(from)]) this.set(key, to);
  }

  entries(): IterableIterator<[string, string]> {
    return this.feedIds.entries();
  }

  private unlink(key: string, feedId: string): void {
    const own = this.keys.get(feedId);
    own?.delete(key);
    if (!own?.size) this.keys.delete(feedId);
  }
}

/** Feed id → the superseded events that name it (`supersededBy`), read in the order of the event map. */
export class FoldedInto {
  private readonly losers = new Map<string, Set<string>>();
  /** Each event's place in the event map: the order the op:merge lines of a re-point are written in. */
  private readonly place = new Map<string, number>();

  constructor(nodes: Iterable<EventNode>) {
    for (const n of nodes) {
      this.minted(n.feedId);
      if (n.state === 'superseded' && n.supersededBy) this.add(n.supersededBy, n.feedId);
    }
  }

  /** An event was put at the end of the event map. */
  minted(feedId: string): void {
    this.place.set(feedId, this.place.size);
  }

  add(survivor: string, loser: string): void {
    const own = this.losers.get(survivor);
    if (own) own.add(loser);
    else this.losers.set(survivor, new Set([loser]));
  }

  delete(survivor: string, loser: string): void {
    const own = this.losers.get(survivor);
    own?.delete(loser);
    if (!own?.size) this.losers.delete(survivor);
  }

  placeOf(feedId: string): number {
    return this.place.get(feedId) ?? Infinity;
  }

  of(survivor: string): string[] {
    return [...(this.losers.get(survivor) ?? [])].sort((a, b) => this.placeOf(a) - this.placeOf(b));
  }

  entries(): [string, string[]][] {
    return [...this.losers.keys()].map((id) => [id, this.of(id)]);
  }
}

/** From the first to the last origin time, in ms. */
export type TimeRange = readonly [first: number, last: number];

/** The width of a time bucket of a cell: the widest pair-time window of the identity rules (config MAX_PAIR_DT_MS), so a
 *  look around one origin time reads three or four of them. */
const BUCKET_MS = 60_000;
/** An event whose rows' origin times lie further apart than this many buckets is looked at whatever the time asked for. */
const WIDE_BUCKETS = 10;
/** A cell with no more events than this is read whole. */
const SMALL_CELL = 16;

/** An event in its cell: the range of its origin times (its representative's and every row's), and its place among the
 *  events of the index, in the order they came in. */
interface CellEntry {
  feedId: string;
  lo: number;
  hi: number;
  order: number;
}

interface Cell {
  entries: Map<string, CellEntry>;
  /** The entries by time bucket, each in every bucket its range touches, and the `wide` ones; built once a cell that is
   *  not small is asked for a time. */
  times: { buckets: Map<number, Set<CellEntry>>; wide: Set<CellEntry> } | null;
}

const bucketOf = (ms: number): number => Math.floor(ms / BUCKET_MS);

/** Grid cell → the events in it, and within a dense cell the events by time, so a look for the events near a report
 *  reads those of its minutes and not a week of a swarm. */
export class CellIndex {
  private readonly cells = new Map<string, Cell>();
  private order = 0;

  /** The number of events in `cell`. */
  size(cell: string): number {
    return this.cells.get(cell)?.entries.size ?? 0;
  }

  idsIn(cell: string): Iterable<string> {
    return this.cells.get(cell)?.entries.keys() ?? [];
  }

  has(cell: string, feedId: string): boolean {
    return this.cells.get(cell)?.entries.has(feedId) === true;
  }

  /** Puts the event in `cell`, or gives it a new time range there. */
  set(cell: string, feedId: string, [lo, hi]: TimeRange): void {
    let c = this.cells.get(cell);
    if (!c) this.cells.set(cell, (c = { entries: new Map(), times: null }));
    const before = c.entries.get(feedId);
    if (before) {
      if (before.lo === lo && before.hi === hi) return;
      if (c.times) CellIndex.untime(c.times, before);
      before.lo = lo;
      before.hi = hi;
      if (c.times) CellIndex.time(c.times, before);
      return;
    }
    const entry = { feedId, lo, hi, order: this.order++ };
    c.entries.set(feedId, entry);
    if (c.times) CellIndex.time(c.times, entry);
  }

  delete(cell: string, feedId: string): boolean {
    const c = this.cells.get(cell);
    const entry = c?.entries.get(feedId);
    if (!c || !entry) return false;
    c.entries.delete(feedId);
    if (c.times) CellIndex.untime(c.times, entry);
    if (!c.entries.size) this.cells.delete(cell);
    return true;
  }

  /** The events of `cells` whose range touches the one given: cell by cell in the order given, and within a cell in the
   *  order they came in. */
  near(cells: Iterable<string>, [from, to]: TimeRange): string[] {
    const out: string[] = [];
    for (const key of cells) {
      const c = this.cells.get(key);
      if (!c) continue;
      const [first, last] = [bucketOf(from), bucketOf(to)];
      if (c.entries.size <= SMALL_CELL || !(last - first < c.entries.size)) {
        for (const e of c.entries.values()) if (e.lo <= to && e.hi >= from) out.push(e.feedId);
        continue;
      }
      const times = (c.times ??= CellIndex.timed(c.entries.values()));
      const hits: CellEntry[] = [];
      for (const e of times.wide) if (e.lo <= to && e.hi >= from) hits.push(e);
      for (let b = first; b <= last; b++) {
        // An entry of several buckets counts in the first one asked for.
        for (const e of times.buckets.get(b) ?? []) if (e.lo <= to && e.hi >= from && b === Math.max(first, bucketOf(e.lo))) hits.push(e);
      }
      for (const e of hits.sort((a, b) => a.order - b.order)) out.push(e.feedId);
    }
    return out;
  }

  /** Every event of the index with its cell and its range. */
  entries(): { cell: string; feedId: string; range: TimeRange }[] {
    return [...this.cells].flatMap(([cell, c]) => [...c.entries.values()].map((e) => ({ cell, feedId: e.feedId, range: [e.lo, e.hi] as const })));
  }

  private static timed(entries: Iterable<CellEntry>): NonNullable<Cell['times']> {
    const times = { buckets: new Map<number, Set<CellEntry>>(), wide: new Set<CellEntry>() };
    for (const e of entries) CellIndex.time(times, e);
    return times;
  }

  private static time(times: NonNullable<Cell['times']>, e: CellEntry): void {
    const [first, last] = [bucketOf(e.lo), bucketOf(e.hi)];
    if (!(last - first < WIDE_BUCKETS)) {
      times.wide.add(e);
      return;
    }
    for (let b = first; b <= last; b++) {
      const bucket = times.buckets.get(b);
      if (bucket) bucket.add(e);
      else times.buckets.set(b, new Set([e]));
    }
  }

  private static untime(times: NonNullable<Cell['times']>, e: CellEntry): void {
    if (times.wide.delete(e)) return;
    for (let b = bucketOf(e.lo); b <= bucketOf(e.hi); b++) {
      const bucket = times.buckets.get(b);
      bucket?.delete(e);
      if (!bucket?.size) times.buckets.delete(b);
    }
  }
}

type Solution = ProvenanceRow | RawObs;

/** A row that may be one of a pair, with the best partner it has among the rows. */
interface TwinRow {
  key: string;
  row: ProvenanceRow;
  /** The event that holds it. */
  feedId: string;
  best: { key: string; score: number } | null;
}

/** What ReviewedTwins asks about the rows and the events. */
export interface TwinRules {
  /** Whether a row takes part. */
  counts: (row: ProvenanceRow) => boolean;
  /** How well two solutions match, lower first, the same either way round; null: not one quake. */
  score: (a: Solution, b: Solution) => number | null;
  /** How far apart in time two solutions that match can be. */
  spanMs: number;
  /** An event's place in the event map: of a row that two live events hold, the first one's counts. */
  placeOf: (feedId: string) => number;
}

/** The mutual-best pairs among the rows of the live events that `counts` takes: each row's best partner is the one with the
 *  lowest score, then the smaller key (`provider:id`), and a pair is two rows that are each other's. A changed event
 *  costs its own rows and those within `spanMs` of them. */
export class ReviewedTwins {
  private readonly rows = new Map<string, TwinRow>();
  /** The rows by origin time. */
  private readonly sorted: TwinRow[] = [];
  /** The rows of each event, by key, and the events that hold each key. */
  private readonly held = new Map<string, Map<string, ProvenanceRow>>();
  private readonly holders = new Map<string, Set<string>>();
  private reports = new WeakMap<RawObs, string | null>();

  constructor(
    nodes: Iterable<EventNode>,
    private readonly rules: TwinRules,
  ) {
    for (const n of nodes) this.update(n);
  }

  /** Takes an event as it is now. */
  update(node: EventNode): void {
    const before = this.held.get(node.feedId);
    const now = new Map<string, ProvenanceRow>();
    if (node.state === 'live') {
      for (const r of node.provenance) {
        if (!this.rules.counts(r)) continue;
        const key = `${r.provider}:${r.nativeId}`;
        if (!now.has(key)) now.set(key, r);
      }
    }
    if (!before && !now.size) return;
    if (now.size) this.held.set(node.feedId, now);
    else this.held.delete(node.feedId);
    for (const key of before?.keys() ?? []) {
      if (now.has(key)) continue;
      const own = this.holders.get(key);
      own?.delete(node.feedId);
      if (!own?.size) this.holders.delete(key);
      this.settle(key);
    }
    for (const [key, row] of now) {
      if (before?.get(key) === row) continue;
      const own = this.holders.get(key);
      if (own) own.add(node.feedId);
      else this.holders.set(key, new Set([node.feedId]));
      this.settle(key);
    }
  }

  /** The key of the row `key` is a pair with. */
  twinOf(key: string): string | undefined {
    const best = this.rows.get(key)?.best;
    return best && this.rows.get(best.key)?.best?.key === key ? best.key : undefined;
  }

  /** The event that holds the row `key`. */
  holderOf(key: string): string | undefined {
    return this.rows.get(key)?.feedId;
  }

  /** The key of the row that `raw` is a pair with, counting the report in place of its own stored row; or null. */
  twinOfReport(raw: RawObs): string | null {
    const known = this.reports.get(raw);
    if (known !== undefined) return known;
    const own = `${raw.provider}:${raw.providerEventId}`;
    const best = this.bestOf(raw, own, own);
    const twin = best && this.bestOf(this.rows.get(best.key)!.row, best.key, own, raw)?.key === own ? best.key : null;
    this.reports.set(raw, twin);
    return twin;
  }

  /** Every pair, both ways. */
  pairs(): [string, string][] {
    return [...this.rows.keys()].flatMap((key) => {
      const twin = this.twinOf(key);
      return twin === undefined ? [] : [[key, twin] as [string, string]];
    });
  }

  /** The row `key` stands for is the one the first of its events holds, if any. */
  private settle(key: string): void {
    let first: string | undefined;
    for (const id of this.holders.get(key) ?? []) if (first === undefined || this.rules.placeOf(id) < this.rules.placeOf(first)) first = id;
    const row = first === undefined ? undefined : this.held.get(first)!.get(key)!;
    const before = this.rows.get(key);
    if (before && before.row === row) {
      before.feedId = first!;
      return;
    }
    this.reports = new WeakMap();
    if (before) this.remove(before);
    if (row) this.insert({ key, row, feedId: first!, best: null });
  }

  private insert(r: TwinRow): void {
    this.rows.set(r.key, r);
    this.sorted.splice(this.from(r.row.eventTimeMs), 0, r);
    for (const o of this.around(r.row)) {
      if (o === r) continue;
      const score = this.rules.score(r.row, o.row);
      if (score == null) continue;
      r.best = ReviewedTwins.better(r.best, { key: o.key, score });
      o.best = ReviewedTwins.better(o.best, { key: r.key, score });
    }
  }

  private remove(r: TwinRow): void {
    this.rows.delete(r.key);
    this.sorted.splice(this.sorted.indexOf(r, this.from(r.row.eventTimeMs)), 1);
    for (const o of this.around(r.row)) if (o.best?.key === r.key) o.best = this.bestOf(o.row, o.key, o.key);
  }

  /** The best partner of `a` (its key `key`) among the rows but `without`, and `also`, a report with the key `without`. */
  private bestOf(a: Solution, key: string, without: string, also?: RawObs): TwinRow['best'] {
    let best: TwinRow['best'] = null;
    const look = (o: Solution, k: string): void => {
      const score = this.rules.score(a, o);
      if (score != null) best = ReviewedTwins.better(best, { key: k, score });
    };
    for (const o of this.around(a)) if (o.key !== key && o.key !== without) look(o.row, o.key);
    if (also && Math.abs(also.eventTimeMs - a.eventTimeMs) <= this.rules.spanMs) look(also, without);
    return best;
  }

  private static better(a: TwinRow['best'], b: NonNullable<TwinRow['best']>): NonNullable<TwinRow['best']> {
    return !a || b.score < a.score || (b.score === a.score && b.key < a.key) ? b : a;
  }

  private around(a: Solution): TwinRow[] {
    return this.sorted.slice(this.from(a.eventTimeMs - this.rules.spanMs), this.from(a.eventTimeMs + this.rules.spanMs + 1));
  }

  /** The place of the first row at or after `ms`. */
  private from(ms: number): number {
    let lo = 0;
    let hi = this.sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.sorted[mid]!.row.eventTimeMs < ms) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
}
