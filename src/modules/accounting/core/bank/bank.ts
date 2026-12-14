// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import { createHash } from "node:crypto";
import type { Kysely, Transaction } from "kysely";
import type { AccountingDatabase, AcctBankAccountsTable, AcctBankTxnsTable } from "../db/types.js";
import { newId } from "../ids.js";
import { addDays, nowUtc } from "../dates.js";
import { postEntryInTransaction, reverseEntryInTransaction } from "../posting/PostingService.js";
import { checkOptionalId, fail, getAccounts, getFunds, ID, lockChurch, text } from "../money/common.js";
import { readBankCsv, type CsvMapping } from "./csv.js";

// Bank accounts, bank files and matching (build step 7). Every write here takes the church's
// journal lock, like the money forms, so matching and reconciling see a settled ledger.
//
// An "item" is what a bank statement line can be: one entry's total on the bank's ledger account
// (a deposit split over three funds is one $1,550 item), or an outstanding check or deposit in
// transit listed at the cutover. The opening entry itself is never an item: it's the starting
// balance.

type Trx = Transaction<AccountingDatabase>;

export interface Item {
  /** Exactly one of entryId and cutoverItemId. */
  entryId: string | null;
  cutoverItemId: string | null;
  date: string;
  amountCents: number;
  checkNumber: string | null;
  memo: string | null;
  sourceType: string;
  entryNumber: number | null;
  reversesEntryId: string | null;
}

export const itemKey = (i: { entryId: string | null; cutoverItemId: string | null }) => i.entryId ?? `cutover:${i.cutoverItemId}`;

/** Every item on a ledger account dated through `to` (or all), with check numbers from money out and the cutover list. */
export async function accountItems(trx: Trx, churchId: string, accountId: string, to?: string): Promise<Item[]> {
  let q = trx.selectFrom("acctJournalLines as l").innerJoin("acctJournalEntries as e", "e.id", "l.entryId")
    .leftJoin("acctMoneyOut as m", "m.entryId", "e.id")
    .select(["e.id", "e.entryDate", "e.entryNumber", "e.memo", "e.sourceType", "e.reversesEntryId", "m.checkNumber", (eb) => eb.fn.sum<string>("l.amountCents").as("s")])
    .where("l.churchId", "=", churchId).where("e.churchId", "=", churchId).where("l.accountId", "=", accountId)
    .where("e.sourceType", "<>", "opening_balance");
  if (to) q = q.where("e.entryDate", "<=", to);
  const entries = await q.groupBy(["e.id", "e.entryDate", "e.entryNumber", "e.memo", "e.sourceType", "e.reversesEntryId", "m.checkNumber"]).execute();
  let c = trx.selectFrom("acctCutoverItems").selectAll().where("churchId", "=", churchId).where("accountId", "=", accountId)
    .where("kind", "in", ["outstanding_check", "deposit_in_transit"]);
  if (to) c = c.where("itemDate", "<=", to);
  const cutover = await c.execute();
  return [
    ...cutover.map((x): Item => ({
      entryId: null, cutoverItemId: x.id, date: x.itemDate, amountCents: x.kind === "outstanding_check" ? -Number(x.amountCents) : Number(x.amountCents),
      checkNumber: x.checkNumber, memo: x.payeeOrMemo, sourceType: x.kind, entryNumber: null, reversesEntryId: null,
    })),
    ...entries.map((e): Item => ({
      entryId: e.id, cutoverItemId: null, date: e.entryDate, amountCents: Number(e.s), checkNumber: e.checkNumber ?? null,
      memo: e.memo, sourceType: e.sourceType, entryNumber: Number(e.entryNumber), reversesEntryId: e.reversesEntryId,
    })),
  ].sort((a, b) => a.date.localeCompare(b.date) || (a.entryNumber ?? 0) - (b.entryNumber ?? 0));
}

