// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { Kysely, Transaction } from "kysely";
import type { AccountingDatabase, AcctCutoverItemsTable, AcctPayoutsTable, AcctStripeAccountsTable, AcctStripeBalanceTxnsTable, PayoutPostStatus, StripeTxnStatus } from "../db/types.js";
import { newId } from "../ids.js";
import { addDays, nowUtc } from "../dates.js";
import { postEntryInTransaction, reverseEntryInTransaction, type LineInput } from "../posting/PostingService.js";
import { dollars, fail, ID, lockChurch, roleAccount, text } from "../money/common.js";
import { autoMatchInTransaction } from "../bank/bank.js";
import {
  checkCurrency, checkStripeCents, checkStripeId, checkUnix, churchDay, dayStartUtc, splitFees, spread, txnKind, unixToUtc, utcToMs,
  type StripeApplicationFeeRefundInput, type StripeBalanceTransactionInput, type StripePayoutInput, type TxnKind,
} from "./stripeObjects.js";

// The Stripe poster ("Stripe (each church's connected account)" in docs/fund-accounting-data-model.md).
//
// B1's gift records post each online gift itself (gift poster). Everything Stripe does afterwards
// posts from Stripe's own records, here: fees, refunds, our fee coming back, disputes, payouts,
// and activity no B1 gift explains. Each Stripe object is mirrored once, keyed by its Stripe id,
// and posted once; amounts are always Stripe's, never recomputed.
//
// Ingest is safe to repeat and in any order. Every ingest records the object, then tries to post
// it and anything of the church's that was waiting:
//   - the same object twice changes nothing (the mirror row exists, and entries are keyed
//     stripe_txn:<txn id>:<version> and payout:<po id>); the same
//     id with different amounts is refused, since Stripe never changes them;
//   - something whose dependency hasn't arrived waits, with the reason saved: a refund or dispute
//     before its charge, a refund whose gift the gift poster hasn't posted yet, a payout before
//     all its balance transactions have arrived and posted. A refund or payout still waiting
//     after GIFT_WAIT_MS posts anyway, with the part it can't place in Unassigned Stripe activity
//     (or General, for a payout), so money is never missing from the Stripe balance;
//   - a charge B1 has no gift for waits UNASSIGNED_AFTER_MS (B1 records gifts from its own
//     webhook within seconds), then posts to Unassigned Stripe activity. If B1's gift turns up
//     later (runStripePoster rechecks for RECHECK_DAYS), the charge and the refunds and disputes
//     that followed it are reposted against the gift: the old entry is reversed and a new
//     version posted, so the gift is never counted twice.
// Our fee coming back: Stripe lists it on the church's account as an adjustment with reporting
// category "fee" whose source is the original charge (ch_ or py_), with no fr_ id (seen in the
// sandbox, Dec 13); possibly elsewhere as an application_fee_refund balance transaction. That
// church-side balance transaction is what moves the church's Stripe balance and what a payout
// contains, so it is the one thing posted (Dr Stripe balance, Cr Platform fees, in General).
// The platform's own application-fee refund (fr_, from application_fee.refunded) is recorded
// only as confirmation and never posted: stripeBalanceCheck compares, charge by charge, what the
// platform says it returned with what the church's account shows, and month close warns when
// they differ. Matching by charge totals, not one-to-one, keeps it right when one charge has
// several (a $0.19 then a $4.81 return) arriving in any order.
//
// An adjustment that arrives without its reporting category waits GIFT_WAIT_MS, then posts to
// Unassigned Stripe activity; when a later copy fills the category in (dispute, or our fee
// coming back), it is reposted as that, the same way a charge is reposted against its gift.
//
// Dates are the church's calendar date of Stripe's `created` time. Activity created before the
// account's goLiveAt is mirrored but not posted: the opening balances hold it. Entries dated in a
// closed month post on the first open day, like every automatic posting.

type Db = Kysely<AccountingDatabase>;
type Trx = Transaction<AccountingDatabase>;

/** The poster's window into B1: which gift, if any, a Stripe charge is. */
export interface StripeGiftLookup {
  /**
   * The B1 donation id for a charge (B1 keeps the PaymentIntent id, or the invoice id for
   * recurring gifts, in donations.transactionId), or null when B1 has none. Throw on a read
   * error: the charge then waits instead of being taken as "no gift".
   */
  donationForCharge(churchId: string, charge: { chargeId: string; paymentIntentId: string | null; invoiceId: string | null }): Promise<string | null>;
}

export const UNASSIGNED_AFTER_MS = 60 * 60_000;
export const GIFT_WAIT_MS = 24 * 60 * 60_000;
export const RECHECK_DAYS = 35;
export const OPENING_MEMO = "From the opening Stripe balance";
const POSTED_BY = "stripe poster";
const MISMATCH_ALERT = "stripe_payout_mismatch";
const REPOST_ALERT = "stripe_repost_after_payout";
const PAYOUT_RANK: Record<string, number> = { pending: 0, in_transit: 1, paid: 2, failed: 3, canceled: 3 };
const PAYOUT_ENDED = new Set(["failed", "canceled"]);

const msg = (err: unknown) => String(err instanceof Error ? err.message : err).slice(0, 300);
const ago = (now: Date, ms: number) => new Date(now.getTime() - ms).toISOString().replace("T", " ").slice(0, 23);

// ---------------------------------------------------------------------------------------------
// Linking the church's connected account

/**
 * Link a church to its Stripe connected account, once its opening balances are in. goLiveAt, the
 * moment the ledger takes over from the opening balances, is always the end of the cutover day
 * where the church is (the next local midnight): Stripe activity before it is in the opening
 * Stripe balance, activity after it posts here, so nothing is lost or counted twice. It can't be
 * moved afterwards. payoutBankAccountId is the bank account Stripe pays into.
 */
export async function connectStripeAccount(db: Db, input: {
  churchId: string; stripeAccountId: string; payoutBankAccountId?: string | null; createdBy: string;
}) {
  const stripeAccountId = checkStripeId(input.stripeAccountId, "stripeAccountId", true)!;
  const createdBy = text(input.createdBy, 100, "createdBy", true)!;
  return db.transaction().execute(async (trx) => {
    const settings = await lockChurch(trx, input.churchId);
    if (!settings.cutoverDate) fail("NO_CUTOVER", "enter the opening balances (with the cutover date) before linking Stripe");
    const goLiveAt = dayStartUtc(addDays(settings.cutoverDate, 1), settings.timeZone);
    const existing = await trx.selectFrom("acctStripeAccounts").selectAll()
      .where((eb) => eb.or([eb("churchId", "=", input.churchId), eb("stripeAccountId", "=", stripeAccountId)])).executeTakeFirst();
    if (existing) fail("ALREADY_LINKED", existing.churchId === input.churchId ? "this church already has a Stripe account linked" : "that Stripe account is linked to another church");
    if (input.payoutBankAccountId) await checkBank(trx, input.churchId, input.payoutBankAccountId);
    const row: AcctStripeAccountsTable = {
      id: newId(), churchId: input.churchId, stripeAccountId, goLiveAt, payoutBankAccountId: input.payoutBankAccountId ?? null, createdBy, createdAt: nowUtc(),
    };
    await trx.insertInto("acctStripeAccounts").values(row).execute();
    return row;
  });
}

async function checkBank(trx: Trx, churchId: string, bankAccountId: string) {
  if (!ID.test(bankAccountId)) fail("BAD_ID", "bankAccountId must be an 11-character id");
  const b = await trx.selectFrom("acctBankAccounts").select(["id", "active"]).where("churchId", "=", churchId).where("id", "=", bankAccountId).executeTakeFirst();
  if (!b) fail("NOT_FOUND", "no such bank account for this church");
  if (!Number(b.active)) fail("INACTIVE_ACCOUNT", "that bank account is switched off");
}

/** Choose (or change) the bank account Stripe pays into. Payouts already posted stay where they are. */
export async function setPayoutBankAccount(db: Db, input: { churchId: string; bankAccountId: string }) {
  await db.transaction().execute(async (trx) => {
    await lockChurch(trx, input.churchId);
    await checkBank(trx, input.churchId, input.bankAccountId);
    const r = await trx.updateTable("acctStripeAccounts").set({ payoutBankAccountId: input.bankAccountId }).where("churchId", "=", input.churchId).executeTakeFirst();
    if (!Number(r.numUpdatedRows)) fail("NOT_LINKED", "this church has no Stripe account linked");
  });
}

async function accountFor(db: Db | Trx, stripeAccountId: string) {
  return db.selectFrom("acctStripeAccounts").selectAll().where("stripeAccountId", "=", stripeAccountId).executeTakeFirst();
}

// ---------------------------------------------------------------------------------------------
// Ingest

export interface IngestResult {
  /** "skipped" when the Stripe account isn't linked to a church with accounting. */
  status: StripeTxnStatus | PayoutPostStatus | "skipped";
  entryId: string | null;
  problem: string | null;
}

