import { createHash } from 'node:crypto';
import {
  Ed25519Verifier,
  EnvelopeError,
  decodeJsonPayload,
  decodeRawPublicKey,
  jcsBytes,
  openBytes,
  sealJson,
  type SignedEnvelope,
  type Signer,
  type Verifier,
} from '@theshelter/signing';
import { DOMAIN, JSDELIVR_BASE, REPO } from './config.js';
import type { ManifestPartition } from './partitions.js';

/**
 * v2 manifest: the v1 catalog carried forward, plus everything a client needs to fetch the
 * same bytes from any origin and prove they are ours — origin templates pinned to the data
 * commit, a sha256 per partition and per summary, the tiles bundle and area-history pointers, the status URL —
 * canonicalized (RFC 8785) and wrapped in an Ed25519 envelope {payload, sig, kid}. v1 stays
 * byte-for-byte as it was until every shipped build reads v2.
 *
 * Pure: `buildManifestV2` never touches the network or the clock; every input is a value so a
 * re-run over unchanged input yields identical payload bytes (and therefore an identical sha).
 */

/** The v1 manifest exactly as derive.ts writes it (the fields v2 carries forward). */
export interface ManifestV1 {
  schema_version: number;
  generated: number;
  generated_iso: string;
  head_seq: number;
  event_count: number;
  freshness: { expected_interval_seconds: number; stale_after_seconds: number };
  data_repo: string;
  jsdelivr_base: string;
  data_commit: string | null;
  summaries: Record<string, { path: string; url: string; count: number }>;
  partitions: ManifestPartition[];
  archives: unknown[];
  /** The statistics index (APIs.md, Statistics): present only when derive published it and it passed checkStats. */
  stats?: { path: string; url: string; head_seq: number; format: number };
}

/** The signed pointer to the statistics index: its bytes and sha256 (the index lists every stats file's sha256). */
export interface StatsRef {
  path: string;
  url: string;
  bytes: number;
  sha256: string;
  format: number;
}

/** `regions-db.json` from TheShelterApp/region-tiles — the offline SQLite bundle pointer. */
export interface TilesPointer {
  version: string;
  url: string;
  sizeBytes: number;
  sha256: string;
}

/** The signed pointer to region-tiles' area-history index (src/area-history.ts): `stats/index.json` at `commit`, whose
 *  `files` names the sha256 and size of every country file of that commit. */
export interface AreaHistoryPointer {
  /** Full git sha, never a branch. */
  commit: string;
  index_sha256: string;
  index_bytes: number;
}

export interface OriginTemplate {
  id: string;
  /** Prefix a manifest `path` is appended to. */
  base: string;
  /** Origins that cap object size (jsDelivr: 20 MB). */
  max_object_bytes?: number;
  /** Serves only the moving head (raw@data) — never used for sha-pinned immutables. */
  mutable_only?: boolean;
  /**
   * Serves a day partition only once it is frozen (storage option 4 phase 2): the git origins (`jsdelivr-sha`,
   * `raw-sha`, `raw-data`) read the `data` branch, which gains a day only when it freezes, so an unfrozen partition
   * answers 404 there; take `pages` (or `cdn`) for it. Summaries were never on these origins (Pages only).
   */
  frozen_only?: boolean;
}

export interface ChangesRef {
  path: string;
  sha256: string;
  size: number;
  firstSeq: number;
  lastSeq: number;
  urls: string[];
  /** Present when the day's change-log is over its published size (changes.ts mirrorChangeLog): the file ends at
   *  `lastSeq` and gains no line for the rest of the day. */
  truncated?: true;
}

export interface ManifestV2 {
  schema_version: 2;
  generated: number;
  generated_iso: string;
  /** generated + stale_after_seconds·1000: past this a client shows "data may be delayed". */
  expires: number;
  head_seq: number;
  event_count: number;
  freshness: { expected_interval_seconds: number; stale_after_seconds: number; offline_after_seconds: number };
  data_repo: string;
  /** The data-branch commit every immutable URL below is pinned to. */
  data_commit: string;
  origins: OriginTemplate[];
  status_url: string;
  summaries: Record<string, { path: string; url: string; count: number; bytes: number; sha256: string }>;
  /** `frozen` doubles as the immutability flag: a frozen partition is never rewritten. */
  partitions: Array<ManifestPartition & { sha256: string; bytes: number }>;
  /** The current UTC day's append-only change-log (SD-E3), tailed with Range; null before the first change. */
  changes: ChangesRef | null;
  tiles: TilesPointer | null;
  /** Left out while no good index has been read (an older reader ignores the key). */
  area_history?: AreaHistoryPointer;
  archives: unknown[];
  /** The statistics index, or null when this run published none (derive_publish off or shadow, or dropped). */
  stats: StatsRef | null;
  /** The networks the feed reads (SHLTR-189), so a client can say how many sources were checked without a constant. */
  providers?: { count: number };
}

