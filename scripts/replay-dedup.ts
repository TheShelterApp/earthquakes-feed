/**
 * Replay a slice of the observation log through the Resolver and report what the dedup
 * rules make of it — the review surface for a rule change (PF-1, 2026-09-28).
 *
 * Usage:
 *   npx tsx scripts/replay-dedup.ts --logs <lines.ndjson>... [--baseline <dedup.ts>] [--heal] [--out <report.md>]
 *   npx tsx scripts/replay-dedup.ts --logs <lines.ndjson>... --live [--from <iso>] [--out <change log prefix>]
 *   npx tsx scripts/replay-dedup.ts --logs <lines.ndjson>... --source-trust [--from <iso>] [--out <report.md>]
 *
 * Input: observation-log lines (op observe / tombstone), e.g. exported from the data branch:
 *   for h in $(git ls-tree --name-only origin/data:knowledge/observations/ingest=2026/09/25); do
 *     git show origin/data:knowledge/observations/ingest=2026/09/25/$h; done > /tmp/25.ndjson
 * The log only holds lines that changed something and replaying them in seq order rebuilds
 * the same event_map (design §8.10), so the replay IS the production decision path.
 *
 * "Before" = the feed_id every line was logged under (what production decided at the time).
 * --baseline <module> additionally replays another dedup module exporting `Resolver` (e.g.
 * `git show <sha>:src/dedup.ts` with its relative imports pointed at this checkout) over the
 * same lines, as a second "before" that rules out cross-window effects.
 * --heal runs the one-time heal pass (Resolver.heal, when the module has it) at the end of
 * each replay, so the report also shows what it would fold on top of the replayed state.
 * op:merge / op:correction lines are not replayed: the rules under test make their own folds.
 *
 * --live replays the lines run by run as aggregate does (a new Resolver at each ingest time over the hot window, the
 * run's reports, those of plain http sources last (src/cleartext.ts), then the feed-side steps with the regular heal),
 * once with aggregate's LIVE_RESOLVER_OPTIONS and once with its identity rules alone, and compares the change lines the
 * two write, from the first run at or after --from on: they must be the same bytes (exit 1 when they are not). --out
 * writes both change logs (<prefix>.live.ndjson, <prefix>.plain.ndjson).
 *
 * --source-trust replays the same way twice, with config IdentityRules `sourceTrust` on and off, and lists what the rule
 * changes in the events as the feed last held them: another representative, one event that is several and several that are
 * one, other events whose rows differ, the rows marked as strays, the revisions of plain http sources held and the joins
 * by a ComCat id refused. --from leaves out the events with an older origin (the first runs start from an empty map).
 * Late reports are in the log only once they were added, so the withholding of late reports does not show.
 *
 * The report lists: node counts, every logged group the new rules fold together (with each
 * member's solution, its distance / Δt to the survivor and whether it joined at first sight
 * or through op:merge), every logged group the new rules split, and every pair of live
 * M ≥ 5.5 events within 50 km / 60 s that did NOT fold, with the gate that kept them apart.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { joinCleartextRows } from '../src/cleartext.js';
import { CLEARTEXT_PROVIDERS, LIVE_INDEX_DAYS, LIVE_RESOLVER_OPTIONS } from '../src/config.js';
import { REHOMED_REASON_PREFIX, Resolver } from '../src/dedup.js';
import { haversineKm } from '../src/geo.js';
import { runFeedSideSteps } from '../src/heal.js';
import { LogBuffer, observationToRaw } from '../src/oplog.js';
import { configMap, loadRegistry, priorityMap } from '../src/providers.js';
import type { EventNode, Observation, RawObs } from '../src/types.js';
import { isoFromMs } from '../src/util.js';

interface ResolverLike {
  ingest(raw: ReturnType<typeof observationToRaw>, ingestTime: string): { node: EventNode; changed: boolean; merges?: { survivor: EventNode; loser: EventNode; reason: string }[] };
  tombstoneProvider(raw: ReturnType<typeof observationToRaw>, ingestTime: string): { node: EventNode } | null;
  whyNotMerged?(a: EventNode, b: EventNode): string | null;
  heal?(ingestTime: string): { merges: { survivor: EventNode; loser: EventNode; reason: string }[] };
}
type ResolverCtor = new (map: Map<string, EventNode>, prio: Map<string, number>, cfg: Map<string, unknown>, nowMs: number, opts: { hotFloorMs?: number }) => ResolverLike;

const args = process.argv.slice(2);
const opt = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const logFiles: string[] = [];
for (let i = args.indexOf('--logs') + 1; i > 0 && i < args.length && !args[i]!.startsWith('--'); i++) logFiles.push(args[i]!);
if (!logFiles.length) {
  console.error('usage: replay-dedup --logs <lines.ndjson>... [--baseline <dedup.ts>] [--out <report.md>]');
  process.exit(2);
}
const baselinePath = opt('--baseline');
const healFlag = args.includes('--heal');
const outPath = opt('--out');

const lines: Observation[] = logFiles
  .flatMap((f) => readFileSync(f, 'utf8').split('\n'))
  .filter((l) => l.trim())
  .map((l) => JSON.parse(l) as Observation)
  .sort((a, b) => a.seq - b.seq);
if (args.includes('--live')) {
  compareLiveOptions();
  process.exit();
}
if (args.includes('--source-trust')) {
  compareSourceTrust();
  process.exit();
}
const key = (o: { provider: string; provider_event_id: string }): string => `${o.provider}:${o.provider_event_id}`;
const registryPath = resolve(new URL('../providers/registry.json', import.meta.url).pathname);
const registry = loadRegistry(registryPath);
const prio = priorityMap(registry);
const cfg = configMap(registry);
const lastIngestMs = lines.reduce((m, o) => Math.max(m, Date.parse(o.ingest_time)), -Infinity);
const nowMs = lastIngestMs + 3600_000;

/** A run-by-run replay of the log as aggregate takes it in, with these Resolver options. `onRun` sees each run once its
 *  steps are done, `onLeave` each event that leaves the loaded days. */
