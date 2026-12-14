// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { Kysely, Transaction } from "kysely";
import type { AccountingDatabase, AcctReleasesTable, AcctTransfersTable } from "../db/types.js";
import { newId } from "../ids.js";
import { nowUtc } from "../dates.js";
import { postEntryInTransaction, type PostedEntry } from "../posting/PostingService.js";
import { checkCents, checkDate, checkOptionalId, dollars, fail, fundBalance, getAccounts, getFunds, lockChurch, roleAccount, text, voidRecord } from "./common.js";

// Transfers (acctTransfers) and releases from restriction (acctReleases).
//
// Every entry balances inside each fund, so money changing funds goes through a net-assets
// account on both sides, which also makes it show separately on the activity report:
//
// Board moves $5,000 from General into the Building reserve (money stays in Checking):
//   General:  Dr Transfers between funds 5,000 / Cr Checking 5,000
//   Reserve:  Dr Checking 5,000 / Cr Transfers between funds 5,000
// Checking to savings, or paying the church credit card, stays in one fund:
//   Dr Savings (or Church credit card) / Cr Checking.
// A time-restricted fund passes its release date, $800 left in Checking (only settled money is released):
//   VBS 2027: Dr Released from restriction 800 / Cr Checking 800
//   General:  Dr Checking 800 / Cr Released from restriction 800
//
// Donor-restricted money never moves to another fund by transfer: it is released (purpose met
// or time passed), or stays where the donor put it.

export interface TransferInput {
  churchId: string;
  id?: string;
  movedOn: string;
  fromAccountId: string;
  fromFundId: string;
  toAccountId: string;
  toFundId: string;
  amountCents: number;
  reason: string;
  createdBy: string;
}

export async function recordTransfer(db: Kysely<AccountingDatabase>, input: TransferInput): Promise<{ transfer: AcctTransfersTable; posted: PostedEntry; alreadyRecorded: boolean }> {
  checkOptionalId(input.id, "id");
  checkDate(input.movedOn, "movedOn");
  checkCents(input.amountCents, "amount", { positive: true });
  const reason = text(input.reason, 500, "reason", true)!;
  if (input.fromAccountId === input.toAccountId && input.fromFundId === input.toFundId) fail("BAD_INPUT", "a transfer needs a different account or fund on each side");

  return db.transaction().execute(async (trx) => {
    await lockChurch(trx, input.churchId);
    if (input.id) {
      const existing = await trx.selectFrom("acctTransfers").selectAll().where("id", "=", input.id).executeTakeFirst();
      if (existing) {
        const same = existing.churchId === input.churchId && existing.fromAccountId === input.fromAccountId && existing.toAccountId === input.toAccountId
          && existing.fromFundId === input.fromFundId && existing.toFundId === input.toFundId && Number(existing.amountCents) === input.amountCents;
        if (!same) fail("IDEMPOTENCY_CONFLICT", "this transfer was already recorded with different details");
        return { transfer: existing, posted: await loadPosted(trx, existing.entryId), alreadyRecorded: true };
      }
    }
    const id = input.id ?? newId();
    const account = await getAccounts(trx, input.churchId, [input.fromAccountId, input.toAccountId]);
    const fund = await getFunds(trx, input.churchId, [input.fromFundId, input.toFundId]);
    const from = account(input.fromAccountId, "from");
    const to = account(input.toAccountId, "to");
    const fromFund = fund(input.fromFundId, "from fund");
    const toFund = fund(input.toFundId, "to fund");
    for (const a of [from, to]) {
      if ((a.type !== "asset" && a.type !== "liability") || a.systemRole) {
        fail("BAD_ACCOUNT", `${a.name} can't be used in a transfer: use bank, cash, savings or credit card accounts (deposits and Stripe payouts have their own forms)`);
      }
    }

    let lines;
    const amount = input.amountCents;
    if (fromFund.id === toFund.id) {
      lines = [
        { accountId: to.id, fundId: toFund.id, amountCents: amount, memo: reason },
        { accountId: from.id, fundId: fromFund.id, amountCents: -amount, memo: reason },
      ];
    } else {
      if (fromFund.restriction !== "without_donor" || toFund.restriction !== "without_donor") {
        fail("RESTRICTED_FUND", "donor-restricted money can't be transferred to another fund: release it when its purpose is met or its date passes");
      }
      if (from.type !== "asset" || to.type !== "asset") fail("BAD_ACCOUNT", "moving money between funds needs a bank or cash account on both sides");
      const has = await fundBalance(trx, input.churchId, from.id, fromFund.id);
      if (has < BigInt(amount)) fail("NOT_ENOUGH", `${fromFund.name} has ${dollars(has)} in ${from.name}, less than ${dollars(amount)}`);
      const via = await roleAccount(trx, input.churchId, "fund_transfers");
      lines = [
        { accountId: via.id, fundId: fromFund.id, amountCents: amount, memo: `To ${toFund.name}` },
        { accountId: from.id, fundId: fromFund.id, amountCents: -amount, memo: reason },
        { accountId: to.id, fundId: toFund.id, amountCents: amount, memo: reason },
        { accountId: via.id, fundId: toFund.id, amountCents: -amount, memo: `From ${fromFund.name}` },
      ];
    }
    const posted = await postEntryInTransaction(trx, {
      churchId: input.churchId, entryDate: input.movedOn, sourceType: "transfer", sourceId: id,
      idempotencyKey: `transfer:${id}`, postedBy: input.createdBy, memo: reason, lines,
    });
    const transfer: AcctTransfersTable = {
      id, churchId: input.churchId, movedOn: posted.entry.entryDate, fromAccountId: from.id, fromFundId: fromFund.id,
      toAccountId: to.id, toFundId: toFund.id, amountCents: amount, reason, entryId: posted.entry.id,
      createdBy: text(input.createdBy, 100, "createdBy", true)!, createdAt: nowUtc(), voidEntryId: null, voidReason: null,
    };
    await trx.insertInto("acctTransfers").values(transfer).execute();
    return { transfer, posted, alreadyRecorded: false };
  });
}

