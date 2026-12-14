import type { Kysely } from "kysely";
import type { AccountingDatabase } from "./core/db/types.js";
import type { B1Database } from "./AccountingDb.js";
import { B1GivingSource } from "./B1GivingSource.js";
import { LedgerError } from "./core/errors.js";
import { setupChurch } from "./core/setup/setupChurch.js";
import { createAccount, createFund, linkGivingFund, updateAccount, updateFund } from "./core/setup/fundsAndAccounts.js";
import { postOpeningBalances, startWithoutBalances, type OpeningInput } from "./core/opening/openingBalances.js";
import { recordDeposit, voidDeposit, type DepositInput } from "./core/money/deposits.js";
import { recordMoneyOut, voidMoneyOut, type MoneyOutInput } from "./core/money/moneyOut.js";
import { recordTransfer, type TransferInput } from "./core/money/transfers.js";
import { createPayee, updatePayee, type PayeeInput } from "./core/money/payees.js";
import { choiceKey, looksLikeStripePayout, pastChoices } from "./core/bank/suggest.js";
import { accountItems, clearedThrough, createBankAccount, ignoreBankTxn, importBankFile, itemKey, matchBankTxn, postBankLine, unmatchBankTxn, unpostBankLine, voidPairs, type ItemRef } from "./core/bank/bank.js";
import type { CsvMapping } from "./core/bank/csv.js";
import { abandonReconciliation, finishReconciliation, reconciliationStatus, setCleared, startReconciliation } from "./core/bank/reconcile.js";
import { churchToday, closeMonth, reviewClose } from "./core/close/monthClose.js";
import { reopenPeriod } from "./core/periods.js";
import { fundBalances, financialPosition, statementOfActivities } from "./core/reports/statements.js";
import { boardPack } from "./core/reports/boardPack.js";
import { budgetVsActual, getBudget, setBudget } from "./core/reports/budgets.js";
import { boardPackHtml } from "./core/reports/boardPackHtml.js";
import { resolveAlert, runQueue, sweepAll, sweepRecent } from "./core/gifts/giftPoster.js";

/**
 * What the treasurer's screens call. Every function takes the church from `ctx`, which the router
 * builds from the logged-in user's token: nothing here reads a church id from the request, so one
 * church can never reach another's books by sending a different id.
 */
export interface Ctx {
  db: Kysely<AccountingDatabase>;
  giving: Kysely<B1Database> | null;
  membership: Kysely<B1Database> | null;
  churchId: string;
  /** Who is acting, for the "posted by" on every entry: name and user id. */
  who: string;
}

const fail = (code: string, message: string): never => { throw new LedgerError(code, message); };
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const firstOfMonth = (iso: string) => `${iso.slice(0, 7)}-01`;
/** The last day of the month a date falls in. */
export function monthEnd(iso: string): string {
  const [y, m] = iso.split("-").map(Number);
  return `${iso.slice(0, 7)}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`;
}

async function settingsOf(ctx: Ctx) {
  const s = await ctx.db.selectFrom("acctSettings").selectAll().where("churchId", "=", ctx.churchId).executeTakeFirst();
  if (!s) fail("CHURCH_NOT_SET_UP", "accounting isn't switched on for this church yet");
  return s!;
}

const source = (ctx: Ctx) => {
  if (!ctx.giving) fail("NO_GIVING_DB", "this server can't read the giving database");
  return new B1GivingSource(ctx.giving!, ctx.db);
};

// ---------- setup ----------

export async function status(ctx: Ctx) {
  const s = await ctx.db.selectFrom("acctSettings").selectAll().where("churchId", "=", ctx.churchId).executeTakeFirst();
  if (!s) return { enabled: false as const };
  // Setup's last step is the bank account. Without one, setup stopped partway and can be run again.
  const bank = await ctx.db.selectFrom("acctBankAccounts").select("id").where("churchId", "=", ctx.churchId).limit(1).executeTakeFirst();
  return { enabled: true as const, setupDone: !!bank, settings: s, today: churchToday(s.timeZone), openingDone: !!s.cutoverDate };
}

/** A MySQL BIT column arrives as a one-byte Buffer, a TINYINT as a number, a JSON copy as true/false. */
const isSet = (v: unknown) => (v instanceof Uint8Array ? v[0] === 1 : v === true || Number(v ?? 0) === 1);

/** B1's giving funds, so the setup screen can ask how each one is restricted. */
export async function givingFunds(ctx: Ctx) {
  if (!ctx.giving) return [];
  const rows = await ctx.giving.selectFrom("funds").select(["id", "name", "removed"]).where("churchId", "=", ctx.churchId).execute();
  const linked = await ctx.db.selectFrom("acctFunds").select(["id", "givingFundId"]).where("churchId", "=", ctx.churchId).where("givingFundId", "is not", null).execute();
  const byGiving = new Map(linked.map((f) => [f.givingFundId, f.id]));
  return rows.filter((r) => !isSet(r.removed)).map((r) => ({ id: String(r.id), name: String(r.name ?? ""), accountingFundId: byGiving.get(String(r.id)) ?? null }));
}

