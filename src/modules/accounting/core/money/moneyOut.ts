// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { Kysely, Transaction } from "kysely";
import type { AccountingDatabase, AcctMoneyOutLinesTable, AcctMoneyOutTable, MoneyOutMethod } from "../db/types.js";
import { newId } from "../ids.js";
import { nowUtc } from "../dates.js";
import { postEntryInTransaction, type LineInput, type PostedEntry } from "../posting/PostingService.js";
import { checkCents, checkDate, checkOptionalId, dollars, fail, fundBalance, getAccounts, getFunds, lockChurch, text, voidRecord } from "./common.js";

// "Write a check / pay a bill" (acctMoneyOut in the data model).
//
// Each line is a debit to an expense or liability account in a fund; the money leaves the
// "paid from" account (a bank account, petty cash, or the church credit card) fund by fund.
// Payroll withholding is a negative liability line: a $1,000 salary with $150 withheld is
// Salaries +1,000 and Payroll liabilities −150, and the check is for $850.
//
// Example: $400 for the youth retreat bus, from Checking, $250 Youth and $150 General:
//   Dr Ministry (Youth) 250, Dr Ministry (General) 150 / Cr Checking (Youth) 250, Cr Checking (General) 150.

const METHODS: MoneyOutMethod[] = ["check", "card", "ach", "cash", "other"];

export interface MoneyOutLine {
  accountId: string;
  fundId: string;
  /** Positive is money spent; negative only on a liability line (withholding). */
  amountCents: number;
  memo?: string | null;
}

export interface MoneyOutInput {
  churchId: string;
  /** Optional client-made id: sending the same one again returns the first record instead of paying twice. */
  id?: string;
  paidOn: string;
  payeeId?: string | null;
  paidFromAccountId: string;
  method: MoneyOutMethod;
  checkNumber?: string | null;
  memo?: string | null;
  createdBy: string;
  lines: MoneyOutLine[];
}

export interface MoneyOutResult {
  moneyOut: AcctMoneyOutTable;
  lines: AcctMoneyOutLinesTable[];
  posted: PostedEntry;
  alreadyRecorded: boolean;
  /** Funds this leaves below zero in the paid-from account. Allowed (bills happen), but shown. */
  warnings: string[];
}