/**
 * Voided pairs: an entry and the entry that reverses it, both on this account. In a chain (a
 * void that was itself reversed, and so on) pairs are taken from the newest end, so whatever is
 * really still live is left over: check A, void R1, re-void R2 pairs R1 with R2 and leaves A.
 * Paired items never cleared the bank, so they're kept out of matching and ticked together.
 */
export function voidPairs(items: Item[]): Item[][] {
  const byEntry = new Map(items.filter((i) => i.entryId).map((i) => [i.entryId!, i]));
  const reversedBy = new Map<string, Item>();
  for (const i of items) if (i.reversesEntryId && byEntry.has(i.reversesEntryId)) reversedBy.set(i.reversesEntryId, i);
  const pairs: Item[][] = [];
  for (const root of items) {
    if (!root.entryId || (root.reversesEntryId && byEntry.has(root.reversesEntryId)) || !reversedBy.has(root.entryId)) continue;
    const chain = [root];
    for (let next = reversedBy.get(root.entryId); next; next = next.entryId ? reversedBy.get(next.entryId) : undefined) chain.push(next);
    while (chain.length >= 2) {
      const b = chain.pop()!, a = chain.pop()!;
      if (a.amountCents === -b.amountCents) pairs.push([a, b]);
    }
  }
  return pairs;
}

/** Items ticked on any reconciliation of this account, with that reconciliation's statement end date. */
export async function clearedThrough(trx: Trx, churchId: string, accountId: string): Promise<Map<string, string>> {
  const rows = await trx.selectFrom("acctClearedItems as c").innerJoin("acctReconciliations as r", "r.id", "c.reconciliationId")
    .select(["c.entryId", "c.cutoverItemId", "r.statementEndDate"]).where("c.churchId", "=", churchId).where("c.accountId", "=", accountId).execute();
  return new Map(rows.map((r) => [itemKey(r), r.statementEndDate]));
}

/** Items matched to a bank line dated on or before `end`: the bank says they cleared by then, whatever their own date. */
export async function matchedThrough(trx: Trx, churchId: string, accountId: string, end: string): Promise<Set<string>> {
  const rows = await trx.selectFrom("acctBankMatches as m").innerJoin("acctBankTxns as t", "t.id", "m.bankTxnId")
    .select(["m.entryId", "m.cutoverItemId"]).where("m.churchId", "=", churchId).where("m.accountId", "=", accountId)
    .where("t.txnDate", "<=", end).execute();
  return new Set(rows.map(itemKey));
}

export async function lockedBankAccount(trx: Trx, churchId: string, bankAccountId: string): Promise<AcctBankAccountsTable> {
  checkOptionalId(bankAccountId, "bankAccountId");
  await lockChurch(trx, churchId);
  const b = await trx.selectFrom("acctBankAccounts").selectAll().where("churchId", "=", churchId).where("id", "=", bankAccountId).executeTakeFirst();
  if (!b) fail("NOT_FOUND", "no such bank account for this church");
  return b;
}

/** Tie a real bank or card account to its ledger account. */
export async function createBankAccount(db: Kysely<AccountingDatabase>, input: { churchId: string; accountId: string; name: string; last4?: string | null }) {
  const name = text(input.name, 100, "name", true)!;
  const last4 = text(input.last4, 4, "last4");
  if (last4 && !/^\d{4}$/.test(last4)) fail("BAD_INPUT", "last4 is the account number's last 4 digits");
  return db.transaction().execute(async (trx) => {
    await lockChurch(trx, input.churchId);
    const a = (await getAccounts(trx, input.churchId, [input.accountId]))(input.accountId, "ledger account");
    if ((a.type !== "asset" && a.type !== "liability") || a.systemRole) fail("BAD_ACCOUNT", `${a.name} isn't a bank, cash or card account`);
    const existing = await trx.selectFrom("acctBankAccounts").select("id").where("accountId", "=", a.id).executeTakeFirst();
    if (existing) fail("ALREADY_EXISTS", `${a.name} already has a bank account`);
    const id = newId();
    await trx.insertInto("acctBankAccounts").values({ id, churchId: input.churchId, accountId: a.id, name, last4, active: 1 }).execute();
    return id;
  });
}