function replayRuns(
  options: ConstructorParameters<typeof Resolver>[4],
  onRun: (at: string, resolver: Resolver, log: LogBuffer) => void,
  onLeave: (node: EventNode) => void = () => {},
): { map: Map<string, EventNode>; runs: number } {
  const providers = loadRegistry(resolve(new URL('../providers/registry.json', import.meta.url).pathname));
  const runs = new Map<string, Observation[]>();
  for (const o of lines) (runs.get(o.ingest_time) ?? runs.set(o.ingest_time, []).get(o.ingest_time)!).push(o);
  const map = new Map<string, EventNode>();
  const scratch = mkdtempSync(join(tmpdir(), 'replay-live-'));
  let seq = 0;
  for (const [at, reports] of runs) {
    const nowMs = Date.parse(at);
    // aggregate loads the last LIVE_INDEX_DAYS of events.
    for (const [id, n] of map) {
      if (n.eventTimeMs >= nowMs - LIVE_INDEX_DAYS * 86_400_000) continue;
      onLeave(n);
      map.delete(id);
    }
    const resolver = new Resolver(map, priorityMap(providers), configMap(providers), nowMs, options);
    const log = new LogBuffer(seq, at);
    const cleartext: RawObs[] = [];
    for (const o of reports) {
      const raw = observationToRaw(o);
      if (o.op === 'observe' && CLEARTEXT_PROVIDERS.has(o.provider)) cleartext.push(raw);
      else if (o.op === 'observe') log.recordIngest(raw, resolver.ingest(raw, at));
      else if (o.op === 'tombstone' && !o.reason?.startsWith(REHOMED_REASON_PREFIX)) {
        const r = resolver.tombstoneProvider(raw, at);
        if (r?.changed) log.record(raw, r, 'tombstone', o.reason);
      }
    }
    joinCleartextRows(resolver, log, cleartext, at);
    // A clock that stands still: the comparison must not depend on the heal's time limit.
    runFeedSideSteps(scratch, resolver, log, { healDue: false, loadDays: LIVE_INDEX_DAYS, ingestTime: at, now: () => 0 });
    seq = log.seq;
    onRun(at, resolver, log);
  }
  rmSync(scratch, { recursive: true, force: true });
  return { map, runs: runs.size };
}

