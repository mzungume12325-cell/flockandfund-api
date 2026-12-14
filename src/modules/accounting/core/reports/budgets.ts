// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { Kysely } from "kysely";
import type { AccountingDatabase, AcctAccountsTable } from "../db/types.js";
import { newId } from "../ids.js";
import { nowUtc } from "../dates.js";
import { checkOptionalId, fail, ID, text } from "../money/common.js";
import { cents, checkFiscalYear, fiscalMonth, fundOrder, loadContext, monthlySums, natural, readSnapshot } from "./common.js";

// Budgets (acctBudgetLines) and the budget-vs-actual report. A budget line is per fiscal year,
// per income or expense account and per fund, or for all funds (fundId null). See the budgets
// migration for how fiscal years and months are numbered.

export interface BudgetLineInput {
  accountId: string;
  /** null: a budget for the account across all funds. */
  fundId: string | null;
  /** Twelve amounts in whole cents, month 1 (the fiscal year's first month) to 12, in the account's natural sign. */
  months: number[];
}

/**
 * Set the budget for these account/fund pairs in one fiscal year, replacing what they had. Other
 * pairs are left alone. An account is budgeted either for all funds or fund by fund in a year,
 * never both, so the church-wide total can't count the same money twice.
 */
export async function setBudget(db: Kysely<AccountingDatabase>, input: { churchId: string; fiscalYear: number; lines: BudgetLineInput[]; updatedBy: string }) {
  checkFiscalYear(input.fiscalYear);
  const updatedBy = text(input.updatedBy, 100, "updatedBy", true)!;
  if (!ID.test(input.churchId)) fail("BAD_ID", "churchId must be an 11-character id");
  if (!input.lines.length || input.lines.length > 2000) fail("BAD_INPUT", "give 1 to 2000 budget lines");
  const seen = new Set<string>();
  for (const l of input.lines) {
    if (!ID.test(l.accountId)) fail("BAD_ID", "accountId must be an 11-character id");
    if (l.fundId !== null) checkOptionalId(l.fundId, "fundId");
    if (!Array.isArray(l.months) || l.months.length !== 12) fail("BAD_INPUT", "a budget line has 12 months");
    for (const m of l.months) if (!Number.isSafeInteger(m) || Math.abs(m) > 1_000_000_000_000) fail("BAD_AMOUNT", "budget amounts are whole cents");
    const key = `${l.accountId}|${l.fundId ?? ""}`;
    if (seen.has(key)) fail("BAD_INPUT", "an account and fund appear twice");
    seen.add(key);
  }
  await db.transaction().execute(async (trx) => {
    const ctx = await loadContext(trx, input.churchId);
    for (const l of input.lines) {
      const a = ctx.accounts.get(l.accountId);
      if (!a) fail("UNKNOWN_ACCOUNT", "account is not one of this church's accounts");
      if (a.type !== "income" && a.type !== "expense") fail("BAD_ACCOUNT", `${a.name} isn't an income or expense account`);
      if (l.fundId !== null && !ctx.funds.get(l.fundId)) fail("UNKNOWN_FUND", "fund is not one of this church's funds");
      await trx.deleteFrom("acctBudgetLines").where("churchId", "=", input.churchId).where("fiscalYear", "=", input.fiscalYear)
        .where("accountId", "=", l.accountId).where("fundKey", "=", l.fundId ?? "").execute();
      const rows = l.months.map((amountCents, i) => ({
        id: newId(), churchId: input.churchId, fiscalYear: input.fiscalYear, accountId: l.accountId, fundId: l.fundId,
        month: i + 1, amountCents, updatedBy, updatedAt: nowUtc(),
      })).filter((r) => r.amountCents !== 0);
      if (rows.length) await trx.insertInto("acctBudgetLines").values(rows).execute();
    }
    const accountIds = [...new Set(input.lines.map((l) => l.accountId))];
    const kinds = await trx.selectFrom("acctBudgetLines").select(["accountId", (eb) => eb.fn.min("fundKey").as("lo"), (eb) => eb.fn.max("fundKey").as("hi")])
      .where("churchId", "=", input.churchId).where("fiscalYear", "=", input.fiscalYear).where("accountId", "in", accountIds)
      .groupBy("accountId").execute();
    const mixed = kinds.find((k) => k.lo === "" && k.hi !== "");
    if (mixed) {
      fail("BUDGET_MIXED", `${ctx.accounts.get(mixed.accountId)!.name} would have a budget for all funds and for single funds in ${input.fiscalYear}: use one or the other`);
    }
  });
}