type TxnFacts = Omit<AcctStripeBalanceTxnsTable, "id" | "status" | "basis" | "donationId" | "version" | "entryId" | "problem" | "ingestedAt" | "updatedAt">;
const FROZEN: (keyof TxnFacts)[] = ["churchId", "origin", "type", "sourceId", "currency", "amountCents", "feeCents",
  "stripeFeeCents", "applicationFeeCents", "netCents", "createdAt"];
// A webhook's copy can lack these; the sync's full copy fills them in, once.
const FILL_ONCE = ["chargeId", "paymentIntentId", "invoiceId", "payoutId", "reportingCategory", "availableOn"] as const;

/** Record a Stripe object in the mirror once. The same id with different facts is refused. */
async function recordTxn(db: Db, facts: TxnFacts): Promise<string> {
  const at = nowUtc();
  await db.insertInto("acctStripeBalanceTxns").ignore().values({
    ...facts, id: newId(), status: "waiting", basis: null, donationId: null, version: 0, entryId: null, problem: null, ingestedAt: at, updatedAt: at,
  }).execute();
  const row = await db.selectFrom("acctStripeBalanceTxns").selectAll().where("stripeTxnId", "=", facts.stripeTxnId).executeTakeFirst();
  if (!row) fail("STRIPE_NOT_RECORDED", `${facts.stripeTxnId} could not be recorded`);
  for (const k of FROZEN) {
    const a = row[k], b = facts[k];
    if (typeof b === "number" ? Number(a) !== b : (a ?? null) !== (b ?? null)) {
      fail("STRIPE_MISMATCH", `${facts.stripeTxnId} was recorded with ${k} ${JSON.stringify(a)}, now ${JSON.stringify(b)}; Stripe never changes these`);
    }
  }
  const fill: Partial<Record<(typeof FILL_ONCE)[number], string>> = {};
  for (const k of FILL_ONCE) {
    const v = facts[k];
    if (!v) continue;
    if (row[k] && row[k] !== v) fail("STRIPE_MISMATCH", `${facts.stripeTxnId} was recorded with ${k} ${row[k]}, now ${v}`);
    if (!row[k]) fill[k] = v;
  }
  if (Object.keys(fill).length) {
    await db.updateTable("acctStripeBalanceTxns").set({ ...fill, updatedAt: nowUtc() }).where("id", "=", row.id).execute();
  }
  return row.id;
}

async function txnResult(db: Db, id: string): Promise<IngestResult> {
  const r = await db.selectFrom("acctStripeBalanceTxns").select(["status", "entryId", "problem"]).where("id", "=", id).executeTakeFirstOrThrow();
  return { status: r.status, entryId: r.entryId, problem: r.problem };
}

/**
 * Record one balance transaction from the church's account (from a webhook or the daily sync),
 * then post it and anything it was holding up.
 */
export async function ingestBalanceTransaction(db: Db, lookup: StripeGiftLookup, input: StripeBalanceTransactionInput, opts: { now?: Date } = {}): Promise<IngestResult> {
  const account = checkStripeId(input.account, "account", true)!;
  const id = checkStripeId(input.id, "id", true)!;
  if (typeof input.type !== "string" || !/^[a-z_]{1,40}$/.test(input.type)) fail("BAD_STRIPE_OBJECT", "type must be a Stripe balance transaction type");
  const amount = checkStripeCents(input.amount, "amount");
  const fee = checkStripeCents(input.fee, "fee");
  const net = checkStripeCents(input.net, "net");
  if (net !== amount - fee) fail("BAD_STRIPE_OBJECT", `net ${net} isn't amount ${amount} less fee ${fee}`);
  const { stripeFeeCents, applicationFeeCents } = splitFees(fee, input.fee_details ?? []);
  const created = checkUnix(input.created, "created");
  const availableOn = input.available_on == null ? null : unixToUtc(checkUnix(input.available_on, "available_on"));
  const currency = checkCurrency(input.currency);
  const source = checkStripeId(input.source, "source", false);
  const category = input.reporting_category == null ? null : String(input.reporting_category).slice(0, 40);
  if (category !== null && !/^[a-z_]*$/.test(category)) fail("BAD_STRIPE_OBJECT", "reporting_category must be a Stripe category");
  let charge = checkStripeId(input.charge, "charge", false);
  if (!charge && (input.type === "charge" || input.type === "payment")) charge = source;
  // Our fee coming back: an adjustment in category "fee" whose source is the charge itself.
  if (!charge && input.type === "adjustment" && category === "fee" && source && /^(ch|py)_/.test(source)) charge = source;
  const stripe = await accountFor(db, account);
  if (!stripe) return { status: "skipped", entryId: null, problem: null };

  const rowId = await recordTxn(db, {
    churchId: stripe.churchId, origin: "account", stripeTxnId: id, type: input.type, sourceId: source, chargeId: charge,
    paymentIntentId: checkStripeId(input.payment_intent, "payment_intent", false), invoiceId: checkStripeId(input.invoice, "invoice", false),
    payoutId: checkStripeId(input.payout, "payout", false), reportingCategory: category, currency, amountCents: amount, feeCents: fee,
    stripeFeeCents, applicationFeeCents, netCents: net, createdAt: unixToUtc(created), availableOn,
  });
  const now = opts.now ?? new Date();
  await processTxn(db, lookup, stripe.churchId, rowId, now);
  await settleChurch(db, lookup, stripe.churchId, now);
  return txnResult(db, rowId);
}

/**
 * Record our platform fee coming back to the church (application_fee.refunded on the platform).
 * Confirmation only: the church-side balance transaction is what posts (see the top of this file).
 */
export async function ingestApplicationFeeRefund(db: Db, lookup: StripeGiftLookup, input: StripeApplicationFeeRefundInput, opts: { now?: Date } = {}): Promise<IngestResult> {
  const account = checkStripeId(input.account, "account", true)!;
  const id = checkStripeId(input.id, "id", true)!;
  const amount = checkStripeCents(input.amount, "amount");
  const created = checkUnix(input.created, "created");
  const currency = checkCurrency(input.currency);
  const stripe = await accountFor(db, account);
  if (!stripe) return { status: "skipped", entryId: null, problem: null };
  const rowId = await recordTxn(db, {
    churchId: stripe.churchId, origin: "platform", stripeTxnId: id, type: "application_fee_refund", sourceId: id,
    chargeId: checkStripeId(input.charge, "charge", false), paymentIntentId: null, invoiceId: null, payoutId: null, reportingCategory: null,
    currency, amountCents: amount, feeCents: 0, stripeFeeCents: 0, applicationFeeCents: 0, netCents: amount, createdAt: unixToUtc(created), availableOn: null,
  });
  checkStripeId(input.fee, "fee", false);
  const now = opts.now ?? new Date();
  await processTxn(db, lookup, stripe.churchId, rowId, now);
  await settleChurch(db, lookup, stripe.churchId, now);
  return txnResult(db, rowId);
}

/** Record a payout (payout.paid, payout.failed, or the daily sync), then post it once it's paid and everything in it has posted. */
export async function ingestPayout(db: Db, lookup: StripeGiftLookup, input: StripePayoutInput, opts: { now?: Date } = {}): Promise<IngestResult> {
  const account = checkStripeId(input.account, "account", true)!;
  const id = checkStripeId(input.id, "id", true)!;
  const amount = checkStripeCents(input.amount, "amount");
  if (amount === 0) fail("BAD_STRIPE_OBJECT", "a payout can't be 0");
  const created = unixToUtc(checkUnix(input.created, "created"));
  const currency = checkCurrency(input.currency);
  if (!(input.status in PAYOUT_RANK)) fail("BAD_STRIPE_OBJECT", `unknown payout status ${JSON.stringify(input.status)}`);
  if (typeof input.automatic !== "boolean") fail("BAD_STRIPE_OBJECT", "automatic must be true or false");
  const method = input.automatic ? "automatic" as const : "manual" as const;
  const arrival = input.arrival_date == null ? null : unixToUtc(checkUnix(input.arrival_date, "arrival_date")).slice(0, 10);
  const balanceTxnId = checkStripeId(input.balance_transaction, "balance_transaction", false);
  const failureTxnId = checkStripeId(input.failure_balance_transaction, "failure_balance_transaction", false);
  const stripe = await accountFor(db, account);
  if (!stripe) return { status: "skipped", entryId: null, problem: null };

  const at = nowUtc();
  await db.insertInto("acctPayouts").ignore().values({
    id: newId(), churchId: stripe.churchId, stripePayoutId: id, currency, amountCents: amount, createdAt: created, arrivalDate: arrival,
    status: input.status, method, balanceTxnId, failureTxnId, bankAccountId: null, entryId: null, reversalEntryId: null,
    postStatus: "waiting", problem: null, ingestedAt: at, updatedAt: at,
  }).execute();
  const row = await db.selectFrom("acctPayouts").selectAll().where("stripePayoutId", "=", id).executeTakeFirstOrThrow();
  if (row.churchId !== stripe.churchId || Number(row.amountCents) !== amount || row.currency !== currency || row.createdAt !== created || row.method !== method) {
    fail("STRIPE_MISMATCH", `payout ${id} was recorded with different amounts or dates; Stripe never changes these`);
  }
  for (const [k, v] of [["balanceTxnId", balanceTxnId], ["failureTxnId", failureTxnId]] as const) {
    if (v && row[k] && row[k] !== v) fail("STRIPE_MISMATCH", `payout ${id} was recorded with ${k} ${row[k]}, now ${v}`);
  }
  // Stripe's status only moves forward; an older event arriving late doesn't move it back.
  const forward = PAYOUT_RANK[input.status] > PAYOUT_RANK[row.status];
  const set = {
    ...(forward ? { status: input.status } : {}),
    ...(arrival && arrival !== row.arrivalDate && forward ? { arrivalDate: arrival } : {}),
    ...(balanceTxnId && !row.balanceTxnId ? { balanceTxnId } : {}),
    ...(failureTxnId && !row.failureTxnId ? { failureTxnId } : {}),
  };
  if (Object.keys(set).length) await db.updateTable("acctPayouts").set({ ...set, updatedAt: nowUtc() }).where("id", "=", row.id).execute();

  const now = opts.now ?? new Date();
  await processPayout(db, stripe.churchId, row.id, now);
  await settleChurch(db, lookup, stripe.churchId, now);
  const r = await db.selectFrom("acctPayouts").select(["postStatus", "entryId", "problem"]).where("id", "=", row.id).executeTakeFirstOrThrow();
  return { status: r.postStatus, entryId: r.entryId, problem: r.problem };
}

