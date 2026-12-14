// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { Kysely } from "kysely";
import type { AccountingDatabase, AcctCutoverItemsTable, CutoverKind } from "../db/types.js";
import { LedgerError } from "../errors.js";
import { newId } from "../ids.js";
import { addDays, isIsoDate } from "../dates.js";
import { JOURNAL_COUNTER, postEntryInTransaction, type LineInput, type PostedEntry } from "../posting/PostingService.js";
import { closePeriodInTransaction } from "../periods.js";

// Moving a church's books here (from ChurchTrac, QuickBooks or a spreadsheet), from
// docs/fund-accounting-data-model.md "Opening balances when moving from ChurchTrac":
//  1. Pick a cutover date (ideally the last day of a fiscal year).
//  2. Enter each balance-sheet account's balance per fund on that day.
//  3. Enter the cutover items: each outstanding check, deposit in transit, the undeposited cash
//     and the Stripe balance, one line each, so the first reconciliation can clear them.
// All of it posts as ONE entry dated on the cutover day, balanced per fund against "Opening
// balance equity", and the books are then closed through that day so nothing else lands on or
// before it. It can run once per church. A mistake is fixed by reopening back to the day before
// the cutover (with a reason; reopenPeriod allows no earlier) and posting a correcting entry
// dated on the cutover day.

export interface OpeningBalance {
  accountId: string;
  fundId: string;
  /** In the account's normal direction: what the old books show (a $5,000 checking balance is 500000; a $300 card balance owed is 30000). Negative only for e.g. an overdrawn account. */
  amountCents: number;
}

export interface CutoverItem {
  kind: CutoverKind;
  accountId: string;
  fundId?: string | null;
  itemDate: string;
  /** Positive, except a stripe_balance item, which is negative when refunds have taken the Stripe balance below zero. */
  amountCents: number;
  payeeOrMemo?: string | null;
  checkNumber?: string | null;
}

export interface OpeningInput {
  churchId: string;
  cutoverDate: string;
  postedBy: string;
  balances: OpeningBalance[];
  cutoverItems?: CutoverItem[];
  /** Bank statement ending balances on the cutover day, to prove book = statement − outstanding checks + deposits in transit. Required for every account that has outstanding checks or deposits in transit. */
  statementBalances?: { accountId: string; amountCents: number }[];
  /** Today where the church is (YYYY-MM-DD). When given, a cutover day that is not yet over is refused: the start day can never be changed. */
  today?: string;
}

export interface OpeningResult {
  posted: PostedEntry;
  items: AcctCutoverItemsTable[];
}

function fail(code: string, message: string): never {
  throw new LedgerError(code, message);
}

const NOT_OPENABLE_ROLES = new Set(["opening_balance_equity", "gifts_needing_attention", "stripe_unassigned", "fund_transfers", "restriction_releases"]);

/**
 * A church with no earlier books to bring over: the books begin on startDate with every balance
 * at zero. Nothing is posted. The day before becomes the cutover day and the books are closed
 * through it, exactly as after opening balances, so gifts dated before startDate stay out.
 * Runs once, on an empty ledger; after it, opening balances can no longer be entered.
 */