/** A fiscal year's budget, one line per account and fund with its 12 months. */
export async function getBudget(db: Kysely<AccountingDatabase>, input: { churchId: string; fiscalYear: number }): Promise<BudgetLineInput[]> {
  checkFiscalYear(input.fiscalYear);
  return readSnapshot(db, async (trx) => {
    await loadContext(trx, input.churchId);
    const rows = await trx.selectFrom("acctBudgetLines").selectAll().where("churchId", "=", input.churchId).where("fiscalYear", "=", input.fiscalYear)
      .orderBy("accountId").orderBy("fundKey").orderBy("month").execute();
    const out = new Map<string, BudgetLineInput>();
    for (const r of rows) {
      const key = `${r.accountId}|${r.fundId ?? ""}`;
      if (!out.has(key)) out.set(key, { accountId: r.accountId, fundId: r.fundId, months: Array(12).fill(0) });
      out.get(key)!.months[r.month - 1] = Number(r.amountCents);
    }
    return [...out.values()];
  });
}

export interface BudgetRow {
  accountId: string;
  code: string;
  name: string;
  type: "income" | "expense";
  monthBudgetCents: number;
  monthActualCents: number;
  ytdBudgetCents: number;
  ytdActualCents: number;
  yearBudgetCents: number;
  /** Year to date, positive when it's good news: income above budget, or spending below it. */
  ytdVarianceCents: number;
}

export interface BudgetTotals { incomeBudgetCents: number; incomeActualCents: number; expenseBudgetCents: number; expenseActualCents: number; netBudgetCents: number; netActualCents: number }

export interface BudgetVsActual {
  fiscalYear: number;
  throughMonth: number;
  /** The month reported on, and year to date: from the fiscal year's first day through that month. */
  month: { from: string; to: string };
  yearToDate: { from: string; to: string };
  currency: string;
  /** Every fund together (or just fundId, if one was asked for). */
  rows: BudgetRow[];
  totals: BudgetTotals;
  /**
   * Fund by fund, using budget lines set for that fund. Budget lines for all funds only count in
   * rows above. Left out when one fund was asked for.
   */
  byFund?: { fundId: string; name: string; rows: BudgetRow[]; totals: BudgetTotals }[];
}