// ---------------------------------------------------------------------------------------------
// Posting one balance transaction

interface Roles { stripe: string; unassigned: string; processing: string; platform: string; dispute: string }

async function roles(trx: Trx, churchId: string): Promise<Roles> {
  const [stripe, unassigned, processing, platform, dispute] = await Promise.all(
    (["stripe_balance", "stripe_unassigned", "processing_fees_expense", "platform_fees_expense", "dispute_fees_expense"] as const).map((r) => roleAccount(trx, churchId, r)));
  return { stripe: stripe.id, unassigned: unassigned.id, processing: processing.id, platform: platform.id, dispute: dispute.id };
}

type Decision =
  | { wait: string }
  | { basis: "gift" | "unassigned" | "other"; lines: LineInput[]; memo: string; problem: string | null; donationId: string | null };

const kindOf = (r: AcctStripeBalanceTxnsTable) => txnKind({ type: r.type, reportingCategory: r.reportingCategory, chargeId: r.chargeId, origin: r.origin });

/** Stripe's fees on a transaction, in General: its own fee and ours, or a dispute fee. A negative fee (one Stripe gave back) posts the other way. */
function feeLines(r: AcctStripeBalanceTxnsTable, kind: TxnKind, a: Roles, general: string): LineInput[] {
  const fee = Number(r.feeCents);
  if (!fee) return [];
  const lines: LineInput[] = [];
  if (kind === "dispute") lines.push({ accountId: a.dispute, fundId: general, amountCents: fee, memo: "Dispute fee" });
  else {
    if (Number(r.stripeFeeCents)) lines.push({ accountId: a.processing, fundId: general, amountCents: Number(r.stripeFeeCents), memo: "Stripe processing fee" });
    if (Number(r.applicationFeeCents)) lines.push({ accountId: a.platform, fundId: general, amountCents: Number(r.applicationFeeCents), memo: "Platform fee" });
  }
  lines.push({ accountId: a.stripe, fundId: general, amountCents: -fee, memo: "Fees taken by Stripe" });
  return lines;
}

/** Stripe activity no B1 gift explains: the amount waits in Unassigned Stripe activity (General) for the treasurer; fees still post as fees. */
function unassignedLines(r: AcctStripeBalanceTxnsTable, kind: TxnKind, a: Roles, general: string): LineInput[] {
  const amount = Number(r.amountCents);
  const lines: LineInput[] = amount ? [
    { accountId: a.stripe, fundId: general, amountCents: amount, memo: `Stripe ${r.type}` },
    { accountId: a.unassigned, fundId: general, amountCents: -amount, memo: `Stripe ${r.type} to assign` },
  ] : [];
  return [...lines, ...feeLines(r, kind, a, general)];
}

/**
 * A refund or dispute entry must move the Stripe balance by exactly what Stripe says (its net).
 * Returns the two figures when it doesn't, so the poster holds the row instead of posting it.
 */
export function stripeLinesOff(lines: LineInput[], stripeAccountId: string, netCents: number): { got: number; want: number } | null {
  const got = lines.filter((l) => l.accountId === stripeAccountId).reduce((sum, l) => sum + l.amountCents, 0);
  return got === netCents ? null : { got, want: netCents };
}

async function giftEntryId(trx: Trx, churchId: string, donationId: string): Promise<string | null> {
  const s = await trx.selectFrom("acctPostedSources").select("lastEntryId")
    .where("churchId", "=", churchId).where("sourceType", "=", "gift").where("sourceId", "=", donationId).executeTakeFirst();
  return s?.lastEntryId ?? null;
}

