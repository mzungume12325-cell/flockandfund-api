// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { Kysely } from "kysely";
import type { AccountingDatabase, AccountType, Restriction, SystemRole } from "../db/types.js";
import { checkDate, fail, ID } from "../money/common.js";
import { cents, checkRange, combine, dayBefore, fundOrder, HOLDING_ROLES, loadContext, natural, readSnapshot, sums, type ReportContext, type Sum } from "./common.js";

// The fund balance report, statement of activities and statement of financial position
// ("Reports" in docs/fund-accounting-data-model.md), plus lineDetail, which lists the lines
// behind any number on them.
//
// Every entry balances inside each fund, so for each fund:
//   what it holds (assets - liabilities) = -(net assets + income + expense lines)
// which gives the fund balance identity used below:
//   closing = opening + income - expenses + transfers + releases + other
// where "other" is opening balances and any other net-assets entry.

const isHolding = (role: SystemRole | null) => !!role && HOLDING_ROLES.has(role);

interface Movement { incomeCents: number; expenseCents: number; transfersCents: number; releasesCents: number; otherCents: number }

function movement(ctx: ReportContext, rows: Sum[], fundIds?: Set<string>) {
  const m = { income: 0n, expense: 0n, transfers: 0n, releases: 0n, other: 0n };
  for (const r of rows) {
    if (fundIds && !fundIds.has(r.fundId)) continue;
    const a = ctx.accounts.get(r.accountId)!;
    if (a.type === "income") m.income -= r.cents;
    else if (a.type === "expense") m.expense += r.cents;
    else if (a.type === "net_assets") {
      if (a.systemRole === "fund_transfers") m.transfers -= r.cents;
      else if (a.systemRole === "restriction_releases") m.releases -= r.cents;
      else m.other -= r.cents;
    }
  }
  return m;
}

/** What each fund holds (assets less liabilities) at a date: debit-positive sums of its asset and liability lines. */
function held(ctx: ReportContext, rows: Sum[]) {
  const byFund = new Map<string, bigint>();
  for (const r of rows) {
    const t = ctx.accounts.get(r.accountId)!.type;
    if (t === "asset" || t === "liability") byFund.set(r.fundId, (byFund.get(r.fundId) ?? 0n) + r.cents);
  }
  return byFund;
}

export interface FundBalanceRow extends Movement {
  fundId: string;
  name: string;
  restriction: Restriction;
  boardDesignated: boolean;
  active: boolean;
  openingCents: number;
  closingCents: number;
}

export interface FundBalances {
  from: string;
  to: string;
  currency: string;
  /** Gifts or Stripe activity waiting to be sorted out: shown first, until they're empty. */
  holding: { accountId: string; accountName: string; fundId: string; fundName: string; balanceCents: number }[];
  funds: FundBalanceRow[];
  totals: Movement & { openingCents: number; closingCents: number };
}

