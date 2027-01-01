import { eventDayKey, nodeToFeature } from './bitemporal.js';
import { CLEARTEXT_PROVIDERS, DAY_BYTES_LIMIT, DAY_KEEP_MAG } from './config.js';
import type { EventNode } from './types.js';

/**
 * The events derive publishes of a UTC day: all of them while they fit DAY_BYTES_LIMIT as partition lines, which every
 * day so far does. Over it, events are left out until the rest fits:
 *
 * 1. retired ones (superseded or tombstoned), the oldest retirement first;
 * 2. live ones only one source lists, below DAY_KEEP_MAG or of a source asked over plain http;
 * 3. the other live ones only one source lists;
 * 4. live ones two or more sources list.
 *
 * In 2 and 3 the next one is always of the source whose events of that step take up the most bytes, so the source that
 * fills the day gives way first; its smallest magnitude goes first, the newest origin among equal ones. 4 goes by
 * magnitude and origin alone.
 *
 * The choice depends only on the day's nodes, so a run over the same event map leaves out the same events, a frozen day
 * keeps its bytes, and the baseline (live-baseline.ts partitionTexts) rebuilds the partition derive wrote. An event left
 * out stays in the event map and in the observation log, its changes are in the change log, and it is published as soon
 * as the day has room; one left out when its day freezes for good is only in the observation log.
 */

/** A node's partition line in bytes, with `review_status`, which every surface but the oldest partitions carries. */
const lineBytes = (n: EventNode): number => Buffer.byteLength(JSON.stringify(nodeToFeature(n, { reviewStatus: true }))) + 1;

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const magOf = (n: EventNode): number => n.mag ?? -Infinity;
/** Which goes first: the smallest magnitude, then the newest origin, then the id. */
const smallestFirst = (a: EventNode, b: EventNode): number =>
  (magOf(a) === magOf(b) ? 0 : magOf(a) - magOf(b)) || b.eventTimeMs - a.eventTimeMs || cmp(a.feedId, b.feedId);
const oldestRetirementFirst = (a: EventNode, b: EventNode): number => cmp(a.lastIngestTime, b.lastIngestTime) || cmp(a.feedId, b.feedId);

/** The source of an event whose rows are all of one source, else null. */
function onlySource(n: EventNode): string | null {
  const first = n.provenance[0]?.provider ?? n.chosenProvider;
  return n.provenance.every((r) => r.provider === first) ? first : null;
}

/** The events of one day that are published, in the order given; the same array when all of them are. */
export function fitDay(nodes: EventNode[], limit: number = DAY_BYTES_LIMIT): EventNode[] {
  const bytes = new Map(nodes.map((n) => [n, lineBytes(n)]));
  let size = 0;
  for (const b of bytes.values()) size += b;
  if (size <= limit) return nodes;

  const out = new Set<EventNode>();
  const leaveOut = (n: EventNode): void => {
    out.add(n);
    size -= bytes.get(n)!;
  };
  const inOrder = (list: EventNode[], order: (a: EventNode, b: EventNode) => number): void => {
    for (const n of list.sort(order)) {
      if (size <= limit) return;
      leaveOut(n);
    }
  };
  const heaviestSourceFirst = (list: EventNode[]): void => {
    const sources = new Map<string, { bytes: number; nodes: EventNode[] }>();
    // Sorted so that the next one of a source is the last of its list.
    for (const n of list.sort((a, b) => smallestFirst(b, a))) {
      const id = onlySource(n)!;
      const s = sources.get(id) ?? sources.set(id, { bytes: 0, nodes: [] }).get(id)!;
      s.bytes += bytes.get(n)!;
      s.nodes.push(n);
    }
    while (size > limit && sources.size) {
      const [id, s] = [...sources].reduce((a, b) => (b[1].bytes > a[1].bytes || (b[1].bytes === a[1].bytes && b[0] < a[0]) ? b : a));
      const n = s.nodes.pop()!;
      s.bytes -= bytes.get(n)!;
      if (!s.nodes.length) sources.delete(id);
      leaveOut(n);
    }
  };

  const live = nodes.filter((n) => n.state === 'live');
  const single = live.filter((n) => onlySource(n) != null);
  const kept = (n: EventNode): boolean => magOf(n) >= DAY_KEEP_MAG && !CLEARTEXT_PROVIDERS.has(onlySource(n)!);
  inOrder(nodes.filter((n) => n.state !== 'live'), oldestRetirementFirst);
  heaviestSourceFirst(single.filter((n) => !kept(n)));
  heaviestSourceFirst(single.filter(kept));
  inOrder(live.filter((n) => onlySource(n) == null), smallestFirst);
  return nodes.filter((n) => !out.has(n));
}

export interface FittedDays {
  /** The events to publish, by UTC day; a day whose events were all left out has an empty list. */
  byDay: Map<string, EventNode[]>;
  /** The same, in the order given. */
  nodes: EventNode[];
  /** Events left out, by day; a day that fits has no entry. */
  shed: Record<string, number>;
  /** Events left out in all. */
  shedTotal: number;
}

/** fitDay over every day of `nodes`. */
export function fitDays(nodes: readonly EventNode[], limit: number = DAY_BYTES_LIMIT): FittedDays {
  const all = new Map<string, EventNode[]>();
  for (const n of nodes) {
    const day = eventDayKey(n.eventTimeMs);
    const list = all.get(day);
    if (list) list.push(n);
    else all.set(day, [n]);
  }
  const byDay = new Map<string, EventNode[]>();
  const shed: Record<string, number> = {};
  const out = new Set<EventNode>();
  for (const [day, list] of all) {
    const fit = fitDay(list, limit);
    byDay.set(day, fit);
    if (fit.length === list.length) continue;
    shed[day] = list.length - fit.length;
    const kept = new Set(fit);
    for (const n of list) if (!kept.has(n)) out.add(n);
  }
  return { byDay, nodes: out.size ? nodes.filter((n) => !out.has(n)) : [...nodes], shed, shedTotal: out.size };
}