export interface ImportResult {
  importId: string | null;
  alreadyImported: boolean;
  rows: number;
  added: number;
  /** Already imported from an earlier, overlapping file. */
  skipped: number;
  matched: number;
  /** Bank lines carrying the number of a check the books show as voided: look at these. */
  voidedCheckLines: string[];
  /** File line numbers left out because they had no amount (balance lines, notes). */
  noAmountLines: number[];
}

/**
 * Import a bank CSV file. The same file twice changes nothing; lines already imported from an
 * overlapping file are skipped. New lines are matched to the books where only one item fits.
 */
export async function importBankFile(db: Kysely<AccountingDatabase>, input: {
  churchId: string; bankAccountId: string; fileName: string; text: string; mapping: CsvMapping; importedBy: string;
}): Promise<ImportResult> {
  const fileName = text(input.fileName, 255, "fileName", true)!;
  const importedBy = text(input.importedBy, 100, "importedBy", true)!;
  if (input.text.length > 20_000_000) fail("TOO_LARGE", "that file is too big for one import");
  const { rows, noAmountLines } = readBankCsv(input.text, input.mapping);
  if (rows.length > 50_000) fail("TOO_LARGE", "that file has too many lines for one import");
  const fileHash = createHash("sha256").update(input.text).digest("hex");
  return db.transaction().execute(async (trx) => {
    const bank = await lockedBankAccount(trx, input.churchId, input.bankAccountId);
    if (!Number(bank.active)) fail("INACTIVE_ACCOUNT", `${bank.name} is switched off`);
    const before = await trx.selectFrom("acctBankImports").select("id").where("bankAccountId", "=", bank.id).where("fileHash", "=", fileHash).executeTakeFirst();
    if (before) return { importId: before.id, alreadyImported: true, rows: rows.length, added: 0, skipped: rows.length, matched: 0, voidedCheckLines: [] as string[], noAmountLines };
    const known = new Set<string>();
    for (let i = 0; i < rows.length; i += 1000) {
      const ids = rows.slice(i, i + 1000).map((r) => r.externalId);
      for (const r of await trx.selectFrom("acctBankTxns").select("externalId").where("bankAccountId", "=", bank.id).where("externalId", "in", ids).execute()) known.add(r.externalId);
    }
    const fresh = rows.filter((r) => !known.has(r.externalId) && (known.add(r.externalId), true));
    const importId = newId();
    await trx.insertInto("acctBankImports").values({
      id: importId, churchId: input.churchId, bankAccountId: bank.id, fileName, fileHash, rowCount: rows.length, addedCount: fresh.length, importedBy, importedAt: nowUtc(),
    }).execute();
    for (let i = 0; i < fresh.length; i += 500) {
      await trx.insertInto("acctBankTxns").values(fresh.slice(i, i + 500).map((r) => ({
        id: newId(), churchId: input.churchId, bankAccountId: bank.id, importId, txnDate: r.date, amountCents: r.amountCents,
        description: r.description, checkNumber: r.checkNumber, externalId: r.externalId, ignoredReason: null as string | null, ignoredBy: null as string | null,
      }))).execute();
    }
    const { matched, voidedCheckLines } = await autoMatchWithin(trx, input.churchId, bank, importedBy);
    return { importId, alreadyImported: false, rows: rows.length, added: fresh.length, skipped: rows.length - fresh.length, matched, voidedCheckLines, noAmountLines };
  });
}

/** Run matching again (e.g. after the treasurer records the deposit a bank line was waiting for). */
export async function autoMatch(db: Kysely<AccountingDatabase>, input: { churchId: string; bankAccountId: string; matchedBy?: string }) {
  return db.transaction().execute(async (trx) => {
    const bank = await lockedBankAccount(trx, input.churchId, input.bankAccountId);
    return (await autoMatchWithin(trx, input.churchId, bank, input.matchedBy ?? "automatic match")).matched;
  });
}

/**
 * Match again inside a transaction that is already writing the books: a Stripe payout that posts
 * after its bank line was imported finds that line here, so the line is never left looking like
 * new money (which would count the payout's gifts twice).
 */