export async function startWithoutBalances(db: Kysely<AccountingDatabase>, input: { churchId: string; startDate: string; doneBy: string; today?: string }) {
  if (!isIsoDate(input.startDate)) fail("BAD_DATE", "startDate must be YYYY-MM-DD");
  const cutoverDate = addDays(input.startDate, -1);
  return db.transaction().execute(async (trx) => {
    const counter = await trx.selectFrom("acctCounters").select("value")
      .where("churchId", "=", input.churchId).where("name", "=", JOURNAL_COUNTER).forUpdate().executeTakeFirst();
    const settings = await trx.selectFrom("acctSettings").selectAll().where("churchId", "=", input.churchId).executeTakeFirst();
    if (!counter || !settings) fail("CHURCH_NOT_SET_UP", "church has no accounting set up");
    if (settings.cutoverDate) fail("ALREADY_OPENED", `the books already start after ${settings.cutoverDate}`);
    if (input.today && input.startDate > input.today) fail("START_IN_FUTURE", "the books can't start on a day that hasn't come yet; check the year");
    if (Number(counter.value) > 0) fail("LEDGER_NOT_EMPTY", "the start day must be chosen before anything is posted; this church already has entries");
    await trx.updateTable("acctSettings").set({ cutoverDate }).where("churchId", "=", input.churchId).execute();
    await closePeriodInTransaction(trx, { churchId: input.churchId, throughDate: cutoverDate, doneBy: input.doneBy });
    return { cutoverDate };
  });
}

