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
} from './config.js';
import { Resolver } from './dedup.js';
import type { EventNode, Extra, ProvenanceRow, RawObs } from './types.js';
import { IDENTITY_FIELDS, isRecord } from './util.js';

/**
 * What one source may add to the event map on the live path (aggregate), in two measures:
 *
 * - DayBudget: the bytes its events and rows take up in one UTC event day. The row cap (row-cap.ts) bounds one answer;
 *   this bounds what the answers of many runs add up to.
 * - RevisionLimit: the log lines the revisions of its known reports bring a run and a UTC day, so the change log and the
 *   observation log do not grow with how often a source changes its mind.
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

/** The bytes each source takes up per UTC event day, over the nodes given (the loaded event map, every state) and the
 *  reports admitted since. */
export class DayBudget {
  /** `<provider>|<day>` → bytes. */
  private readonly used = new Map<string, number>();
  private readonly stored = new Map<string, { row: ProvenanceRow; day: string; bytes: number }>();

  constructor(nodes: Iterable<EventNode>) {
    for (const n of nodes) {
      const day = eventDayKey(n.eventTimeMs);
      this.charge(n.chosenProvider, day, EVENT_BYTES);
      for (const row of n.provenance) {
        const bytes = rowBytes(row.nativeId, row);
        // A row can be in a live event and in one folded into it: the live event's is the one a report revises.
        const k = keyOf(row.provider, row.nativeId);
        if (n.state === 'live' || !this.stored.has(k)) this.stored.set(k, { row, day, bytes });
        this.charge(row.provider, day, bytes);
      }
    }
  }

  usedBy(provider: string, day: string): number {
    return this.used.get(`${provider}|${day}`) ?? 0;
  }

  private charge(provider: string, day: string, bytes: number): void {
    const k = `${provider}|${day}`;
    this.used.set(k, (this.used.get(k) ?? 0) + bytes);
  }

