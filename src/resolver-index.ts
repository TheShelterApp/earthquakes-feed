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