/** --live: the change lines of a run-by-run replay with aggregate's Resolver options against those without. */
function compareLiveOptions(): void {
  const from = opt('--from') ?? '';
  const results = (['live', 'plain'] as const).map((name) => {
    const changeLog: string[] = [];
    let held = 0;
    let folds = 0;
    const started = performance.now();
    const { runs } = replayRuns(name === 'live' ? LIVE_RESOLVER_OPTIONS : { rules: LIVE_RESOLVER_OPTIONS.rules }, (at, resolver, log) => {
      held += resolver.rowsHeld.size;
      folds += log.merged;
      if (at >= from) for (const l of log.lines) changeLog.push(JSON.stringify(l));
    });
    const text = changeLog.join('\n') + '\n';
    if (opt('--out')) writeFileSync(`${opt('--out')}.${name}.ndjson`, text);
    const sha256 = createHash('sha256').update(text).digest('hex');
    console.log(`${name}: ${runs} runs, ${changeLog.length} change lines (${folds} op:merge in all), rows held ${held}, sha256 ${sha256}, ${((performance.now() - started) / 1000).toFixed(0)} s`);
    return sha256;
  });
  const same = results[0] === results[1];
  console.log(same ? 'byte-identical change logs' : 'the change logs DIFFER');
  process.exitCode = same ? 0 : 1;
}

/** --source-trust: the events of a run-by-run replay with the rule against those without. */
function compareSourceTrust(): void {
  const fromMs = Date.parse(opt('--from') ?? '1970-01-01T00:00:00Z');
  const [on, off] = ([true, false] as const).map((sourceTrust) => {
    const live = new Map<string, EventNode>();
    const notes: Record<'strayed' | 'movesHeld' | 'claimsRefused', Set<string>> = { strayed: new Set(), movesHeld: new Set(), claimsRefused: new Set() };
    const keep = (n: EventNode): void => void (n.state === 'live' && n.eventTimeMs >= fromMs && live.set(n.feedId, n));
    const options = { ...LIVE_RESOLVER_OPTIONS, rules: { ...LIVE_RESOLVER_OPTIONS.rules, sourceTrust } };
    const { map } = replayRuns(options, (_at, r) => {
      for (const k of ['strayed', 'movesHeld', 'claimsRefused'] as const) for (const line of r[k]) notes[k].add(line);
    }, keep);
    for (const n of map.values()) keep(n);
    const home = new Map<string, EventNode>();
    // A line for an event that left the loaded days brings its row back as an event of its own in the replay: the row
    // belongs to the event that held it first.
    for (const n of live.values()) {
      for (const r of n.provenance) {
        const k = `${r.provider}:${r.nativeId}`;
        if (!home.has(k)) home.set(k, n);
      }
    }
    return { live, home, notes };
  }) as [SourceTrustSide, SourceTrustSide];
  const row = (n: EventNode): string => {
    const c = n.provenance.find((r) => r.chosen)!;
    return `${c.provider}:${c.nativeId} M${c.mag ?? '?'} ${c.status ?? '-'} ${c.lat}, ${c.lon} ${isoFromMs(c.eventTimeMs)}`;
  };
  const keysOf = (n: EventNode): string[] => n.provenance.map((r) => `${r.provider}:${r.nativeId}`).sort();
  const named = (n: EventNode): string => `${n.feedId} M${n.mag ?? '?'} [${keysOf(n).join(' ')}]`;
  const other: string[] = [];
  for (const n of on.live.values()) {
    const c = n.provenance.find((r) => r.chosen)!;
    const was = off.home.get(`${c.provider}:${c.nativeId}`);
    const w = was?.provenance.find((r) => r.chosen);
    if (!was || !w || on.home.get(`${c.provider}:${c.nativeId}`) !== n) continue;
    if (w.provider !== c.provider || w.nativeId !== c.nativeId) {
      other.push(`- ${n.feedId}: ${row(was)} -> ${row(n)} (${haversineKm(was.lat, was.lon, n.lat, n.lon).toFixed(0)} km; ${n.provenance.length} rows)`);
    }
  }
  /** The events of `a` whose rows `b` holds otherwise: over several of its events, or (`rest`) in one with other rows. */
  const against = (a: SourceTrustSide, b: SourceTrustSide): { several: string[]; rest: string[] } => {
    const out = { several: [] as string[], rest: [] as string[] };
    for (const n of a.live.values()) {
      const keys = keysOf(n);
      if (a.home.get(keys[0]!) !== n) continue;
      const homes = [...new Set(keys.map((k) => b.home.get(k)))].filter((h) => h !== undefined);
      if (homes.length === 1 && keysOf(homes[0]!).join(' ') === keys.join(' ')) continue;
      (homes.length > 1 ? out.several : out.rest).push(`- ${named(n)}: ${homes.map(named).join(' and ') || 'none'}`);
    }
    return out;
  };
  const split = against(off, on);
  const joined = against(on, off);
  const section = (title: string, list: readonly string[]): string[] => [`## ${title} (${list.length})`, '', ...(list.length ? list : ['None.']), ''];
  const noted = (k: keyof SourceTrustSide['notes']): string[] => [...on.notes[k]].map((l) => `- ${l}`);
  const report = [
    `# Source trust replay: ${lines.length} log lines, ${on.live.size} live events with the rule, ${off.live.size} without`,
    '',
    ...section('Events with another representative', other),
    ...section('Events without the rule that are several with it', split.several),
    ...section('Events with the rule that are several without it', joined.several),
    ...section('Other events without the rule whose rows differ with it', split.rest),
    ...section('Rows marked as strays', noted('strayed')),
    ...section('Revisions of plain http sources held', noted('movesHeld')),
    ...section('Joins by a ComCat id refused', noted('claimsRefused')),
  ];
  if (opt('--out')) writeFileSync(opt('--out')!, report.join('\n'));
  console.log(report.filter((l) => l.startsWith('#')).join('\n'));
}