export async function autoMatchInTransaction(trx: Trx, churchId: string, bankAccountId: string, matchedBy: string): Promise<number> {
  const bank = await lockedBankAccount(trx, churchId, bankAccountId);
  return (await autoMatchWithin(trx, churchId, bank, matchedBy)).matched;
}

/** Bank lines not matched and not ignored. */
async function openTxns(trx: Trx, churchId: string, bankAccountId: string): Promise<AcctBankTxnsTable[]> {
  return trx.selectFrom("acctBankTxns as t").selectAll("t")
    .where("t.churchId", "=", churchId).where("t.bankAccountId", "=", bankAccountId).where("t.ignoredReason", "is", null)
    .where((eb) => eb.not(eb.exists(eb.selectFrom("acctBankMatches as m").select("m.id").whereRef("m.bankTxnId", "=", "t.id"))))
    .orderBy("t.txnDate").orderBy("t.id").execute();
}

async function matchedKeys(trx: Trx, churchId: string, accountId: string) {
  const rows = await trx.selectFrom("acctBankMatches").select(["entryId", "cutoverItemId"]).where("churchId", "=", churchId).where("accountId", "=", accountId).execute();
  return new Set(rows.map(itemKey));
}

/**
 * Matching rules, only ever for an exact amount:
 * - a bank line with a check number matches the check (or outstanding cutover check) with that
 *   number, written on or before the day it cleared;
 * - otherwise, an item dated from 10 days before to 3 days after the bank line.
 * A pair is taken only when the bank line has exactly one candidate and that item is the
 * candidate of no other bank line; anything else waits for the treasurer.
 * Never matched automatically: a voided check or its void (a bank line with a voided check's
 * number is reported instead), and an item already ticked on a reconciliation ending before the
 * bank line's date (the bank can't clear it twice).
 */
async function autoMatchWithin(trx: Trx, churchId: string, bank: AcctBankAccountsTable, matchedBy: string): Promise<{ matched: number; voidedCheckLines: string[] }> {
  const txns = await openTxns(trx, churchId, bank.id);
  if (!txns.length) return { matched: 0, voidedCheckLines: [] };
  const taken = await matchedKeys(trx, churchId, bank.accountId);
  const all = await accountItems(trx, churchId, bank.accountId);
  const paired = voidPairs(all).flat();
  const voided = new Set(paired.map(itemKey));
  const voidedChecks = new Set(paired.map((i) => i.checkNumber).filter((n): n is string => !!n));
  const cleared = await clearedThrough(trx, churchId, bank.accountId);
  const items = all.filter((i) => i.amountCents !== 0 && !taken.has(itemKey(i)) && !voided.has(itemKey(i)));
  const voidedCheckLines: string[] = [];
  const candidates = new Map<string, Item[]>();
  const claims = new Map<string, number>();
  for (const t of txns) {
    const amount = Number(t.amountCents);
    if (t.checkNumber && voidedChecks.has(t.checkNumber)) { voidedCheckLines.push(t.id); candidates.set(t.id, []); continue; }
    const fits = (i: Item) => { const end = cleared.get(itemKey(i)); return !end || t.txnDate <= end; };
    const byCheck = t.checkNumber ? items.filter((i) => i.checkNumber === t.checkNumber && i.amountCents === amount && i.date <= t.txnDate && fits(i)) : [];
    const list = byCheck.length ? byCheck
      : items.filter((i) => i.amountCents === amount && i.date >= addDays(t.txnDate, -10) && i.date <= addDays(t.txnDate, 3)
        && !(t.checkNumber && i.checkNumber && i.checkNumber !== t.checkNumber) && fits(i));
    candidates.set(t.id, list);
    for (const i of list) claims.set(itemKey(i), (claims.get(itemKey(i)) ?? 0) + 1);
  }
  let matched = 0;
  for (const t of txns) {
    const list = candidates.get(t.id)!;
    if (list.length !== 1 || claims.get(itemKey(list[0])) !== 1) continue;
    await insertMatches(trx, churchId, t, bank.accountId, list, matchedBy);
    matched++;
  }
  return { matched, voidedCheckLines };
}