/** The treasurer's home screen: each fund's balance, and what came in, went out and moved, for from..to. */
export async function fundBalances(db: Kysely<AccountingDatabase>, input: { churchId: string; from: string; to: string }): Promise<FundBalances> {
  checkRange(input.from, input.to);
  return readSnapshot(db, async (trx) => {
    const ctx = await loadContext(trx, input.churchId);
    const before = await sums(trx, input.churchId, { to: dayBefore(input.from) });
    const during = await sums(trx, input.churchId, { from: input.from, to: input.to });
    const through = combine(before, during);
    const opening = held(ctx, before);
    const closing = held(ctx, through);

    const funds: FundBalanceRow[] = [];
    for (const f of [...ctx.funds.values()].sort(fundOrder(ctx))) {
      const m = movement(ctx, during, new Set([f.id]));
      const o = opening.get(f.id) ?? 0n;
      const c = closing.get(f.id) ?? 0n;
      const anything = o || c || m.income || m.expense || m.transfers || m.releases || m.other;
      if (!Number(f.active) && !anything) continue;
      if (o + m.income - m.expense + m.transfers + m.releases + m.other !== c) fail("REPORT_MISMATCH", `${f.name} doesn't add up: the ledger needs checking`);
      funds.push({
        fundId: f.id, name: f.name, restriction: f.restriction, boardDesignated: !!Number(f.boardDesignated), active: !!Number(f.active),
        openingCents: cents(o), incomeCents: cents(m.income), expenseCents: cents(m.expense), transfersCents: cents(m.transfers),
        releasesCents: cents(m.releases), otherCents: cents(m.other), closingCents: cents(c),
      });
    }
    const sum = (k: keyof FundBalanceRow) => funds.reduce((s, f) => s + (f[k] as number), 0);
    const holding = through.filter((r) => isHolding(ctx.accounts.get(r.accountId)!.systemRole)).map((r) => ({
      accountId: r.accountId, accountName: ctx.accounts.get(r.accountId)!.name, fundId: r.fundId, fundName: ctx.funds.get(r.fundId)!.name, balanceCents: cents(r.cents),
    }));
    return {
      from: input.from, to: input.to, currency: ctx.currency, holding, funds,
      totals: {
        openingCents: sum("openingCents"), incomeCents: sum("incomeCents"), expenseCents: sum("expenseCents"), transfersCents: sum("transfersCents"),
        releasesCents: sum("releasesCents"), otherCents: sum("otherCents"), closingCents: sum("closingCents"),
      },
    };
  });
}

export interface ByClass { withoutDonorCents: number; withDonorCents: number; totalCents: number }
export interface ActivityRow extends ByClass { accountId: string; code: string; name: string }

export interface StatementOfActivities {
  from: string;
  to: string;
  currency: string;
  revenue: ActivityRow[];
  totalRevenue: ByClass;
  expenses: ActivityRow[];
  totalExpenses: ByClass;
  /** Restricted money that became unrestricted: positive without, negative with donor restriction. */
  releases: ByClass;
  /** Transfers between funds (they stay within one class, so normally zero) and opening balances. */
  otherChanges: ByClass;
  changeInNetAssets: ByClass;
  netAssetsBeginning: ByClass;
  netAssetsEnd: ByClass;
}

/** Revenue and expenses for from..to, in the two net-asset classes (without and with donor restriction). */
export async function statementOfActivities(db: Kysely<AccountingDatabase>, input: { churchId: string; from: string; to: string }): Promise<StatementOfActivities> {
  checkRange(input.from, input.to);
  return readSnapshot(db, async (trx) => {
    const ctx = await loadContext(trx, input.churchId);
    const during = await sums(trx, input.churchId, { from: input.from, to: input.to });
    const before = await sums(trx, input.churchId, { to: dayBefore(input.from) });
    const through = combine(before, during);
    const cls = (fundId: string) => ctx.funds.get(fundId)!.restriction;
    const byClass = (pairs: [Restriction, bigint][]): ByClass => {
      let w = 0n, d = 0n;
      for (const [r, v] of pairs) if (r === "with_donor") d += v; else w += v;
      return { withoutDonorCents: cents(w), withDonorCents: cents(d), totalCents: cents(w + d) };
    };
    const rowsFor = (type: AccountType) => {
      const out: ActivityRow[] = [];
      for (const a of ctx.accounts.values()) {
        if (a.type !== type) continue;
        const mine = during.filter((r) => r.accountId === a.id);
        if (!mine.length) continue;
        const b = byClass(mine.map((r) => [cls(r.fundId), natural(a.type, r.cents)]));
        if (b.withoutDonorCents || b.withDonorCents) out.push({ accountId: a.id, code: a.code, name: a.name, ...b });
      }
      return out;
    };
    const naRole = (pred: (role: SystemRole | null) => boolean) => byClass(during
      .filter((r) => { const a = ctx.accounts.get(r.accountId)!; return a.type === "net_assets" && pred(a.systemRole); })
      .map((r) => [cls(r.fundId), -r.cents]));
    const heldByClass = (rows: Sum[]) => byClass(rows
      .filter((r) => { const t = ctx.accounts.get(r.accountId)!.type; return t === "asset" || t === "liability"; })
      .map((r) => [cls(r.fundId), r.cents]));

    const revenue = rowsFor("income");
    const expenses = rowsFor("expense");
    const add = (...xs: ByClass[]): ByClass => ({
      withoutDonorCents: xs.reduce((s, x) => s + x.withoutDonorCents, 0), withDonorCents: xs.reduce((s, x) => s + x.withDonorCents, 0),
      totalCents: xs.reduce((s, x) => s + x.totalCents, 0),
    });
    const neg = (x: ByClass): ByClass => ({ withoutDonorCents: -x.withoutDonorCents, withDonorCents: -x.withDonorCents, totalCents: -x.totalCents });
    const totalRevenue = add(...revenue);
    const totalExpenses = add(...expenses);
    const releases = naRole((r) => r === "restriction_releases");
    const otherChanges = naRole((r) => r !== "restriction_releases");
    const changeInNetAssets = add(totalRevenue, neg(totalExpenses), releases, otherChanges);
    const netAssetsBeginning = heldByClass(before);
    const netAssetsEnd = heldByClass(through);
    const check = add(netAssetsBeginning, changeInNetAssets);
    if (check.withoutDonorCents !== netAssetsEnd.withoutDonorCents || check.withDonorCents !== netAssetsEnd.withDonorCents) {
      fail("REPORT_MISMATCH", "the statement of activities doesn't add up: the ledger needs checking");
    }
    return {
      from: input.from, to: input.to, currency: ctx.currency, revenue, totalRevenue, expenses, totalExpenses,
      releases, otherChanges, changeInNetAssets, netAssetsBeginning, netAssetsEnd,
    };
  });
}

