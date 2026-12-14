// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { Kysely, Transaction } from "kysely";
import type { AccountingDatabase } from "./db/types.js";
import { LedgerError } from "./errors.js";
import { newId } from "./ids.js";
import { addDays, isIsoDate, nowUtc } from "./dates.js";
import { JOURNAL_COUNTER } from "./posting/PostingService.js";

// Closing the books through a date stops anything from posting on or before it.
// acctPeriodCloses is an append-only log; acctSettings.lockedThroughDate is its current value.
// Both take the church's journal counter lock, the same one posting uses, so a close can never
// slip in between a posting's date check and its write.

async function lockAndRead(trx: Kysely<AccountingDatabase>, churchId: string) {
  const counter = await trx.selectFrom("acctCounters").select("value")
    .where("churchId", "=", churchId).where("name", "=", JOURNAL_COUNTER).forUpdate().executeTakeFirst();
  const settings = await trx.selectFrom("acctSettings").select(["lockedThroughDate", "cutoverDate"]).where("churchId", "=", churchId).executeTakeFirst();
  if (!counter || !settings) throw new LedgerError("CHURCH_NOT_SET_UP", `church ${churchId} has no accounting set up`);
  return { current: settings.lockedThroughDate, cutoverDate: settings.cutoverDate, lastEntry: Number(counter.value) };
}

export async function closePeriod(db: Kysely<AccountingDatabase>, input: { churchId: string; throughDate: string; doneBy: string }) {
  return db.transaction().execute((trx) => closePeriodInTransaction(trx, input));
}

/** closePeriod inside a transaction the caller holds (used when opening balances close the books through the cutover). */
export async function closePeriodInTransaction(trx: Transaction<AccountingDatabase>, input: { churchId: string; throughDate: string; doneBy: string }) {
  if (!isIsoDate(input.throughDate)) throw new LedgerError("BAD_DATE", "throughDate must be YYYY-MM-DD");
  const { current, cutoverDate, lastEntry } = await lockAndRead(trx, input.churchId);
  if (current && input.throughDate <= current) {
    throw new LedgerError("ALREADY_CLOSED", `books are already closed through ${current}`);
  }
  await trx.insertInto("acctPeriodCloses").values({
    id: newId(), churchId: input.churchId, action: "close", throughDate: input.throughDate,
    previousThroughDate: current, afterEntryNumber: lastEntry, reason: null, doneBy: input.doneBy, doneAt: nowUtc(),
  }).execute();
  await trx.updateTable("acctSettings").set({ lockedThroughDate: input.throughDate }).where("churchId", "=", input.churchId).execute();
  return { lockedThroughDate: input.throughDate };
}

/** Reopen back to an earlier date (or fully, with null). A reason is required and logged. */
export async function reopenPeriod(db: Kysely<AccountingDatabase>, input: { churchId: string; throughDate: string | null; reason: string; doneBy: string }) {
  if (input.throughDate !== null && !isIsoDate(input.throughDate)) throw new LedgerError("BAD_DATE", "throughDate must be YYYY-MM-DD or null");
  if (!input.reason || !input.reason.trim()) throw new LedgerError("REASON_REQUIRED", "reopening the books needs a reason");
  return db.transaction().execute(async (trx) => {
    const { current, cutoverDate, lastEntry } = await lockAndRead(trx, input.churchId);
    if (!current) throw new LedgerError("NOT_CLOSED", "the books are not closed");
    if (input.throughDate !== null && input.throughDate >= current) {
      throw new LedgerError("NOT_EARLIER", `reopening must move the close date back from ${current}`);
    }
    // The cutover day itself can be reopened (to fix an opening balance), but nothing before it:
    // those books live in the church's old system.
    if (cutoverDate && (input.throughDate === null || input.throughDate < addDays(cutoverDate, -1))) {
      throw new LedgerError("BEFORE_CUTOVER", `the books start on ${cutoverDate}; reopen no further back than ${addDays(cutoverDate, -1)}`);
    }
    await trx.insertInto("acctPeriodCloses").values({
      id: newId(), churchId: input.churchId, action: "reopen", throughDate: input.throughDate,
      previousThroughDate: current, afterEntryNumber: lastEntry, reason: input.reason.trim().slice(0, 500), doneBy: input.doneBy, doneAt: nowUtc(),
    }).execute();
    await trx.updateTable("acctSettings").set({ lockedThroughDate: input.throughDate }).where("churchId", "=", input.churchId).execute();
    return { lockedThroughDate: input.throughDate };
  });
}
