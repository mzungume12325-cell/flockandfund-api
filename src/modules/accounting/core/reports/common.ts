// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import { sql, type Kysely, type Transaction } from "kysely";
import type { AccountingDatabase, AcctAccountsTable, AcctFundsTable } from "../db/types.js";
import { checkDate, fail, ID } from "../money/common.js";

// Shared by the reports. Every report is a sum of ledger lines, read in one read-only
// transaction, so all its numbers come from the same moment (MySQL's REPEATABLE READ snapshot)
// even while gifts keep posting. Amounts are whole cents; the ledger stores debits as positive,
// and reports turn that into each account's natural sign (income and liabilities positive when
// they hold money).

export type Trx = Transaction<AccountingDatabase>;

export interface ReportContext {
  churchId: string;
  currency: string;
  fiscalYearStartMonth: number;
  generalFundId: string;
  accounts: Map<string, AcctAccountsTable>;
  funds: Map<string, AcctFundsTable>;
}

export function readSnapshot<T>(db: Kysely<AccountingDatabase>, fn: (trx: Trx) => Promise<T>): Promise<T> {
  // Repeatable read set explicitly: one snapshot for every query, whatever the server's default.
  return db.transaction().setIsolationLevel("repeatable read").setAccessMode("read only").execute(fn);
}

export async function loadContext(trx: Trx, churchId: string): Promise<ReportContext> {
  if (!ID.test(churchId)) fail("BAD_ID", "churchId must be an 11-character id");
  const settings = await trx.selectFrom("acctSettings").selectAll().where("churchId", "=", churchId).executeTakeFirst();
  if (!settings?.generalFundId) fail("CHURCH_NOT_SET_UP", "church has no accounting set up");
  const accounts = await trx.selectFrom("acctAccounts").selectAll().where("churchId", "=", churchId).orderBy("sort").orderBy("code").execute();
  const funds = await trx.selectFrom("acctFunds").selectAll().where("churchId", "=", churchId).orderBy("name").execute();
  return {
    churchId, currency: settings.currency, fiscalYearStartMonth: Number(settings.fiscalYearStartMonth), generalFundId: settings.generalFundId,
    accounts: new Map(accounts.map((a) => [a.id, a])), funds: new Map(funds.map((f) => [f.id, f])),
  };
}

export interface Sum { accountId: string; fundId: string; cents: bigint }

/** Ledger totals per account and fund for entries dated from..to (from omitted: since the beginning). */
export async function sums(trx: Trx, churchId: string, range: { from?: string; to: string }): Promise<Sum[]> {
  let q = trx.selectFrom("acctJournalLines as l").innerJoin("acctJournalEntries as e", "e.id", "l.entryId")
    .select(["l.accountId", "l.fundId", (eb) => eb.fn.sum<string>("l.amountCents").as("s")])
    .where("l.churchId", "=", churchId).where("e.churchId", "=", churchId).where("e.entryDate", "<=", range.to);
  if (range.from) q = q.where("e.entryDate", ">=", range.from);
  const rows = await q.groupBy(["l.accountId", "l.fundId"]).execute();
  return rows.map((r) => ({ accountId: r.accountId, fundId: r.fundId, cents: BigInt(r.s) })).filter((r) => r.cents !== 0n);
}

/** before + during: totals through the end of the period, without reading the ledger a third time. */
export function combine(a: Sum[], b: Sum[]): Sum[] {
  const m = new Map<string, Sum>();
  for (const r of [...a, ...b]) {
    const k = `${r.accountId}|${r.fundId}`;
    const x = m.get(k);
    if (x) x.cents += r.cents; else m.set(k, { ...r });
  }
  return [...m.values()].filter((r) => r.cents !== 0n);
}

/** Like sums, also split by calendar month ('YYYY-MM'). */
export async function monthlySums(trx: Trx, churchId: string, range: { from: string; to: string }) {
  const month = sql<string>`DATE_FORMAT(e.entryDate, '%Y-%m')`;
  const rows = await trx.selectFrom("acctJournalLines as l").innerJoin("acctJournalEntries as e", "e.id", "l.entryId")
    .select(["l.accountId", "l.fundId", month.as("ym"), (eb) => eb.fn.sum<string>("l.amountCents").as("s")])
    .where("l.churchId", "=", churchId).where("e.churchId", "=", churchId)
    .where("e.entryDate", ">=", range.from).where("e.entryDate", "<=", range.to)
    .groupBy(["l.accountId", "l.fundId", month]).execute();
  return rows.map((r) => ({ accountId: r.accountId, fundId: r.fundId, ym: r.ym, cents: BigInt(r.s) }));
}

/** Debit-positive ledger cents to the account's natural sign. */
export function natural(type: AcctAccountsTable["type"], cents: bigint): bigint {
  return type === "asset" || type === "expense" ? cents : -cents;
}

export function cents(v: bigint): number {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) fail("TOO_LARGE", "a total is too large to report");
  return n;
}

export function checkRange(from: string, to: string) {
  checkDate(from, "from");
  checkDate(to, "to");
  if (from > to) fail("BAD_RANGE", "from must be on or before to");
}

export function dayBefore(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/**
 * First and last day of month m (1 = first month) of fiscal year fy. fy is the calendar year the
 * fiscal year ends in: with a July start, FY2027 month 1 is July 2026.
 */
export function fiscalMonth(fy: number, startMonth: number, m: number): { from: string; to: string; ym: string } {
  const index = startMonth - 1 + (m - 1);
  const year = (startMonth === 1 ? fy : fy - 1) + Math.floor(index / 12);
  const month = (index % 12) + 1;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const mm = String(month).padStart(2, "0");
  return { from: `${year}-${mm}-01`, to: `${year}-${mm}-${String(last).padStart(2, "0")}`, ym: `${year}-${mm}` };
}

export function checkFiscalYear(fy: number) {
  if (!Number.isInteger(fy) || fy < 2000 || fy > 2200) fail("BAD_YEAR", "fiscalYear must be a year like 2027");
}

/** Funds in report order: General, then other unrestricted, board-designated, donor-restricted; by name. */
export function fundOrder(ctx: ReportContext) {
  const rank = (f: AcctFundsTable) => f.id === ctx.generalFundId ? 0 : f.restriction === "with_donor" ? 3 : Number(f.boardDesignated) ? 2 : 1;
  return (a: AcctFundsTable, b: AcctFundsTable) => rank(a) - rank(b) || a.name.localeCompare(b.name);
}

export const HOLDING_ROLES = new Set(["gifts_needing_attention", "stripe_unassigned"]);