export interface SetupInput {
  timeZone?: string;
  fiscalYearStartMonth?: number;
  currency?: string;
  /** How each giving fund goes into the books: the church's main fund, or a fund of its own. */
  funds?: { givingFundId: string; name?: string; kind: "general" | "restricted" | "unrestricted" }[];
  /** The church's main bank account: names the Checking account and makes it ready for bank files. */
  checking?: { name?: string; last4?: string | null };
}

export async function setup(ctx: Ctx, input: SetupInput) {
  const funds = Array.isArray(input.funds) ? input.funds : [];
  if (funds.filter((f) => f.kind === "general").length > 1) fail("BAD_INPUT", "only one giving fund can be the church's main (General) fund");
  for (const f of funds) if (!["general", "restricted", "unrestricted"].includes(f.kind)) fail("BAD_INPUT", "each fund is general, restricted or unrestricted");
  const last4 = str(obj(input.checking).last4)?.trim();
  if (last4 && !/^\d{4}$/.test(last4)) fail("BAD_INPUT", "the last 4 digits of the bank account are four numbers");
  const known = new Map((await givingFunds(ctx)).map((f) => [f.id, f.name]));
  for (const f of funds) if (!known.has(f.givingFundId)) fail("UNKNOWN_FUND", "one of those giving funds isn't this church's");
  // Setup takes several steps. If an earlier try stopped partway (the connection dropped), this
  // one picks up where it stopped instead of answering "already set up" and leaving the church stuck.
  const before = await status(ctx);
  if (before.enabled && before.setupDone) fail("ALREADY_SET_UP", "accounting is already switched on for this church");
  const generalFundId = before.enabled
    ? before.settings.generalFundId
    : (await setupChurch(ctx.db, { churchId: ctx.churchId, timeZone: input.timeZone, fiscalYearStartMonth: input.fiscalYearStartMonth, currency: input.currency })).generalFundId;
  const linked = new Set((await givingFunds(ctx)).filter((f) => f.accountingFundId).map((f) => f.id));
  for (const f of funds) if (!linked.has(f.givingFundId)) await linkOrCreateFund(ctx, generalFundId, f);
  const checking = await ctx.db.selectFrom("acctAccounts").select("id").where("churchId", "=", ctx.churchId).where("code", "=", "1000").executeTakeFirstOrThrow();
  const bankName = str(obj(input.checking).name)?.trim() || "Checking";
  await updateAccount(ctx.db, { churchId: ctx.churchId, accountId: checking.id, name: bankName });
  await createBankAccount(ctx.db, { churchId: ctx.churchId, accountId: checking.id, name: bankName, last4: str(obj(input.checking).last4)?.trim() || null });
  return status(ctx);
}

async function linkOrCreateFund(ctx: Ctx, generalFundId: string, f: { givingFundId: string; name?: string; kind: "general" | "restricted" | "unrestricted" }) {
  if (f.kind === "general") return linkGivingFund(ctx.db, { churchId: ctx.churchId, fundId: generalFundId, givingFundId: f.givingFundId });
  const name = f.name || (await givingFunds(ctx)).find((g) => g.id === f.givingFundId)?.name || "Fund";
  await createFund(ctx.db, { churchId: ctx.churchId, name, restriction: f.kind === "restricted" ? "with_donor" : "without_donor", givingFundId: f.givingFundId });
}

/** Accounts, funds, bank accounts and payees: everything the forms need for their pickers. */
export async function chart(ctx: Ctx) {
  await settingsOf(ctx);
  const [accounts, funds, bankAccounts, payees, methods] = await Promise.all([
    ctx.db.selectFrom("acctAccounts").selectAll().where("churchId", "=", ctx.churchId).orderBy("sort").orderBy("code").execute(),
    ctx.db.selectFrom("acctFunds").selectAll().where("churchId", "=", ctx.churchId).orderBy("name").execute(),
    ctx.db.selectFrom("acctBankAccounts").selectAll().where("churchId", "=", ctx.churchId).orderBy("name").execute(),
    ctx.db.selectFrom("acctPayees").selectAll().where("churchId", "=", ctx.churchId).orderBy("name").execute(),
    ctx.db.selectFrom("acctPaymentMethodAccounts").selectAll().where("churchId", "=", ctx.churchId).execute()
  ]);
  return { accounts, funds, bankAccounts, payees, paymentMethods: methods };
}

export const addFund = (ctx: Ctx, b: Record<string, unknown>) => createFund(ctx.db, {
  churchId: ctx.churchId,
  name: str(b.name) ?? "",
  restriction: b.restriction === "with_donor" ? "with_donor" : "without_donor",
  restrictionNote: str(b.restrictionNote) ?? null,
  releaseDate: str(b.releaseDate) ?? null,
  boardDesignated: !!b.boardDesignated,
  givingFundId: str(b.givingFundId) ?? null
}).then((id) => ({ id }));

export async function editFund(ctx: Ctx, fundId: string, b: Record<string, unknown>) {
  if ("givingFundId" in b) await linkGivingFund(ctx.db, { churchId: ctx.churchId, fundId, givingFundId: str(b.givingFundId) ?? null });
  const { givingFundId: _g, churchId: _c, fundId: _f, ...rest } = b;
  if (Object.keys(rest).length) await updateFund(ctx.db, { ...(rest as object), churchId: ctx.churchId, fundId });
  return {};
}

export const addAccount = (ctx: Ctx, b: Record<string, unknown>) => createAccount(ctx.db, { churchId: ctx.churchId, code: str(b.code) ?? "", name: str(b.name) ?? "", type: b.type as "asset" }).then((id) => ({ id }));