export interface PositionRow { accountId: string; code: string; name: string; balanceCents: number }

export interface FinancialPosition {
  asOf: string;
  currency: string;
  assets: PositionRow[];
  totalAssetsCents: number;
  liabilities: PositionRow[];
  totalLiabilitiesCents: number;
  netAssets: {
    withoutDonor: { undesignatedCents: number; boardDesignatedCents: number; totalCents: number };
    withDonorCents: number;
    totalCents: number;
  };
  totalLiabilitiesAndNetAssetsCents: number;
}

/** The balance sheet at asOf. Net assets come from the funds' net-assets, income and expense lines, so it's a real cross-check. */
export async function financialPosition(db: Kysely<AccountingDatabase>, input: { churchId: string; asOf: string }): Promise<FinancialPosition> {
  checkDate(input.asOf, "asOf");
  return readSnapshot(db, async (trx) => {
    const ctx = await loadContext(trx, input.churchId);
    const through = await sums(trx, input.churchId, { to: input.asOf });
    const perAccount = new Map<string, bigint>();
    let undesignated = 0n, designated = 0n, restricted = 0n;
    for (const r of through) {
      const a = ctx.accounts.get(r.accountId)!;
      if (a.type === "asset" || a.type === "liability") perAccount.set(a.id, (perAccount.get(a.id) ?? 0n) + r.cents);
      else {
        const f = ctx.funds.get(r.fundId)!;
        if (f.restriction === "with_donor") restricted -= r.cents;
        else if (Number(f.boardDesignated)) designated -= r.cents;
        else undesignated -= r.cents;
      }
    }
    const rows = (type: AccountType) => [...ctx.accounts.values()]
      .filter((a) => a.type === type && (perAccount.get(a.id) ?? 0n) !== 0n)
      .map((a) => ({ accountId: a.id, code: a.code, name: a.name, balanceCents: cents(natural(type, perAccount.get(a.id)!)) }));
    const assets = rows("asset");
    const liabilities = rows("liability");
    const totalAssetsCents = assets.reduce((s, a) => s + a.balanceCents, 0);
    const totalLiabilitiesCents = liabilities.reduce((s, a) => s + a.balanceCents, 0);
    const netTotal = cents(undesignated + designated + restricted);
    if (totalAssetsCents !== totalLiabilitiesCents + netTotal) fail("REPORT_MISMATCH", "the balance sheet doesn't balance: the ledger needs checking");
    return {
      asOf: input.asOf, currency: ctx.currency, assets, totalAssetsCents, liabilities, totalLiabilitiesCents,
      netAssets: {
        withoutDonor: { undesignatedCents: cents(undesignated), boardDesignatedCents: cents(designated), totalCents: cents(undesignated + designated) },
        withDonorCents: cents(restricted), totalCents: netTotal,
      },
      totalLiabilitiesAndNetAssetsCents: totalLiabilitiesCents + netTotal,
    };
  });
}

