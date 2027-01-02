import { completeAsset, type ReleaseAsset } from '../../src/state-backup.js';
import type { GcArchive } from '../../src/state-gc.js';
import type { MarkerRead } from '../../src/state-sources.js';
import { sha256Hex } from '../../src/state-store.js';
import { parseVersionsMarker, versionsTag, type IndexEntry, type VersionsManifest, type VersionsMarker } from '../../src/state-versions.js';

// The copies of the state's versions as GC reads them (src/state-gc.ts GcArchive), in memory: published Releases with
// manifests, and the state-versions marker that names them. The archives' bytes are stand-ins: GC goes by their digests.

interface Asset extends ReleaseAsset {
  bytes: Buffer;
}

export class GcArchiveFixture implements GcArchive {
  readonly releases = new Map<string, { draft: boolean; assets: Map<string, Asset> }>();
  readonly index: Record<string, IndexEntry> = {};
  /** What a look for the marker comes to, when not the marker of `index`. */
  markerRead: MarkerRead<VersionsMarker> | null = null;
  restoreCheck: VersionsMarker['restore_check'] = null;
  readonly downloads: string[] = [];
  listings = 0;

  private put(tag: string, name: string, bytes: Buffer): void {
    if (!this.releases.has(tag)) this.releases.set(tag, { draft: false, assets: new Map() });
    this.releases.get(tag)!.assets.set(name, { name, size: bytes.length, state: 'uploaded', digest: `sha256:${sha256Hex(bytes)}`, bytes });
  }

  /** Copy `blobs` as the strays of `date` (its period's Release, published). `missing` are named as gone from the store. */
  copy(date: string, blobs: Iterable<string>, missing: Iterable<string> = []): void {
    const tag = versionsTag(date);
    const part = Buffer.from(`the archive of ${date}`);
    this.put(tag, `strays-${date}.p1.tar.zst`, part);
    const row = { blob_bytes: null, sha256: null, bytes: null, nodes: null, event_day: null, commit: null, at: null, head_seq: null };
    const manifest: VersionsManifest = {
      format: 1,
      kind: 'state-versions-strays',
      day: date,
      repo: 'o/r',
      built: { run_id: null, at: '', node: 'v22.0.0', zlib: '1', zstd_level: 19, window_log: 27 },
      parts: [{ name: `strays-${date}.p1.tar.zst`, bytes: part.length, sha256: sha256Hex(part), members: 1 }],
      blobs: [
        ...[...blobs].map((blob) => ({ ...row, blob, part: 1, member: `cas/sha256/${blob.slice(0, 2)}/${blob}`, stored: 'gzip' as const })),
        ...[...missing].map((blob) => ({ ...row, blob, missing: true as const })),
      ],
    };
    const bytes = Buffer.from(JSON.stringify(manifest));
    const name = `strays-${date}.manifest.json`;
    this.put(tag, name, bytes);
    this.index[`strays-${date}`] = { tag, name, sha256: sha256Hex(bytes), bytes: bytes.length };
  }

  asset(date: string, which: 'manifest' | 'archive'): Asset {
    const a = this.releases.get(versionsTag(date))!.assets.get(`strays-${date}${which === 'manifest' ? '.manifest.json' : '.p1.tar.zst'}`)!;
    return a;
  }

  async versionsMarker(): Promise<MarkerRead<VersionsMarker>> {
    return this.markerRead ?? { status: 'found', runId: 9, marker: parseVersionsMarker({ first_day: '2026-11-16', through: null, index: this.index, restore_check: this.restoreCheck }) };
  }

  async publishedAssets(tag: string): Promise<ReleaseAsset[] | null> {
    this.listings++;
    const r = this.releases.get(tag);
    return r && !r.draft ? [...r.assets.values()].map(({ name, size, state, digest }) => ({ name, size, state, digest })) : null;
  }

  download(tag: string, name: string): Buffer {
    this.downloads.push(name);
    const a = this.releases.get(tag)?.assets.get(name);
    if (!a || !completeAsset(a)) throw new Error(`HTTP 404: ${tag}/${name}`);
    return a.bytes;
  }
}