export const editAccount = (ctx: Ctx, accountId: string, b: Record<string, unknown>) => updateAccount(ctx.db, { churchId: ctx.churchId, accountId, code: str(b.code), name: str(b.name), active: typeof b.active === "boolean" ? b.active : undefined }).then(() => ({}));

export const opening = (ctx: Ctx, b: Record<string, unknown>) => settingsOf(ctx).then((s) => postOpeningBalances(ctx.db, { ...(b as unknown as OpeningInput), churchId: ctx.churchId, postedBy: ctx.who, today: churchToday(s.timeZone) }))
  .then((r) => ({ entryNumber: r.posted.entry.entryNumber, items: r.items.length }));

/**
 * The start day, chosen once: either "we had no books before" (a date, every balance zero) or the
 * balances the church had on the day before. Gifts only start reaching the books after this, so
 * history from before the start day never mixes with opening balances.
 */
export async function start(ctx: Ctx, b: Record<string, unknown>) {
  if (Array.isArray(b.balances) && b.balances.length) await opening(ctx, b);
  else await startWithoutBalances(ctx.db, { churchId: ctx.churchId, startDate: str(b.startDate) ?? "", doneBy: ctx.who, today: churchToday((await settingsOf(ctx)).timeZone) });
  const gifts = ctx.giving ? await refreshGifts(ctx, { full: true }) : { posted: 0, failed: 0 };
  return { ...(await status(ctx)), gifts };
}

// ---------- gifts from B1 ----------

/** Bring the books up to date with B1's gifts: queue what's new or changed, then post it. */
export async function refreshGifts(ctx: Ctx, opts: { full?: boolean } = {}) {
  const s = await settingsOf(ctx);
  if (!s.cutoverDate) fail("START_DAY_NEEDED", "choose the church's start day first: gifts reach the books from that day on");
  const src = source(ctx);
  if (opts.full) await sweepAll(ctx.db, src, ctx.churchId);
  else await sweepRecent(ctx.db, src, ctx.churchId, new Date(Date.now() - 3 * 86_400_000).toISOString());
  // Only this church's gifts: another church's queue is not this treasurer's to run.
  const mine = await ctx.db.selectFrom("acctPostingQueue").select("donationId").where("churchId", "=", ctx.churchId).execute();
  let posted = 0;
  let failed = 0;
  if (mine.length) {
    const r = await runQueue(ctx.db, src, { limit: 2000, churchId: ctx.churchId });
    posted = r.results.filter((x) => x.churchId === ctx.churchId && (x.action === "posted" || x.action === "reposted" || x.action === "removed")).length;
    failed = r.results.filter((x) => x.churchId === ctx.churchId && x.action === "error").length;
  }
  return { posted, failed };
}

export async function alerts(ctx: Ctx) {
  return ctx.db.selectFrom("acctAlerts").selectAll().where("churchId", "=", ctx.churchId).where("resolvedAt", "is", null).orderBy("createdAt", "desc").execute();
}

export const closeAlert = (ctx: Ctx, alertId: string) => resolveAlert(ctx.db, { churchId: ctx.churchId, alertId, resolvedBy: ctx.who }).then(() => ({}));

// ---------- home ----------

async function accountBalances(ctx: Ctx) {
  const rows = await ctx.db.selectFrom("acctJournalLines").select(["accountId", (eb) => eb.fn.sum<string>("amountCents").as("s")])
    .where("churchId", "=", ctx.churchId).groupBy("accountId").execute();
  return new Map(rows.map((r) => [r.accountId, Number(r.s)]));
}

/** How much money an entry moved. A move between funds has four lines but moves its amount once. */
export function entrySize(lines: { amountCents: number; accountType: string }[]): number {
  const money = lines.filter((l) => l.accountType === "asset" || l.accountType === "liability");
  const sum = (list: typeof lines, sign: 1 | -1) => list.reduce((n, l) => n + Math.max(0, sign * Number(l.amountCents)), 0);
  return sum(money, 1) || sum(money, -1) || sum(lines, 1);
}

export async function recentEntries(ctx: Ctx, limit = 15) {
  const n = Math.min(200, Math.max(1, Math.floor(Number(limit)) || 15));
  const entries = await ctx.db.selectFrom("acctJournalEntries")
    .select([
      "id", "entryNumber", "entryDate", "memo", "sourceType", "reversesEntryId", "postedBy", "postedAt"
    ])
    .where("churchId", "=", ctx.churchId).orderBy("entryNumber", "desc").limit(n).execute();
  if (!entries.length) return [];
  const lines = await ctx.db.selectFrom("acctJournalLines as l").innerJoin("acctFunds as f", "f.id", "l.fundId").innerJoin("acctAccounts as a", "a.id", "l.accountId")
    .select(["l.entryId", "l.amountCents", "f.name as fundName", "a.type as accountType"]).where("l.churchId", "=", ctx.churchId).where("l.entryId", "in", entries.map((e) => e.id)).execute();
  return entries.map((e) => {
    const mine = lines.filter((l) => l.entryId === e.id);
    return {
      ...e,
      // An entry's size is the money that moved: what went into (or, failing that, out of) bank, cash and card
      // accounts. Only an entry that touches none of them falls back to its debit side.
      amountCents: entrySize(mine),
      funds: [...new Set(mine.map((l) => l.fundName))].sort()
    };
  });
}