async function decide(trx: Trx, ctx: {
  row: AcctStripeBalanceTxnsTable; kind: TxnKind; churchId: string; general: string; a: Roles; donationId: string | null; lookupError: string | null; now: Date;
}): Promise<Decision> {
  const { row, kind, a, general } = ctx;
  const age = ctx.now.getTime() - utcToMs(row.createdAt);
  const unassigned = (problem: string): Decision => ({ basis: "unassigned", lines: unassignedLines(row, kind, a, general), memo: `Unassigned Stripe ${row.type} ${row.sourceId ?? row.stripeTxnId}`, problem, donationId: null });

  if (kind === "charge") {
    if (ctx.donationId) {
      return { basis: "gift", lines: feeLines(row, kind, a, general), memo: `Stripe fees on gift ${ctx.donationId} (${row.chargeId})`, problem: null, donationId: ctx.donationId };
    }
    if (ctx.lookupError) return { wait: `Couldn't read giving to find the gift for charge ${row.chargeId}: ${ctx.lookupError}` };
    if (age >= UNASSIGNED_AFTER_MS) return unassigned(`Giving has no gift for charge ${row.chargeId}: assign it (an event registration, a charge made in Stripe's Dashboard...)`);
    return { wait: `Waiting for giving to record the gift for charge ${row.chargeId}` };
  }

  if (kind === "refund" || kind === "dispute") {
    const pastWait = age >= GIFT_WAIT_MS;
    const what = kind === "dispute" ? "Dispute" : "Refund";
    // A plain read, under the journal lock: a charge's status only changes under that lock.
    const charge = row.chargeId ? await trx.selectFrom("acctStripeBalanceTxns").selectAll().where("churchId", "=", ctx.churchId).where("origin", "=", "account")
      .where("chargeId", "=", row.chargeId).where("type", "in", ["charge", "payment"]).executeTakeFirst() : undefined;
    if (!charge || charge.status === "waiting") {
      const why = !row.chargeId ? "Stripe hasn't said which charge it belongs to"
        : !charge ? `its charge ${row.chargeId} hasn't arrived from Stripe` : `its charge ${row.chargeId} hasn't posted yet`;
      return pastWait ? unassigned(`${what} posted without its gift because ${why}: assign it`) : { wait: `Waiting: ${why}` };
    }
    if (!charge.donationId) return unassigned(`${what} of charge ${row.chargeId}, which has no giving record: assign it`);
    const giftEntry = await giftEntryId(trx, ctx.churchId, charge.donationId);
    if (!giftEntry && (row.reportingCategory === "charge_failure" || row.type === "payment_failure_refund")) {
      // A bank (ACH) payment the bank returned while it was still settling: its gift was pending, so it
      // never reached the books and never will. Only Stripe's fee for the return posts. (A gift already on
      // the books has an entry, and is taken back by the normal path below.)
      const fee = Number(row.feeCents);
      const lines: LineInput[] = fee ? [
        { accountId: a.processing, fundId: general, amountCents: fee, memo: "Stripe fee for a returned bank payment" },
        { accountId: a.stripe, fundId: general, amountCents: -fee, memo: "Fees taken by Stripe" },
      ] : [];
      return { basis: "gift", lines, memo: `Bank payment returned: gift ${charge.donationId} was never given (${row.chargeId})`, problem: null, donationId: charge.donationId };
    }
    if (!giftEntry) {
      // A gift from before go-live is in the opening balances and never posts: nothing to wait for.
      if (charge.status === "before_go_live") return unassigned(`${what} of giving record ${charge.donationId}, from before go-live (it is in the opening balances): assign it`);
      return pastWait ? unassigned(`${what} posted without its gift because giving record ${charge.donationId} isn't on the books: assign it`)
        : { wait: `Waiting for giving record ${charge.donationId} to post` };
    }
    // Spread over the gift as it is on the books: each fund's income (and the donor-covered fee in
    // General), by its share of the gift.
    const credits = new Map<string, { accountId: string; fundId: string; weight: number }>();
    for (const l of await trx.selectFrom("acctJournalLines").select(["accountId", "fundId", "amountCents"]).where("entryId", "=", giftEntry).orderBy("lineNo").execute()) {
      if (Number(l.amountCents) >= 0) continue;
      const k = `${l.accountId}:${l.fundId}`;
      const c = credits.get(k) ?? { accountId: l.accountId, fundId: l.fundId, weight: 0 };
      c.weight += -Number(l.amountCents);
      credits.set(k, c);
    }
    if (!credits.size) return unassigned(`${what} of gift ${charge.donationId}, which has no income on the books: assign it`);
    // Every refund and dispute on this charge so far, this one included, is spread as one total, and
    // this one posts each fund's difference from what the earlier ones posted, so several partial
    // refunds never drift by a cent per fund.
    const earlier = (await trx.selectFrom("acctStripeBalanceTxns").selectAll().where("churchId", "=", ctx.churchId).where("origin", "=", "account")
      .where("chargeId", "=", row.chargeId).where("status", "=", "posted").where("basis", "=", "gift").where("id", "<>", row.id).execute())
      .filter((t) => t.entryId && (kindOf(t) === "refund" || kindOf(t) === "dispute"));
    const posted = new Map<string, number>();
    const postedTo = new Map<string, { accountId: string; fundId: string }>();
    for (const t of earlier) {
      for (const l of await trx.selectFrom("acctJournalLines").select(["accountId", "fundId", "amountCents"]).where("entryId", "=", t.entryId!)
        .where("accountId", "<>", a.stripe).where("donationId", "=", charge.donationId).execute()) {
        const k = `${l.accountId}:${l.fundId}`;
        posted.set(k, (posted.get(k) ?? 0) - Number(l.amountCents));
        postedTo.set(k, { accountId: l.accountId, fundId: l.fundId });
      }
    }
    const total = earlier.reduce((sum, t) => sum + Number(t.amountCents), 0) + Number(row.amountCents);
    const lines: LineInput[] = [];
    const amount = Number(row.amountCents);
    if (amount || total) {
      const target = total ? spread(total, [...credits.entries()].map(([k, c]) => ({ key: k, weight: c.weight }))) : [...credits.keys()].map((k) => ({ key: k, cents: 0 }));
      // An account and fund an earlier refund posted to that the gift no longer has (the gift was
      // corrected in B1 since) is brought back to 0.
      for (const k of postedTo.keys()) if (!credits.has(k)) target.push({ key: k, cents: 0 });
      for (const { key: k, cents: want } of target) {
        const key = credits.get(k) ?? postedTo.get(k)!;
        const cents = want - (posted.get(k) ?? 0);
        if (!cents) continue;
        lines.push({ accountId: a.stripe, fundId: key.fundId, amountCents: cents, memo: what, donationId: charge.donationId });
        lines.push({ accountId: key.accountId, fundId: key.fundId, amountCents: -cents, memo: what, donationId: charge.donationId });
      }
    }
    lines.push(...feeLines(row, kind, a, general));
    const off = stripeLinesOff(lines, a.stripe, Number(row.netCents));
    if (off) {
      const held = `Held: this ${what.toLowerCase()}'s Stripe balance lines came to ${dollars(off.got)}, not Stripe's ${dollars(off.want)}. Nothing was posted; check gift ${charge.donationId}'s earlier refunds and disputes`;
      await raiseAlert(trx, ctx.churchId, MISMATCH_ALERT, `Stripe ${row.type} ${row.sourceId ?? row.stripeTxnId}: ${held}`);
      return { wait: held };
    }
    return { basis: "gift", lines, memo: `${what} ${row.sourceId ?? row.stripeTxnId} of gift ${charge.donationId} (${row.chargeId})`, problem: null, donationId: charge.donationId };
  }

  if (kind === "fee_refund" && row.origin === "account" && Number(row.amountCents) > 0) {
    // Our fee coming back, on the church's account (see the top of this file).
    const amount = Number(row.amountCents);
    const lines: LineInput[] = amount ? [
      { accountId: a.stripe, fundId: general, amountCents: amount, memo: "Platform fee returned" },
      { accountId: a.platform, fundId: general, amountCents: -amount, memo: "Platform fee returned" },
    ] : [];
    lines.push(...feeLines(row, kind, a, general));
    return { basis: "other", lines, memo: `Platform fee returned (${row.chargeId ?? row.sourceId ?? row.stripeTxnId})`, problem: null, donationId: null };
  }

  // An adjustment without its reporting category may be a dispute: wait for the sync's full copy.
  if (row.type === "adjustment" && !row.reportingCategory) {
    if (age < GIFT_WAIT_MS) return { wait: "Waiting for Stripe's reporting category (is it a dispute, or our fee coming back?)" };
    // Basis 'unassigned', so it is reposted if a later copy fills the category in.
    return unassigned(`Stripe adjustment ${row.sourceId ?? row.stripeTxnId} without a reporting category: assign it`);
  }
  const u = unassigned(`Stripe ${row.type} ${row.sourceId ?? row.stripeTxnId}: assign it`);
  return { ...u, basis: "other" } as Decision;
}

/** The entry already posts exactly these lines (account, fund, amount): reposting would change nothing. */
async function sameLines(trx: Trx, entryId: string, lines: LineInput[]): Promise<boolean> {
  const key = (l: { accountId: string; fundId: string; amountCents: number | string }) => `${l.accountId}|${l.fundId}|${Number(l.amountCents)}`;
  const had = (await trx.selectFrom("acctJournalLines").select(["accountId", "fundId", "amountCents"]).where("entryId", "=", entryId).execute()).map(key).sort();
  return JSON.stringify(had) === JSON.stringify(lines.map(key).sort());
}

/**
 * A failure or cancel credit, after go-live, for a payout made before go-live. That payout's money
 * had already left the opening Stripe balance (it was on its way to the bank, maybe listed as a
 * deposit in transit), so its coming back is posted here, on the failure date: Dr Stripe balance /
 * Cr the bank it was going to.
 *
 * A payout the mirror never gets is taken to be from before go-live: the daily sync lists every
 * payout created since go-live, so after a day's wait only an older one can still be missing.
 * It posts the same way, in General, with a note and an alert.
 *
 * The fund is that of the opening deposit in transit for the payout: one on a church bank account
 * that looks like a Stripe payout (its memo names the payout, or says Stripe or payout), for the
 * same amount, not yet matched to a bank line, cleared, or taken by another such credit. Named by
 * its payout id it's a sure match; otherwise the entry carries a "check this" note. With no such
 * item it goes to General, off the payout bank account, with a note. The item and this entry net
 * to zero, so the next reconciliation ticks them off together.
 *
 * Returns null for every other payout-kind row (they post through their payouts).
 */
