/**
 * Restore the state store from the Releases (storage phase 3; APIs.md "Repository size", restore runbook): a daily
 * backup's state (the archive state-D.tar.zst), or the state of any minute of a day that is over (`--at`, `--commit`),
 * put together from that day's backup and the versions between the midnights (src/state-versions.ts). Only for
 * a store that lost blobs or was corrupted, never as a routine rollback: a restored generation is older than the
 * cursors git holds, so the generation commit that follows bumps SWEEP_EPOCH (a 7-day sweep catch-up re-asks the
 * sources for what changed since).
 *
 *   gh release download state-2026-11 -R TheShelterApp/earthquakes-feed -p state-2026-11-20.tar.zst
 *   npx tsx scripts/state-restore.ts state-2026-11-20.tar.zst --out restored/      # verify, unpack (cas/… + the cursors)
 *   npx tsx scripts/state-restore.ts --at 2026-11-20T14:35Z --out restored/        # the last data commit at or before it
 *   npx tsx scripts/state-restore.ts --commit <sha> --out restored/                # the state of one data commit
 *   npx tsx scripts/state-restore.ts --blob <sha256> --out restored/               # one blob, by its store address
 *   FEED_STATE_BACKEND=fs:<dir> npx tsx scripts/state-restore.ts <asset> --put     # PUT every blob through the backend
 *   npx tsx scripts/state-restore.ts <asset> --data-dir .data                      # write its generation.json there
 *
 * `--at` and `--commit` take `--out`, `--put` and `--data-dir` like an archive. They and `--blob` read GitHub with
 * GH_TOKEN, else with the token `gh auth token` prints (a period that is not published yet is a draft, which GitHub
 * shows only to a token that may write).
 *
 * Everything is verified first (every blob the generation names, its sha256 and size). `--put` with
 * FEED_STATE_BACKEND=worker works only from a workflow the Worker allows to write, which on production is aggregate.yml
 * alone (state/src/auth.js), and aggregate never runs this script: `--put` through the Worker is the staging path
 * (state-rehearsal.yml rehearses a restore there). Production's bucket is refilled by the owner alone, from `--out`'s
 * cas/ directory with their own Cloudflare credentials (`rclone copy --ignore-times restored/cas
 * r2:earthquakes-feed-state/cas`: every blob uploaded anew, so none is old enough for GC to take); a workflow that ran
 * `--put` on production would need its own write allow-list entry and a Worker redeploy. Then, under the writer lock
 * (README "Writer group"), the generation is committed by hand:
 * `--data-dir` writes it into a fresh checkout of `data`, with SWEEP_EPOCH bumped in src/config.ts on main first.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { dataPaths } from '../src/config.js';
import { decompressBackup, readTar, verifyBackup } from '../src/state-backup.js';
import { backendFromEnv, casKey, isSha256Hex } from '../src/state-store.js';
import { githubVersionsIo, membersAt, parseInstant, restoreBlob } from '../src/state-versions.js';

const USAGE = 'usage: state-restore.ts <state-YYYY-MM-DD.tar.zst> | --at <YYYY-MM-DDTHH:MMZ> | --commit <sha> [--out <dir>] [--put] [--data-dir <dir>], or --blob <sha256> [--out <dir>]';

const githubIo = (): ReturnType<typeof githubVersionsIo> => githubVersionsIo(process.env.GH_TOKEN || execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim());

function writeUnder(out: string, name: string, bytes: Uint8Array): void {
  const f = join(out, ...name.split('/'));
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, bytes);
}

async function main(argv: string[]): Promise<number> {
  const arg = (name: string): string | null => (argv.includes(name) ? (argv[argv.indexOf(name) + 1] ?? null) : null);
  const log = (l: string): void => console.log(`restore: ${l}`);
  const out = arg('--out');
  if (argv.includes('--blob')) {
    const blob = arg('--blob');
    if (!isSha256Hex(blob)) {
      console.error(USAGE);
      return 3;
    }
    const found = restoreBlob(githubIo(), blob, Date.now());
    log(`blob ${blob} verified: ${found.bytes.length} bytes, from ${found.where}`);
    if (out) {
      writeUnder(out, casKey(blob), found.bytes);
      log(`${casKey(blob)} written under ${out}`);
    }
    return 0;
  }
  let members: Map<string, Buffer>;
  let from: string;
  if (argv.includes('--at') || argv.includes('--commit')) {
    const at = argv.includes('--at') ? parseInstant(arg('--at')) : null;
    const commit = argv.includes('--commit') ? arg('--commit') : null;
    if ((at == null) === (commit == null) || (commit != null && !/^[0-9a-f]{40}$/.test(commit))) {
      console.error(USAGE);
      return 3;
    }
    members = await membersAt(githubIo(), at != null ? { at } : { commit: commit! }, log);
    from = at != null ? `the state at ${at}` : `the state of ${commit}`;
  } else {
    const asset = argv[0];
    if (!asset || asset.startsWith('--')) {
      console.error(USAGE);
      return 3;
    }
    members = readTar(decompressBackup(readFileSync(asset)));
    from = asset;
  }
  const { generation, commit } = verifyBackup(members);
  const days = Object.keys(generation.days).sort();
  log(`${from} verified: data commit ${commit}, generation at seq ${generation.head_seq}, ${days.length} day(s) ${days[0] ?? ''} … ${days.at(-1) ?? ''}`);
  if (out) {
    for (const [name, bytes] of members) writeUnder(out, name, bytes);
    log(`${members.size} member(s) written under ${out}`);
  }
  if (argv.includes('--put')) {
    const backend = backendFromEnv();
    if (!backend) {
      console.error('restore: --put needs FEED_STATE_BACKEND');
      return 3;
    }
    for (const e of Object.values(generation.days)) await backend.put(e.blob, members.get(casKey(e.blob))!);
    log(`${days.length} blob(s) PUT to ${backend.label}`);
  }
  const dataDir = arg('--data-dir');
  if (dataDir) {
    writeFileSync(dataPaths(dataDir).generation, members.get('generation.json')!);
    log(`${dataPaths(dataDir).generation} written; commit it under the writer lock with SWEEP_EPOCH bumped (APIs.md, restore runbook)`);
  }
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    console.error(`restore: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  },
);
