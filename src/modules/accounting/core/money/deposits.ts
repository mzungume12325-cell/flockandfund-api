// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { Kysely } from "kysely";
import type { AccountingDatabase, AcctDepositItemsTable, AcctDepositsTable } from "../db/types.js";
import { newId } from "../ids.js";
import { nowUtc } from "../dates.js";
import { postEntryInTransaction, reverseEntryInTransaction, type LineInput, type PostedEntry } from "../posting/PostingService.js";
import { checkCents, checkDate, checkOptionalId, fail, getAccounts, getFunds, ID, lockChurch, roleAccount, text, voidRecord } from "./common.js";

// "I took this to the bank" (acctDeposits in the data model, worked example 4).
//
// Gift items move B1 gifts (cash and checks the gift poster put in Undeposited funds) into the
// bank, fund by fund, using exactly what the ledger holds for those gifts. Other items cover
// anything else in the same deposit: hall rent, a fundraiser, or cash over/short (negative).
//
// Example: $1,250 of plate gifts ($1,000 General, $250 Missions) plus $300 hall rent:
//   Dr Checking (General) 1,300, Dr Checking (Missions) 250
//   Cr Undeposited funds (General) 1,000, Cr Undeposited funds (Missions) 250, Cr Other income (General) 300.
// A gift can be in one standing deposit only; voiding the deposit frees it again.
// Cutover items take the cash and checks the opening balances listed as waiting in Undeposited
// funds at the cutover (acctCutoverItems of kind 'undeposited') to the bank, in the item's fund.
// Each can be in one standing deposit only, like a gift.
// Each Undeposited line carries its gift's donationId, so the gift poster can tell what a
// deposited gift still has waiting if B1 changes it later (see giftPoster.ts).

export interface DepositInput {
  churchId: string;
  id?: string;
  depositedOn: string;
  bankAccountId: string;
  memo?: string | null;
  createdBy: string;
  /** B1 gifts in this deposit, usually one batch (the caller reads the batch's gift ids from B1). */
  gifts?: { donationIds: string[]; donationBatchId?: string | null }[];
  other?: { accountId: string; fundId: string; amountCents: number; memo?: string | null }[];
  /** Ids of opening undeposited cutover items (cash and checks on hand at the cutover) in this deposit. */
  cutoverItems?: string[];
  /** Today where the church is (YYYY-MM-DD). When given, a deposit dated after it is refused. */
  today?: string;
}

export interface DepositResult {
  deposit: AcctDepositsTable;
  items: AcctDepositItemsTable[];
  posted: PostedEntry;
  alreadyRecorded: boolean;
}