interface SourceTrustSide {
  live: Map<string, EventNode>;
  home: Map<string, EventNode>;
  notes: Record<'strayed' | 'movesHeld' | 'claimsRefused', Set<string>>;
}

interface Run {
  map: Map<string, EventNode>;
  resolver: ResolverLike;
  keyToNode: Map<string, string>;
  merges: { loser: string; survivor: string; reason: string; seq: number }[];
  firstSightJoins: number;
}

function replay(Ctor: ResolverCtor): Run {
  const map = new Map<string, EventNode>();
  const resolver = new Ctor(map, prio, cfg as Map<string, unknown>, nowMs, { hotFloorMs: 0 });
  const keyToNode = new Map<string, string>();
  const merges: Run['merges'] = [];
  const seen = new Set<string>();
  let firstSightJoins = 0;
  for (const o of lines) {
    const raw = observationToRaw(o);
    if (o.op === 'tombstone') {
      // A re-homed EMSC copy's withdrawal (Resolver.rehomeCopy, FEED-2) is the effect of the observe line that follows
      // it: ingesting that line re-homes the row again.
      if (o.reason?.startsWith(REHOMED_REASON_PREFIX)) continue;
      resolver.tombstoneProvider(raw, o.ingest_time);
      continue;
    }
    if (o.op !== 'observe') continue;
    const k = key(o);
    const fresh = !seen.has(k);
    seen.add(k);
    const before = map.size;
    const r = resolver.ingest(raw, o.ingest_time);
    if (fresh && map.size === before) firstSightJoins++;
    for (const m of r.merges ?? []) merges.push({ loser: m.loser.feedId, survivor: m.survivor.feedId, reason: m.reason, seq: o.seq });
  }
  if (healFlag && resolver.heal) {
    for (const m of resolver.heal(isoFromMs(lastIngestMs)).merges) merges.push({ loser: m.loser.feedId, survivor: m.survivor.feedId, reason: `heal: ${m.reason}`, seq: -1 });
  }
  // Final home of every key: the live node whose aliases carry it.
  for (const n of map.values()) if (n.state === 'live') for (const a of n.aliases) keyToNode.set(a, n.feedId);
  return { map, resolver, keyToNode, merges, firstSightJoins };
}

const after = replay(Resolver as unknown as ResolverCtor);
let baseline: Run | null = null;
if (baselinePath) {
  const mod = (await import(pathToFileURL(resolve(baselinePath)).href)) as { Resolver: ResolverCtor };
  baseline = replay(mod.Resolver);
}

// The id each key was logged under (constant per key — production had no merges).
const loggedGroups = new Map<string, Set<string>>();
const lastLine = new Map<string, Observation>();
for (const o of lines) {
  if (o.op !== 'observe') continue;
  const k = key(o);
  (loggedGroups.get(o.feed_id) ?? loggedGroups.set(o.feed_id, new Set()).get(o.feed_id)!).add(k);
  lastLine.set(k, o);
}
const keyToLogged = new Map<string, string>();
for (const [fid, keys] of loggedGroups) for (const k of keys) keyToLogged.set(k, fid);

