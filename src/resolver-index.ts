import type { EventNode } from './types.js';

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

  of(survivor: string): string[] {
    const at = (id: string): number => this.place.get(id) ?? Infinity;
    return [...(this.losers.get(survivor) ?? [])].sort((a, b) => at(a) - at(b));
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