/** Bytes of one artifact, keyed by the manifest `path` it is listed under. Missing → throw. */
export type ArtifactReader = (path: string, kind: 'partition' | 'summary' | 'stats') => Uint8Array;

export interface BuildInput {
  v1: ManifestV1;
  dataCommit: string;
  read: ArtifactReader;
  tiles?: TilesPointer | null;
  /** The number of active entries in providers/registry.json; absent gives a manifest without `providers`. */
  providerCount?: number;
  areaHistory?: AreaHistoryPointer | null;
  /** The R2 custom-domain base (e.g. https://data-staging.theshelter.app/) — the preferred origin. */
  r2PublicBase?: string;
  /** The current day's change-log bytes + its key (v1/changes/<day>.ndjson), when one exists. */
  changes?: { path: string; bytes: Uint8Array; truncated?: boolean };
  /**
   * The iOS DataFreshness offline threshold (STOP-4: thresholds live only here). Twice the
   * stale window unless overridden — `stale_after` says "delayed", this says "offline".
   */
  offlineAfterSeconds?: number;
}

/** The kid the manifest is signed under when FEED_SIGNING_KID is unset or empty (CI sets it; APIs.md lists the keys). */
export const DEFAULT_KID = 'feed-2026c';

/**
 * Public halves of the feed signing keys (raw Ed25519, base64): the current signer and the standby. They match the
 * iOS embedded keyring and the APIs.md signing-key table (tests/manifest-v2.test.ts guards the table).
 */
export const FEED_PUBLIC_KEYS: Readonly<Record<string, string>> = {
  'feed-2026c': 'XZDJ7WeMnQd1bziaAJGt/tu8n5+Z/taWj+sOjb3cFUo=',
  'feed-2026d': 'NvhpNHdWYEi1cyuc5G51KDRqW//JwRRrqcXtopHzRLc=',
};
/** Kids no reader may trust any more (listed in APIs.md as retired). */
export const RETIRED_FEED_KIDS = ['feed-2026a'] as const;

/**
 * The signed envelope checked against the published public key of its kid, so a signing secret that does not belong
 * to the kid it is published under is caught before readers see it. Needs no secret. `unknown-kid`: the kid has no
 * published key here; `mismatch`: the signature does not verify under the published key (or the envelope is malformed).
 */
export async function envelopeKeyCheck(
  envelope: SignedEnvelope,
  keys: Readonly<Record<string, string>> = FEED_PUBLIC_KEYS,
): Promise<'ok' | 'unknown-kid' | 'mismatch'> {
  const raw = keys[envelope.kid];
  if (raw === undefined) return 'unknown-kid';
  const verifier = await Ed25519Verifier.fromRawPublicKeys('feed', { [envelope.kid]: decodeRawPublicKey(raw) });
  try {
    await openBytes(verifier, envelope);
    return 'ok';
  } catch (e) {
    if (e instanceof EnvelopeError) return e.code === 'UnknownKid' ? 'unknown-kid' : 'mismatch';
    throw e;
  }
}
export const PAGES_BASE = `https://${DOMAIN}/`;

export const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function changesRef(c: NonNullable<BuildInput['changes']>): ChangesRef {
  const lines = new TextDecoder().decode(c.bytes).trimEnd().split('\n').filter(Boolean);
  const seqOf = (line: string): number => (JSON.parse(line) as { seq: number }).seq;
  return {
    path: c.path,
    sha256: sha256Hex(c.bytes),
    size: c.bytes.byteLength,
    firstSeq: lines.length ? seqOf(lines[0]!) : 0,
    lastSeq: lines.length ? seqOf(lines[lines.length - 1]!) : 0,
    urls: [`${PAGES_BASE}${c.path}`],
    ...(c.truncated ? { truncated: true as const } : {}),
  };
}

/** Origin templates for a given data commit. When `r2Base` is set (SD-E2) the R2 custom domain is
 *  the preferred `cdn` origin, ahead of Pages and the GitHub mirrors. The GitHub origins of the `data`
 *  branch are `frozen_only` (storage option 4 phase 2): Pages holds every unfrozen day partition and,
 *  for a day after freezing, the day that froze (partitions.ts hasPagesPartition). */
