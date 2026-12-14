// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { Kysely, Transaction } from "kysely";
import type { AccountingDatabase, AcctReconciliationsTable } from "../db/types.js";
import { newId } from "../ids.js";
import { nowUtc } from "../dates.js";
import { checkDate, dollars, fail, ID, lockChurch, text } from "../money/common.js";
import { accountItems, itemKey, lockedBankAccount, matchedThrough, voidPairs, type Item, type ItemRef } from "./bank.js";

// Monthly reconciliation (build step 7): the treasurer enters the statement's end date and
// ending balance; items are ticked as cleared until
//   starting balance + cleared items = statement ending balance.
// Then it's finished and locked. The starting balance is the last finished reconciliation's
// ending balance; for the first one, the bank's own balance on the cutover day (the opening
// book balance plus outstanding checks less deposits in transit), so the cutover's outstanding
// checks clear like any other item.
//
// Starting one ticks what's already known to have cleared: items matched to bank lines dated by
// the statement's end, entries that don't change the account's total (a move between funds
// inside one bank account), and a voided check together with its void.
//
// An item belongs to a statement when it's dated by the statement's end, or when it's matched to
// a bank line dated by then: a fee the bank took on the 31st but booked on the 1st because the
// month was already closed still clears on that month's statement.
//
// The ledger itself is never changed here. Amounts are debit-positive; the ending balance is
// given in the account's natural sign (what's in the bank; what's owed on a card).

type Trx = Transaction<AccountingDatabase>;

async function openingStart(trx: Trx, churchId: string, accountId: string): Promise<bigint> {
  const book = await trx.selectFrom("acctJournalLines as l").innerJoin("acctJournalEntries as e", "e.id", "l.entryId")
    .select((eb) => eb.fn.sum<string>("l.amountCents").as("s"))
    .where("l.churchId", "=", churchId).where("l.accountId", "=", accountId).where("e.sourceType", "=", "opening_balance").executeTakeFirst();
  const items = await trx.selectFrom("acctCutoverItems").select(["kind", "amountCents"]).where("churchId", "=", churchId).where("accountId", "=", accountId)
    .where("kind", "in", ["outstanding_check", "deposit_in_transit"]).execute();
  let start = BigInt(book?.s ?? 0);
  for (const i of items) start += i.kind === "outstanding_check" ? BigInt(i.amountCents) : -BigInt(i.amountCents);
  return start;
}

async function clearedKeys(trx: Trx, churchId: string, accountId: string) {
  const rows = await trx.selectFrom("acctClearedItems").select(["entryId", "cutoverItemId"]).where("churchId", "=", churchId).where("accountId", "=", accountId).execute();
  return new Set(rows.map(itemKey));
}

async function clear(trx: Trx, rec: { id: string; churchId: string; accountId: string }, items: Item[]) {
  if (!items.length) return;
  await trx.insertInto("acctClearedItems").values(items.map((i) => ({
    id: newId(), churchId: rec.churchId, reconciliationId: rec.id, accountId: rec.accountId, entryId: i.entryId, cutoverItemId: i.cutoverItemId, amountCents: i.amountCents,
  }))).execute();
}

async function lockedRec(trx: Trx, churchId: string, reconciliationId: string) {
  if (!ID.test(reconciliationId)) fail("BAD_ID", "reconciliationId must be an 11-character id");
  await lockChurch(trx, churchId);
  const rec = await trx.selectFrom("acctReconciliations").selectAll().where("churchId", "=", churchId).where("id", "=", reconciliationId).executeTakeFirst();
  if (!rec) fail("NOT_FOUND", "no such reconciliation for this church");
  return rec;
}

const toLedger = (type: string, natural: number) => (type === "liability" ? -natural : natural);

