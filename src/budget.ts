import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { eventDayKey } from './bitemporal.js';
import {
  CLEARTEXT_PROVIDERS,
  CLEARTEXT_PROVIDER_DAY_BYTES,
  PROVIDER_DAY_BYTES,
  PROVIDER_DAY_EXTRA,
  PROVIDER_DAY_EXTRA_MAG,
  REVISIONS_PER_DAY,
  REVISIONS_PER_RUN,
  REVISION_LOG_SHARE,
  SOURCE_LOG_BYTES_PER_DAY,
} from './config.js';
import { Resolver, comcatKeysOf, namedKeys } from './dedup.js';
import type { EventNode, Extra, Observation, ProvenanceRow, RawObs } from './types.js';
import { IDENTITY_FIELDS, isRecord } from './util.js';

/**
 * What one source may add to the event map on the live path (aggregate), in two measures:
 *
 * - DayBudget: the bytes its events and rows take up in one UTC event day. The row cap (row-cap.ts) bounds one answer;
 *   this bounds what the answers of many runs add up to.
 * - LogLimit: the bytes of all its lines in the observation log in a UTC day, and how many of them revisions of its
 *   known reports may bring, so the change log and the observation log do not grow with how often a source changes its
 *   mind.
 *
 * A report left out changes nothing: it withdraws no event and does not advance the source's watermark, and a later
 * answer that lists it is judged again. derive has a limit of its own for a whole day, whichever sources fill it
 * (fit-days.ts).
 */

/** An event's own part of a partition line (its properties and `feed`, without the rows; 861 to 1,391 bytes on
 *  2026-12-20), charged to the source that represents it, also once it is retired. */
export const EVENT_BYTES = 1_200;
/** The part of a row's JSON that rowBytes does not measure: member names, licence and attribution. */
const ROW_FRAME_BYTES = 300;

type Report = Pick<RawObs, 'provider' | 'eventTimeMs' | 'providerUpdatedMs' | 'status' | 'lat' | 'lon' | 'depth' | 'mag' | 'magType' | 'place' | 'fields'>;

/** The bytes a report takes up as a provenance row: the same for a report and for the row stored from it. */
function rowBytes(id: string, r: Report): number {
  const values = [r.provider, id, r.eventTimeMs, r.providerUpdatedMs, r.status, r.lat, r.lon, r.depth, r.mag, r.magType, r.place, r.fields];
  return ROW_FRAME_BYTES + Buffer.byteLength(JSON.stringify(values));
}

/** The report without its original vocabulary, except the members the identity rules read. */
function withoutFields(raw: RawObs): RawObs {
  const fields: Extra = {};
  for (const [k, v] of Object.entries(raw.fields)) if (IDENTITY_FIELDS.has(k)) fields[k] = v;
  return { ...raw, fields };
}

const keyOf = (provider: string, id: string): string => `${provider}:${id}`;
const magOf = (r: { mag: number | null }): number => r.mag ?? -Infinity;
/** The reports to keep first: largest magnitude, then oldest origin, then id. */
const byWeight = (a: RawObs, b: RawObs): number =>
  (magOf(a) === magOf(b) ? 0 : magOf(b) - magOf(a)) ||
  a.eventTimeMs - b.eventTimeMs ||
  (a.providerEventId < b.providerEventId ? -1 : a.providerEventId > b.providerEventId ? 1 : 0);

export interface AdmittedRows {
  /** The reports to ingest, in the order given; one kept without its `fields` is a copy. */
  rows: RawObs[];
  /** Reports left out, in total and per source. */
  dropped: number;
  droppedBy: Record<string, number>;
  /** New reports kept without their `fields`, in total. */
  trimmed: number;
}

/** What an event takes up: the bytes of its rows by source, on each day it may lie on. */
interface Share {
  live: boolean;
  /** The day of its origin time and, while it is live, of each of its rows': whichever row comes to represent it, it lies
   *  on one of them. */
  days: Set<string>;
  bytes: Map<string, number>;
  /** The sources charged EVENT_BYTES: the one that represents it, or those that may after a change. */
  represents: Set<string>;
}
/** `<provider>|<day>` → bytes. */
type Charges = Map<string, number>;

const dayKeyOf = (provider: string, day: string): string => `${provider}|${day}`;
const add = (to: Charges, key: string, bytes: number): void => void to.set(key, (to.get(key) ?? 0) + bytes);
const budgetOf = (provider: string): number => (CLEARTEXT_PROVIDERS.has(provider) ? CLEARTEXT_PROVIDER_DAY_BYTES : PROVIDER_DAY_BYTES);
/** What a source may take up in a day at most, whatever it reports. */
const mostOf = (provider: string): number => budgetOf(provider) * PROVIDER_DAY_EXTRA;

