// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
/** True for a real calendar date written as YYYY-MM-DD between 1900 and 2999 (rejects 2026-02-30). */
export function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^(19|2\d)\d{2}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Current UTC time as MySQL DATETIME(3) text, e.g. 2026-12-13 15:04:05.123. */
export function nowUtc(): string {
  return new Date().toISOString().replace("T", " ").slice(0, 23);
}