export interface LineDetailInput {
  churchId: string;
  from?: string;
  to: string;
  accountIds?: string[];
  fundIds?: string[];
  accountTypes?: AccountType[];
  restriction?: Restriction;
  /** Only board-designated funds (true) or only funds that aren't (false). */
  boardDesignated?: boolean;
  limit?: number;
  offset?: number;
}

/**
 * The ledger lines behind a report number: give the same dates, accounts and funds the number
 * was summed over. Returns one page of lines (oldest first) with the total over all of them,
 * debit-positive as stored.
 */
export async function lineDetail(db: Kysely<AccountingDatabase>, input: LineDetailInput) {
  if (input.from !== undefined) checkRange(input.from, input.to); else checkDate(input.to, "to");
  for (const id of [...(input.accountIds ?? []), ...(input.fundIds ?? [])]) if (!ID.test(id)) fail("BAD_ID", "ids are 11 characters");
  const limit = input.limit ?? 100;
  const offset = input.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000 || !Number.isInteger(offset) || offset < 0) fail("BAD_INPUT", "limit is 1-1000, offset 0 or more");
  return readSnapshot(db, async (trx) => {
    await loadContext(trx, input.churchId);
    let q = trx.selectFrom("acctJournalLines as l")
      .innerJoin("acctJournalEntries as e", "e.id", "l.entryId")
      .innerJoin("acctAccounts as a", "a.id", "l.accountId")
      .innerJoin("acctFunds as f", "f.id", "l.fundId")
      .where("l.churchId", "=", input.churchId).where("e.churchId", "=", input.churchId).where("e.entryDate", "<=", input.to);
    if (input.from) q = q.where("e.entryDate", ">=", input.from);
    if (input.accountIds?.length) q = q.where("l.accountId", "in", input.accountIds);
    if (input.fundIds?.length) q = q.where("l.fundId", "in", input.fundIds);
    if (input.accountTypes?.length) q = q.where("a.type", "in", input.accountTypes);
    if (input.restriction) q = q.where("f.restriction", "=", input.restriction);
    if (input.boardDesignated !== undefined) q = q.where("f.boardDesignated", "=", input.boardDesignated ? 1 : 0);
    const total = await q.select([(eb) => eb.fn.countAll<string>().as("n"), (eb) => eb.fn.sum<string>("l.amountCents").as("s")]).executeTakeFirst();
    const lines = await q.select([
      "e.id as entryId", "e.entryNumber", "e.entryDate", "e.memo as entryMemo", "e.sourceType", "e.sourceId", "e.reversesEntryId",
      "l.id as lineId", "l.lineNo", "l.accountId", "a.code as accountCode", "a.name as accountName", "l.fundId", "f.name as fundName",
      "l.amountCents", "l.memo", "l.donationId", "l.payeeId",
    ]).orderBy("e.entryDate").orderBy("e.entryNumber").orderBy("l.lineNo").limit(limit).offset(offset).execute();
    return {
      count: Number(total?.n ?? 0),
      totalCents: cents(BigInt(total?.s ?? 0)),
      lines: lines.map((l) => ({ ...l, entryNumber: Number(l.entryNumber), amountCents: Number(l.amountCents) })),
    };
  });
}