/** Budget vs actual for one month of a fiscal year and the year to date, by account, and by fund. */
export async function budgetVsActual(db: Kysely<AccountingDatabase>, input: { churchId: string; fiscalYear: number; throughMonth: number; fundId?: string; ytdFrom?: string }): Promise<BudgetVsActual> {
  checkFiscalYear(input.fiscalYear);
  if (!Number.isInteger(input.throughMonth) || input.throughMonth < 1 || input.throughMonth > 12) fail("BAD_INPUT", "throughMonth is 1 to 12");
  checkOptionalId(input.fundId, "fundId");
  return readSnapshot(db, async (trx) => {
    const ctx = await loadContext(trx, input.churchId);
    if (input.fundId && !ctx.funds.has(input.fundId)) fail("UNKNOWN_FUND", "fund is not one of this church's funds");
    const start = fiscalMonth(input.fiscalYear, ctx.fiscalYearStartMonth, 1);
    const month = fiscalMonth(input.fiscalYear, ctx.fiscalYearStartMonth, input.throughMonth);
    // ytdFrom (the move-over day, when the books started mid-year): actuals start that day and budget
    // months that ended before it are left out, so the year to date compares like with like.
    const ytd = { from: input.ytdFrom && input.ytdFrom > start.from && input.ytdFrom <= month.to ? input.ytdFrom : start.from, to: month.to };
    const firstMonth = Array.from({ length: input.throughMonth }, (_, i) => i + 1).find((m) => fiscalMonth(input.fiscalYear, ctx.fiscalYearStartMonth, m).to > ytd.from) ?? input.throughMonth;
    const budget = await trx.selectFrom("acctBudgetLines").selectAll().where("churchId", "=", input.churchId).where("fiscalYear", "=", input.fiscalYear).execute();
    const actual = (await monthlySums(trx, input.churchId, ytd)).filter((r) => {
      const t = ctx.accounts.get(r.accountId)!.type;
      return t === "income" || t === "expense";
    });

    // fundId undefined: every fund and every budget line. A fund: only its own budget lines and actuals.
    const build = (fundId: string | undefined) => {
      const acc = new Map<string, { a: AcctAccountsTable; mb: bigint; ma: bigint; yb: bigint; ya: bigint; year: bigint }>();
      const row = (accountId: string) => {
        if (!acc.has(accountId)) acc.set(accountId, { a: ctx.accounts.get(accountId)!, mb: 0n, ma: 0n, yb: 0n, ya: 0n, year: 0n });
        return acc.get(accountId)!;
      };
      for (const b of budget) {
        if (fundId !== undefined && b.fundId !== fundId) continue;
        const r = row(b.accountId);
        const v = BigInt(b.amountCents);
        r.year += v;
        if (b.month <= input.throughMonth && b.month >= firstMonth) r.yb += v;
        if (b.month === input.throughMonth) r.mb += v;
      }
      for (const x of actual) {
        if (fundId !== undefined && x.fundId !== fundId) continue;
        const r = row(x.accountId);
        const v = natural(r.a.type, x.cents);
        r.ya += v;
        if (x.ym === month.ym) r.ma += v;
      }
      const rows: BudgetRow[] = [...acc.values()]
        .filter((r) => r.mb || r.ma || r.yb || r.ya || r.year)
        .sort((x, y) => (x.a.type === y.a.type ? 0 : x.a.type === "income" ? -1 : 1) || Number(x.a.sort) - Number(y.a.sort) || x.a.code.localeCompare(y.a.code))
        .map((r) => ({
          accountId: r.a.id, code: r.a.code, name: r.a.name, type: r.a.type as "income" | "expense",
          monthBudgetCents: cents(r.mb), monthActualCents: cents(r.ma), ytdBudgetCents: cents(r.yb), ytdActualCents: cents(r.ya),
          yearBudgetCents: cents(r.year), ytdVarianceCents: cents(r.a.type === "income" ? r.ya - r.yb : r.yb - r.ya),
        }));
      const sum = (type: string, k: "ytdBudgetCents" | "ytdActualCents") => rows.filter((r) => r.type === type).reduce((s, r) => s + r[k], 0);
      const totals: BudgetTotals = {
        incomeBudgetCents: sum("income", "ytdBudgetCents"), incomeActualCents: sum("income", "ytdActualCents"),
        expenseBudgetCents: sum("expense", "ytdBudgetCents"), expenseActualCents: sum("expense", "ytdActualCents"),
        netBudgetCents: 0, netActualCents: 0,
      };
      totals.netBudgetCents = totals.incomeBudgetCents - totals.expenseBudgetCents;
      totals.netActualCents = totals.incomeActualCents - totals.expenseActualCents;
      return { rows, totals };
    };

    const all = build(input.fundId);
    const result: BudgetVsActual = {
      fiscalYear: input.fiscalYear, throughMonth: input.throughMonth, month: { from: month.from, to: month.to }, yearToDate: ytd,
      currency: ctx.currency, rows: all.rows, totals: all.totals,
    };
    if (!input.fundId) {
      result.byFund = [...ctx.funds.values()].sort(fundOrder(ctx))
        .map((f) => ({ fundId: f.id, name: f.name, ...build(f.id) }))
        .filter((f) => f.rows.length);
    }
    return result;
  });
}