async function insertMatches(trx: Trx, churchId: string, t: AcctBankTxnsTable, accountId: string, items: Item[], matchedBy: string) {
  await trx.insertInto("acctBankMatches").values(items.map((i) => ({
    id: newId(), churchId, bankTxnId: t.id, accountId, entryId: i.entryId, cutoverItemId: i.cutoverItemId, amountCents: i.amountCents,
    matchedBy, matchedAt: nowUtc(),
  }))).execute();
}

export type ItemRef = { entryId: string } | { cutoverItemId: string };

async function lockedTxn(trx: Trx, churchId: string, bankTxnId: string) {
  if (!ID.test(bankTxnId)) fail("BAD_ID", "bankTxnId must be an 11-character id");
  await lockChurch(trx, churchId);
  const t = await trx.selectFrom("acctBankTxns").selectAll().where("churchId", "=", churchId).where("id", "=", bankTxnId).executeTakeFirst();
  if (!t) fail("NOT_FOUND", "no such bank line for this church");
  const bank = await trx.selectFrom("acctBankAccounts").selectAll().where("id", "=", t.bankAccountId).executeTakeFirstOrThrow();
  return { t, bank };
}

/** The treasurer says what a bank line is: one or more items that add up to it exactly. */
export async function matchBankTxn(db: Kysely<AccountingDatabase>, input: { churchId: string; bankTxnId: string; items: ItemRef[]; matchedBy: string }) {
  const matchedBy = text(input.matchedBy, 100, "matchedBy", true)!;
  if (!input.items.length || input.items.length > 500) fail("BAD_INPUT", "pick 1 to 500 items");
  return db.transaction().execute(async (trx) => {
    const { t, bank } = await lockedTxn(trx, input.churchId, input.bankTxnId);
    if (t.ignoredReason) fail("IGNORED", "this bank line is marked ignore; unignore it first");
    const already = await trx.selectFrom("acctBankMatches").select("id").where("bankTxnId", "=", t.id).executeTakeFirst();
    if (already) fail("ALREADY_MATCHED", "this bank line is already matched; unmatch it first");
    const all = new Map((await accountItems(trx, input.churchId, bank.accountId)).map((i) => [itemKey(i), i]));
    const taken = await matchedKeys(trx, input.churchId, bank.accountId);
    const cleared = await clearedThrough(trx, input.churchId, bank.accountId);
    const picked = input.items.map((r) => {
      const key = "entryId" in r ? r.entryId : `cutover:${r.cutoverItemId}`;
      const i = all.get(key);
      if (!i) fail("UNKNOWN_ITEM", "that isn't an item on this bank account");
      if (taken.has(key)) fail("ALREADY_MATCHED", "an item is already matched to another bank line");
      const end = cleared.get(key);
      if (end && t.txnDate > end) fail("CLEARED_EARLIER", `an item was already ticked as cleared on the statement ending ${end}`);
      return i;
    });
    if (new Set(picked.map(itemKey)).size !== picked.length) fail("BAD_INPUT", "an item is listed twice");
    const sum = picked.reduce((s, i) => s + i.amountCents, 0);
    if (sum !== Number(t.amountCents)) fail("AMOUNTS_DIFFER", `the items add up to ${sum} cents, the bank line is ${t.amountCents}`);
    await insertMatches(trx, input.churchId, t, bank.accountId, picked, matchedBy);
  });
}