async function earlyPayoutCredit(trx: Trx, ctx: {
  row: AcctStripeBalanceTxnsTable; churchId: string; now: Date;
  settings: { generalFundId: string }; stripe: { goLiveAt: string; payoutBankAccountId: string | null };
}): Promise<null | { wait: string } | { lines: LineInput[]; memo: string; problem: string | null }> {
  const { row, churchId, settings, stripe } = ctx;
  if (!isPayoutCredit(row)) return null;
  if (row.createdAt < stripe.goLiveAt || !row.sourceId || row.sourceId === row.payoutId) return null;
  const earlier = await trx.selectFrom("acctPayouts").select(["createdAt", "stripePayoutId"]).where("churchId", "=", churchId)
    .where("stripePayoutId", "=", row.sourceId).executeTakeFirst();
  const notes: string[] = [];
  if (!earlier) {
    if (ctx.now.getTime() - utcToMs(row.createdAt) < GIFT_WAIT_MS) return { wait: `Waiting for payout ${row.sourceId} to arrive from Stripe` };
    notes.push(`payout ${row.sourceId} never arrived from Stripe, so it is taken to be from before go-live`);
  } else if (earlier.createdAt >= stripe.goLiveAt) return null;
  const amount = Number(row.netCents);
  const a = await roles(trx, churchId);
  const banks = await trx.selectFrom("acctBankAccounts").select(["id", "accountId"]).where("churchId", "=", churchId).execute();
  const looksLikePayout = (memo: string | null) => !!memo && (memo.includes(row.sourceId!) || /stripe|payout/i.test(memo));
  const taken = async (itemId: string) =>
    !!(await trx.selectFrom("acctBankMatches").select("id").where("churchId", "=", churchId).where("cutoverItemId", "=", itemId).executeTakeFirst())
    || !!(await trx.selectFrom("acctClearedItems").select("id").where("churchId", "=", churchId).where("cutoverItemId", "=", itemId).executeTakeFirst());
  const candidates: AcctCutoverItemsTable[] = [];
  for (const i of await trx.selectFrom("acctCutoverItems").selectAll().where("churchId", "=", churchId).where("kind", "=", "deposit_in_transit")
    .where("amountCents", "=", amount).orderBy("itemDate").orderBy("id").execute()) {
    if (banks.some((bk) => bk.accountId === i.accountId) && looksLikePayout(i.payeeOrMemo) && !(await taken(i.id))) candidates.push(i);
  }
  // Each item answers one credit: those already taken by other such credits are skipped.
  const others = (await trx.selectFrom("acctStripeBalanceTxns").select(["stripeTxnId", "sourceId", "type", "status", "basis"])
    .where("churchId", "=", churchId).where("status", "=", "posted").where("netCents", "=", amount).where("id", "<>", row.id).execute())
    .filter((t) => (t.type === "payout_failure" || t.type === "payout_cancel") && t.basis === "other");
  const named = candidates.filter((i) => i.payeeOrMemo!.includes(row.sourceId!));
  const namedByOthers = (i: { payeeOrMemo: string | null }) => others.some((o) => !!o.sourceId && i.payeeOrMemo!.includes(o.sourceId));
  const unnamedOthers = others.filter((o) => !candidates.some((i) => !!o.sourceId && i.payeeOrMemo!.includes(o.sourceId))).length;
  const free = named.length ? named : candidates.filter((i) => !namedByOthers(i)).slice(unnamedOthers);
  const item = named.length === 1 ? named[0] : free.length === 1 ? free[0] : undefined;
  const what = row.type === "payout_failure" ? "failed" : "was cancelled";
  const memo = `Stripe payout ${row.sourceId} (before go-live) ${what}: back in Stripe`;
  let accountId: string;
  let fundId = settings.generalFundId;
  if (item) {
    accountId = item.accountId;
    if (item.fundId) fundId = item.fundId;
    else notes.push("the opening deposit in transit for it has no fund, so General");
    if (!named.length) notes.push(`matched to the opening deposit in transit "${item.payeeOrMemo}" of ${item.itemDate} by its amount only`);
  } else {
    const bank = stripe.payoutBankAccountId ? banks.find((bk) => bk.id === stripe.payoutBankAccountId) : undefined;
    if (!bank) return { wait: "Choose the bank account Stripe pays into" };
    accountId = bank.accountId;
    notes.push(free.length > 1
      ? `${free.length} opening Stripe deposits in transit match its amount, so it went to General; tick the right one off against it`
      : "no opening deposit in transit for a Stripe payout matches it, so it came off the payout bank account in General");
  }
  return {
    memo, problem: notes.length ? `Check this: ${notes.join("; ")}.` : null,
    lines: [
      { accountId: a.stripe, fundId, amountCents: amount, memo },
      { accountId, fundId, amountCents: -amount, memo },
    ],
  };
}

/** Resolve the open "never arrived" alert for a payout's credit; returns the alert's subject (before its first ": "), or null. */
async function resolveNeverArrived(trx: Trx, churchId: string, stripePayoutId: string): Promise<string | null> {
  const start = `Stripe payout ${stripePayoutId} (before go-live)`;
  const open = (await trx.selectFrom("acctAlerts").select(["id", "message"]).where("churchId", "=", churchId).where("kind", "=", MISMATCH_ALERT)
    .where("resolvedAt", "is", null).execute()).filter((x) => x.message.startsWith(start) && x.message.includes("never arrived from Stripe"));
  for (const x of open) await trx.updateTable("acctAlerts").set({ resolvedAt: nowUtc(), resolvedBy: POSTED_BY }).where("id", "=", x.id).execute();
  return open.length ? open[0].message.slice(0, open[0].message.indexOf(": ")) : null;
}

const isPayoutCredit = (t: { type: string }) => t.type === "payout_failure" || t.type === "payout_cancel";

async function raiseAlert(trx: Trx, churchId: string, kind: string, message: string) {
  const open = await trx.selectFrom("acctAlerts").select("id").where("churchId", "=", churchId).where("kind", "=", kind)
    .where("message", "=", message.slice(0, 1000)).where("resolvedAt", "is", null).executeTakeFirst();
  if (open) return;
  await trx.insertInto("acctAlerts").values({ id: newId(), churchId, kind, message: message.slice(0, 1000), createdAt: nowUtc(), resolvedAt: null, resolvedBy: null }).execute();
}

/** Post (or repost) one mirror row. Returns true when something changed. */
async function processTxn(db: Db, lookup: StripeGiftLookup, churchId: string, rowId: string, now: Date): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    const row = await trx.selectFrom("acctStripeBalanceTxns").selectAll().where("id", "=", rowId).where("churchId", "=", churchId).forUpdate().executeTakeFirst();
    if (!row) return false;
    const recheck = row.basis === "unassigned";
    if (row.status === "payout" || row.status === "before_go_live" || ((row.status === "posted" || row.status === "nothing") && !recheck)) return false;
    const kind = kindOf(row);
    const update = (set: Partial<AcctStripeBalanceTxnsTable>) =>
      trx.updateTable("acctStripeBalanceTxns").set({ ...set, updatedAt: nowUtc() }).where("id", "=", row.id).execute();

    // Read B1 after taking the row's lock and before the journal lock, like the gift poster.
    // Nothing else is read before the journal lock: MySQL fixes a transaction's view at its first
    // plain read, and every read below must see what other postings have committed.
    let donationId = row.donationId;
    let lookupError: string | null = null;
    if (kind === "charge" && !donationId && row.chargeId) {
      try {
        const found = await lookup.donationForCharge(churchId, { chargeId: row.chargeId, paymentIntentId: row.paymentIntentId, invoiceId: row.invoiceId });
        if (found !== null && (typeof found !== "string" || !ID.test(found))) lookupError = `Giving returned ${JSON.stringify(found)}, not a donation id`;
        else donationId = found;
      } catch (err) {
        lookupError = msg(err);
      }
    }
    const settings = await lockChurch(trx, churchId);
    const stripe = await trx.selectFrom("acctStripeAccounts").selectAll().where("churchId", "=", churchId).executeTakeFirstOrThrow();
    if (kind === "payout") {
      const d = await earlyPayoutCredit(trx, { row, churchId, settings, stripe, now });
      if (d === null) {
        await update({ status: "payout", problem: null });
        return true;
      }
      if ("wait" in d) {
        if (row.problem === d.wait) return false;
        await update({ status: "waiting", problem: d.wait.slice(0, 500) });
        return false;
      }
      const posted = await postEntryInTransaction(trx, {
        churchId, entryDate: churchDay(row.createdAt, settings.timeZone), ifLocked: "first_open_day", memo: d.memo.slice(0, 500),
        sourceType: "stripe_txn", sourceId: row.stripeTxnId, sourceVersion: row.version + 1,
        idempotencyKey: `stripe_txn:${row.stripeTxnId}:${row.version + 1}`, postedBy: POSTED_BY, lines: d.lines,
      });
      await update({ status: "posted", basis: "other", version: row.version + 1, entryId: posted.entry.id, problem: d.problem?.slice(0, 500) ?? null });
      if (d.problem) await raiseAlert(trx, churchId, MISMATCH_ALERT, `${d.memo}: ${d.problem}`);
      return true;
    }
    if (row.origin === "platform") {
      // Confirmation of our fee coming back; the church-side balance transaction posts it.
      await update({ status: "nothing", basis: "other", problem: null });
      return true;
    }
    if (row.createdAt < stripe.goLiveAt) {
      // The opening balances hold it. A charge's gift is still noted, so a later refund can follow its funds.
      await update({ status: "before_go_live", donationId, problem: null });
      return true;
    }
    if (row.currency !== settings.currency.toUpperCase()) {
      const problem = `Stripe reported this in ${row.currency}, but the church's books are in ${settings.currency}`;
      if (row.problem === problem) return false;
      await update({ status: "waiting", problem });
      return true;
    }
    const a = await roles(trx, churchId);
    const d = await decide(trx, { row, kind, churchId, general: settings.generalFundId, a, donationId, lookupError, now });

    if ("wait" in d) {
      if (row.status !== "waiting") return false; // posted to Unassigned already: it stays until its gift turns up
      if (row.problem === d.wait) return false;
      await update({ problem: d.wait.slice(0, 500) });
      return false;
    }
    // Still no gift: Unassigned stays as posted. An adjustment whose category has since been filled
    // in (a dispute, or our fee coming back) is reposted as that.
    if (recheck && d.basis !== "gift" && !(row.type === "adjustment" && kind !== "other")) return false;
    if (recheck && row.entryId && await sameLines(trx, row.entryId, d.lines)) return false;

    const version = row.version + 1;
    if (row.entryId) {
      const reversed = await trx.selectFrom("acctJournalEntries").select("id").where("reversesEntryId", "=", row.entryId).forShare().executeTakeFirst();
      if (!reversed) {
        await reverseEntryInTransaction(trx, { churchId, entryId: row.entryId, postedBy: POSTED_BY, memo: "Stripe activity matched to its giving record", idempotencyKey: `reversal:${row.entryId}` });
      }
      if (row.payoutId) {
        const p = await trx.selectFrom("acctPayouts").select(["entryId"]).where("churchId", "=", churchId).where("stripePayoutId", "=", row.payoutId).executeTakeFirst();
        if (p?.entryId) {
          await raiseAlert(trx, churchId, REPOST_ALERT, `Stripe ${row.type} ${row.sourceId ?? row.stripeTxnId} was matched to giving record ${d.donationId} after payout ${row.payoutId} posted, so that payout's split between funds used Unassigned Stripe activity. Check the Stripe balance by fund and move money between funds if needed.`);
        }
      }
    }
    let entryId: string | null = null;
    if (d.lines.length) {
      const posted = await postEntryInTransaction(trx, {
        churchId, entryDate: churchDay(row.createdAt, settings.timeZone), ifLocked: "first_open_day", memo: d.memo.slice(0, 500),
        sourceType: "stripe_txn", sourceId: row.stripeTxnId, sourceVersion: version,
        idempotencyKey: `stripe_txn:${row.stripeTxnId}:${version}`, postedBy: POSTED_BY, lines: d.lines,
      });
      entryId = posted.entry.id;
    }
    await update({
      status: entryId ? "posted" : "nothing", basis: d.basis, donationId: d.donationId ?? donationId, version, entryId,
      problem: d.problem ? d.problem.slice(0, 500) : null,
    });
    return true;
  });
}