export async function home(ctx: Ctx) {
  const s = await settingsOf(ctx);
  const today = churchToday(s.timeZone);
  const [accounts, balances, funds, recent, openAlerts, waiting, bank] = await Promise.all([
    ctx.db.selectFrom("acctAccounts").select(["id", "code", "name", "type", "systemRole"]).where("churchId", "=", ctx.churchId).orderBy("sort").execute(),
    accountBalances(ctx),
    fundBalances(ctx.db, { churchId: ctx.churchId, from: firstOfMonth(today), to: today }),
    recentEntries(ctx, 12),
    alerts(ctx),
    undepositedTotals(ctx),
    ctx.db.selectFrom("acctBankTxns as t").leftJoin("acctBankMatches as m", "m.bankTxnId", "t.id")
      .select((eb) => eb.fn.count<number>("t.id").distinct().as("n"))
      .where("t.churchId", "=", ctx.churchId).where("t.ignoredReason", "is", null).where("m.id", "is", null).executeTakeFirst()
  ]);
  const money = accounts.filter((a) => a.type === "asset" || a.type === "liability")
    .map((a) => ({ ...a, balanceCents: (a.type === "liability" ? -1 : 1) * (balances.get(a.id) ?? 0) }))
    .filter((a) => a.balanceCents !== 0 || (!a.systemRole && a.type === "asset"));
  // The next month to close: the one after the last closed day, or last month if nothing is closed yet.
  // Never a month that isn't over where the church is.
  const candidate = s.lockedThroughDate ? monthEnd(nextDay(s.lockedThroughDate)) : prevMonthEnd(today);
  return {
    today,
    settings: s,
    openingDone: !!s.cutoverDate,
    money,
    funds,
    recent,
    alerts: openAlerts,
    toDo: { undepositedCount: waiting.count, undepositedCents: waiting.cents, bankLinesToMatch: Number(bank?.n ?? 0), alerts: openAlerts.length },
    nextClose: candidate < today ? candidate : null,
    // More than one month behind (a start day long ago): every finished month can be closed in one go.
    closeUpTo: candidate < prevMonthEnd(today) ? prevMonthEnd(today) : null
  };
}

function nextDay(iso: string) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
function prevMonthEnd(iso: string) {
  const d = new Date(`${firstOfMonth(iso)}T00:00:00Z`);
  d.setUTCDate(0);
  return d.toISOString().slice(0, 10);
}

// ---------- deposits ----------

async function undepositedRows(ctx: Ctx) {
  const account = await ctx.db.selectFrom("acctAccounts").select("id").where("churchId", "=", ctx.churchId).where("systemRole", "=", "undeposited_funds").executeTakeFirst();
  if (!account) return [];
  // What the ledger still holds in Undeposited funds for each gift, fund by fund. A deposited gift nets to zero.
  const rows = await ctx.db.selectFrom("acctJournalLines").select(["donationId", "fundId", (eb) => eb.fn.sum<string>("amountCents").as("s")])
    .where("churchId", "=", ctx.churchId).where("accountId", "=", account.id).where("donationId", "is not", null)
    .groupBy(["donationId", "fundId"]).execute();
  const gifts = new Map<string, { donationId: string; cents: number; funds: { fundId: string; cents: number }[] }>();
  for (const r of rows) {
    const cents = Number(r.s);
    if (!cents) continue;
    const g = gifts.get(r.donationId!) ?? { donationId: r.donationId!, cents: 0, funds: [] };
    g.cents += cents;
    g.funds.push({ fundId: r.fundId, cents });
    gifts.set(r.donationId!, g);
  }
  return [...gifts.values()].filter((g) => g.cents > 0);
}

async function undepositedTotals(ctx: Ctx) {
  const rows = await undepositedRows(ctx);
  const cutover = await openCutoverItems(ctx);
  return { count: rows.length + cutover.length, cents: rows.reduce((a, r) => a + r.cents, 0) + cutover.reduce((a, c) => a + Number(c.amountCents), 0) };
}

async function openCutoverItems(ctx: Ctx) {
  return ctx.db.selectFrom("acctCutoverItems as c").leftJoin("acctDepositedCutoverItems as d", "d.activeCutoverItemId", "c.id")
    .select(["c.id", "c.itemDate", "c.amountCents", "c.payeeOrMemo", "c.checkNumber", "c.fundId"])
    .where("c.churchId", "=", ctx.churchId).where("c.kind", "=", "undeposited").where("d.id", "is", null).orderBy("c.itemDate").execute();
}

