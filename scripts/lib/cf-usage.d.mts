// Types for scripts/lib/cf-usage.mjs (dependency-free JavaScript, so the workflows run it without `npm ci`).

export type UsageDataset = 'r2' | 'workers' | 'd1' | 'doRequests' | 'doRows' | 'kv' | 'r2Storage';
export type UsageMetric =
  | 'workersRequests' | 'd1RowsWritten' | 'd1RowsRead' | 'doRequests' | 'doRowsWritten' | 'kvReads' | 'kvWrites' | 'r2ClassA' | 'r2ClassB' | 'r2Storage';
export type UsageValues = Partial<Record<UsageMetric | 'feedStateRequests', number>>;
export interface UsageRequest {
  query: string;
  variables: Record<string, string>;
}
export interface BreakerRow {
  severity: 'P1' | 'P2' | 'P4';
  text: string;
}

export const CLASS_A_ACTIONS: ReadonlyArray<string>;
export const CLASS_B_ACTIONS: ReadonlyArray<string>;
export const FEED_STATE_SCRIPTS: ReadonlyArray<string>;
export const USAGE_DATASETS: Readonly<Record<UsageDataset, string>>;
export const METRICS: Readonly<Record<UsageMetric, { label: string; window: 'day' | 'month' | 'level'; consequence: string }>>;
export function usageRequests(accountTag: string, window: { day: string; dayStartMs: number; dayEndMs: number }, nowMs: number): Record<UsageDataset, UsageRequest>;
export function r2Classes(rows: unknown[]): { a: number; b: number } | null;
export function datasetValues(key: UsageDataset, rows: unknown[]): UsageValues | null;
export const BREAKER_URL: string;
export function breakerRows(doc: unknown): BreakerRow[] | null;