// ---------------------------------------------------------------------------------------------
// Payouts

type Shares = Map<string, number>;
const add = (m: Shares, fundId: string, cents: number) => { if (cents) m.set(fundId, (m.get(fundId) ?? 0) + cents); };

async function stripeLinesByFund(trx: Trx, entryId: string, stripeAccountId: string, into: Shares) {
  for (const l of await trx.selectFrom("acctJournalLines").select(["fundId", "amountCents"]).where("entryId", "=", entryId).where("accountId", "=", stripeAccountId).orderBy("lineNo").execute()) {
    add(into, l.fundId, Number(l.amountCents));
  }
}

/**
 * What's left of the opening Stripe balance, by fund: the opening entry's Stripe balance lines,
 * less what payouts have taken from it (their lines marked OPENING_MEMO; a failed payout's
 * reversal puts it back).
 */
async function openingLeft(trx: Trx, churchId: string, stripeAccountId: string): Promise<Shares> {
  const rows = await trx.selectFrom("acctJournalLines as l").innerJoin("acctJournalEntries as e", "e.id", "l.entryId")
    .select(["l.fundId", (eb) => eb.fn.sum<string>("l.amountCents").as("s")])
    .where("l.churchId", "=", churchId).where("l.accountId", "=", stripeAccountId)
    .where((eb) => eb.or([eb("e.sourceType", "=", "opening_balance"), eb("l.memo", "=", OPENING_MEMO)]))
    .groupBy("l.fundId").orderBy("l.fundId").execute();
  const m: Shares = new Map();
  for (const r of rows) add(m, r.fundId, Number(r.s));
  return m;
}

/**
 * Split `cents` by fund in proportion to balances: exactly the balances when they add up to it
 * (the whole balance paid out), otherwise over the funds holding money. Anything that can't be
 * placed is returned as `rest` (it goes to General).
 */
function shareOf(cents: number, balances: Shares): { shares: Shares; rest: number } {
  const total = [...balances.values()].reduce((s, v) => s + v, 0);
  if (cents === total) return { shares: new Map(balances), rest: 0 };
  const positive = [...balances].filter(([, v]) => v > 0);
  const room = positive.reduce((s, [, v]) => s + v, 0);
  if (cents <= 0 || !room) return { shares: new Map(), rest: cents };
  const take = Math.min(cents, room);
  const shares: Shares = new Map();
  for (const { key, cents: c } of spread(take, positive.map(([fundId, v]) => ({ key: fundId, weight: v })))) add(shares, key, c);
  return { shares, rest: cents - take };
}

interface SplitAcc { normal: Shares; fromOpening: number; notes: string[]; missing: string[] }

/**
 * Each fund's share of an automatic payout, from the exact balance transactions in it. Returns
 * why it has to wait, or null. A failure or cancel credit from an earlier payout is split the
 * way that payout's reversal put the money back; if the earlier payout was never posted (it
 * failed before it was paid), it is split from that payout's own transactions, the same way.
 */
async function automaticSplit(trx: Trx, churchId: string, stripePayoutId: string, amount: number, stripeAccountId: string,
  general: string, acc: SplitAcc, depth: number): Promise<string | null> {
  const txns = (await trx.selectFrom("acctStripeBalanceTxns").selectAll().where("churchId", "=", churchId).where("origin", "=", "account")
    .where("payoutId", "=", stripePayoutId).execute()).filter((t) => !(kindOf(t) === "payout" && t.sourceId === stripePayoutId));
  const sum = txns.reduce((s, t) => s + Number(t.netCents), 0);
  const which = depth ? `payout ${stripePayoutId}` : "this payout";
  if (sum !== amount) return `Not everything in ${which} has arrived from Stripe yet: ${dollars(sum)} of ${dollars(amount)}`;
  const waiting = txns.filter((t) => t.status === "waiting");
  if (waiting.length) return `Waiting for ${waiting.length} Stripe transaction${waiting.length === 1 ? "" : "s"} in ${which} to post`;
  for (const t of txns) {
    if (t.status === "before_go_live") { acc.fromOpening += Number(t.netCents); continue; }
    if (kindOf(t) === "payout") {
      const earlier = t.sourceId ? await trx.selectFrom("acctPayouts").select(["reversalEntryId", "entryId", "method", "amountCents", "postStatus"])
        .where("churchId", "=", churchId).where("stripePayoutId", "=", t.sourceId).executeTakeFirst() : undefined;
      // A credit for a payout from before go-live posted itself (see earlyPayoutCredit).
      if (t.entryId) { await stripeLinesByFund(trx, t.entryId, stripeAccountId, acc.normal); continue; }
      if (earlier?.reversalEntryId) { await stripeLinesByFund(trx, earlier.reversalEntryId, stripeAccountId, acc.normal); continue; }
      if (earlier?.entryId) return `Waiting for payout ${t.sourceId}'s failure to post`;
      // (Not one from before go-live: that money had already left the opening Stripe balance.)
      if (earlier && earlier.method === "automatic" && earlier.postStatus !== "before_go_live" && depth < 5 && Number(earlier.amountCents) === Number(t.netCents)) {
        const w = await automaticSplit(trx, churchId, t.sourceId!, Number(earlier.amountCents), stripeAccountId, general, acc, depth + 1);
        if (w) return w;
        continue;
      }
      add(acc.normal, general, Number(t.netCents));
      acc.notes.push(earlier
        ? `${dollars(Number(t.netCents))} came back from payout ${t.sourceId}, which couldn't be split by fund, and went to General`
        : `${dollars(Number(t.netCents))} came back from payout ${t.sourceId ?? t.stripeTxnId}, which was never on the books, and went to General`);
      continue;
    }
    if (t.entryId) await stripeLinesByFund(trx, t.entryId, stripeAccountId, acc.normal);
    if (kindOf(t) === "charge" && t.basis === "gift" && t.donationId) {
      const g = await giftEntryId(trx, churchId, t.donationId);
      if (g) await stripeLinesByFund(trx, g, stripeAccountId, acc.normal);
      else acc.missing.push(t.donationId);
    }
  }
  return null;
}