/** Cash and checks waiting to go to the bank, grouped the way they were counted (B1's batches). */
export async function undeposited(ctx: Ctx) {
  await settingsOf(ctx);
  const rows = await undepositedRows(ctx);
  const ids = rows.map((r) => r.donationId);
  const gifts = new Map<string, Record<string, unknown>>();
  const batches = new Map<string, Record<string, unknown>>();
  const people = new Map<string, string>();
  if (ids.length && ctx.giving) {
    for (let i = 0; i < ids.length; i += 500) {
      const part = await ctx.giving.selectFrom("donations").select(["id", "batchId", "personId", "donationDate", "method", "methodDetails"])
        .where("churchId", "=", ctx.churchId).where("id", "in", ids.slice(i, i + 500)).execute();
      for (const g of part) gifts.set(String(g.id), g);
    }
    const batchIds = [...new Set([...gifts.values()].map((g) => g.batchId).filter(Boolean))] as string[];
    if (batchIds.length) {
      const part = await ctx.giving.selectFrom("donationBatches").select(["id", "name", "batchDate"]).where("churchId", "=", ctx.churchId).where("id", "in", batchIds).execute();
      for (const b of part) batches.set(String(b.id), b);
    }
    const personIds = [...new Set([...gifts.values()].map((g) => g.personId).filter(Boolean))] as string[];
    if (personIds.length && ctx.membership) {
      try {
        const part = await ctx.membership.selectFrom("people").select(["id", "displayName"]).where("churchId", "=", ctx.churchId).where("id", "in", personIds.slice(0, 2000)).execute();
        for (const p of part) people.set(String(p.id), String(p.displayName ?? ""));
      } catch { /* names are a nicety: the deposit works without them */ }
    }
  }
  const groups = new Map<string, { batchId: string | null; name: string; date: string | null; totalCents: number; gifts: unknown[] }>();
  for (const r of rows) {
    const g = gifts.get(r.donationId);
    const batchId = (g?.batchId as string | null) || null;
    const b = batchId ? batches.get(batchId) : undefined;
    const key = batchId ?? "none";
    if (!groups.has(key)) groups.set(key, { batchId, name: b ? String(b.name ?? "Batch") : "Not in a batch", date: b?.batchDate ? String(b.batchDate).slice(0, 10) : null, totalCents: 0, gifts: [] });
    const group = groups.get(key)!;
    group.totalCents += r.cents;
    group.gifts.push({
      donationId: r.donationId,
      cents: r.cents,
      funds: r.funds,
      date: g?.donationDate ? String(g.donationDate).slice(0, 10) : null,
      method: (g?.method as string | null) ?? null,
      methodDetails: (g?.methodDetails as string | null) ?? null,
      from: g?.personId ? people.get(String(g.personId)) || null : null
    });
  }
  return { batches: [...groups.values()].sort((a, b) => String(a.date ?? "").localeCompare(String(b.date ?? ""))), cutoverItems: await openCutoverItems(ctx) };
}

export async function deposits(ctx: Ctx) {
  return ctx.db.selectFrom("acctDeposits as d").innerJoin("acctAccounts as a", "a.id", "d.bankAccountId")
    .select([
      "d.id", "d.depositedOn", "d.totalCents", "d.memo", "d.createdBy", "d.voidEntryId", "d.voidReason", "a.name as accountName"
    ])
    .where("d.churchId", "=", ctx.churchId).orderBy("d.depositedOn", "desc").orderBy("d.createdAt", "desc").limit(100).execute();
}

export const deposit = (ctx: Ctx, b: Record<string, unknown>) => settingsOf(ctx).then((s) => recordDeposit(ctx.db, { ...(b as unknown as DepositInput), churchId: ctx.churchId, createdBy: ctx.who, today: churchToday(s.timeZone) }))
  .then((r) => ({ id: r.deposit.id, totalCents: Number(r.deposit.totalCents), entryNumber: r.posted.entry.entryNumber, alreadyRecorded: r.alreadyRecorded }));

export const undoDeposit = (ctx: Ctx, id: string, b: Record<string, unknown>) => voidDeposit(ctx.db, { churchId: ctx.churchId, id, reason: str(b.reason) ?? "", voidOn: str(b.voidOn), voidedBy: ctx.who }).then(() => ({}));

// ---------- money out, transfers, payees ----------

export async function moneyOutList(ctx: Ctx) {
  return ctx.db.selectFrom("acctMoneyOut as m").leftJoin("acctPayees as p", "p.id", "m.payeeId").innerJoin("acctAccounts as a", "a.id", "m.paidFromAccountId")
    .select([
      "m.id", "m.paidOn", "m.totalCents", "m.method", "m.checkNumber", "m.memo", "m.voidEntryId", "m.voidReason", "p.name as payeeName", "a.name as accountName"
    ])
    .where("m.churchId", "=", ctx.churchId).orderBy("m.paidOn", "desc").orderBy("m.createdAt", "desc").limit(100).execute();
}

export const moneyOut = (ctx: Ctx, b: Record<string, unknown>) => recordMoneyOut(ctx.db, { ...(b as unknown as MoneyOutInput), churchId: ctx.churchId, createdBy: ctx.who })
  .then((r) => ({ id: r.moneyOut.id, totalCents: Number(r.moneyOut.totalCents), entryNumber: r.posted.entry.entryNumber, alreadyRecorded: r.alreadyRecorded, warnings: r.warnings }));

export const undoMoneyOut = (ctx: Ctx, id: string, b: Record<string, unknown>) => voidMoneyOut(ctx.db, { churchId: ctx.churchId, id, reason: str(b.reason) ?? "", voidOn: str(b.voidOn), voidedBy: ctx.who }).then(() => ({}));

