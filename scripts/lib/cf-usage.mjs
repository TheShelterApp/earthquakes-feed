// What the two usage checks read (scripts/alerts-watchdog.mjs every health run, scripts/usage-alarm.mjs twice a day):
// one GraphQL Analytics query per dataset, so a dataset the token cannot read fails by its own name and hides no other,
// and the platform's quota breaker status file. Dependency-free (both workflows run it without `npm ci`). The free
// limits and the lines are RULES['platform:cf-usage'] (findings.mjs).
//
// Datasets (developers.cloudflare.com, accessed 2027-01-01): Workers (workersInvocationsAdaptive), D1
// (d1AnalyticsAdaptiveGroups rowsRead / rowsWritten), Durable Objects (durableObjectsInvocationsAdaptiveGroups
// requests, durableObjectsPeriodicGroups rowsWritten), KV (kvOperationsAdaptiveGroups by actionType), R2
// (r2OperationsAdaptiveGroups by actionType, r2StorageAdaptiveGroups payloadSize and metadataSize).

/** R2 operation names by billing class (pricing page). Any other name (the free ones) counts toward neither. */
export const CLASS_A_ACTIONS = Object.freeze([
  'ListBuckets', 'PutBucket', 'ListObjects', 'PutObject', 'CopyObject', 'CompleteMultipartUpload', 'CreateMultipartUpload',
  'LifecycleStorageTierTransition', 'ListMultipartUploads', 'UploadPart', 'UploadPartCopy', 'ListParts', 'PutBucketEncryption',
  'PutBucketCors', 'PutBucketLifecycleConfiguration',
]);
export const CLASS_B_ACTIONS = Object.freeze([
  'HeadBucket', 'HeadObject', 'GetObject', 'UsageSummary', 'GetBucketEncryption', 'GetBucketLocation', 'GetBucketCors',
  'GetBucketLifecycleConfiguration',
]);

/** The two feed-state Workers (state/wrangler.toml): their requests have a line of their own. */
export const FEED_STATE_SCRIPTS = Object.freeze(['earthquakes-feed-state', 'earthquakes-feed-state-staging']);

/** Dataset names by key, as the messages name them. */
export const USAGE_DATASETS = Object.freeze({
  r2: 'r2OperationsAdaptiveGroups',
  workers: 'workersInvocationsAdaptive',
  d1: 'd1AnalyticsAdaptiveGroups',
  doRequests: 'durableObjectsInvocationsAdaptiveGroups',
  doRows: 'durableObjectsPeriodicGroups',
  kv: 'kvOperationsAdaptiveGroups',
  r2Storage: 'r2StorageAdaptiveGroups',
});

/** Each judged resource: its name, what its limit is over (`day` UTC, `month` to date, `level` now) and what stops at
 *  the limit. The ids are the value names of datasetValues and the cap names of the rule. */
export const METRICS = Object.freeze({
  workersRequests: { label: 'Workers requests', window: 'day', consequence: 'every Worker on the account fails until 00:00 UTC' },
  d1RowsWritten: { label: 'D1 rows written', window: 'day', consequence: 'every D1 write on the account fails until 00:00 UTC' },
  d1RowsRead: { label: 'D1 rows read', window: 'day', consequence: 'D1 queries fail until 00:00 UTC' },
  doRequests: { label: 'Durable Object requests', window: 'day', consequence: 'Durable Object calls fail until 00:00 UTC' },
  doRowsWritten: { label: 'Durable Object rows written', window: 'day', consequence: 'Durable Object writes fail until 00:00 UTC' },
  kvReads: { label: 'KV reads', window: 'day', consequence: 'KV reads fail until 00:00 UTC' },
  kvWrites: { label: 'KV writes', window: 'day', consequence: 'KV writes fail until 00:00 UTC' },
  r2ClassA: { label: 'R2 Class A operations', window: 'month', consequence: 'R2 bills past it' },
  r2ClassB: { label: 'R2 Class B operations', window: 'month', consequence: 'R2 bills past it' },
  r2Storage: { label: 'R2 storage', window: 'level', consequence: 'R2 bills past it' },
});

const HOUR_MS = 3_600_000;

const QUERIES = {
  r2: ['$start: Time, $end: Time', 'r2OperationsAdaptiveGroups(limit: 10000, filter: { datetime_geq: $start, datetime_leq: $end }) { sum { requests } dimensions { actionType } }'],
  workers: ['$start: Time, $end: Time', 'workersInvocationsAdaptive(limit: 10000, filter: { datetime_geq: $start, datetime_lt: $end }) { sum { requests } dimensions { scriptName } }'],
  d1: ['$day: Date', 'd1AnalyticsAdaptiveGroups(limit: 10000, filter: { date_geq: $day, date_leq: $day }) { sum { rowsRead rowsWritten } dimensions { databaseId } }'],
  doRequests: ['$day: Date', 'durableObjectsInvocationsAdaptiveGroups(limit: 10000, filter: { date_geq: $day, date_leq: $day }) { sum { requests } }'],
  doRows: ['$day: Date', 'durableObjectsPeriodicGroups(limit: 10000, filter: { date_geq: $day, date_leq: $day }) { sum { rowsWritten } }'],
  kv: ['$day: Date', 'kvOperationsAdaptiveGroups(limit: 10000, filter: { date_geq: $day, date_leq: $day }) { sum { requests } dimensions { actionType } }'],
  r2Storage: ['$start: Time, $end: Time', 'r2StorageAdaptiveGroups(limit: 10000, filter: { datetime_geq: $start, datetime_leq: $end }, orderBy: [datetime_DESC]) { max { payloadSize metadataSize } dimensions { bucketName datetime } }'],
};