// The reference grouping the diff below is taken against: the baseline replay when given
// (same lines, same empty start — isolates the rule change), else the logged ids (which
// also carry cross-window effects: a report of an event minted before the slice starts
// was logged under that older id, but has to mint afresh here).
const groupsOf = (keyToId: Map<string, string>): Map<string, Set<string>> => {
  const g = new Map<string, Set<string>>();
  for (const [k, fid] of keyToId) (g.get(fid) ?? g.set(fid, new Set()).get(fid)!).add(k);
  return g;
};
const refLabel = baseline ? 'baseline replay' : 'logged ids';
const keyToRef = baseline ? baseline.keyToNode : keyToLogged;
const refGroups = groupsOf(keyToRef);
const afterGroups = groupsOf(after.keyToNode);
const magBucket = (m: number | null): string => (m == null ? 'M ?' : m >= 5.5 ? 'M ≥ 5.5' : m >= 4 ? 'M 4–5.5' : m >= 2.5 ? 'M 2.5–4' : 'M < 2.5');

const fmt = (n: number, d = 1): string => n.toFixed(d);
const md: string[] = [];
const live = [...after.map.values()].filter((n) => n.state === 'live');
const superseded = [...after.map.values()].filter((n) => n.state === 'superseded');
md.push(`# Dedup replay report`);
md.push('');
const opCount = (op: string): number => lines.filter((o) => o.op === op).length;
md.push(`Lines: ${lines.length} (${opCount('observe')} observe, ${opCount('tombstone')} tombstone, ${opCount('merge')} merge and ${opCount('correction')} correction not replayed), ingest ${lines[0]!.ingest_time} → ${lines[lines.length - 1]!.ingest_time}, ${keyToLogged.size} provider ids${healFlag ? '; each replay ends with the heal pass' : ''}.`);
md.push('');
md.push(`| | nodes | live | superseded | op:merge | new ids that joined an existing node at first sight |`);
md.push(`|---|---|---|---|---|---|`);
md.push(`| logged feed ids (production, includes events minted before the slice) | ${loggedGroups.size} | ${loggedGroups.size} | 0 | 0 | ${keyToLogged.size - loggedGroups.size} |`);
if (baseline) {
  const bl = [...baseline.map.values()];
  md.push(`| baseline replay (pre-change rules, empty start) | ${bl.length} | ${bl.filter((n) => n.state === 'live').length} | ${bl.filter((n) => n.state === 'superseded').length} | ${baseline.merges.length} | ${baseline.firstSightJoins} |`);
}
md.push(`| after (this checkout, empty start) | ${after.map.size} | ${live.length} | ${superseded.length} | ${after.merges.length} | ${after.firstSightJoins} |`);
md.push('');
const mergeHist = new Map<string, number>();
for (const m of after.merges) {
  const b = magBucket(after.map.get(m.survivor)?.mag ?? null);
  mergeHist.set(b, (mergeHist.get(b) ?? 0) + 1);
}
md.push(`op:merge by survivor magnitude: ${[...mergeHist].sort().map(([b, n]) => `${b}: ${n}`).join(', ') || 'none'}.`);
md.push('');

// Folded groups: an after-node whose keys span ≥ 2 reference groups.
const folded: { fid: string; ref: string[] }[] = [];
for (const [fid, keys] of afterGroups) {
  const ref = [...new Set([...keys].map((k) => keyToRef.get(k)).filter((x): x is string => !!x))];
  if (ref.length >= 2) folded.push({ fid, ref });
}
folded.sort((a, b) => {
  const ma = after.map.get(a.fid)!.mag ?? -1;
  const mb = after.map.get(b.fid)!.mag ?? -1;
  return mb - ma || a.fid.localeCompare(b.fid);
});
const foldHist = new Map<string, number>();
for (const g of folded) {
  const b = magBucket(after.map.get(g.fid)!.mag);
  foldHist.set(b, (foldHist.get(b) ?? 0) + 1);
}
md.push(`## Groups the new rules fold together (${folded.length}; vs ${refLabel})`);
md.push('');
md.push(`${[...foldHist].sort().map(([b, n]) => `${b}: ${n}`).join(', ') || 'none'}.`);
md.push('');
md.push(`Each block is one live event after the change; its rows are grouped by the ${refLabel} they belonged to before. "how" says whether that group joined the survivor at first sight (the widened window / the re-id fold) or was minted and later superseded by op:merge. Distances and Δt are from each row's last logged solution to the survivor's representative.`);
md.push('');
for (const g of folded) {
  const n = after.map.get(g.fid)!;
  md.push(`### ${g.fid} — M${n.mag ?? '?'} ${n.magType ?? ''} ${n.status ?? ''} ${isoFromMs(n.eventTimeMs)} ${n.place ?? ''} (${n.chosenProvider}) — ${afterGroups.get(g.fid)!.size} ids from ${g.ref.length} groups`);
  md.push('');
  md.push(`| before | how | provider:id | M | origin | lat, lon | depth | status | d to survivor | Δt |`);
  md.push(`|---|---|---|---|---|---|---|---|---|---|`);
  for (const rid of g.ref) {
    const node = after.map.get(rid);
    const merge = after.merges.find((m) => m.loser === rid);
    const how = rid === g.fid ? 'survivor' : merge ? `op:merge (${merge.reason})` : node?.state === 'superseded' ? `superseded by ${node.supersededBy}` : 'joined at first sight';
    for (const k of [...refGroups.get(rid)!].filter((k) => afterGroups.get(g.fid)!.has(k))) {
      // An alias no report line carries (the `usgs:` id an AEC row puts on its event) has no solution of its own.
      const o = lastLine.get(k);
      if (!o) continue;
      const d = haversineKm(o.lat, o.lon, n.lat, n.lon);
      const dt = (Date.parse(o.event_time) - n.eventTimeMs) / 1000;
      md.push(`| ${rid} | ${how} | ${k} | ${o.mag ?? ''} ${o.magType ?? ''} | ${o.event_time} | ${o.lat}, ${o.lon} | ${o.depth ?? ''} | ${o.status ?? ''} | ${fmt(d)} km | ${fmt(dt)} s |`);
    }
  }
  md.push('');
}