function shareOf(n: EventNode): Share {
  const live = n.state === 'live';
  const bytes = new Map<string, number>();
  for (const r of n.provenance) add(bytes, r.provider, rowBytes(r.nativeId, r));
  return {
    live,
    days: new Set([eventDayKey(n.eventTimeMs), ...(live ? n.provenance.map((r) => eventDayKey(r.eventTimeMs)) : [])]),
    bytes,
    represents: new Set([n.chosenProvider]),
  };
}

function chargesOf(...shares: Share[]): Charges {
  const out: Charges = new Map();
  for (const s of shares) {
    for (const day of s.days) {
      for (const [p, n] of s.bytes) add(out, dayKeyOf(p, day), n);
      for (const p of s.represents) add(out, dayKeyOf(p, day), EVENT_BYTES);
    }
  }
  return out;
}

/** Sets of alias keys that lead to one event, and the days each set's reports and events lie on. */
class LinkedIds {
  private readonly parent = new Map<string, string>();
  private readonly days = new Map<string, Set<string>>();

  private root(key: string): string {
    let k = key;
    for (let p = this.parent.get(k); p !== undefined && p !== k; p = this.parent.get(k)) {
      this.parent.set(k, this.parent.get(p) ?? p);
      k = p;
    }
    return k;
  }

  link(keys: readonly string[], days: Iterable<string>): void {
    const root = this.root(keys[0]!);
    this.parent.set(root, root);
    const all = this.days.get(root) ?? this.days.set(root, new Set()).get(root)!;
    for (const d of days) all.add(d);
    for (const key of keys.slice(1)) {
      const other = this.root(key);
      if (other === root) continue;
      this.parent.set(other, root);
      for (const d of this.days.get(other) ?? []) all.add(d);
      this.days.delete(other);
    }
  }

  daysOf(key: string): ReadonlySet<string> {
    return this.days.get(this.root(key)) ?? new Set();
  }
}

/**
 * The bytes each source takes up per UTC event day, over the events given (the loaded event map, every state). A row is
 * stored with its event, so it counts on the event's day; one of a live event counts on every day a row of that event
 * has its origin on, since the event moves there when that row comes to represent it.
 *
 * Two steps keep a source within its budget. `admit` chooses among the reports of an answer before the first one is
 * ingested. A Resolver given this budget (its `budget` option) then asks it before each row it stores and each pair it
 * folds, where the event a report joins is known, and keeps it up to date (`update`).
 */
export class DayBudget {
  private readonly used: Charges = new Map();
  private readonly nodes = new Map<string, EventNode>();
  private readonly shares = new Map<string, Share>();
  private readonly exempt = new Set<RawObs>();
  /** Reports the Resolver left out (IngestResult.overBudget), per source. */
  readonly refused: Record<string, number> = {};

  constructor(nodes: Iterable<EventNode>) {
    for (const n of nodes) this.update(n);
  }

  usedBy(provider: string, day: string): number {
    return this.used.get(dayKeyOf(provider, day)) ?? 0;
  }

  /** Counts an event as it is now, in place of what it counted before. */
  update(node: EventNode): void {
    const before = this.shares.get(node.feedId);
    if (before) for (const [k, n] of chargesOf(before)) add(this.used, k, -n);
    const share = shareOf(node);
    for (const [k, n] of chargesOf(share)) add(this.used, k, n);
    this.shares.set(node.feedId, share);
    this.nodes.set(node.feedId, node);
  }

  /** Whether every source stays within its most (mostOf) on each day where `next` takes up more than `now`. */
  private within(now: Charges, next: Charges): boolean {
    for (const [k, n] of next) {
      const more = n - (now.get(k) ?? 0);
      if (more > 0 && (this.used.get(k) ?? 0) + more > mostOf(k.slice(0, k.lastIndexOf('|')))) return false;
    }
    return true;
  }