export async function recordDeposit(db: Kysely<AccountingDatabase>, input: DepositInput): Promise<DepositResult> {
  checkOptionalId(input.id, "id");
  checkDate(input.depositedOn, "depositedOn");
  if (input.today && input.depositedOn > input.today) fail("IN_THE_FUTURE", "a deposit can't be dated after today");
  const memo = text(input.memo, 500, "memo");
  const giftGroups = input.gifts ?? [];
  const other = input.other ?? [];
  const allGiftIds = giftGroups.flatMap((g) => g.donationIds);
  const cutoverIds = input.cutoverItems ?? [];
  for (const id of cutoverIds) if (!ID.test(id)) fail("BAD_ID", "cutover item ids are 11 characters");
  if (new Set(cutoverIds).size !== cutoverIds.length) fail("DUPLICATE_ITEM", "a cutover item is listed twice in this deposit");
  if (cutoverIds.length > 500) fail("BAD_INPUT", "that's too many items for one deposit");
  if (!allGiftIds.length && !other.length && !cutoverIds.length) fail("NOTHING_TO_DEPOSIT", "add gifts or other items to the deposit");
  if (allGiftIds.length > 2000 || other.length > 200) fail("BAD_INPUT", "that's too many items for one deposit");
  for (const id of allGiftIds) if (!ID.test(id)) fail("BAD_ID", "donation ids are 11 characters");
  if (new Set(allGiftIds).size !== allGiftIds.length) fail("DUPLICATE_GIFT", "a gift is listed twice in this deposit");
  for (const g of giftGroups) if (g.donationBatchId != null && !ID.test(g.donationBatchId)) fail("BAD_ID", "donationBatchId is 11 characters");
  other.forEach((o, i) => checkCents(o.amountCents, `other item ${i + 1}`));

  return db.transaction().execute(async (trx) => {
    await lockChurch(trx, input.churchId);
    if (input.id) {
      const existing = await trx.selectFrom("acctDeposits").selectAll().where("id", "=", input.id).executeTakeFirst();
      if (existing) {
        const items = await trx.selectFrom("acctDepositItems").selectAll().where("depositId", "=", existing.id).execute();
        const gifts = await trx.selectFrom("acctDepositedGifts").select("donationId").where("depositId", "=", existing.id).execute();
        const key = (o: { accountId: string; fundId: string; amountCents: number | string; memo?: string | null }) =>
          [o.accountId, o.fundId, Number(o.amountCents), o.memo ?? ""].join("|");
        const sameOther = JSON.stringify(items.filter((i) => i.kind === "other").map(key).sort())
          === JSON.stringify(other.map((o) => key({ ...o, memo: text(o.memo, 500, "memo") })).sort());
        const sameGifts = JSON.stringify(gifts.map((g) => g.donationId).sort()) === JSON.stringify([...allGiftIds].sort());
        const cut = await trx.selectFrom("acctDepositedCutoverItems").select("cutoverItemId").where("depositId", "=", existing.id).execute();
        const sameCutover = JSON.stringify(cut.map((c) => c.cutoverItemId).sort()) === JSON.stringify([...cutoverIds].sort());
        if (existing.churchId !== input.churchId || existing.bankAccountId !== input.bankAccountId || existing.depositedOn !== input.depositedOn
          || (existing.memo ?? null) !== memo || !sameOther || !sameGifts || !sameCutover) {
          fail("IDEMPOTENCY_CONFLICT", "this deposit was already recorded with different details");
        }
        const entry = await trx.selectFrom("acctJournalEntries").selectAll().where("id", "=", existing.entryId).executeTakeFirstOrThrow();
        const lines = await trx.selectFrom("acctJournalLines").selectAll().where("entryId", "=", existing.entryId).orderBy("lineNo").execute();
        return { deposit: existing, items, posted: { entry, lines, alreadyPosted: true }, alreadyRecorded: true };
      }
    }
    const id = input.id ?? newId();
    const account = await getAccounts(trx, input.churchId, [input.bankAccountId, ...other.map((o) => o.accountId)]);
    const fund = await getFunds(trx, input.churchId, other.map((o) => o.fundId));
    const bank = account(input.bankAccountId, "deposited into");
    if (bank.type !== "asset" || bank.systemRole) fail("BAD_ACCOUNT", `${bank.name} isn't a bank account money can be deposited into`);
    const undeposited = await roleAccount(trx, input.churchId, "undeposited_funds");

    const items: AcctDepositItemsTable[] = [];
    const ledger: LineInput[] = [];
    const bankPerFund = new Map<string, bigint>();
    const addToBank = (fundId: string, cents: bigint) => bankPerFund.set(fundId, (bankPerFund.get(fundId) ?? 0n) + cents);

    // Gifts: what the ledger holds in Undeposited funds for each gift, fund by fund.
    if (allGiftIds.length) {
      const already = await trx.selectFrom("acctDepositedGifts").select(["donationId", "depositId"])
        .where("churchId", "=", input.churchId).where("activeDonationId", "in", allGiftIds).execute();
      if (already.length) fail("ALREADY_DEPOSITED", `${already.length} of these gifts are already in another deposit (gift ${already[0].donationId})`);
      for (const g of giftGroups) {
        if (!g.donationIds.length) continue;
        const held = await trx.selectFrom("acctJournalLines").select(["donationId", "fundId", (eb) => eb.fn.sum<string>("amountCents").as("s")])
          .where("churchId", "=", input.churchId).where("accountId", "=", undeposited.id).where("donationId", "in", g.donationIds)
          .groupBy(["donationId", "fundId"]).execute();
        const perGift = new Map<string, bigint>();
        const perFund = new Map<string, bigint>();
        for (const h of held) {
          const cents = BigInt(h.s);
          perGift.set(h.donationId!, (perGift.get(h.donationId!) ?? 0n) + cents);
          if (cents === 0n) continue;
          perFund.set(h.fundId, (perFund.get(h.fundId) ?? 0n) + cents);
          ledger.push({ accountId: undeposited.id, fundId: h.fundId, amountCents: -Number(cents), donationId: h.donationId, memo: g.donationBatchId ? `Batch ${g.donationBatchId}` : "Gifts" });
        }
        const missing = g.donationIds.filter((d) => (perGift.get(d) ?? 0n) <= 0n);
        if (missing.length) {
          fail("NOT_UNDEPOSITED", `${missing.length} gift(s) aren't waiting in Undeposited funds (gift ${missing[0]}): online gifts reach the bank through Stripe payouts, and a gift must be posted before it's deposited`);
        }
        for (const [fundId, cents] of perFund) {
          if (cents === 0n) continue;
          addToBank(fundId, cents);
          items.push({ id: newId(), churchId: input.churchId, depositId: id, kind: "gifts", donationBatchId: g.donationBatchId ?? null, accountId: undeposited.id, fundId, amountCents: Number(cents), memo: null });
        }
      }
    }

    // Opening cash and checks: each item's amount, from Undeposited funds in its fund.
    if (cutoverIds.length) {
      const already = await trx.selectFrom("acctDepositedCutoverItems").select(["cutoverItemId"])
        .where("churchId", "=", input.churchId).where("activeCutoverItemId", "in", cutoverIds).execute();
      if (already.length) fail("ALREADY_DEPOSITED", `${already.length} of these cutover items are already in another deposit (item ${already[0].cutoverItemId})`);
      const found = await trx.selectFrom("acctCutoverItems").selectAll().where("churchId", "=", input.churchId).where("id", "in", cutoverIds).execute();
      const byId = new Map(found.map((x) => [x.id, x]));
      for (const cid of cutoverIds) {
        const it = byId.get(cid);
        if (!it) fail("UNKNOWN_ITEM", `cutover item ${cid} isn't one of this church's`);
        if (it.kind !== "undeposited" || it.accountId !== undeposited.id) fail("BAD_ITEM", `cutover item ${cid} isn't undeposited cash or checks`);
        const reversed = await trx.selectFrom("acctJournalEntries").select("id").where("reversesEntryId", "=", it.entryId).executeTakeFirst();
        if (reversed) fail("BAD_ITEM", `cutover item ${cid} belongs to opening balances that were reversed`);
        const fundId = it.fundId!;
        const cents = BigInt(it.amountCents);
        ledger.push({ accountId: undeposited.id, fundId, amountCents: -Number(cents), memo: (it.payeeOrMemo ?? "Opening undeposited cash and checks").slice(0, 500) });
        addToBank(fundId, cents);
        items.push({ id: newId(), churchId: input.churchId, depositId: id, kind: "cutover", donationBatchId: null, accountId: undeposited.id, fundId, amountCents: Number(cents), memo: it.payeeOrMemo ?? null });
      }
    }

    other.forEach((o, i) => {
      const a = account(o.accountId, `other item ${i + 1}`);
      fund(o.fundId, `other item ${i + 1}`);
      if (a.systemRole || a.id === bank.id || a.type === "net_assets") {
        fail("BAD_ACCOUNT", `other item ${i + 1}: ${a.name} can't be used here; gifts come in through their batch`);
      }
      const itemMemo = text(o.memo, 500, `other item ${i + 1} memo`);
      ledger.push({ accountId: a.id, fundId: o.fundId, amountCents: -o.amountCents, memo: itemMemo });
      addToBank(o.fundId, BigInt(o.amountCents));
      items.push({ id: newId(), churchId: input.churchId, depositId: id, kind: "other", donationBatchId: null, accountId: a.id, fundId: o.fundId, amountCents: o.amountCents, memo: itemMemo });
    });

    let total = 0n;
    for (const [fundId, cents] of bankPerFund) {
      total += cents;
      if (cents !== 0n) ledger.push({ accountId: bank.id, fundId, amountCents: Number(cents), memo: "Deposit" });
    }
    if (total <= 0n) fail("BAD_AMOUNT", "the deposit must add up to more than zero");

    const posted = await postEntryInTransaction(trx, {
      churchId: input.churchId, entryDate: input.depositedOn, sourceType: "deposit", sourceId: id,
      idempotencyKey: `deposit:${id}`, postedBy: input.createdBy, memo, lines: ledger,
    });
    const deposit: AcctDepositsTable = {
      id, churchId: input.churchId, depositedOn: posted.entry.entryDate, bankAccountId: bank.id, memo, totalCents: Number(total),
      entryId: posted.entry.id, createdBy: text(input.createdBy, 100, "createdBy", true)!, createdAt: nowUtc(), voidEntryId: null, voidReason: null,
    };
    await trx.insertInto("acctDeposits").values(deposit).execute();
    await trx.insertInto("acctDepositItems").values(items).execute();
    if (allGiftIds.length) {
      await trx.insertInto("acctDepositedGifts")
        .values(allGiftIds.map((donationId) => ({ id: newId(), churchId: input.churchId, depositId: id, donationId, activeDonationId: donationId })))
        .execute();
    }
    if (cutoverIds.length) {
      await trx.insertInto("acctDepositedCutoverItems")
        .values(cutoverIds.map((cutoverItemId) => ({ id: newId(), churchId: input.churchId, depositId: id, cutoverItemId, activeCutoverItemId: cutoverItemId })))
        .execute();
    }
    return { deposit, items, posted, alreadyRecorded: false };
  });
}