export async function unmatchBankTxn(db: Kysely<AccountingDatabase>, input: { churchId: string; bankTxnId: string }) {
  return db.transaction().execute(async (trx) => {
    const { t } = await lockedTxn(trx, input.churchId, input.bankTxnId);
    // An item dated after a statement's end is on that statement only because of this match:
    // the tick has to go first (and can't, once that reconciliation is finished).
    const ticked = await trx.selectFrom("acctBankMatches as m")
      .innerJoin("acctClearedItems as c", (j) => j.onRef("c.accountId", "=", "m.accountId")
        .on((eb) => eb.or([eb("c.entryId", "=", eb.ref("m.entryId")), eb("c.cutoverItemId", "=", eb.ref("m.cutoverItemId"))])))
      .innerJoin("acctReconciliations as r", "r.id", "c.reconciliationId")
      .leftJoin("acctJournalEntries as e", "e.id", "m.entryId").leftJoin("acctCutoverItems as k", "k.id", "m.cutoverItemId")
      .select(["r.status", "r.statementEndDate"]).where("m.bankTxnId", "=", t.id)
      .where((eb) => eb(eb.fn.coalesce("e.entryDate", "k.itemDate"), ">", eb.ref("r.statementEndDate"))).executeTakeFirst();
    if (ticked) fail("TICKED_AFTER_END", ticked.status === "done"
      ? `this bank line backs an item cleared on the finished statement ending ${ticked.statementEndDate}, so it stays matched`
      : `untick its item on the statement ending ${ticked.statementEndDate} first: it's only on that statement because of this match`);
    const proved = await provedOnFinishedStatement(trx, t.id);
    if (proved) fail("CLEARED_ON_STATEMENT", `this bank line was proved on the finished statement ending ${proved}, so its match stays`);
    await trx.deleteFrom("acctBankMatches").where("churchId", "=", input.churchId).where("bankTxnId", "=", t.id).execute();
  });
}

/** The end date of a finished statement check that cleared an item this bank line is matched to, if any. */
async function provedOnFinishedStatement(trx: Trx, bankTxnId: string): Promise<string | null> {
  const row = await trx.selectFrom("acctBankMatches as m")
    .innerJoin("acctClearedItems as c", (j) => j.onRef("c.accountId", "=", "m.accountId")
      .on((eb) => eb.or([eb("c.entryId", "=", eb.ref("m.entryId")), eb("c.cutoverItemId", "=", eb.ref("m.cutoverItemId"))])))
    .innerJoin("acctReconciliations as r", "r.id", "c.reconciliationId")
    .select("r.statementEndDate").where("m.bankTxnId", "=", bankTxnId).where("r.status", "=", "done").executeTakeFirst();
  return row ? String(row.statementEndDate).slice(0, 10) : null;
}

/**
 * Take back a bank line that was added to the books with the wrong category or fund: the entry is
 * reversed, the match is removed, and the line waits again so it can be added the right way.
 */
export async function unpostBankLine(db: Kysely<AccountingDatabase>, input: { churchId: string; bankTxnId: string; by: string }) {
  const by = text(input.by, 100, "by", true)!;
  return db.transaction().execute(async (trx) => {
    const { t } = await lockedTxn(trx, input.churchId, input.bankTxnId);
    const entry = await trx.selectFrom("acctBankMatches as m").innerJoin("acctJournalEntries as e", "e.id", "m.entryId")
      .select(["e.id", "e.entryNumber"]).where("m.bankTxnId", "=", t.id).where("e.sourceType", "=", "bank_line").where("e.sourceId", "=", t.id).executeTakeFirst();
    if (!entry) fail("NOT_ADDED_HERE", "this bank line wasn't added to the books from the bank page, so there is nothing to take back");
    const proved = await provedOnFinishedStatement(trx, t.id);
    if (proved) fail("CLEARED_ON_STATEMENT", `this bank line was proved on the finished statement ending ${proved}, so it stays as it is`);
    const ticked = await trx.selectFrom("acctClearedItems").select("id").where("churchId", "=", input.churchId).where("entryId", "=", entry.id).executeTakeFirst();
    if (ticked) fail("TICKED", "untick this item on the statement check first");
    await trx.deleteFrom("acctBankMatches").where("churchId", "=", input.churchId).where("bankTxnId", "=", t.id).execute();
    return reverseEntryInTransaction(trx, { churchId: input.churchId, entryId: entry.id, postedBy: by, memo: `Taken back: entry #${entry.entryNumber} was added from the bank page with the wrong category` });
  });
}