  /** Whether the event `node` (none: a new event) may hold `raw`, as a new row or in place of its stored one. */
  takes(node: EventNode | undefined, raw: RawObs): boolean {
    if (this.exempt.has(raw)) return true;
    const rows = (node?.provenance ?? []).filter((r) => r.provider !== raw.provider || r.nativeId !== raw.providerEventId);
    const bytes = new Map([[raw.provider, rowBytes(raw.providerEventId, raw)]]);
    for (const r of rows) add(bytes, r.provider, rowBytes(r.nativeId, r));
    const next: Share = {
      live: true,
      days: new Set([raw, ...rows].map((r) => eventDayKey(r.eventTimeMs))),
      bytes,
      represents: new Set([raw.provider, ...(rows.length ? [node!.chosenProvider] : [])]),
    };
    return this.within(node ? chargesOf(shareOf(node)) : new Map(), chargesOf(next));
  }

  /** Whether `loser` may fold into `survivor`: the survivor takes over its rows, and the loser keeps a copy on its day. */
  mayFold(survivor: EventNode, loser: EventNode): boolean {
    const a = this.shares.get(survivor.feedId) ?? shareOf(survivor);
    const b = this.shares.get(loser.feedId) ?? shareOf(loser);
    const bytes = new Map(a.bytes);
    for (const [p, n] of b.bytes) add(bytes, p, n);
    const joined: Share = { live: true, days: new Set([...a.days, ...b.days]), bytes, represents: new Set([...a.represents, ...b.represents]) };
    return this.within(chargesOf(a, b), chargesOf(joined, { ...b, live: false, days: new Set([eventDayKey(loser.eventTimeMs)]) }));
  }

  /** Counts a report the Resolver leaves out. */
  refuse(raw: RawObs): void {
    this.refused[raw.provider] = (this.refused[raw.provider] ?? 0) + 1;
  }