export async function transferList(ctx: Ctx) {
  return ctx.db.selectFrom("acctTransfers as t")
    .innerJoin("acctAccounts as fa", "fa.id", "t.fromAccountId").innerJoin("acctAccounts as ta", "ta.id", "t.toAccountId")
    .innerJoin("acctFunds as ff", "ff.id", "t.fromFundId").innerJoin("acctFunds as tf", "tf.id", "t.toFundId")
    .select([
      "t.id", "t.movedOn", "t.amountCents", "t.reason", "fa.name as fromAccount", "ta.name as toAccount", "ff.name as fromFund", "tf.name as toFund"
    ])
    .where("t.churchId", "=", ctx.churchId).orderBy("t.movedOn", "desc").orderBy("t.createdAt", "desc").limit(100).execute();
}

export const transfer = (ctx: Ctx, b: Record<string, unknown>) => recordTransfer(ctx.db, { ...(b as unknown as TransferInput), churchId: ctx.churchId, createdBy: ctx.who })
  .then((r) => ({ id: r.transfer.id, entryNumber: r.posted.entry.entryNumber, alreadyRecorded: r.alreadyRecorded }));

export const addPayee = (ctx: Ctx, b: Record<string, unknown>) => createPayee(ctx.db, ctx.churchId, b as unknown as PayeeInput).then((id) => ({ id }));
export const editPayee = (ctx: Ctx, id: string, b: Record<string, unknown>) => updatePayee(ctx.db, ctx.churchId, id, b as unknown as PayeeInput).then(() => ({}));

// ---------- bank ----------

export const addBankAccount = (ctx: Ctx, b: Record<string, unknown>) => createBankAccount(ctx.db, { churchId: ctx.churchId, accountId: str(b.accountId) ?? "", name: str(b.name) ?? "", last4: str(b.last4) ?? null }).then((id) => ({ id }));

/**
 * A new bank account in one step: its place in the books (the next free code after the first bank account) and
 * the bank account itself. It starts at zero; money gets there by a transfer or a deposit.
 */
export async function addNewBankAccount(ctx: Ctx, b: Record<string, unknown>) {
  const name = (str(b.name) ?? "").trim();
  const last4 = str(b.last4)?.trim() || null;
  if (!name || name.length > 100) fail("BAD_INPUT", "give the account a name, up to 100 characters");
  if (last4 && !/^\d{4}$/.test(last4)) fail("BAD_INPUT", "the last 4 digits are four numbers, like 4471");
  const taken = await ctx.db.selectFrom("acctAccounts").selectAll().where("churchId", "=", ctx.churchId).execute();
  const linked = new Set((await ctx.db.selectFrom("acctBankAccounts").select("accountId").where("churchId", "=", ctx.churchId).execute()).map((r) => r.accountId));
  // The starter chart already has places like Savings: a bank account of the same name uses that one.
  const same = taken.find((a) => a.name.toLowerCase() === name.toLowerCase());
  if (same && (same.type !== "asset" || same.systemRole || linked.has(same.id))) fail("ALREADY_EXISTS", `there is already an account called ${name}`);
  let accountId = same?.id;
  if (!accountId) {
    const codes = new Set(taken.map((a) => a.code));
    let code = 1010;
    while (codes.has(String(code)) && code < 1990) code += 10;
    accountId = await createAccount(ctx.db, { churchId: ctx.churchId, code: String(code), name, type: "asset" });
  } else if (!Number(same!.active)) {
    await updateAccount(ctx.db, { churchId: ctx.churchId, accountId, active: true });
  }
  const id = await createBankAccount(ctx.db, { churchId: ctx.churchId, accountId, name, last4 });
  return { id, accountId };
}

export const importBank = (ctx: Ctx, bankAccountId: string, b: Record<string, unknown>) => importBankFile(ctx.db, { churchId: ctx.churchId, bankAccountId, fileName: str(b.fileName) ?? "", text: str(b.text) ?? "", mapping: obj(b.mapping) as unknown as CsvMapping, importedBy: ctx.who });

/**
 * One bank account's imported lines, and the book items still waiting for a bank line. The
 * screen pairs them up: a line and an item of the same amount is the usual match.
 */