export async function voidTransfer(db: Kysely<AccountingDatabase>, input: { churchId: string; id: string; voidOn?: string; reason: string; voidedBy: string }) {
  return db.transaction().execute((trx) => voidRecord(trx, "acctTransfers", input));
}

async function loadPosted(trx: Transaction<AccountingDatabase>, entryId: string): Promise<PostedEntry> {
  const entry = await trx.selectFrom("acctJournalEntries").selectAll().where("id", "=", entryId).executeTakeFirstOrThrow();
  const lines = await trx.selectFrom("acctJournalLines").selectAll().where("entryId", "=", entryId).orderBy("lineNo").execute();
  return { entry, lines, alreadyPosted: true };
}

// Releases only take money that has settled: what a fund holds in the church's own bank, cash
// and card accounts (no system role). Money still on its way (Undeposited funds, the Stripe
// balance) is released once it lands, so it can never be released twice: a gift released while
// in Undeposited funds would otherwise be released again when its deposit brings it to the bank
// (deposits move gifts fund by fund).

type Holding = { accountId: string; cents: bigint };

/** What a fund holds in each settled account (asset or liability, no system role), nonzero only. */
async function settledHoldings(trx: Transaction<AccountingDatabase>, churchId: string, fundId: string): Promise<Holding[]> {
  const rows = await trx.selectFrom("acctJournalLines as l").innerJoin("acctAccounts as a", "a.id", "l.accountId")
    .select(["l.accountId", (eb) => eb.fn.sum<string>("l.amountCents").as("s")])
    .where("l.churchId", "=", churchId).where("l.fundId", "=", fundId)
    .where("a.type", "in", ["asset", "liability"]).where("a.systemRole", "is", null)
    .groupBy("l.accountId").orderBy("l.accountId").execute();
  return rows.map((r) => ({ accountId: r.accountId, cents: BigInt(r.s) })).filter((h) => h.cents !== 0n);
}

const sum = (hs: Holding[]) => hs.reduce((s, h) => s + h.cents, 0n);

async function postRelease(
  trx: Transaction<AccountingDatabase>,
  input: { churchId: string; id: string; releasedOn: string; fund: { id: string; name: string }; parts: Holding[]; kind: "purpose_met" | "time_passed"; reason: string; createdBy: string },
  generalFundId: string,
): Promise<{ release: AcctReleasesTable; posted: PostedEntry }> {
  const total = sum(input.parts);
  if (total <= 0n) fail("NOT_ENOUGH", `${input.fund.name} has nothing to release`);
  const via = await roleAccount(trx, input.churchId, "restriction_releases");
  const posted = await postEntryInTransaction(trx, {
    churchId: input.churchId, entryDate: input.releasedOn, sourceType: "release", sourceId: input.id,
    idempotencyKey: `release:${input.id}`, postedBy: input.createdBy, memo: input.reason,
    lines: [
      { accountId: via.id, fundId: input.fund.id, amountCents: Number(total), memo: "Released to General" },
      ...input.parts.flatMap((p) => [
        { accountId: p.accountId, fundId: input.fund.id, amountCents: -Number(p.cents), memo: input.reason },
        { accountId: p.accountId, fundId: generalFundId, amountCents: Number(p.cents), memo: input.reason },
      ]),
      { accountId: via.id, fundId: generalFundId, amountCents: -Number(total), memo: `Released from ${input.fund.name}` },
    ],
  });
  const release: AcctReleasesTable = {
    id: input.id, churchId: input.churchId, releasedOn: posted.entry.entryDate, fundId: input.fund.id, kind: input.kind, amountCents: Number(total),
    reason: input.reason, entryId: posted.entry.id, createdBy: text(input.createdBy, 100, "createdBy", true)!, createdAt: nowUtc(), voidEntryId: null, voidReason: null,
  };
  await trx.insertInto("acctReleases").values(release).execute();
  return { release, posted };
}

/**
 * The treasurer marks a restricted fund's purpose met (e.g. the mission trip happened): that much
 * of its money, from one bank or cash account, becomes General's. The fund must hold it in that
 * account and, after what it owes on cards is counted, overall.
 */