  /**
   * The reports among `rows` that fit their source's budget; it charges nothing (`update` does, once they are stored).
   *
   * A revision of a stored report counts with what it adds on the days of its event, and whole on the day of its origin
   * when the event has no row there. A new report counts on the day of its origin and on the days of every event and
   * report its ids lead to (its own id, the ids it names, and theirs in turn, in the map and in `rows`), since it joins
   * one of them. It fits when it fits on all its days.
   *
   * A report equal to the stored one costs nothing. While a source's reports fit PROVIDER_DAY_BYTES
   * (CLEARTEXT_PROVIDER_DAY_BYTES) all of them pass. Over it, a revision of a stored report passes up to
   * PROVIDER_DAY_EXTRA times the budget, larger magnitudes first, and leaves the stored one as it is past that. Then the
   * new reports: from PROVIDER_DAY_EXTRA_MAG on, for a source on https, up to the same extra; the others up to the
   * budget. New reports lose their `fields` first, the smallest magnitudes before the larger ones, and are left out in
   * the same order when that is not enough. `exempt` reports (a hand-dispatched recovery) are charged and always pass,
   * here and in the Resolver.
   */
  admit(rows: readonly RawObs[], exempt: ReadonlySet<RawObs> = new Set()): AdmittedRows {
    for (const r of exempt) this.exempt.add(r);
    // A row can be in a live event and in one folded into it: only the live event's is one a report revises.
    const stored = new Map<string, { row: ProvenanceRow; node: EventNode }>();
    const linked = new LinkedIds();
    for (const n of this.nodes.values()) {
      if (n.state !== 'live') continue;
      for (const row of n.provenance) stored.set(keyOf(row.provider, row.nativeId), { row, node: n });
      linked.link([`#${n.feedId}`, ...n.aliases, ...n.provenance.flatMap((r) => [keyOf(r.provider, r.nativeId), ...comcatKeysOf(r)])], this.shares.get(n.feedId)!.days);
    }
    for (const raw of rows) linked.link([keyOf(raw.provider, raw.providerEventId), ...namedKeys(raw)], [eventDayKey(raw.eventTimeMs)]);

    interface Candidate {
      raw: RawObs;
      cost: [day: string, bytes: number][];
    }
    const costOf = (raw: RawObs, held: { row: ProvenanceRow; node: EventNode } | undefined): Candidate['cost'] => {
      const own = eventDayKey(raw.eventTimeMs);
      const size = rowBytes(raw.providerEventId, raw);
      if (!held) {
        return [...linked.daysOf(keyOf(raw.provider, raw.providerEventId))].map((day) => [day, day === own ? size + EVENT_BYTES : size]);
      }
      const days = this.shares.get(held.node.feedId)!.days;
      const more = Math.max(0, size - rowBytes(held.row.nativeId, held.row));
      const cost: Candidate['cost'] = [...days].map((day) => [day, more]);
      if (!days.has(own)) cost.push([own, size + EVENT_BYTES]);
      return cost;
    };

    const used: Charges = new Map(this.used);
    const groups = new Map<string, { known: Candidate[]; fresh: Candidate[] }>();
    for (const raw of rows) {
      const held = stored.get(keyOf(raw.provider, raw.providerEventId));
      if (held && Resolver.solutionEqual(held.row, raw)) continue;
      const cost = costOf(raw, held);
      if (exempt.has(raw)) {
        for (const [day, n] of cost) add(used, dayKeyOf(raw.provider, day), n);
        continue;
      }
      const g = groups.get(raw.provider) ?? groups.set(raw.provider, { known: [], fresh: [] }).get(raw.provider)!;
      (held ? g.known : g.fresh).push({ raw, cost });
    }

    const out = new Set<RawObs>();
    const slim = new Map<RawObs, RawObs>();
    const droppedBy: Record<string, number> = {};
    const drop = (raw: RawObs): void => {
      out.add(raw);
      droppedBy[raw.provider] = (droppedBy[raw.provider] ?? 0) + 1;
    };
    for (const [provider, { known, fresh }] of groups) {
      const https = !CLEARTEXT_PROVIDERS.has(provider);
      const usedOn = (day: string): number => used.get(dayKeyOf(provider, day)) ?? 0;
      for (const { raw, cost } of known.sort((a, b) => byWeight(a.raw, b.raw))) {
        if (cost.some(([day, n]) => n > 0 && usedOn(day) + n > mostOf(provider))) drop(raw);
        else for (const [day, n] of cost) add(used, dayKeyOf(provider, day), n);
      }
      const large = (r: Candidate): boolean => https && magOf(r.raw) >= PROVIDER_DAY_EXTRA_MAG;
      for (const [part, limit] of [[fresh.filter(large), mostOf(provider)], [fresh.filter((r) => !large(r)), budgetOf(provider)]] as const) {
        part.sort((a, b) => byWeight(a.raw, b.raw));
        // What the part takes up on each day; a report gives way while one of its days is over.
        const size: Charges = new Map();
        for (const { cost } of part) for (const [day, n] of cost) add(size, day, n);
        const over = ({ cost }: Candidate): boolean => cost.some(([day]) => usedOn(day) + size.get(day)! > limit);
        for (const r of [...part].reverse()) {
          if (!over(r)) continue;
          const bare = withoutFields(r.raw);
          const less = rowBytes(r.raw.providerEventId, r.raw) - rowBytes(bare.providerEventId, bare);
          if (less <= 0) continue;
          for (const [day] of r.cost) add(size, day, -less);
          r.cost = r.cost.map(([day, n]) => [day, n - less]);
          slim.set(r.raw, bare);
        }
        for (const r of [...part].reverse()) {
          if (!over(r)) continue;
          for (const [day, n] of r.cost) add(size, day, -n);
          slim.delete(r.raw);
          drop(r.raw);
        }
        for (const [day, n] of size) add(used, dayKeyOf(provider, day), n);
      }
    }
    return {
      rows: out.size || slim.size ? rows.filter((r) => !out.has(r)).map((r) => slim.get(r) ?? r) : [...rows],
      dropped: out.size,
      droppedBy,
      trimmed: slim.size,
    };
  }
}

type ReportKind = ReturnType<Resolver['reportKind']>;

/** knowledge/index/log_counts.json: what each source brought to the observation log on one UTC day (`day`). */
export interface LogCounts {
  day: string;
  /** The bytes of all its lines, of every op. */
  bytes: Record<string, number>;
  /** The lines the revisions of its known reports brought. */
  revisions: Record<string, number>;
}

const noCounts = (day = ''): LogCounts => ({ day, bytes: {}, revisions: {} });

/** The counts in `path`; none when the file is missing. One that cannot be read counts as none and says so. */
export function loadLogCounts(path: string): { counts: LogCounts; unreadable: boolean } {
  if (!existsSync(path)) return { counts: noCounts(), unreadable: false };
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(raw) || typeof raw['day'] !== 'string') return { counts: noCounts(), unreadable: true };
    const counts = noCounts(raw['day']);
    for (const part of ['bytes', 'revisions'] as const) {
      const map = raw[part];
      if (!isRecord(map)) return { counts: noCounts(), unreadable: true };
      counts[part] = Object.fromEntries(Object.entries(map).filter((e): e is [string, number] => Number.isSafeInteger(e[1]) && (e[1] as number) > 0));
    }
    return { counts, unreadable: false };
  } catch {
    return { counts: noCounts(), unreadable: true };
  }
}