  /**
   * The reports among `rows` that fit their source's budget of their event day, and charges them. A report equal to the
   * stored one costs nothing. While a source's reports of a day fit PROVIDER_DAY_BYTES (CLEARTEXT_PROVIDER_DAY_BYTES)
   * all of them pass. Over it, a revision of a stored report passes up to PROVIDER_DAY_EXTRA times the budget, larger
   * magnitudes first, and leaves the stored one as it is past that. Then the new reports: from PROVIDER_DAY_EXTRA_MAG on,
   * for a source on https, up to the same extra; the others up to the budget. New reports lose their `fields` first, the
   * smallest magnitudes before the larger ones, and are left out in the same order when that is not enough. `exempt`
   * reports (a hand-dispatched recovery) are charged and always pass.
   */
  admit(rows: readonly RawObs[], exempt: ReadonlySet<RawObs> = new Set()): AdmittedRows {
    const groups = new Map<string, { provider: string; day: string; known: { raw: RawObs; bytes: number }[]; fresh: { raw: RawObs; bytes: number }[] }>();
    for (const raw of rows) {
      const own = eventDayKey(raw.eventTimeMs);
      const held = this.stored.get(keyOf(raw.provider, raw.providerEventId));
      if (held && Resolver.solutionEqual(held.row, raw)) continue;
      const size = rowBytes(raw.providerEventId, raw);
      // A stored row stays on the day of its event while its own origin day does not change; else it is new to its day.
      const stays = held && eventDayKey(held.row.eventTimeMs) === own;
      const day = stays ? held.day : own;
      const bytes = stays ? Math.max(0, size - held.bytes) : size + EVENT_BYTES;
      if (exempt.has(raw)) {
        this.charge(raw.provider, day, bytes);
        continue;
      }
      const k = `${raw.provider}|${day}`;
      const g = groups.get(k) ?? groups.set(k, { provider: raw.provider, day, known: [], fresh: [] }).get(k)!;
      (held ? g.known : g.fresh).push({ raw, bytes });
    }

    const out = new Set<RawObs>();
    const slim = new Map<RawObs, RawObs>();
    const droppedBy: Record<string, number> = {};
    const drop = (raw: RawObs): void => {
      out.add(raw);
      droppedBy[raw.provider] = (droppedBy[raw.provider] ?? 0) + 1;
    };
    for (const { provider, day, known, fresh } of groups.values()) {
      const https = !CLEARTEXT_PROVIDERS.has(provider);
      const budget = https ? PROVIDER_DAY_BYTES : CLEARTEXT_PROVIDER_DAY_BYTES;
      const extra = budget * PROVIDER_DAY_EXTRA;
      const total = [...known, ...fresh].reduce((n, r) => n + r.bytes, 0);
      if (this.usedBy(provider, day) + total <= budget) {
        this.charge(provider, day, total);
        continue;
      }
      for (const { raw, bytes } of known.sort((a, b) => byWeight(a.raw, b.raw))) {
        if (bytes === 0) continue;
        if (this.usedBy(provider, day) + bytes <= extra) this.charge(provider, day, bytes);
        else drop(raw);
      }
      const large = (r: { raw: RawObs }): boolean => https && magOf(r.raw) >= PROVIDER_DAY_EXTRA_MAG;
      for (const [part, limit] of [[fresh.filter(large), extra], [fresh.filter((r) => !large(r)), budget]] as const) {
        part.sort((a, b) => byWeight(a.raw, b.raw));
        const room = limit - this.usedBy(provider, day);
        const cost = part.map((r) => r.bytes);
        let size = cost.reduce((n, b) => n + b, 0);
        for (let i = part.length - 1; i >= 0 && size > room; i--) {
          const bare = withoutFields(part[i]!.raw);
          const bytes = rowBytes(bare.providerEventId, bare) + EVENT_BYTES;
          if (bytes >= cost[i]!) continue;
          size -= cost[i]! - bytes;
          cost[i] = bytes;
          slim.set(part[i]!.raw, bare);
        }
        for (let i = part.length - 1; i >= 0 && size > room; i--) {
          size -= cost[i]!;
          slim.delete(part[i]!.raw);
          drop(part[i]!.raw);
        }
        this.charge(provider, day, size);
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

/** knowledge/index/revision_counts.json: the log lines each source's revisions brought on one UTC day (`day`). */
export interface RevisionCounts {
  day: string;
  lines: Record<string, number>;
}

/** The counts in `path`; none when the file is missing. One that cannot be read counts as none and says so. */
export function loadRevisionCounts(path: string): { counts: RevisionCounts; unreadable: boolean } {
  const none: RevisionCounts = { day: '', lines: {} };
  if (!existsSync(path)) return { counts: none, unreadable: false };
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(raw) || typeof raw['day'] !== 'string' || !isRecord(raw['lines'])) return { counts: none, unreadable: true };
    const lines = Object.fromEntries(Object.entries(raw['lines']).filter((e): e is [string, number] => Number.isSafeInteger(e[1]) && (e[1] as number) > 0));
    return { counts: { day: raw['day'], lines }, unreadable: false };
  } catch {
    return { counts: none, unreadable: true };
  }
}

export function saveRevisionCounts(path: string, counts: RevisionCounts): void {
  mkdirSync(dirname(path), { recursive: true });
  const lines = Object.fromEntries(Object.keys(counts.lines).sort().map((k) => [k, counts.lines[k]]));
  writeFileSync(path, JSON.stringify({ day: counts.day, lines }, null, 1) + '\n');
}

/**
 * The limit on revisions, for one run. A source whose revisions have brought REVISIONS_PER_RUN log lines in the run, or
 * REVISIONS_PER_DAY since 00:00 UTC, has its further reports of known ids left out (`held`); its reports of new ids are
 * ingested as usual (the day budget bounds those), so a source that revises without end still brings new earthquakes.
 */
export class RevisionLimit {
  private readonly run = new Map<string, number>();
  private readonly day: string;
  private readonly before: Record<string, number>;
  /** Changed reports of known ids left out, per source. */
  readonly held: Record<string, number> = {};

  constructor(counts: RevisionCounts, nowMs: number) {
    this.day = eventDayKey(nowMs);
    this.before = counts.day === this.day ? counts.lines : {};
  }

  /** Whether a report of this kind (Resolver.reportKind) must be left out, and counts it when it would have changed
   *  something. Asked before the report is ingested. */
  holds(raw: RawObs, kind: ReportKind): boolean {
    if (kind === 'new') return false;
    const run = this.run.get(raw.provider) ?? 0;
    if (run < REVISIONS_PER_RUN && (this.before[raw.provider] ?? 0) + run < REVISIONS_PER_DAY) return false;
    if (kind === 'revised') this.held[raw.provider] = (this.held[raw.provider] ?? 0) + 1;
    return true;
  }

  /** Counts the log lines a report of this kind brought. */
  count(raw: RawObs, kind: ReportKind, lines: number): void {
    if (kind !== 'new' && lines > 0) this.run.set(raw.provider, (this.run.get(raw.provider) ?? 0) + lines);
  }

  get heldTotal(): number {
    return Object.values(this.held).reduce((n, h) => n + h, 0);
  }

  /** What to store for the next run. */
  counts(): RevisionCounts {
    const lines = { ...this.before };
    for (const [p, n] of this.run) lines[p] = (lines[p] ?? 0) + n;
    return { day: this.day, lines };
  }
}
