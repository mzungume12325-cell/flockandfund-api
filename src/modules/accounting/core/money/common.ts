// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { Transaction } from "kysely";
import type { AccountingDatabase, AcctAccountsTable, AcctFundsTable, SystemRole } from "../db/types.js";
import { LedgerError } from "../errors.js";
import { isIsoDate } from "../dates.js";
import { JOURNAL_COUNTER, reverseEntryInTransaction } from "../posting/PostingService.js";

// Shared by the money forms (money out, deposits, transfers, releases). Each runs in one
// transaction that first takes the church's journal lock, so its checks (a fund's balance, a
// check number, a gift already deposited) can't be raced by another posting.

export const ID = /^[A-Za-z0-9_-]{11}$/;

export function fail(code: string, message: string): never {
  throw new LedgerError(code, message);
}

export function text(value: string | null | undefined, max: number, field: string, required = false): string | null {
  if (value == null || !String(value).trim()) {
    if (required) fail("BAD_INPUT", `${field} is required`);
    return null;
  }
  const v = String(value).trim();
  if (!v.isWellFormed() || v.length > max) fail("BAD_INPUT", `${field} must be at most ${max} characters`);
  return v;
}

export function checkDate(value: string, field: string) {
  if (!isIsoDate(value)) fail("BAD_DATE", `${field} must be a date, YYYY-MM-DD`);
}

export function checkCents(value: number, field: string, { positive = false } = {}) {
  if (!Number.isSafeInteger(value) || value === 0 || (positive && value < 0) || Math.abs(value) > 1_000_000_000_000) {
    fail("BAD_AMOUNT", `${field} must be ${positive ? "a positive" : "a non-zero"} amount in whole cents`);
  }
}

export function checkOptionalId(value: string | undefined, field: string) {
  if (value !== undefined && !ID.test(value)) fail("BAD_ID", `${field} must be an 11-character id`);
}

/** Take the church's journal lock (the same one posting and closing use) and read its settings fresh. */
export async function lockChurch(trx: Transaction<AccountingDatabase>, churchId: string) {
  if (!ID.test(churchId)) fail("BAD_ID", "churchId must be an 11-character id");
  const counter = await trx.selectFrom("acctCounters").select("value")
    .where("churchId", "=", churchId).where("name", "=", JOURNAL_COUNTER).forUpdate().executeTakeFirst();
  const settings = await trx.selectFrom("acctSettings").selectAll().where("churchId", "=", churchId).executeTakeFirst();
  if (!counter || !settings?.generalFundId) fail("CHURCH_NOT_SET_UP", "church has no accounting set up");
  return { ...settings, generalFundId: settings.generalFundId };
}

export async function getAccounts(trx: Transaction<AccountingDatabase>, churchId: string, ids: string[]) {
  const unique = [...new Set(ids)];
  const rows = unique.length ? await trx.selectFrom("acctAccounts").selectAll().where("churchId", "=", churchId).where("id", "in", unique).execute() : [];
  const map = new Map(rows.map((a) => [a.id, a]));
  return (id: string, what: string): AcctAccountsTable => {
    const a = map.get(id);
    if (!a) fail("UNKNOWN_ACCOUNT", `${what}: account is not one of this church's accounts`);
    if (!Number(a.active)) fail("INACTIVE_ACCOUNT", `${what}: ${a.name} is switched off`);
    return a;
  };
}

export async function getFunds(trx: Transaction<AccountingDatabase>, churchId: string, ids: string[]) {
  const unique = [...new Set(ids)];
  const rows = unique.length ? await trx.selectFrom("acctFunds").selectAll().where("churchId", "=", churchId).where("id", "in", unique).execute() : [];
  const map = new Map(rows.map((f) => [f.id, f]));
  return (id: string, what: string): AcctFundsTable => {
    const f = map.get(id);
    if (!f) fail("UNKNOWN_FUND", `${what}: fund is not one of this church's funds`);
    if (!Number(f.active)) fail("INACTIVE_FUND", `${what}: ${f.name} is switched off`);
    return f;
  };
}

export async function roleAccount(trx: Transaction<AccountingDatabase>, churchId: string, role: SystemRole) {
  const a = await trx.selectFrom("acctAccounts").selectAll().where("churchId", "=", churchId).where("systemRole", "=", role).executeTakeFirst();
  if (!a) fail("CHURCH_NOT_SET_UP", `church has no ${role} account`);
  return a;
}

/** What one fund holds in one account (debit-positive), in whole cents. */
export async function fundBalance(trx: Transaction<AccountingDatabase>, churchId: string, accountId: string, fundId: string): Promise<bigint> {
  const row = await trx.selectFrom("acctJournalLines").select((eb) => eb.fn.sum<string>("amountCents").as("s"))
    .where("churchId", "=", churchId).where("accountId", "=", accountId).where("fundId", "=", fundId).executeTakeFirst();
  return BigInt(row?.s ?? 0);
}

export function dollars(cents: bigint | number) {
  const c = BigInt(cents);
  const neg = c < 0n;
  const abs = neg ? -c : c;
  return `${neg ? "-" : ""}$${abs / 100n}.${String(abs % 100n).padStart(2, "0")}`;
}

type VoidableTable = "acctMoneyOut" | "acctDeposits" | "acctTransfers" | "acctReleases";

/**
 * Void a money form: post the reversal of its entry (dated on voidOn, or the original date if
 * that's still open, else the first open day) and record it on the form. A voided check keeps
 * its number and its original month stays as it was.
 */
export async function voidRecord(
  trx: Transaction<AccountingDatabase>, table: VoidableTable,
  input: { churchId: string; id: string; voidOn?: string; reason: string; voidedBy: string },
) {
  const reason = text(input.reason, 500, "reason", true)!;
  if (input.voidOn !== undefined) checkDate(input.voidOn, "voidOn");
  await lockChurch(trx, input.churchId);
  const t = table as "acctMoneyOut";
  const row = await trx.selectFrom(t).select(["id", "entryId", "voidEntryId"])
    .where("churchId", "=", input.churchId).where("id", "=", input.id).forUpdate().executeTakeFirst();
  if (!row) fail("NOT_FOUND", "nothing with that id for this church");
  if (row.voidEntryId) fail("ALREADY_VOIDED", "this was already voided");
  // The bank agreed this happened: a finished statement check cleared it. Undoing it would leave the books and that statement apart.
  const proved = await trx.selectFrom("acctClearedItems as c").innerJoin("acctReconciliations as r", "r.id", "c.reconciliationId")
    .select("r.statementEndDate").where("c.churchId", "=", input.churchId).where("c.entryId", "=", row.entryId).where("r.status", "=", "done").executeTakeFirst();
  if (proved) fail("CLEARED_ON_STATEMENT", `this cleared the bank on the finished statement ending ${String(proved.statementEndDate).slice(0, 10)}, so it can't be undone; record a correction instead`);
  const reversal = await reverseEntryInTransaction(trx, {
    churchId: input.churchId, entryId: row.entryId, entryDate: input.voidOn, postedBy: input.voidedBy,
    memo: `Void: ${reason}`.slice(0, 500),
  });
  await trx.updateTable(t).set({ voidEntryId: reversal.entry.id, voidReason: reason })
    .where("churchId", "=", input.churchId).where("id", "=", input.id).execute();
  return reversal;
}