export async function bankLines(ctx: Ctx, bankAccountId: string, show: string | undefined) {
  const bank = await ctx.db.selectFrom("acctBankAccounts").selectAll().where("churchId", "=", ctx.churchId).where("id", "=", bankAccountId).executeTakeFirst();
  if (!bank) fail("NOT_FOUND", "no such bank account for this church");
  let q = ctx.db.selectFrom("acctBankTxns as t").select(["t.id", "t.txnDate", "t.amountCents", "t.description", "t.checkNumber", "t.ignoredReason"])
    .where("t.churchId", "=", ctx.churchId).where("t.bankAccountId", "=", bankAccountId);
  const matches = await ctx.db.selectFrom("acctBankMatches as m").leftJoin("acctJournalEntries as e", "e.id", "m.entryId")
    .select([
      "m.bankTxnId", "m.entryId", "m.cutoverItemId", "m.amountCents", "e.entryNumber", "e.entryDate", "e.memo", "e.sourceType"
    ])
    .where("m.churchId", "=", ctx.churchId).where("m.accountId", "=", bank!.accountId).execute();
  const matchedIds = [...new Set(matches.map((m) => m.bankTxnId))];
  if (show !== "all") {
    q = q.where("t.ignoredReason", "is", null);
    if (matchedIds.length) q = q.where("t.id", "not in", matchedIds);
  }
  const lines = await q.orderBy("t.txnDate", "desc").orderBy("t.id").limit(1000).execute();
  const openItems = await ctx.db.transaction().execute(async (trx) => {
    const items = await accountItems(trx, ctx.churchId, bank!.accountId);
    const cleared = await clearedThrough(trx, ctx.churchId, bank!.accountId);
    const taken = new Set(matches.map((m) => itemKey(m)));
    // A check and its void cancel out: neither will ever show at the bank.
    const voided = new Set(voidPairs(items).flat().map((i) => itemKey(i)));
    return items.filter((i) => !taken.has(itemKey(i)) && !cleared.has(itemKey(i)) && !voided.has(itemKey(i)) && i.amountCents !== 0);
  });
  // What the treasurer chose last time for the same payee, offered again (never applied by itself).
  const past = await pastChoices(ctx.db, { churchId: ctx.churchId, bankAccountId });
  const lastTime = (l: { description: string; amountCents: number }) => { const p = past.get(choiceKey(l.description, Number(l.amountCents))); return p ? { accountId: p.accountId, fundId: p.fundId, times: p.times } : null; };
  // Stripe pays into this account: a Stripe-looking line is a payout, matched to the payout's own
  // entry once Stripe reports it, never added as new money (its gifts are already in the books).
  const stripe = await ctx.db.selectFrom("acctStripeAccounts").select("payoutBankAccountId").where("churchId", "=", ctx.churchId).executeTakeFirst();
  const paysHere = stripe?.payoutBankAccountId === bankAccountId;
  return {
    bankAccount: bank,
    lines: lines.map((l) => ({ ...l, amountCents: Number(l.amountCents), lastTime: lastTime(l), stripePayout: paysHere && looksLikeStripePayout(l.description, Number(l.amountCents)), matches: matches.filter((m) => m.bankTxnId === l.id).map((m) => ({ ...m, amountCents: Number(m.amountCents) })) })),
    openItems
  };
}

const refs = (v: unknown): ItemRef[] => (Array.isArray(v) ? v : []).map((i) => {
  const o = obj(i);
  return typeof o.entryId === "string" ? { entryId: o.entryId } : { cutoverItemId: String(o.cutoverItemId ?? "") };
});

export const matchLine = (ctx: Ctx, bankTxnId: string, b: Record<string, unknown>) => matchBankTxn(ctx.db, { churchId: ctx.churchId, bankTxnId, items: refs(b.items), matchedBy: ctx.who }).then(() => ({}));
export const unmatchLine = (ctx: Ctx, bankTxnId: string) => unmatchBankTxn(ctx.db, { churchId: ctx.churchId, bankTxnId }).then(() => ({}));
/** A line added to the books with the wrong category: reverse that entry and put the line back on the list. */
export const unpostLine = (ctx: Ctx, bankTxnId: string) => unpostBankLine(ctx.db, { churchId: ctx.churchId, bankTxnId, by: ctx.who }).then((r) => ({ entryNumber: r.entry.entryNumber }));
export const ignoreLine = (ctx: Ctx, bankTxnId: string, b: Record<string, unknown>) => ignoreBankTxn(ctx.db, { churchId: ctx.churchId, bankTxnId, reason: b.reason === null ? null : str(b.reason) ?? "", by: ctx.who }).then(() => ({}));
export const postLine = (ctx: Ctx, bankTxnId: string, b: Record<string, unknown>) => postBankLine(ctx.db, { churchId: ctx.churchId, bankTxnId, accountId: str(b.accountId) ?? "", fundId: str(b.fundId) ?? "", memo: str(b.memo) ?? null, postedBy: ctx.who }).then(() => ({}));

// ---------- checking the books against a bank statement ----------

/** Where this bank account stands: the last statement it was checked against, and one in progress if there is one. */
export async function reconciliation(ctx: Ctx, bankAccountId: string) {
  const bank = await ctx.db.selectFrom("acctBankAccounts").select("id").where("churchId", "=", ctx.churchId).where("id", "=", bankAccountId).executeTakeFirst();
  if (!bank) fail("NOT_FOUND", "no such bank account for this church");
  const rows = await ctx.db.selectFrom("acctReconciliations").select(["id", "statementEndDate", "statementEndCents", "status", "completedBy", "completedAt"])
    .where("churchId", "=", ctx.churchId).where("bankAccountId", "=", bankAccountId).orderBy("statementEndDate", "desc").execute();
  const open = rows.find((r) => r.status === "in_progress");
  const last = rows.find((r) => r.status === "done");
  return {
    last: last ? { statementEndDate: last.statementEndDate, statementEndCents: Number(last.statementEndCents), completedBy: last.completedBy } : null,
    open: open ? await reconciliationStatus(ctx.db, { churchId: ctx.churchId, reconciliationId: open.id }) : null
  };
}

export const reconcileStart = (ctx: Ctx, bankAccountId: string, b: Record<string, unknown>) => startReconciliation(ctx.db, { churchId: ctx.churchId, bankAccountId, statementEndDate: str(b.statementEndDate) ?? "", statementEndCents: b.statementEndCents as number, createdBy: ctx.who });
export const reconcileTick = (ctx: Ctx, reconciliationId: string, b: Record<string, unknown>) => setCleared(ctx.db, { churchId: ctx.churchId, reconciliationId, items: refs(b.items), cleared: b.cleared !== false });
export const reconcileFinish = (ctx: Ctx, reconciliationId: string) => finishReconciliation(ctx.db, { churchId: ctx.churchId, reconciliationId, completedBy: ctx.who });
export const reconcileAbandon = (ctx: Ctx, reconciliationId: string) => abandonReconciliation(ctx.db, { churchId: ctx.churchId, reconciliationId }).then(() => ({}));