/**
 * Void a deposit (e.g. entered twice): reverses it, and any corrections the gift poster made
 * for its gifts since, and frees its gifts for another deposit.
 */
export async function voidDeposit(db: Kysely<AccountingDatabase>, input: { churchId: string; id: string; voidOn?: string; reason: string; voidedBy: string }) {
  return db.transaction().execute(async (trx) => {
    const reversal = await voidRecord(trx, "acctDeposits", input);
    const adjustments = await trx.selectFrom("acctJournalEntries as e").select(["e.id", "e.entryDate"])
      .where("e.churchId", "=", input.churchId).where("e.sourceType", "=", "deposit_adjust").where("e.sourceId", "=", input.id)
      .where((eb) => eb.not(eb.exists(eb.selectFrom("acctJournalEntries as r").select("r.id").whereRef("r.reversesEntryId", "=", "e.id"))))
      .orderBy("e.entryNumber").execute();
    for (const a of adjustments) {
      await reverseEntryInTransaction(trx, {
        churchId: input.churchId, entryId: a.id, entryDate: input.voidOn && input.voidOn >= a.entryDate ? input.voidOn : undefined, postedBy: input.voidedBy,
        memo: `Void deposit: ${input.reason}`.slice(0, 500), idempotencyKey: `reversal:${a.id}`,
      });
    }
    await trx.updateTable("acctDepositedGifts").set({ activeDonationId: null })
      .where("churchId", "=", input.churchId).where("depositId", "=", input.id).execute();
    await trx.updateTable("acctDepositedCutoverItems").set({ activeCutoverItemId: null })
      .where("churchId", "=", input.churchId).where("depositId", "=", input.id).execute();
    return reversal;
  });
}