/** Mark a bank line as nothing the books need (a pending line later replaced, a duplicate the bank sent), or undo that with reason null. */
export async function ignoreBankTxn(db: Kysely<AccountingDatabase>, input: { churchId: string; bankTxnId: string; reason: string | null; by: string }) {
  const reason = input.reason === null ? null : text(input.reason, 200, "reason", true);
  const by = text(input.by, 100, "by", true)!;
  return db.transaction().execute(async (trx) => {
    const { t } = await lockedTxn(trx, input.churchId, input.bankTxnId);
    if (reason) {
      const m = await trx.selectFrom("acctBankMatches").select("id").where("bankTxnId", "=", t.id).executeTakeFirst();
      if (m) fail("ALREADY_MATCHED", "a matched bank line can't be ignored; unmatch it first");
    }
    await trx.updateTable("acctBankTxns").set({ ignoredReason: reason, ignoredBy: reason ? by : null }).where("id", "=", t.id).execute();
  });
}

/**
 * Turn a bank line the books don't have yet into an entry and match it: a bank fee, interest,
 * an automatic payment. The other side goes to the account and fund the treasurer picks.
 */
export async function postBankLine(db: Kysely<AccountingDatabase>, input: {
  churchId: string; bankTxnId: string; accountId: string; fundId: string; memo?: string | null; postedBy: string;
}) {
  const postedBy = text(input.postedBy, 100, "postedBy", true)!;
  const memo = text(input.memo, 500, "memo");
  return db.transaction().execute(async (trx) => {
    const { t, bank } = await lockedTxn(trx, input.churchId, input.bankTxnId);
    if (t.ignoredReason) fail("IGNORED", "this bank line is marked ignore; unignore it first");
    const already = await trx.selectFrom("acctBankMatches").select("id").where("bankTxnId", "=", t.id).executeTakeFirst();
    if (already) fail("ALREADY_MATCHED", "this bank line is already matched");
    const start = await trx.selectFrom("acctSettings").select("cutoverDate").where("churchId", "=", input.churchId).executeTakeFirst();
    if (start?.cutoverDate && t.txnDate <= String(start.cutoverDate).slice(0, 10)) fail("BEFORE_START", "this bank line is from before the books started, so the opening balance already includes it; mark it ignore instead");
    const a = (await getAccounts(trx, input.churchId, [input.accountId, bank.accountId]))(input.accountId, "account");
    (await getFunds(trx, input.churchId, [input.fundId]))(input.fundId, "fund");
    if (a.id === bank.accountId || a.systemRole || a.type === "net_assets") fail("BAD_ACCOUNT", `${a.name} can't be the other side of a bank line`);
    const earlier = await trx.selectFrom("acctJournalEntries").select("id").where("churchId", "=", input.churchId).where("sourceType", "=", "bank_line").where("sourceId", "=", t.id).execute();
    const posted = await postEntryInTransaction(trx, {
      churchId: input.churchId, entryDate: t.txnDate, ifLocked: "first_open_day", sourceType: "bank_line", sourceId: t.id,
      idempotencyKey: earlier.length ? `bank_line:${t.id}:${earlier.length + 1}` : `bank_line:${t.id}`, postedBy, memo: memo ?? t.description.slice(0, 500),
      lines: [
        { accountId: bank.accountId, fundId: input.fundId, amountCents: Number(t.amountCents), memo: t.description.slice(0, 500) },
        { accountId: a.id, fundId: input.fundId, amountCents: -Number(t.amountCents), memo },
      ],
    });
    const item: Item = {
      entryId: posted.entry.id, cutoverItemId: null, date: posted.entry.entryDate, amountCents: Number(t.amountCents), checkNumber: null,
      memo, sourceType: "bank_line", entryNumber: posted.entry.entryNumber, reversesEntryId: null,
    };
    await insertMatches(trx, input.churchId, t, bank.accountId, [item], postedBy);
    return posted;
  });
}