async function processPayout(db: Db, churchId: string, payoutRowId: string, now: Date): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    const p = await trx.selectFrom("acctPayouts").selectAll().where("id", "=", payoutRowId).where("churchId", "=", churchId).forUpdate().executeTakeFirst();
    if (!p) return false;
    const ended = PAYOUT_ENDED.has(p.status);
    if (p.postStatus === "before_go_live" || p.postStatus === "nothing" || p.postStatus === "reversed") return false;
    if (p.postStatus === "posted" && !ended) return false;
    const settings = await lockChurch(trx, churchId);
    const stripe = await trx.selectFrom("acctStripeAccounts").selectAll().where("churchId", "=", churchId).executeTakeFirstOrThrow();
    const update = (set: Partial<AcctPayoutsTable>) => trx.updateTable("acctPayouts").set({ ...set, updatedAt: nowUtc() }).where("id", "=", p.id).execute();
    if (p.createdAt < stripe.goLiveAt) {
      await update({ postStatus: "before_go_live", problem: null });
      // A credit for it posted before it arrived said it never did: it has now (the entry was right).
      for (const c of await trx.selectFrom("acctStripeBalanceTxns").select(["id", "problem"]).where("churchId", "=", churchId)
        .where("sourceId", "=", p.stripePayoutId).where("problem", "like", "%never arrived from Stripe%").execute()) {
        const rest = (c.problem ?? "").replace(/^Check this: /, "").replace(/\.$/, "").split("; ").filter((n) => !n.includes("never arrived from Stripe"));
        await trx.updateTable("acctStripeBalanceTxns").set({ problem: rest.length ? `Check this: ${rest.join("; ")}.` : null, updatedAt: nowUtc() })
          .where("id", "=", c.id).execute();
        const resolved = await resolveNeverArrived(trx, churchId, p.stripePayoutId);
        if (resolved && rest.length) await raiseAlert(trx, churchId, MISMATCH_ALERT, `${resolved}: Check this: ${rest.join("; ")}.`);
      }
      return true;
    }
    // A credit for this payout was posted as one from before go-live while the payout hadn't
    // arrived (earlyPayoutCredit). It is from after go-live, so that credit is undone and left
    // to the normal path: this payout's reversal if it was paid, or nothing if it never was.
    for (const c of await trx.selectFrom("acctStripeBalanceTxns").selectAll().where("churchId", "=", churchId).where("origin", "=", "account")
      .where("sourceId", "=", p.stripePayoutId).where("type", "in", ["payout_failure", "payout_cancel"]).where("status", "=", "posted").execute()) {
      if (!c.entryId) continue;
      const undone = await trx.selectFrom("acctJournalEntries").select("id").where("reversesEntryId", "=", c.entryId).forShare().executeTakeFirst();
      if (!undone) {
        await reverseEntryInTransaction(trx, { churchId, entryId: c.entryId, postedBy: POSTED_BY, memo: `Stripe payout ${p.stripePayoutId} arrived: it is from after go-live`, idempotencyKey: `reversal:${c.entryId}` });
      }
      await trx.updateTable("acctStripeBalanceTxns").set({ status: "payout", version: c.version + 1, entryId: null, problem: null, updatedAt: nowUtc() }).where("id", "=", c.id).execute();
      await resolveNeverArrived(trx, churchId, p.stripePayoutId);
      const carried = c.payoutId ? await trx.selectFrom("acctPayouts").select("entryId").where("churchId", "=", churchId).where("stripePayoutId", "=", c.payoutId).executeTakeFirst() : undefined;
      await raiseAlert(trx, churchId, REPOST_ALERT, `Stripe ${c.type} ${c.stripeTxnId} was posted as money back from a payout before go-live, but payout ${p.stripePayoutId} has arrived and is from after go-live, so that entry was reversed and the payout's own posting handles it.`
        + (carried?.entryId ? ` Payout ${c.payoutId} already paid it out using that entry's fund: check the Stripe balance by fund and move money between funds if needed.` : ""));
    }
    const wait = async (problem: string) => {
      if (p.problem === problem) return false;
      await update({ postStatus: "waiting", problem: problem.slice(0, 500) });
      return false;
    };

    if (ended) {
      if (!p.entryId) {
        await update({ postStatus: "nothing", problem: `Stripe says ${p.status} before it was paid: nothing to post` });
        return true;
      }
      // Paid, then failed: the money came back to the Stripe balance. Reverse on the failure date.
      const failure = p.failureTxnId ? await trx.selectFrom("acctStripeBalanceTxns").select("createdAt").where("stripeTxnId", "=", p.failureTxnId).executeTakeFirst() : undefined;
      const original = await trx.selectFrom("acctJournalEntries").select("entryDate").where("id", "=", p.entryId).executeTakeFirstOrThrow();
      const failedOn = churchDay(failure?.createdAt ?? nowUtc(), settings.timeZone);
      let date = failedOn > original.entryDate ? failedOn : original.entryDate;
      let memo = `Stripe payout ${p.stripePayoutId} ${p.status}`;
      if (settings.lockedThroughDate && date <= settings.lockedThroughDate) {
        date = addDays(settings.lockedThroughDate, 1);
        memo += ` on ${failedOn} (posted on the first open day)`;
      }
      const rev = await reverseEntryInTransaction(trx, { churchId, entryId: p.entryId, entryDate: date, memo, postedBy: POSTED_BY, idempotencyKey: `reversal:${p.entryId}` });
      await update({ postStatus: "reversed", reversalEntryId: rev.entry.id });
      return true;
    }

    if (p.status !== "paid") return wait(`On its way to the bank (Stripe says ${p.status})`);
    if (!stripe.payoutBankAccountId) return wait("Choose the bank account Stripe pays into");
    const bank = await trx.selectFrom("acctBankAccounts as b").innerJoin("acctAccounts as a", "a.id", "b.accountId")
      .select(["b.id", "b.accountId", "b.active", "a.active as accountActive", "b.name"]).where("b.id", "=", stripe.payoutBankAccountId).executeTakeFirstOrThrow();
    if (!Number(bank.active) || !Number(bank.accountActive)) return wait(`The bank account Stripe pays into (${bank.name}) is switched off`);
    if (p.currency !== settings.currency.toUpperCase()) return wait(`Stripe paid this out in ${p.currency}, but the church's books are in ${settings.currency}`);
    const a = await roles(trx, churchId);
    const general = settings.generalFundId;
    const amount = Number(p.amountCents);

    const normal: Shares = new Map();
    let fromOpening = 0;
    const notes: string[] = [];
    if (p.method === "automatic") {
      const acc: SplitAcc = { normal, fromOpening: 0, notes, missing: [] };
      const w = await automaticSplit(trx, churchId, p.stripePayoutId, amount, a.stripe, general, acc, 0);
      if (w) return wait(w);
      fromOpening = acc.fromOpening;
      if (acc.missing.length) {
        if (now.getTime() - utcToMs(p.createdAt) < GIFT_WAIT_MS) return wait(`Waiting for giving record ${acc.missing.join(", ")} to post`);
        notes.push(`giving record ${acc.missing.join(", ")} wasn't on the books`);
      }
    } else {
      // A manual payout: each fund's share of the Stripe balance on the payout's date.
      const day = churchDay(p.createdAt, settings.timeZone);
      const bal: Shares = new Map();
      for (const r of await trx.selectFrom("acctJournalLines as l").innerJoin("acctJournalEntries as e", "e.id", "l.entryId")
        .select(["l.fundId", (eb) => eb.fn.sum<string>("l.amountCents").as("s")]).where("l.churchId", "=", churchId).where("l.accountId", "=", a.stripe)
        .where("e.entryDate", "<=", day).groupBy("l.fundId").orderBy("l.fundId").execute()) add(bal, r.fundId, Number(r.s));
      const { shares, rest } = shareOf(amount, bal);
      for (const [f, c] of shares) add(normal, f, c);
      add(normal, general, rest);
    }

    // Money from before go-live comes out of what's left of the opening Stripe balance.
    const opening: Shares = new Map();
    if (fromOpening) {
      const { shares, rest } = shareOf(fromOpening, await openingLeft(trx, churchId, a.stripe));
      for (const [f, c] of shares) add(opening, f, c);
      if (rest) { add(normal, general, rest); notes.push(`${dollars(rest)} from before go-live was more than the opening Stripe balance left`); }
    }
    const placed = [...normal.values(), ...opening.values()].reduce((s, v) => s + v, 0);
    const diff = amount - placed;
    if (diff) {
      add(normal, general, diff);
      notes.push(`the funds' shares came to ${dollars(placed)}, not the payout's ${dollars(amount)}; the difference went to General`);
    }

    const lines: LineInput[] = [];
    const memo = `Stripe payout ${p.stripePayoutId}`;
    for (const [shares, m] of [[normal, memo], [opening, OPENING_MEMO]] as const) {
      const funds = [...shares.keys()].sort((x, y) => (x === general ? -1 : y === general ? 1 : x < y ? -1 : 1));
      for (const f of funds) {
        const c = shares.get(f)!;
        if (!c) continue;
        lines.push({ accountId: bank.accountId, fundId: f, amountCents: c, memo: m });
        lines.push({ accountId: a.stripe, fundId: f, amountCents: -c, memo: m });
      }
    }
    const problem = notes.length ? `Check this payout: ${notes.join("; ")}.` : null;
    if (!lines.length) {
      await update({ postStatus: "nothing", problem });
      return true;
    }
    const posted = await postEntryInTransaction(trx, {
      churchId, entryDate: churchDay(p.createdAt, settings.timeZone), ifLocked: "first_open_day", memo,
      sourceType: "payout", sourceId: p.stripePayoutId, idempotencyKey: `payout:${p.stripePayoutId}`, postedBy: POSTED_BY, lines,
    });
    await update({ postStatus: "posted", entryId: posted.entry.id, bankAccountId: bank.id, problem: problem?.slice(0, 500) ?? null });
    // Its bank line may already be in: pair them now so the line never looks like new money.
    await autoMatchInTransaction(trx, churchId, bank.id, "automatic match (Stripe payout)");
    if (problem && (diff || notes.some((n) => n.startsWith("giving record")))) await raiseAlert(trx, churchId, MISMATCH_ALERT, `${memo}: ${problem}`);
    return true;
  });
}

