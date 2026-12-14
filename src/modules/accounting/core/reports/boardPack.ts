// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { Kysely } from "kysely";
import type { AccountingDatabase } from "../db/types.js";
import { fail, ID } from "../money/common.js";
import { checkFiscalYear, fiscalMonth } from "./common.js";
import { financialPosition, fundBalances, statementOfActivities, type FinancialPosition, type FundBalances, type StatementOfActivities } from "./statements.js";
import { budgetVsActual, type BudgetVsActual } from "./budgets.js";

// The board report pack (build step 8): everything a church board looks at for one month, in one
// place. The four reports (fund balances, activities, financial position, budget vs actual)
// for the month and the fiscal year to date, plus each bank account's balance and where its
// reconciliation stands. A pack for a month that isn't closed yet is marked draft, because its
// numbers can still change.
//
// Each report reads its own consistent snapshot. Once the month is closed nothing dated in it can
// post, so a final pack's ledger numbers agree with each other exactly. Budget lines and bank
// reconciliation status are read as they are when the pack is made.

export interface BankLine {
  bankAccountId: string;
  name: string;
  last4: string | null;
  /** In the account's natural sign: money in the bank, or what's owed on a card. */
  bookBalanceCents: number;
  isCard: boolean;
  lastReconciled: { statementEndDate: string; statementEndCents: number } | null;
  reconciledThroughMonth: boolean;
  inProgressThrough: string | null;
  unmatchedLines: number;
}

export interface BoardPack {
  fiscalYear: number;
  month: number;
  period: { from: string; to: string; ym: string };
  yearToDate: { from: string; to: string };
  /** final once the books are closed through the month's last day. */
  status: "final" | "draft";
  /** The church's time zone, for dating the printed pack. */
  timeZone: string;
  lockedThroughDate: string | null;
  currency: string;
  fundsMonth: FundBalances;
  fundsYearToDate: FundBalances;
  activitiesMonth: StatementOfActivities;
  activitiesYearToDate: StatementOfActivities;
  position: FinancialPosition;
  budget: BudgetVsActual;
  /** False when no budget lines were set for the year: the budget page says so instead of showing zeros. */
  hasBudget: boolean;
  banks: BankLine[];
}

export async function boardPack(db: Kysely<AccountingDatabase>, input: { churchId: string; fiscalYear: number; month: number }): Promise<BoardPack> {
  if (!ID.test(input.churchId)) fail("BAD_ID", "churchId must be an 11-character id");
  checkFiscalYear(input.fiscalYear);
  if (!Number.isInteger(input.month) || input.month < 1 || input.month > 12) fail("BAD_INPUT", "month is 1 to 12 of the fiscal year");
  const settings = await db.selectFrom("acctSettings").selectAll().where("churchId", "=", input.churchId).executeTakeFirst();
  if (!settings?.generalFundId) fail("CHURCH_NOT_SET_UP", "church has no accounting set up");
  const start = Number(settings.fiscalYearStartMonth);
  const period = fiscalMonth(input.fiscalYear, start, input.month);
  // Year to date starts at the fiscal year's first day, or at the move-over if that's later.
  let ytdFrom = fiscalMonth(input.fiscalYear, start, 1).from;
  if (settings.cutoverDate && settings.cutoverDate > ytdFrom && settings.cutoverDate <= period.to) ytdFrom = settings.cutoverDate;
  if (settings.cutoverDate && settings.cutoverDate > period.to) fail("BEFORE_CUTOVER", `the books start on ${settings.cutoverDate}`);
  const monthFrom = period.from < ytdFrom ? ytdFrom : period.from;
  const q = { churchId: input.churchId };

  const [fundsMonth, fundsYearToDate, activitiesMonth, activitiesYearToDate, position, budget] = await Promise.all([
    fundBalances(db, { ...q, from: monthFrom, to: period.to }),
    fundBalances(db, { ...q, from: ytdFrom, to: period.to }),
    statementOfActivities(db, { ...q, from: monthFrom, to: period.to }),
    statementOfActivities(db, { ...q, from: ytdFrom, to: period.to }),
    financialPosition(db, { ...q, asOf: period.to }),
    budgetVsActual(db, { ...q, fiscalYear: input.fiscalYear, throughMonth: input.month, ytdFrom }),
  ]);
  const budgetLine = await db.selectFrom("acctBudgetLines").select("id").where("churchId", "=", input.churchId).where("fiscalYear", "=", input.fiscalYear).executeTakeFirst();

  const banks: BankLine[] = [];
  const accounts = await db.selectFrom("acctBankAccounts as b").innerJoin("acctAccounts as a", "a.id", "b.accountId")
    .select(["b.id", "b.name", "b.last4", "b.accountId", "a.type"]).where("b.churchId", "=", input.churchId).where("b.active", "=", 1).orderBy("b.name").execute();
  for (const b of accounts) {
    const sign = b.type === "liability" ? -1 : 1;
    const book = await db.selectFrom("acctJournalLines as l").innerJoin("acctJournalEntries as e", "e.id", "l.entryId")
      .select((eb) => eb.fn.sum<string>("l.amountCents").as("s"))
      .where("l.churchId", "=", input.churchId).where("l.accountId", "=", b.accountId).where("e.entryDate", "<=", period.to).executeTakeFirst();
    // The statement that covers the month end (it may end later, for two-month or quarterly
    // statements), the same rule reviewClose uses; otherwise the latest one before it.
    const rec = () => db.selectFrom("acctReconciliations").select(["statementEndDate", "statementEndCents"]).where("bankAccountId", "=", b.id).where("status", "=", "done");
    const last = (await rec().where("statementEndDate", ">=", period.to).orderBy("statementEndDate", "asc").executeTakeFirst())
      ?? (await rec().where("statementEndDate", "<", period.to).orderBy("statementEndDate", "desc").executeTakeFirst());
    const open = await db.selectFrom("acctReconciliations").select("statementEndDate").where("bankAccountId", "=", b.id).where("status", "=", "in_progress").executeTakeFirst();
    const unmatched = await db.selectFrom("acctBankTxns as t").select((eb) => eb.fn.countAll<string>().as("n"))
      .where("t.bankAccountId", "=", b.id).where("t.txnDate", "<=", period.to).where("t.ignoredReason", "is", null)
      .where((eb) => eb.not(eb.exists(eb.selectFrom("acctBankMatches as m").select("m.id").whereRef("m.bankTxnId", "=", "t.id"))))
      .executeTakeFirstOrThrow();
    banks.push({
      bankAccountId: b.id, name: b.name, last4: b.last4, isCard: b.type === "liability",
      bookBalanceCents: sign * Number(book?.s ?? 0),
      lastReconciled: last ? { statementEndDate: last.statementEndDate, statementEndCents: sign * Number(last.statementEndCents) } : null,
      reconciledThroughMonth: !!last && last.statementEndDate >= period.to,
      inProgressThrough: open?.statementEndDate ?? null,
      unmatchedLines: Number(unmatched.n),
    });
  }

  return {
    fiscalYear: input.fiscalYear, month: input.month, period, yearToDate: { from: ytdFrom, to: period.to },
    status: settings.lockedThroughDate && settings.lockedThroughDate >= period.to ? "final" : "draft",
    lockedThroughDate: settings.lockedThroughDate, currency: settings.currency, timeZone: settings.timeZone,
    fundsMonth, fundsYearToDate, activitiesMonth, activitiesYearToDate, position, budget, hasBudget: !!budgetLine, banks,
  };
}