export async function releaseRestriction(db: Kysely<AccountingDatabase>, input: {
  churchId: string; id?: string; releasedOn: string; fundId: string; accountId: string; amountCents: number; reason: string; createdBy: string;
}) {
  checkOptionalId(input.id, "id");
  checkDate(input.releasedOn, "releasedOn");
  checkCents(input.amountCents, "amount", { positive: true });
  const reason = text(input.reason, 500, "reason", true)!;
  return db.transaction().execute(async (trx) => {
    const settings = await lockChurch(trx, input.churchId);
    if (input.id) {
      const existing = await trx.selectFrom("acctReleases").selectAll().where("id", "=", input.id).executeTakeFirst();
      if (existing) {
        if (existing.churchId !== input.churchId || existing.fundId !== input.fundId || existing.kind !== "purpose_met" || Number(existing.amountCents) !== input.amountCents) {
          fail("IDEMPOTENCY_CONFLICT", "this release was already recorded with different details");
        }
        return { release: existing, posted: await loadPosted(trx, existing.entryId) };
      }
    }
    const a = (await getAccounts(trx, input.churchId, [input.accountId]))(input.accountId, "released from");
    const f = (await getFunds(trx, input.churchId, [input.fundId]))(input.fundId, "fund");
    if (f.restriction !== "with_donor") fail("NOT_RESTRICTED", `${f.name} isn't donor-restricted, so there's nothing to release`);
    if (a.type !== "asset" || a.systemRole) {
      fail("BAD_ACCOUNT", `${a.name} isn't a bank or cash account: money in Undeposited funds or the Stripe balance is released once it reaches the bank`);
    }
    const holdings = await settledHoldings(trx, input.churchId, f.id);
    const inAccount = holdings.find((h) => h.accountId === a.id)?.cents ?? 0n;
    if (inAccount < BigInt(input.amountCents)) fail("NOT_ENOUGH", `${f.name} has ${dollars(inAccount)} in ${a.name}, less than ${dollars(input.amountCents)}`);
    const net = sum(holdings);
    if (net < BigInt(input.amountCents)) fail("NOT_ENOUGH", `${f.name} has ${dollars(net)} in all after what it owes, less than ${dollars(input.amountCents)}`);
    return postRelease(trx, {
      churchId: input.churchId, id: input.id ?? newId(), releasedOn: input.releasedOn, fund: f,
      parts: [{ accountId: a.id, cents: BigInt(input.amountCents) }], kind: "purpose_met", reason, createdBy: input.createdBy,
    }, settings.generalFundId);
  });
}

/**
 * Run daily: every donor-restricted fund whose release date has come releases what it holds in
 * settled accounts, in one entry per fund, card balances it owes included (they become
 * General's to pay). A fund that owes more than it holds waits. Money still on its way is
 * released on a later run, once deposited.
 *
 * A treasurer who voids an automatic release is saying it was wrong, so the fund isn't released
 * again by itself until its release date is moved past the voided release.
 */
export async function releaseDueFunds(db: Kysely<AccountingDatabase>, input: { churchId: string; today: string; createdBy?: string }) {
  checkDate(input.today, "today");
  return db.transaction().execute(async (trx) => {
    const settings = await lockChurch(trx, input.churchId);
    const due = await trx.selectFrom("acctFunds").selectAll().where("churchId", "=", input.churchId)
      .where("restriction", "=", "with_donor").where("active", "=", 1).where("releaseDate", "<=", input.today).orderBy("id").execute();
    const out: AcctReleasesTable[] = [];
    for (const f of due) {
      const voided = await trx.selectFrom("acctReleases").select("id")
        .where("churchId", "=", input.churchId).where("fundId", "=", f.id).where("kind", "=", "time_passed")
        .where("voidEntryId", "is not", null).where("releasedOn", ">=", f.releaseDate!).executeTakeFirst();
      if (voided) continue;
      const holdings = await settledHoldings(trx, input.churchId, f.id);
      if (sum(holdings) <= 0n) continue;
      // Money in a switched-off account can't be posted to: leave the whole fund for the
      // treasurer rather than release part of it (or stop every other fund's release).
      const inactive = await trx.selectFrom("acctAccounts").select("id").where("churchId", "=", input.churchId)
        .where("id", "in", holdings.map((h) => h.accountId)).where("active", "=", 0).executeTakeFirst();
      if (inactive) continue;
      const { release } = await postRelease(trx, {
        churchId: input.churchId, id: newId(), releasedOn: input.today, fund: f, parts: holdings, kind: "time_passed",
        reason: `${f.name}: restriction ended ${f.releaseDate}`.slice(0, 500), createdBy: input.createdBy ?? "release schedule",
      }, settings.generalFundId);
      out.push(release);
    }
    return out;
  });
}

export async function voidRelease(db: Kysely<AccountingDatabase>, input: { churchId: string; id: string; voidOn?: string; reason: string; voidedBy: string }) {
  return db.transaction().execute((trx) => voidRecord(trx, "acctReleases", input));
}