export async function startReconciliation(db: Kysely<AccountingDatabase>, input: {
  churchId: string; bankAccountId: string; statementEndDate: string; statementEndCents: number; createdBy: string;
}) {
  checkDate(input.statementEndDate, "statementEndDate");
  if (!Number.isSafeInteger(input.statementEndCents)) fail("BAD_AMOUNT", "the statement balance is whole cents");
  const createdBy = text(input.createdBy, 100, "createdBy", true)!;
  const id = await db.transaction().execute(async (trx) => {
    const bank = await lockedBankAccount(trx, input.churchId, input.bankAccountId);
    const account = await trx.selectFrom("acctAccounts").select(["type"]).where("id", "=", bank.accountId).executeTakeFirstOrThrow();
    const open = await trx.selectFrom("acctReconciliations").select("id").where("bankAccountId", "=", bank.id).where("status", "=", "in_progress").executeTakeFirst();
    if (open) fail("ALREADY_OPEN", "this account already has a reconciliation in progress: finish or abandon it first");
    const last = await trx.selectFrom("acctReconciliations").selectAll().where("bankAccountId", "=", bank.id).where("status", "=", "done")
      .orderBy("statementEndDate", "desc").executeTakeFirst();
    if (last && last.statementEndDate >= input.statementEndDate) fail("BAD_DATE", `the last reconciliation already runs to ${last.statementEndDate}`);
    const settings = await trx.selectFrom("acctSettings").select("cutoverDate").where("churchId", "=", input.churchId).executeTakeFirstOrThrow();
    if (settings.cutoverDate && input.statementEndDate < settings.cutoverDate) fail("BAD_DATE", `the books start on ${settings.cutoverDate}`);
    const starting = last ? BigInt(last.statementEndCents) : await openingStart(trx, input.churchId, bank.accountId);
    const rec: Omit<AcctReconciliationsTable, "openKey"> = {
      id: newId(), churchId: input.churchId, bankAccountId: bank.id, accountId: bank.accountId, statementEndDate: input.statementEndDate,
      statementEndCents: toLedger(account.type, input.statementEndCents), startingCents: Number(starting), status: "in_progress",
      createdBy, createdAt: nowUtc(), completedBy: null, completedAt: null,
    };
    await trx.insertInto("acctReconciliations").values(rec).execute();

    // What's already known to have cleared.
    const done = await clearedKeys(trx, input.churchId, bank.accountId);
    const all = await accountItems(trx, input.churchId, bank.accountId);
    const matched = await matchedThrough(trx, input.churchId, bank.accountId, input.statementEndDate);
    const anyMatch = new Set((await trx.selectFrom("acctBankMatches").select(["entryId", "cutoverItemId"]).where("churchId", "=", input.churchId)
      .where("accountId", "=", bank.accountId).execute()).map(itemKey));
    const onStatement = (i: Item) => !done.has(itemKey(i)) && (i.date <= input.statementEndDate || matched.has(itemKey(i)));
    const tick = new Map<string, Item>();
    for (const i of all) if (onStatement(i) && (matched.has(itemKey(i)) || i.amountCents === 0)) tick.set(itemKey(i), i);
    // A voided check and its void, both by the statement date, neither seen at the bank.
    for (const pair of voidPairs(all)) {
      if (pair.every((i) => onStatement(i) && i.date <= input.statementEndDate && !anyMatch.has(itemKey(i)))) for (const i of pair) tick.set(itemKey(i), i);
    }
    await clear(trx, rec, [...tick.values()]);
    return rec.id;
  });
  return reconciliationStatus(db, { churchId: input.churchId, reconciliationId: id });
}

/** Where a reconciliation stands: its numbers, what's ticked, and what's still outstanding by the statement date. */
export async function reconciliationStatus(db: Kysely<AccountingDatabase>, input: { churchId: string; reconciliationId: string }) {
  return db.transaction().setIsolationLevel("repeatable read").setAccessMode("read only").execute(async (trx) => {
    if (!ID.test(input.reconciliationId)) fail("BAD_ID", "reconciliationId must be an 11-character id");
    const rec = await trx.selectFrom("acctReconciliations").selectAll().where("churchId", "=", input.churchId).where("id", "=", input.reconciliationId).executeTakeFirst();
    if (!rec) fail("NOT_FOUND", "no such reconciliation for this church");
    const cleared = await trx.selectFrom("acctClearedItems").selectAll().where("reconciliationId", "=", rec.id).execute();
    const all = await clearedKeys(trx, input.churchId, rec.accountId);
    const matched = await matchedThrough(trx, input.churchId, rec.accountId, rec.statementEndDate);
    const allItems = await accountItems(trx, input.churchId, rec.accountId);
    const items = allItems.filter((i) => i.date <= rec.statementEndDate || matched.has(itemKey(i)));
    const mine = new Set(cleared.map(itemKey));
    const clearedCents = cleared.reduce((s, c) => s + BigInt(c.amountCents), 0n);
    const difference = BigInt(rec.statementEndCents) - BigInt(rec.startingCents) - clearedCents;
    return {
      reconciliation: rec,
      startingCents: Number(rec.startingCents),
      clearedCents: Number(clearedCents),
      statementEndCents: Number(rec.statementEndCents),
      /** Zero when it balances. Positive: the bank shows more than what's ticked. */
      differenceCents: Number(difference),
      cleared: allItems.filter((i) => mine.has(itemKey(i))),
      outstanding: items.filter((i) => !all.has(itemKey(i))),
    };
  });
}