/**
 * One request per dataset (query text, variables). `window` is the day judged ({day, dayStartMs, dayEndMs}) and `nowMs`
 * the reading: R2 operations run from the month's start to it, R2 storage over the 48 h before it. `accountTag` goes in
 * a variable, never into the text.
 */
export function usageRequests(accountTag, { day, dayStartMs, dayEndMs }, nowMs) {
  const iso = (ms) => new Date(ms).toISOString();
  const n = new Date(nowMs);
  const variables = {
    r2: { start: iso(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), 1)), end: iso(nowMs) },
    workers: { start: iso(dayStartMs), end: iso(dayEndMs) },
    d1: { day },
    doRequests: { day },
    doRows: { day },
    kv: { day },
    r2Storage: { start: iso(nowMs - 48 * HOUR_MS), end: iso(nowMs) },
  };
  return Object.fromEntries(
    Object.entries(QUERIES).map(([key, [declare, field]]) => [
      key,
      { query: `query Usage($accountTag: string!, ${declare}) { viewer { accounts(filter: { accountTag: $accountTag }) { ${field} } } }`, variables: { accountTag, ...variables[key] } },
    ]),
  );
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/** The sum of `sum.<field>` over rows; null when any row lacks a finite number (a partial read is no read). */
function sumField(rows, field) {
  let total = 0;
  for (const r of rows) {
    const v = r?.sum?.[field];
    if (!isNum(v)) return null;
    total += v;
  }
  return total;
}

/** Month-to-date Class A and Class B requests from r2OperationsAdaptiveGroups rows (summed over every bucket). */
export function r2Classes(rows) {
  let a = 0;
  let b = 0;
  for (const r of rows) {
    const n = r?.sum?.requests;
    const name = r?.dimensions?.actionType;
    if (!isNum(n) || typeof name !== 'string') return null;
    if (CLASS_A_ACTIONS.includes(name)) a += n;
    else if (CLASS_B_ACTIONS.includes(name)) b += n;
  }
  return { a, b };
}

/** The bytes stored: each bucket's newest sample, summed. */
function storedBytes(rows) {
  const newest = new Map();
  for (const r of rows) {
    const bucket = r?.dimensions?.bucketName;
    const at = r?.dimensions?.datetime;
    const payload = r?.max?.payloadSize;
    const metadata = r?.max?.metadataSize;
    if (typeof bucket !== 'string' || typeof at !== 'string' || !isNum(payload) || !isNum(metadata)) return null;
    const held = newest.get(bucket);
    if (!held || at > held.at) newest.set(bucket, { at, bytes: payload + metadata });
  }
  return [...newest.values()].reduce((total, x) => total + x.bytes, 0);
}

/** The values of one dataset's rows, by metric id (and feedStateRequests), or null when a row lacks its number. */
export function datasetValues(key, rows) {
  const all = (values) => (Object.values(values).includes(null) ? null : values);
  switch (key) {
    case 'workers':
      return all({
        workersRequests: sumField(rows, 'requests'),
        feedStateRequests: sumField(rows.filter((r) => FEED_STATE_SCRIPTS.includes(r?.dimensions?.scriptName)), 'requests'),
      });
    case 'd1':
      return all({ d1RowsWritten: sumField(rows, 'rowsWritten'), d1RowsRead: sumField(rows, 'rowsRead') });
    case 'doRequests':
      return all({ doRequests: sumField(rows, 'requests') });
    case 'doRows':
      return all({ doRowsWritten: sumField(rows, 'rowsWritten') });
    case 'kv':
      if (rows.some((r) => typeof r?.dimensions?.actionType !== 'string')) return null;
      return all({
        kvReads: sumField(rows.filter((r) => r.dimensions.actionType === 'read'), 'requests'),
        kvWrites: sumField(rows.filter((r) => r.dimensions.actionType === 'write'), 'requests'),
      });
    case 'r2': {
      const c = r2Classes(rows);
      return c ? { r2ClassA: c.a, r2ClassB: c.b } : null;
    }
    case 'r2Storage':
      return all({ r2Storage: storedBytes(rows) });
    default:
      return null;
  }
}

/** The status file the platform's quota breaker writes (platform services/api/src/quota-breaker.ts): public, and among
 *  the keys the edge keeps serving while the breaker holds the data hosts closed (a plain GET, no query). */
export const BREAKER_URL = 'https://data.theshelter.app/status/quota-breaker.json';

/** What an open breaker means, most severe first: [{severity, text}], [] while it holds nothing; null for a document
 *  that is not the status file. */
export function breakerRows(doc) {
  if (doc === null || typeof doc !== 'object' || doc.v !== 1 || ![0, 1, 2].includes(doc.stage) || !['open', 'closed'].includes(doc.r2) || !['ok', 'high'].includes(doc.r2Writes)) return null;
  const rows = [];
  if (doc.stage === 2) rows.push({ severity: 'P1', text: 'the quota breaker is at stage 2: api and config hosts are closed until 00:00 UTC' });
  if (doc.r2 === 'closed') rows.push({ severity: 'P1', text: 'the quota breaker holds the public data hosts closed to all but a few keys until the month ends (R2 reads)' });
  if (doc.stage === 1) {
    const drill = doc.drill === true;
    rows.push({ severity: drill ? 'P4' : 'P2', text: `the quota breaker is at stage 1${drill ? ' (a drill)' : ''}: the dev and staging hosts are closed until 00:00 UTC` });
  }
  if (doc.r2Writes === 'high') rows.push({ severity: 'P2', text: 'the quota breaker reports R2 Class A writes high (no edge rule can stop them)' });
  return rows.sort((a, b) => a.severity.localeCompare(b.severity));
}