export async function recordMoneyOut(db: Kysely<AccountingDatabase>, input: MoneyOutInput): Promise<MoneyOutResult> {
  checkOptionalId(input.id, "id");
  checkDate(input.paidOn, "paidOn");
  if (!METHODS.includes(input.method)) fail("BAD_INPUT", `method must be one of ${METHODS.join(", ")}`);
  const checkNumber = input.method === "check" ? text(input.checkNumber, 20, "check number", true) : null;
  if (input.method !== "check" && input.checkNumber) fail("BAD_INPUT", "only checks have a check number");
  const memo = text(input.memo, 500, "memo");
  if (!Array.isArray(input.lines) || !input.lines.length || input.lines.length > 200) fail("BAD_INPUT", "enter between 1 and 200 lines");
  input.lines.forEach((l, i) => checkCents(l.amountCents, `line ${i + 1}`));

  return db.transaction().execute(async (trx) => {
    await lockChurch(trx, input.churchId);
    const id = input.id ?? newId();
    if (input.id) {
      const existing = await trx.selectFrom("acctMoneyOut").selectAll().where("id", "=", input.id).executeTakeFirst();
      if (existing) return replay(trx, input, existing);
    }

    const account = await getAccounts(trx, input.churchId, [input.paidFromAccountId, ...input.lines.map((l) => l.accountId)]);
    const fund = await getFunds(trx, input.churchId, input.lines.map((l) => l.fundId));
    const from = account(input.paidFromAccountId, "paid from");
    if ((from.type !== "asset" && from.type !== "liability") || from.systemRole) {
      fail("BAD_ACCOUNT", `${from.name} can't pay a bill: pay from a bank account, petty cash or a credit card`);
    }
    if (input.payeeId != null) {
      const payee = await trx.selectFrom("acctPayees").select(["id", "active"]).where("churchId", "=", input.churchId).where("id", "=", input.payeeId).executeTakeFirst();
      if (!payee) fail("UNKNOWN_PAYEE", "payee is not one of this church's payees");
      if (!Number(payee.active)) fail("INACTIVE_PAYEE", "that payee is switched off");
    }
    if (checkNumber) {
      const used = await trx.selectFrom("acctMoneyOut").select("paidOn").where("churchId", "=", input.churchId)
        .where("paidFromAccountId", "=", from.id).where("checkNumber", "=", checkNumber).executeTakeFirst();
      if (used) fail("CHECK_NUMBER_USED", `check ${checkNumber} from ${from.name} was already written on ${used.paidOn}`);
    }

    const perFund = new Map<string, bigint>();
    const ledger: LineInput[] = [];
    const rows: AcctMoneyOutLinesTable[] = [];
    input.lines.forEach((l, i) => {
      const a = account(l.accountId, `line ${i + 1}`);
      fund(l.fundId, `line ${i + 1}`);
      if ((a.type !== "expense" && a.type !== "liability") || a.systemRole) {
        fail("BAD_ACCOUNT", `line ${i + 1}: ${a.name} isn't an expense or liability account a bill can be charged to`);
      }
      if (l.amountCents < 0 && a.type !== "liability") fail("BAD_AMOUNT", `line ${i + 1}: only a liability line (withholding) can be negative`);
      if (a.id === from.id) fail("BAD_ACCOUNT", `line ${i + 1}: can't charge the account the money is paid from`);
      const lineMemo = text(l.memo, 500, `line ${i + 1} memo`);
      perFund.set(l.fundId, (perFund.get(l.fundId) ?? 0n) + BigInt(l.amountCents));
      ledger.push({ accountId: a.id, fundId: l.fundId, amountCents: l.amountCents, memo: lineMemo, payeeId: input.payeeId ?? null });
      rows.push({ id: newId(), churchId: input.churchId, moneyOutId: id, lineNo: i + 1, accountId: a.id, fundId: l.fundId, amountCents: l.amountCents, memo: lineMemo });
    });
    let total = 0n;
    for (const [fundId, net] of perFund) {
      if (net <= 0n) fail("BAD_AMOUNT", "each fund's share of the payment must be more than zero");
      total += net;
      ledger.push({ accountId: from.id, fundId, amountCents: -Number(net), memo: checkNumber ? `Check ${checkNumber}` : null, payeeId: input.payeeId ?? null });
    }

    const posted = await postEntryInTransaction(trx, {
      churchId: input.churchId, entryDate: input.paidOn, sourceType: "money_out", sourceId: id,
      idempotencyKey: `money_out:${id}`, postedBy: input.createdBy, memo, lines: ledger,
    });
    const header: AcctMoneyOutTable = {
      id, churchId: input.churchId, paidOn: posted.entry.entryDate, payeeId: input.payeeId ?? null, paidFromAccountId: from.id,
      method: input.method, checkNumber, memo, totalCents: Number(total), entryId: posted.entry.id,
      createdBy: text(input.createdBy, 100, "createdBy", true)!, createdAt: nowUtc(), voidEntryId: null, voidReason: null,
    };
    await trx.insertInto("acctMoneyOut").values(header).execute();
    await trx.insertInto("acctMoneyOutLines").values(rows).execute();

    const warnings: string[] = [];
    if (from.type === "asset") {
      for (const fundId of perFund.keys()) {
        const left = await fundBalance(trx, input.churchId, from.id, fundId);
        if (left < 0n) warnings.push(`${fund(fundId, "fund").name} now has ${dollars(left)} in ${from.name}`);
      }
    }
    return { moneyOut: header, lines: rows, posted, alreadyRecorded: false, warnings };
  });
}

async function replay(trx: Transaction<AccountingDatabase>, input: MoneyOutInput, existing: AcctMoneyOutTable): Promise<MoneyOutResult> {
  if (existing.churchId !== input.churchId) fail("IDEMPOTENCY_CONFLICT", "that id is already used");
  const lines = (await trx.selectFrom("acctMoneyOutLines").selectAll().where("moneyOutId", "=", existing.id).orderBy("lineNo").execute()) as AcctMoneyOutLinesTable[];
  const same = existing.paidFromAccountId === input.paidFromAccountId && existing.method === input.method
    && lines.length === input.lines.length
    && lines.every((l, i) => l.accountId === input.lines[i].accountId && l.fundId === input.lines[i].fundId && Number(l.amountCents) === input.lines[i].amountCents);
  if (!same) fail("IDEMPOTENCY_CONFLICT", "this payment was already recorded with different details");
  const entry = await trx.selectFrom("acctJournalEntries").selectAll().where("id", "=", existing.entryId).executeTakeFirstOrThrow();
  const entryLines = await trx.selectFrom("acctJournalLines").selectAll().where("entryId", "=", existing.entryId).orderBy("lineNo").execute();
  return { moneyOut: existing, lines, posted: { entry, lines: entryLines, alreadyPosted: true }, alreadyRecorded: true, warnings: [] };
}

/** Void a check or payment: a reversing entry on the void day; the check number stays used. */
export async function voidMoneyOut(db: Kysely<AccountingDatabase>, input: { churchId: string; id: string; voidOn?: string; reason: string; voidedBy: string }) {
  return db.transaction().execute((trx) => voidRecord(trx, "acctMoneyOut", input));
}