// ---------------------------------------------------------------------------------------------
// Running

const PRIORITY: Record<TxnKind, number> = { charge: 0, fee_refund: 1, other: 1, payout: 1, refund: 2, dispute: 2 };

/** Retry everything of the church's that is waiting, until nothing more moves. */
async function settleChurch(db: Db, lookup: StripeGiftLookup, churchId: string, now: Date) {
  for (let round = 0; round < 5; round++) {
    let changed = false;
    const waiting = (await db.selectFrom("acctStripeBalanceTxns").selectAll().where("churchId", "=", churchId).where("status", "=", "waiting")
      .orderBy("createdAt").orderBy("id").execute()).sort((x, y) => PRIORITY[kindOf(x)] - PRIORITY[kindOf(y)]);
    for (const r of waiting) if (await processTxn(db, lookup, churchId, r.id, now)) changed = true;
    const payouts = await db.selectFrom("acctPayouts").select("id").where("churchId", "=", churchId)
      .where((eb) => eb.or([eb("postStatus", "=", "waiting"), eb.and([eb("postStatus", "=", "posted"), eb("status", "in", [...PAYOUT_ENDED])])]))
      .orderBy("createdAt").orderBy("id").execute();
    for (const p of payouts) if (await processPayout(db, churchId, p.id, now)) changed = true;
    if (!changed) break;
  }
}

export interface StripeRunSummary {
  churches: number;
  waiting: number;
  payoutsWaiting: number;
}

/**
 * Run after the daily sync (and every few minutes): rechecks recent Unassigned charges, refunds
 * and disputes against B1, posts whatever waited long enough, and retries everything waiting.
 */
export async function runStripePoster(db: Db, lookup: StripeGiftLookup, opts: { churchId?: string; now?: Date } = {}): Promise<StripeRunSummary> {
  const now = opts.now ?? new Date();
  let q = db.selectFrom("acctStripeAccounts").select("churchId");
  if (opts.churchId) q = q.where("churchId", "=", opts.churchId);
  const churches = (await q.execute()).map((r) => r.churchId);
  for (const churchId of churches) {
    const recheck = await db.selectFrom("acctStripeBalanceTxns").select("id").where("churchId", "=", churchId).where("basis", "=", "unassigned")
      .where("status", "=", "posted").where("createdAt", ">=", ago(now, RECHECK_DAYS * 86_400_000)).orderBy("createdAt").execute();
    const rows = recheck.length ? await db.selectFrom("acctStripeBalanceTxns").selectAll().where("id", "in", recheck.map((r) => r.id)).execute() : [];
    for (const r of rows.sort((x, y) => PRIORITY[kindOf(x)] - PRIORITY[kindOf(y)])) await processTxn(db, lookup, churchId, r.id, now);
    await settleChurch(db, lookup, churchId, now);
  }
  const count = async (table: "acctStripeBalanceTxns" | "acctPayouts", col: "status" | "postStatus") => {
    let c = db.selectFrom(table).select((eb) => eb.fn.countAll<string>().as("n")).where(col, "=", "waiting");
    if (opts.churchId) c = c.where("churchId", "=", opts.churchId);
    return Number((await c.executeTakeFirstOrThrow()).n);
  };
  return { churches: churches.length, waiting: await count("acctStripeBalanceTxns", "status"), payoutsWaiting: await count("acctPayouts", "postStatus") };
}

// ---------------------------------------------------------------------------------------------
// The Stripe balance check

export interface StripeBalanceCheck {
  /** The Stripe balance account on the books, all funds. */
  ledgerCents: number;
  /** What it should be from the mirror: the opening Stripe balance, plus every transaction since go-live, less payouts posted. */
  expectedCents: number;
  differenceCents: number;
  /** Transactions waiting to post (they explain a difference until they do). */
  waiting: number;
  waitingCents: number;
  /** Payouts Stripe has made that the books don't show yet (on their way, or waiting). */
  payoutsNotPosted: number;
  payoutsNotPostedCents: number;
  /**
   * Charges (ch_/py_ ids) where our fee the platform says it returned (application-fee refunds)
   * and what the church's account shows coming back differ, for a day or more.
   */
  feeReturnsUnmatched: string[];
  /**
   * Stripe's own stated balance at the last daily sync that could compare it, and what the
   * transactions we had read added up to at that moment. Null until a sync has compared them.
   * A difference means something Stripe did never reached us.
   */
  stripeActualCents: number | null;
  stripeReadCents: number | null;
  stripeActualAt: string | null;
}

/** Does the Stripe balance on the books agree with Stripe's own records, to the cent? */
export async function stripeBalanceCheck(db: Db, churchId: string, opts: { now?: Date } = {}): Promise<StripeBalanceCheck | null> {
  const stripe = await db.selectFrom("acctStripeAccounts").selectAll().where("churchId", "=", churchId).executeTakeFirst();
  if (!stripe) return null;
  const acct = await db.selectFrom("acctAccounts").select("id").where("churchId", "=", churchId).where("systemRole", "=", "stripe_balance").executeTakeFirstOrThrow();
  const sum = async (opening: boolean) => {
    let q = db.selectFrom("acctJournalLines as l").innerJoin("acctJournalEntries as e", "e.id", "l.entryId")
      .select((eb) => eb.fn.sum<string>("l.amountCents").as("s")).where("l.churchId", "=", churchId).where("l.accountId", "=", acct.id);
    if (opening) q = q.where("e.sourceType", "=", "opening_balance");
    return Number((await q.executeTakeFirst())?.s ?? 0);
  };
  const txns = await db.selectFrom("acctStripeBalanceTxns").selectAll().where("churchId", "=", churchId).where("createdAt", ">=", stripe.goLiveAt).execute();
  // Only what is on the church's account moves its balance; the platform's fee refunds confirm.
  // Failure and cancel credits for payouts made before go-live are real money back: counted too
  // (a payout since go-live and its credit are both left out, or both in through its reversal).
  // A payout missing from the mirror counts as one from before go-live (the sync lists every later one).
  const sinceGoLive = new Set((await db.selectFrom("acctPayouts").select("stripePayoutId").where("churchId", "=", churchId)
    .where("createdAt", ">=", stripe.goLiveAt).execute()).map((p) => p.stripePayoutId));
  const counted = txns.filter((t) => t.origin === "account"
    && (kindOf(t) !== "payout" || (isPayoutCredit(t) && !!t.sourceId && t.sourceId !== t.payoutId && !sinceGoLive.has(t.sourceId))));
  // Charge by charge: our fee the platform says it returned vs what the church's account shows.
  const returned = new Map<string, { platform: number; account: number; newest: string }>();
  for (const t of txns) {
    if (kindOf(t) !== "fee_refund" || !t.chargeId) continue;
    const r = returned.get(t.chargeId) ?? { platform: 0, account: 0, newest: t.createdAt };
    if (t.origin === "platform") r.platform += Number(t.amountCents); else r.account += Number(t.amountCents);
    if (t.createdAt > r.newest) r.newest = t.createdAt;
    returned.set(t.chargeId, r);
  }
  const cutoff = ago(opts.now ?? new Date(), GIFT_WAIT_MS);
  const unconfirmed = [...returned.entries()].filter(([, r]) => r.platform !== r.account && r.newest < cutoff).map(([chargeId]) => chargeId).sort();
  const payouts = await db.selectFrom("acctPayouts").selectAll().where("churchId", "=", churchId).where("createdAt", ">=", stripe.goLiveAt).execute();
  const posted = payouts.filter((p) => p.postStatus === "posted").reduce((s, p) => s + Number(p.amountCents), 0);
  const notPosted = payouts.filter((p) => p.postStatus === "waiting");
  const ledgerCents = await sum(false);
  const expectedCents = (await sum(true)) + counted.reduce((s, t) => s + Number(t.netCents), 0) - posted;
  const waiting = counted.filter((t) => t.status === "waiting");
  const sync = await db.selectFrom("acctStripeSync").select(["stripeBalanceCents", "mirrorBalanceCents", "stripeBalanceAt"]).where("churchId", "=", churchId).executeTakeFirst();
  return {
    ledgerCents, expectedCents, differenceCents: ledgerCents - expectedCents,
    waiting: waiting.length, waitingCents: waiting.reduce((s, t) => s + Number(t.netCents), 0),
    payoutsNotPosted: notPosted.length, payoutsNotPostedCents: notPosted.reduce((s, p) => s + Number(p.amountCents), 0),
    feeReturnsUnmatched: unconfirmed,
    stripeActualCents: sync?.stripeBalanceCents == null ? null : Number(sync.stripeBalanceCents),
    stripeReadCents: sync?.mirrorBalanceCents == null ? null : Number(sync.mirrorBalanceCents),
    stripeActualAt: sync?.stripeBalanceAt ?? null,
  };
}
