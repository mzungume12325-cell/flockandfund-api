// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import { createHash } from "node:crypto";

export const GENESIS_HASH = "0".repeat(64);

export interface HashableEntry {
  churchId: string;
  entryNumber: number;
  entryDate: string;
  memo: string | null;
  sourceType: string;
  sourceId: string | null;
  sourceVersion: number | null;
  idempotencyKey: string;
  reversesEntryId: string | null;
  postedAt: string;
  postedBy: string;
}

export interface HashableLine {
  lineNo: number;
  accountId: string;
  fundId: string;
  amountCents: number;
  memo: string | null;
  donationId: string | null;
  payeeId: string | null;
}

/** Text as hashed. null stays null, so a NULL memo changed to '' is caught. */
function str(v: unknown, field: string): string | null {
  if (v instanceof Date) {
    throw new Error(`${field} came back as a Date: the accounting connection must use dateStrings`);
  }
  return v === null || v === undefined ? null : String(v);
}

/**
 * The tamper-evident hash of one entry: its own header and lines, chained to the previous
 * entry's hash for the same church. Arrays (not objects) keep the field order fixed.
 */
export function entryHash(prevHash: string, entry: HashableEntry, lines: HashableLine[]): string {
  const sorted = [...lines].sort((a, b) => a.lineNo - b.lineNo);
  const payload = JSON.stringify([
    "fhg-ledger-v1",
    prevHash,
    [
      entry.churchId,
      Number(entry.entryNumber),
      str(entry.entryDate, "entryDate"),
      str(entry.memo, "memo"),
      entry.sourceType,
      str(entry.sourceId, "sourceId"),
      entry.sourceVersion === null || entry.sourceVersion === undefined ? null : Number(entry.sourceVersion),
      entry.idempotencyKey,
      str(entry.reversesEntryId, "reversesEntryId"),
      str(entry.postedAt, "postedAt"),
      entry.postedBy,
    ],
    sorted.map((l) => [
      Number(l.lineNo),
      l.accountId,
      l.fundId,
      Number(l.amountCents),
      str(l.memo, "memo"),
      str(l.donationId, "donationId"),
      str(l.payeeId, "payeeId"),
    ]),
  ]);
  return createHash("sha256").update(payload, "utf8").digest("hex");
}