export function saveLogCounts(path: string, counts: LogCounts): void {
  mkdirSync(dirname(path), { recursive: true });
  const sorted = (map: Record<string, number>): Record<string, number> => Object.fromEntries(Object.entries(map).sort(([a], [b]) => (a < b ? -1 : 1)));
  writeFileSync(path, JSON.stringify({ day: counts.day, bytes: sorted(counts.bytes), revisions: sorted(counts.revisions) }, null, 1) + '\n');
}

const bump = (map: Record<string, number>, provider: string, n: number): void => void (map[provider] = (map[provider] ?? 0) + n);
const total = (map: Readonly<Record<string, number>>): number => Object.values(map).reduce((n, h) => n + h, 0);

/** The most characters of a `reason` on a line without its text. */
const SHORT_REASON_CHARS = 256;

/** The line without the text its source or the feed wrote into it. What is left names the event, the report and its
 *  solution, which is what a replay of a withdrawal or a fold needs, and is at most about 1.5 KB (usually 400 to 500
 *  bytes). */
function withoutText(line: Observation): Observation {
  return { ...line, status: null, magType: null, place: null, fields: {}, ...(line.reason ? { reason: line.reason.slice(0, SHORT_REASON_CHARS) } : {}) };
}

/**
 * The limit on what one source writes to the observation log in a UTC day (SOURCE_LOG_BYTES_PER_DAY). LogBuffer passes
 * it every line it writes (`fit`), so a report, a withdrawal, a fold and a feed-side step all count alike, under the
 * source the line names, at the moment they are written.
 *
 * Past the limit a line is still written, since the log has one for every change of an event, but without its text
 * (withoutText), and the source's reports are left out before they are ingested (`holds`), so what is left to write are
 * the withdrawals and folds of rows the feed holds already. Withdrawals never wait.
 *
 * Reports of known ids wait earlier: from REVISION_LOG_SHARE of the limit on, or once they have brought
 * REVISIONS_PER_RUN lines in the run or REVISIONS_PER_DAY in the day, so a source that revises without end still brings
 * new earthquakes.
 */
export class LogLimit {
  private readonly day: LogCounts;
  private readonly runRevisions: Record<string, number> = {};
  /** Changed reports of known ids left out, per source. */
  readonly held: Record<string, number> = {};
  /** Reports of new ids left out, per source. */
  readonly heldNew: Record<string, number> = {};
  /** Lines written without their text, per source. */
  readonly shortened: Record<string, number> = {};

  constructor(before: LogCounts, nowMs: number) {
    const day = eventDayKey(nowMs);
    this.day = before.day === day ? { day, bytes: { ...before.bytes }, revisions: { ...before.revisions } } : noCounts(day);
  }

  private bytesOf(provider: string): number {
    return this.day.bytes[provider] ?? 0;
  }

  /** The line to write, counted. */
  fit(line: Observation): Observation {
    const p = line.provider;
    const over = this.bytesOf(p) >= SOURCE_LOG_BYTES_PER_DAY;
    const out = over ? withoutText(line) : line;
    if (over) bump(this.shortened, p, 1);
    bump(this.day.bytes, p, Buffer.byteLength(JSON.stringify(out)) + 1);
    return out;
  }

  /** Whether a report of this kind (Resolver.reportKind) must be left out, and counts it when it would have changed
   *  something. Asked before the report is ingested. */
  holds(raw: RawObs, kind: ReportKind): boolean {
    const p = raw.provider;
    const bytes = this.bytesOf(p);
    if (kind === 'new') {
      if (bytes < SOURCE_LOG_BYTES_PER_DAY) return false;
      bump(this.heldNew, p, 1);
      return true;
    }
    if (bytes < SOURCE_LOG_BYTES_PER_DAY * REVISION_LOG_SHARE && (this.runRevisions[p] ?? 0) < REVISIONS_PER_RUN && (this.day.revisions[p] ?? 0) < REVISIONS_PER_DAY) return false;
    if (kind === 'revised') bump(this.held, p, 1);
    return true;
  }

  /** Counts the lines a report of this kind brought against the limits on revisions. */
  countRevision(raw: RawObs, kind: ReportKind, lines: number): void {
    if (kind === 'new' || !lines) return;
    bump(this.runRevisions, raw.provider, lines);
    bump(this.day.revisions, raw.provider, lines);
  }

  get heldTotal(): number {
    return total(this.held);
  }

  get shortenedTotal(): number {
    return total(this.shortened);
  }

  /** What to store for the next run. */
  counts(): LogCounts {
    return this.day;
  }
}