/** Tick (or untick) items on an open reconciliation. */
export async function setCleared(db: Kysely<AccountingDatabase>, input: { churchId: string; reconciliationId: string; items: ItemRef[]; cleared: boolean }) {
  if (!input.items.length || input.items.length > 2000) fail("BAD_INPUT", "pick 1 to 2000 items");
  await db.transaction().execute(async (trx) => {
    const rec = await lockedRec(trx, input.churchId, input.reconciliationId);
    if (rec.status !== "in_progress") fail("LOCKED", "a finished reconciliation is locked");
    const keys = input.items.map((r) => ("entryId" in r ? r.entryId : `cutover:${r.cutoverItemId}`));
    if (new Set(keys).size !== keys.length) fail("BAD_INPUT", "an item is listed twice");
    if (!input.cleared) {
      const mine = await trx.selectFrom("acctClearedItems").select(["id", "entryId", "cutoverItemId"]).where("reconciliationId", "=", rec.id).execute();
      const byKey = new Map(mine.map((m) => [itemKey(m), m.id]));
      const ids = keys.map((k) => byKey.get(k) ?? fail("NOT_CLEARED", "an item isn't ticked on this reconciliation"));
      await trx.deleteFrom("acctClearedItems").where("id", "in", ids).execute();
      return;
    }
    const done = await clearedKeys(trx, input.churchId, rec.accountId);
    const matched = await matchedThrough(trx, input.churchId, rec.accountId, rec.statementEndDate);
    const items = new Map((await accountItems(trx, input.churchId, rec.accountId)).map((i) => [itemKey(i), i]));
    const picked = keys.map((k) => {
      const i = items.get(k);
      if (!i) fail("UNKNOWN_ITEM", "that isn't an item on this account");
      if (done.has(k)) fail("ALREADY_CLEARED", "an item is already ticked");
      if (i.date > rec.statementEndDate && !matched.has(k)) fail("AFTER_STATEMENT", `an item dated ${i.date} is after the statement's end`);
      return i;
    });
    await clear(trx, rec, picked);
  });
  return reconciliationStatus(db, input);
}

/** Finish: only when it balances to the cent. Then it's locked for good. */
export async function finishReconciliation(db: Kysely<AccountingDatabase>, input: { churchId: string; reconciliationId: string; completedBy: string }) {
  const completedBy = text(input.completedBy, 100, "completedBy", true)!;
  await db.transaction().execute(async (trx) => {
    const rec = await lockedRec(trx, input.churchId, input.reconciliationId);
    if (rec.status !== "in_progress") fail("LOCKED", "this reconciliation is already finished");
    const sum = await trx.selectFrom("acctClearedItems").select((eb) => eb.fn.sum<string>("amountCents").as("s")).where("reconciliationId", "=", rec.id).executeTakeFirst();
    const diff = BigInt(rec.statementEndCents) - BigInt(rec.startingCents) - BigInt(sum?.s ?? 0);
    if (diff !== 0n) fail("DOESNT_BALANCE", `it's ${dollars(diff < 0n ? -diff : diff)} ${diff > 0n ? "short of" : "over"} the statement`);
    await trx.updateTable("acctReconciliations").set({ status: "done", completedBy, completedAt: nowUtc() }).where("id", "=", rec.id).execute();
  });
  return reconciliationStatus(db, input);
}

/** Throw away an unfinished reconciliation and its ticks. */
export async function abandonReconciliation(db: Kysely<AccountingDatabase>, input: { churchId: string; reconciliationId: string }) {
  await db.transaction().execute(async (trx) => {
    const rec = await lockedRec(trx, input.churchId, input.reconciliationId);
    if (rec.status !== "in_progress") fail("LOCKED", "a finished reconciliation is locked");
    await trx.deleteFrom("acctClearedItems").where("reconciliationId", "=", rec.id).execute();
    await trx.deleteFrom("acctReconciliations").where("id", "=", rec.id).execute();
  });
}