export async function postOpeningBalances(db: Kysely<AccountingDatabase>, input: OpeningInput): Promise<OpeningResult> {
  if (!isIsoDate(input.cutoverDate)) fail("BAD_DATE", "cutoverDate must be YYYY-MM-DD");
  if (!Array.isArray(input.balances) || input.balances.length === 0) fail("NOTHING_TO_OPEN", "enter at least one opening balance");
  const items = input.cutoverItems ?? [];

  return db.transaction().execute(async (trx) => {
    // Same lock posting uses, so nothing can post while the cutover is checked.
    const counter = await trx.selectFrom("acctCounters").select("value")
      .where("churchId", "=", input.churchId).where("name", "=", JOURNAL_COUNTER).forUpdate().executeTakeFirst();
    const settings = await trx.selectFrom("acctSettings").selectAll().where("churchId", "=", input.churchId).executeTakeFirst();
    if (!counter || !settings) fail("CHURCH_NOT_SET_UP", "church has no accounting set up");
    if (settings.cutoverDate) fail("ALREADY_OPENED", `opening balances were already entered for ${settings.cutoverDate}`);
    if (input.today && input.cutoverDate >= input.today) fail("START_IN_FUTURE", "opening balances are as of a day that is already over; the books can't start on a day that hasn't come yet");
    if (Number(counter.value) > 0) fail("LEDGER_NOT_EMPTY", "opening balances must be the first entry; this church already has entries");

    const accounts = await trx.selectFrom("acctAccounts").selectAll().where("churchId", "=", input.churchId).execute();
    const byId = new Map(accounts.map((a) => [a.id, a]));
    const obe = accounts.find((a) => a.systemRole === "opening_balance_equity");
    if (!obe) fail("CHURCH_NOT_SET_UP", "church has no opening balance equity account");

    // 1. Balances become lines in each account's normal direction.
    const lines: LineInput[] = [];
    const seen = new Set<string>();
    const accountTotals = new Map<string, bigint>(); // natural-sign total per account, across funds
    const fundBalances = new Map<string, bigint>(); // natural-sign balance per account and fund
    const fundSums = new Map<string, bigint>(); // debit-positive sum per fund
    for (const [i, b] of input.balances.entries()) {
      const a = byId.get(b.accountId);
      if (!a) fail("UNKNOWN_ACCOUNT", `balance ${i + 1}: account is not one of this church's accounts`);
      if (a.type === "income" || a.type === "expense") {
        fail("NOT_BALANCE_SHEET", `${a.name} is an ${a.type} account. Opening balances are for what the church has and owes on the cutover day; this year's income and spending start from zero here (cut over at the end of a fiscal year, or enter the year so far as net assets).`);
      }
      if (a.systemRole && NOT_OPENABLE_ROLES.has(a.systemRole)) fail("BAD_ACCOUNT", `${a.name} can't hold an opening balance`);
      if (!Number.isSafeInteger(b.amountCents)) fail("BAD_AMOUNT", `balance ${i + 1}: amountCents must be whole cents`);
      const key = `${b.accountId}|${b.fundId}`;
      if (seen.has(key)) fail("DUPLICATE_BALANCE", `${a.name} is entered twice for the same fund`);
      seen.add(key);
      accountTotals.set(a.id, (accountTotals.get(a.id) ?? 0n) + BigInt(b.amountCents));
      fundBalances.set(key, BigInt(b.amountCents));
      if (b.amountCents === 0) continue;
      const debit = a.type === "asset" ? b.amountCents : -b.amountCents;
      lines.push({ accountId: a.id, fundId: b.fundId, amountCents: debit, memo: "Opening balance" });
      fundSums.set(b.fundId, (fundSums.get(b.fundId) ?? 0n) + BigInt(debit));
    }
    // 2. Each fund balances against opening balance equity, so every fund opens with exactly
    //    the net assets its balances add up to.
    for (const [fundId, sum] of fundSums) {
      if (sum !== 0n) lines.push({ accountId: obe.id, fundId, amountCents: -Number(sum), memo: "Opening balance equity" });
    }
    if (lines.length < 2) fail("NOTHING_TO_OPEN", "every opening balance is zero");

    // 3. Cutover items must add up to what was entered.
    const rows: AcctCutoverItemsTable[] = [];
    const itemTotals = new Map<string, bigint>(); // per account and kind
    const itemFundTotals = new Map<string, bigint>(); // undeposited and Stripe items, per account and fund
    const funds = new Set((await trx.selectFrom("acctFunds").select("id").where("churchId", "=", input.churchId).execute()).map((x) => x.id));
    for (const [i, it] of items.entries()) {
      const a = byId.get(it.accountId);
      const label = `cutover item ${i + 1}`;
      if (!a) fail("UNKNOWN_ACCOUNT", `${label}: account is not one of this church's accounts`);
      const negativeOk = it.kind === "stripe_balance";
      if (!Number.isSafeInteger(it.amountCents) || it.amountCents === 0 || (it.amountCents < 0 && !negativeOk)) {
        fail("BAD_AMOUNT", `${label}: amount must be positive whole cents`);
      }
      if (it.fundId != null && !funds.has(it.fundId)) fail("UNKNOWN_FUND", `${label}: fund is not one of this church's funds`);
      const perFund = it.kind === "undeposited" || it.kind === "stripe_balance";
      if (perFund && it.fundId == null) fail("BAD_ITEM", `${label}: say which fund this money belongs to`);
      if (!isIsoDate(it.itemDate) || it.itemDate > input.cutoverDate) fail("BAD_DATE", `${label}: date must be on or before the cutover day`);
      if (it.kind === "undeposited" && a.systemRole !== "undeposited_funds") fail("BAD_ITEM", `${label}: undeposited cash and checks belong to Undeposited funds`);
      if (it.kind === "stripe_balance" && a.systemRole !== "stripe_balance") fail("BAD_ITEM", `${label}: the Stripe balance belongs to the Stripe balance account`);
      if ((it.kind === "outstanding_check" || it.kind === "deposit_in_transit") && (a.type !== "asset" || a.systemRole)) {
        fail("BAD_ITEM", `${label}: outstanding checks and deposits in transit belong to a bank account`);
      }
      for (const [v, max, f] of [[it.payeeOrMemo, 200, "payee/memo"], [it.checkNumber, 20, "check number"]] as const) {
        if (v != null && (!String(v).isWellFormed() || String(v).length > max)) fail("BAD_INPUT", `${label}: ${f} is too long`);
      }
      const k = `${a.id}|${it.kind}`;
      itemTotals.set(k, (itemTotals.get(k) ?? 0n) + BigInt(it.amountCents));
      if (perFund) {
        const fk = `${a.id}|${it.fundId}`;
        itemFundTotals.set(fk, (itemFundTotals.get(fk) ?? 0n) + BigInt(it.amountCents));
      }
      rows.push({
        id: newId(), churchId: input.churchId, entryId: "", kind: it.kind, accountId: a.id, fundId: it.fundId ?? null,
        itemDate: it.itemDate, amountCents: it.amountCents, payeeOrMemo: it.payeeOrMemo ?? null, checkNumber: it.checkNumber ?? null,
      });
    }
    for (const role of ["undeposited_funds", "stripe_balance"] as const) {
      const a = accounts.find((x) => x.systemRole === role);
      if (!a) fail("CHURCH_NOT_SET_UP", `church has no ${role} account`);
      const kind = role === "undeposited_funds" ? "undeposited" : "stripe_balance";
      const book = accountTotals.get(a.id) ?? 0n;
      const listed = itemTotals.get(`${a.id}|${kind}`) ?? 0n;
      if (book !== listed) {
        fail("ITEMS_DONT_MATCH", `${a.name} opens at ${book} cents but its cutover items add up to ${listed} cents; list each item so it can be matched later`);
      }
      // ...and fund by fund, so the items say whose money it is.
      const fundIds = new Set<string>();
      for (const k of [...fundBalances.keys(), ...itemFundTotals.keys()]) if (k.startsWith(a.id + "|")) fundIds.add(k.slice(a.id.length + 1));
      for (const fundId of fundIds) {
        const fk = `${a.id}|${fundId}`;
        if ((fundBalances.get(fk) ?? 0n) !== (itemFundTotals.get(fk) ?? 0n)) {
          fail("ITEMS_DONT_MATCH", `${a.name}: the items for one fund add up to ${itemFundTotals.get(fk) ?? 0n} cents but that fund opens at ${fundBalances.get(fk) ?? 0n} cents`);
        }
      }
    }
    const statements = input.statementBalances ?? [];
    const withStatement = new Set(statements.map((s) => s.accountId));
    if (withStatement.size !== statements.length) fail("DUPLICATE_BALANCE", "a bank account has two statement balances");
    for (const it of items) {
      if ((it.kind === "outstanding_check" || it.kind === "deposit_in_transit") && !withStatement.has(it.accountId)) {
        fail("STATEMENT_NEEDED", `${byId.get(it.accountId)!.name} has outstanding checks or deposits in transit, so enter its bank statement balance on the cutover day to prove they're complete`);
      }
    }
    for (const s of statements) {
      const a = byId.get(s.accountId);
      if (!a || a.type !== "asset") fail("UNKNOWN_ACCOUNT", "statement balances are for this church's bank accounts");
      if (!Number.isSafeInteger(s.amountCents)) fail("BAD_AMOUNT", "statement balance must be whole cents");
      const book = accountTotals.get(a.id) ?? 0n;
      const expected = BigInt(s.amountCents) - (itemTotals.get(`${a.id}|outstanding_check`) ?? 0n) + (itemTotals.get(`${a.id}|deposit_in_transit`) ?? 0n);
      if (book !== expected) {
        fail("BANK_DOESNT_RECONCILE", `${a.name}: the statement (${s.amountCents}) less outstanding checks plus deposits in transit is ${expected} cents, but the opening balance is ${book}. Something is missing from the list.`);
      }
    }

    const posted = await postEntryInTransaction(trx, {
      churchId: input.churchId,
      entryDate: input.cutoverDate,
      sourceType: "opening_balance",
      sourceId: input.churchId,
      idempotencyKey: `opening_balance:${input.churchId}`,
      postedBy: input.postedBy,
      memo: `Opening balances on ${input.cutoverDate}`,
      lines,
    });
    for (const r of rows) r.entryId = posted.entry.id;
    if (rows.length) await trx.insertInto("acctCutoverItems").values(rows).execute();
    await trx.updateTable("acctSettings").set({ cutoverDate: input.cutoverDate }).where("churchId", "=", input.churchId).execute();
    await closePeriodInTransaction(trx, { churchId: input.churchId, throughDate: input.cutoverDate, doneBy: input.postedBy });
    return { posted, items: rows };
  });
}