export function originsFor(dataCommit: string, r2Base?: string): OriginTemplate[] {
  return [
    ...(r2Base ? [{ id: 'cdn', base: r2Base.endsWith('/') ? r2Base : `${r2Base}/` }] : []),
    { id: 'pages', base: PAGES_BASE },
    { id: 'jsdelivr-sha', base: `${JSDELIVR_BASE}@${dataCommit}/`, max_object_bytes: 20_000_000, frozen_only: true },
    { id: 'raw-sha', base: `https://raw.githubusercontent.com/${REPO}/${dataCommit}/`, frozen_only: true },
    { id: 'raw-data', base: `https://raw.githubusercontent.com/${REPO}/data/`, mutable_only: true, frozen_only: true },
    { id: 'release', base: `https://github.com/${REPO}/releases/download/` },
  ];
}

/** A partition's published `url` once the data commit exists: a frozen day's jsDelivr `@data` url becomes the immutable
 *  `@<data_commit>` one (jsDelivr's `@data` branch ref stops serving files its package no longer holds: 2026-11-14, 26
 *  of 126 frozen days answered 403); an unfrozen day's (the Pages copy) and any other url stay as they are. */
export const pinnedPartitionUrl = (p: Pick<ManifestPartition, 'frozen' | 'url' | 'path'>, dataCommit: string): string =>
  p.frozen && p.url.startsWith(`${JSDELIVR_BASE}@data/`) ? `${JSDELIVR_BASE}@${dataCommit}/${p.path}` : p.url;

/** The v1 manifest as the derive-publish pin step publishes it (src/pin-manifest.ts): `data_commit` set and every frozen
 *  partition's url pinned to it, as the v2 manifest does (2026-11-15 audit, FEED-DI-1). Key order is kept. */
export function pinManifestV1(m: ManifestV1, dataCommit: string): ManifestV1 {
  if (!/^[0-9a-f]{40}$/.test(dataCommit)) throw new Error(`manifest v1: data_commit must be a full git sha, got "${dataCommit}"`);
  return { ...m, data_commit: dataCommit, partitions: m.partitions.map((p) => ({ ...p, url: pinnedPartitionUrl(p, dataCommit) })) };
}

export function buildManifestV2(input: BuildInput): ManifestV2 {
  const { v1, dataCommit, read } = input;
  if (!/^[0-9a-f]{40}$/.test(dataCommit)) throw new Error(`manifest v2: data_commit must be a full git sha, got "${dataCommit}"`);
  const staleAfter = v1.freshness.stale_after_seconds;

  const summaries: ManifestV2['summaries'] = {};
  for (const name of Object.keys(v1.summaries).sort()) {
    const s = v1.summaries[name]!;
    const bytes = read(s.path, 'summary');
    summaries[name] = { path: s.path, url: s.url, count: s.count, bytes: bytes.byteLength, sha256: sha256Hex(bytes) };
  }

  const partitions = v1.partitions.map((p) => {
    const bytes = read(p.path, 'partition');
    // A frozen day's `url` is the immutable one (pinnedPartitionUrl); the pinned v1 manifest already carries it.
    const url = pinnedPartitionUrl(p, dataCommit);
    return { ...p, url, bytes: bytes.byteLength, sha256: sha256Hex(bytes) };
  });

  let stats: StatsRef | null = null;
  if (v1.stats) {
    const b = read(v1.stats.path, 'stats');
    stats = { path: v1.stats.path, url: v1.stats.url, bytes: b.byteLength, sha256: sha256Hex(b), format: v1.stats.format };
  }

  return {
    schema_version: 2,
    generated: v1.generated,
    generated_iso: v1.generated_iso,
    expires: v1.generated + staleAfter * 1000,
    head_seq: v1.head_seq,
    event_count: v1.event_count,
    freshness: {
      expected_interval_seconds: v1.freshness.expected_interval_seconds,
      stale_after_seconds: staleAfter,
      offline_after_seconds: input.offlineAfterSeconds ?? staleAfter * 2,
    },
    data_repo: v1.data_repo,
    data_commit: dataCommit,
    origins: originsFor(dataCommit, input.r2PublicBase),
    status_url: `${PAGES_BASE}v1/status.json`,
    summaries,
    partitions,
    changes: input.changes ? changesRef(input.changes) : null,
    tiles: input.tiles ?? null,
    ...(input.areaHistory ? { area_history: input.areaHistory } : {}),
    archives: v1.archives,
    stats,
    ...(input.providerCount != null ? { providers: { count: input.providerCount } } : {}),
  };
}

/** The exact bytes that get signed. */
export const manifestV2Bytes = (m: ManifestV2): Uint8Array => jcsBytes(m);

export async function signManifestV2(m: ManifestV2, signer: Signer): Promise<SignedEnvelope> {
  return sealJson(signer, m);
}

/** Verify + decode; throws EnvelopeError (UnknownKid | BadSignature | Malformed). */
export async function verifyManifestV2(envelope: SignedEnvelope, verifier: Verifier): Promise<ManifestV2> {
  return decodeJsonPayload<ManifestV2>(await openBytes(verifier, envelope));
}