// Split groups: a reference group whose keys now live in ≥ 2 after-nodes.
const split: { rid: string; nodes: string[] }[] = [];
for (const [rid, keys] of refGroups) {
  const nodes = [...new Set([...keys].map((k) => after.keyToNode.get(k)).filter((x): x is string => !!x))];
  if (nodes.length >= 2) split.push({ rid, nodes });
}
md.push(`## Groups the new rules split (${split.length}; vs ${refLabel})`);
md.push('');
if (!split.length) md.push('None.');
for (const s of split) {
  md.push(`### ${s.rid} → ${s.nodes.join(', ')}`);
  md.push('');
  for (const k of refGroups.get(s.rid)!) {
    const o = lastLine.get(k);
    if (!o) {
      md.push(`- ${k} → ${after.keyToNode.get(k)}: an alias with no report line of its own`);
      continue;
    }
    md.push(`- ${k} → ${after.keyToNode.get(k)}: M${o.mag ?? '?'} ${o.event_time} ${o.lat}, ${o.lon} depth ${o.depth ?? '?'} ${o.status ?? ''}`);
  }
  md.push('');
}

// Large pairs still apart.
const big = live.filter((n) => n.mag != null && n.mag >= 5.5).sort((a, b) => a.eventTimeMs - b.eventTimeMs);
const apart: string[] = [];
for (let i = 0; i < big.length; i++) {
  for (let j = i + 1; j < big.length; j++) {
    const a = big[i]!;
    const b = big[j]!;
    const dt = Math.abs(a.eventTimeMs - b.eventTimeMs);
    if (dt > 60_000) continue;
    const d = haversineKm(a.lat, a.lon, b.lat, b.lon);
    if (d > 50) continue;
    const why = after.resolver.whyNotMerged ? after.resolver.whyNotMerged(a, b) : 'n/a';
    apart.push(`- ${a.feedId} (M${a.mag} ${a.chosenProvider} ${isoFromMs(a.eventTimeMs)} ${a.place ?? ''}) vs ${b.feedId} (M${b.mag} ${b.chosenProvider} ${isoFromMs(b.eventTimeMs)} ${b.place ?? ''}): d=${fmt(d)} km dt=${fmt(dt / 1000)} s — ${why ?? 'no gate blocks: the merge pass never ran on this pair'}`);
  }
}
md.push(`## Live M ≥ 5.5 pairs within 50 km / 60 s that did NOT fold (${apart.length})`);
md.push('');
md.push(...(apart.length ? apart : ['None.']));
md.push('');
md.push(`## Live M ≥ 5.5 events after the change (${big.length})`);
md.push('');
for (const n of big) md.push(`- ${n.feedId} M${n.mag} ${n.magType ?? ''} ${n.status ?? ''} ${isoFromMs(n.eventTimeMs)} ${n.place ?? ''} — ${new Set(n.provenance.map((r) => r.provider)).size} providers, ${n.aliases.length} ids`);
md.push('');

const report = md.join('\n');
if (outPath) writeFileSync(outPath, report + '\n');
console.log(report.split('\n').slice(0, 12).join('\n'));
console.log(`\nfolded=${folded.length} split=${split.length} apart=${apart.length}` + (outPath ? ` → ${outPath}` : ''));
