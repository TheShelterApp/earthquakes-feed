import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { Ed25519Signer, decodePkcs8 } from '@theshelter/signing';
import { annotate } from './actions-log.js';
import { readAreaHistory } from './area-history.js';
import { DATA_DIR, PUBLIC_DIR, SCHEMA_DIR, dataPaths } from './config.js';
import { DEFAULT_KID, buildManifestV2, envelopeKeyCheck, manifestV2Bytes, sha256Hex, signManifestV2, type ManifestV1, type TilesPointer } from './manifest-v2.js';
import { activeProviders, loadRegistry } from './providers.js';

/**
 * Post-commit step of derive.yml: the v2 manifest pins every immutable URL to the data commit,
 * so it can only be built once that commit exists. Reads the v1 manifest derive wrote, hashes
 * the artifacts on disk, signs with the Actions secret and writes public/v2/manifest.json.
 *
 * Without FEED_SIGNING_KEY it warns and exits 0: the v1 pipeline must keep publishing while the
 * secret is being provisioned. Nothing here can affect v1 output.
 */
const key = process.env.FEED_SIGNING_KEY;
if (!key) {
  console.warn(annotate('warning', 'FEED_SIGNING_KEY is not set — v2/manifest.json not written (v1 unaffected)'));
  process.exit(0);
}
const dataCommit = process.env.DATA_COMMIT;
if (!dataCommit) {
  console.error(annotate('error', 'DATA_COMMIT is required to sign the v2 manifest'));
  process.exit(1);
}
// `||`, not `??`: an unset Actions variable reaches the step as "", which must fall back too.
const kid = process.env.FEED_SIGNING_KID || DEFAULT_KID;

const v1 = JSON.parse(readFileSync(join(PUBLIC_DIR, 'v1', 'manifest.json'), 'utf8')) as ManifestV1;
const tilesFile = process.env.TILES_POINTER;
const tiles: TilesPointer | null = tilesFile && existsSync(tilesFile) ? (JSON.parse(readFileSync(tilesFile, 'utf8')) as TilesPointer) : null;
if (tilesFile && !tiles) console.warn(annotate('warning', `TILES_POINTER ${tilesFile} not found — tiles: null`));

// The pointer the area-history step keeps in the data checkout; null (no `area_history`) when there is none or it is malformed.
const areaHistory = readAreaHistory(DATA_DIR).pointer;

// SD-E3: the current UTC day's change-log, if derive wrote one (v1/changes/<day>.ndjson).
const changesDay = new Date(v1.generated).toISOString().slice(0, 10);
const changesPath = `v1/changes/${changesDay}.ndjson`;
const changesLocal = join(PUBLIC_DIR, changesPath);
// The published copy is shorter than the data checkout's file once that is over its size limit (changes.ts mirrorChangeLog).
const changesWhole = join(dataPaths(DATA_DIR).changesDir, `${changesDay}.ndjson`);
const changes = existsSync(changesLocal)
  ? {
      path: changesPath,
      bytes: new Uint8Array(readFileSync(changesLocal)),
      truncated: existsSync(changesWhole) && statSync(changesWhole).size > statSync(changesLocal).size,
    }
  : undefined;

const manifest = buildManifestV2({
  v1,
  dataCommit,
  tiles,
  providerCount: activeProviders(loadRegistry()).length,
  areaHistory,
  ...(changes ? { changes } : {}),
  // When R2 is the data origin (SD-E2) the manifest advertises it first; absent → Pages/mirrors only.
  ...(process.env.R2_PUBLIC_BASE ? { r2PublicBase: process.env.R2_PUBLIC_BASE } : {}),
  // partitions live in the data checkout, summaries and the statistics index only on Pages (public/)
  read: (path, kind) => new Uint8Array(readFileSync(join(kind === 'partition' ? DATA_DIR : PUBLIC_DIR, path))),
});

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
const validate = ajv.compile(JSON.parse(readFileSync(join(SCHEMA_DIR, 'manifest-v2.schema.json'), 'utf8')) as object);
if (!validate(manifest)) {
  console.error(annotate('error', `v2 manifest fails its schema: ${ajv.errorsText(validate.errors)}`));
  process.exit(1);
}

const signer = await Ed25519Signer.fromPkcs8(kid, 'feed', decodePkcs8(key));
const envelope = await signManifestV2(manifest, signer);

// The signature against the published key of its kid (FEED_PUBLIC_KEYS, APIs.md). A secret that does not belong to the
// kid would publish a manifest every reader rejects: write none, record it for the step after the Pages deploy (which
// fails the job, as an R2 error does) and let v1 publish. Only the kid is ever printed, never key material.
const check = await envelopeKeyCheck(envelope);
if (check === 'mismatch') {
  console.error(annotate('error', `v2 manifest signature does not verify under the published key of kid=${kid}: FEED_SIGNING_KEY and FEED_SIGNING_KID disagree; v2/manifest.json not written (v1 unaffected)`));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'v2_failed=1\n');
  process.exit(0);
}
if (check === 'unknown-kid') console.warn(annotate('warning', `kid=${kid} has no published public key (src/manifest-v2.ts FEED_PUBLIC_KEYS, APIs.md); readers may reject the v2 manifest`));

const outDir = join(PUBLIC_DIR, 'v2');
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(envelope) + '\n');

const bytes = manifestV2Bytes(manifest);
console.log(
  `sign-manifest: v2/manifest.json kid=${kid} key=${check} payload=${bytes.byteLength}B sha256=${sha256Hex(bytes).slice(0, 16)}… data_commit=${dataCommit.slice(0, 8)} partitions=${manifest.partitions.length} summaries=${Object.keys(manifest.summaries).length} tiles=${tiles ? tiles.version : 'none'} area_history=${areaHistory ? areaHistory.commit.slice(0, 8) : 'none'} stats=${manifest.stats ? manifest.stats.sha256.slice(0, 8) : 'none'}`,
);