// ---------- closing a month ----------

export const closeReview = (ctx: Ctx, throughDate: string) => reviewClose(ctx.db, { churchId: ctx.churchId, throughDate });

export const close = (ctx: Ctx, b: Record<string, unknown>) => closeMonth(ctx.db, { churchId: ctx.churchId, throughDate: str(b.throughDate) ?? "", doneBy: ctx.who, acceptWarnings: b.acceptWarnings === true })
  .then(() => status(ctx));

export const reopen = (ctx: Ctx, b: Record<string, unknown>) => reopenPeriod(ctx.db, { churchId: ctx.churchId, throughDate: b.throughDate === null ? null : str(b.throughDate) ?? "", reason: str(b.reason) ?? "", doneBy: ctx.who }).then(() => status(ctx));

export async function closeHistory(ctx: Ctx) {
  return ctx.db.selectFrom("acctPeriodCloses").selectAll().where("churchId", "=", ctx.churchId).orderBy("doneAt", "desc").limit(50).execute();
}

// ---------- reports ----------

export const reportFunds = (ctx: Ctx, from: string, to: string) => fundBalances(ctx.db, { churchId: ctx.churchId, from, to });
export const reportActivities = (ctx: Ctx, from: string, to: string) => statementOfActivities(ctx.db, { churchId: ctx.churchId, from, to });
export const reportPosition = (ctx: Ctx, asOf: string) => financialPosition(ctx.db, { churchId: ctx.churchId, asOf });

/** One yearly amount as twelve months: equal parts, with the odd cents in the last month. */
export function spreadYear(yearCents: number): number[] {
  const each = Math.trunc(yearCents / 12);
  return Array.from({ length: 12 }, (_, i) => (i < 11 ? each : yearCents - each * 11));
}

/** The year's budget beside what has really come in and gone out so far, account by account. */
export async function budget(ctx: Ctx, fiscalYear: number, throughMonth: number) {
  const [lines, report] = await Promise.all([getBudget(ctx.db, { churchId: ctx.churchId, fiscalYear }), budgetVsActual(ctx.db, { churchId: ctx.churchId, fiscalYear, throughMonth })]);
  return {
    fiscalYear,
    // Accounts budgeted fund by fund: the simple screen shows them but can't change them.
    mixed: [...new Set(lines.filter((l) => l.fundId !== null).map((l) => l.accountId))],
    rows: report.rows.map((r) => ({ accountId: r.accountId, type: r.type, ytdActualCents: r.ytdActualCents, yearBudgetCents: r.yearBudgetCents })),
    totals: report.totals
  };
}

/** Save one amount per account for the year, for all funds together. Zero clears the account's budget. */
export async function saveBudget(ctx: Ctx, b: Record<string, unknown>) {
  const lines = (Array.isArray(b.lines) ? b.lines : []).map((l) => {
    const o = obj(l);
    const yearCents = Number(o.yearCents);
    if (!Number.isSafeInteger(yearCents) || yearCents < 0) fail("BAD_AMOUNT", "a budget amount is whole cents, zero or more");
    return { accountId: str(o.accountId) ?? "", fundId: null as string | null, months: spreadYear(yearCents) };
  });
  await setBudget(ctx.db, { churchId: ctx.churchId, fiscalYear: Number(b.fiscalYear), lines, updatedBy: ctx.who });
  return {};
}

export async function reportBoardPack(ctx: Ctx, fiscalYear: number, month: number, churchName: string) {
  const pack = await boardPack(ctx.db, { churchId: ctx.churchId, fiscalYear, month });
  return { html: boardPackHtml(pack, { churchName } as Parameters<typeof boardPackHtml>[1]) };
}

export async function entry(ctx: Ctx, entryId: string) {
  const e = await ctx.db.selectFrom("acctJournalEntries").selectAll().where("churchId", "=", ctx.churchId).where("id", "=", entryId).executeTakeFirst();
  if (!e) fail("NOT_FOUND", "no such entry for this church");
  const lines = await ctx.db.selectFrom("acctJournalLines as l").innerJoin("acctAccounts as a", "a.id", "l.accountId").innerJoin("acctFunds as f", "f.id", "l.fundId")
    .select(["l.lineNo", "l.amountCents", "l.memo", "a.code", "a.name as accountName", "f.name as fundName"])
    .where("l.churchId", "=", ctx.churchId).where("l.entryId", "=", entryId).orderBy("l.lineNo").execute();
  return { entry: e, lines: lines.map((l) => ({ ...l, amountCents: Number(l.amountCents) })) };
}

/** Churches with accounting on and started, for the background jobs. */
export async function churchesWithAccounting(db: Kysely<AccountingDatabase>): Promise<string[]> {
  // Only churches that have chosen their start day: before that, nothing may post.
  return (await db.selectFrom("acctSettings").select("churchId").where("cutoverDate", "is not", null).execute()).map((r) => r.churchId);
}

