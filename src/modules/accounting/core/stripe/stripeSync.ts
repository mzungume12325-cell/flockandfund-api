// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { Kysely } from "kysely";
import type { AccountingDatabase } from "../db/types.js";
import { newId } from "../ids.js";
import { nowUtc } from "../dates.js";
import { checkStripeId, unixToUtc, utcToMs, type StripeBalanceTransactionInput, type StripePayoutInput } from "./stripeObjects.js";
import {
  ingestApplicationFeeRefund, ingestBalanceTransaction, ingestPayout, runStripePoster, type StripeGiftLookup, type StripeRunSummary,
} from "./stripePoster.js";

// The Stripe sync: reads each church's connected account from Stripe and feeds the poster
// (stripePoster.ts). The poster never calls Stripe; this file is the only part that does, and only
// through a StripeReader, so it runs the same against the real API (stripeReaderFromSdk), a
// sandbox, or the fakes in the tests.
//
// Two ways in, both safe to repeat and to run at the same time (every ingest is keyed by Stripe's
// id and posts once):
//   - syncStripeAccount(..., { mode: "daily" }): from where the last good daily sync got to (less
//     a 3-day overlap), or from go-live the first time. It moves syncedThrough on only when every
//     object went in, so a gap left by an outage or a bad object is read again next time.
//   - handleStripeEvent: a webhook is only a nudge. The event names the church's account; the
//     sync then reads the last two days of that account from Stripe itself, so a webhook's partial
//     copy, an event that never arrives, or events out of order change nothing. It never moves
//     syncedThrough.
//
// What one sync reads, for a church's account:
//   1. Every balance transaction created in the window, with its source expanded, so a charge
//      carries its PaymentIntent and invoice (what B1 keeps in donations.transactionId) and a
//      refund or dispute names its charge.
//   2. The charge of any refund, dispute or our-fee-back adjustment whose charge isn't in the
//      mirror yet (it may be older than the window, or from before go-live).
//   3. Payouts: those created in the window, any the window's balance transactions mention (a
//      payout_failure or payout_cancel names its payout, which may be from before go-live), and
//      any in the mirror still on their way or waiting to post. For an automatic payout from
//      after go-live that has finished (paid, failed or cancelled), the exact balance
//      transactions in it, each marked with the payout, which is how the poster splits it by fund.
//   4. Our application fee refunds (on the platform) for every charge with a refund, dispute or
//      fee coming back in this sync: the confirmation the balance check compares with.
//   5. runStripePoster for the church, so whatever waited for these posts now.

type Db = Kysely<AccountingDatabase>;

// ---------------------------------------------------------------------------------------------
// The Stripe objects as the API returns them (only the fields read here)

type Ref<T> = string | T | null | undefined;

export interface RawSource {
  id: string;
  object?: string;
  charge?: Ref<{ id: string }>;
  payment_intent?: Ref<{ id: string }>;
  invoice?: Ref<{ id: string }>;
  /** On a fee_refund (fr_): the application fee it returns. */
  fee?: Ref<{ id: string }>;
}

export interface RawBalanceTransaction {
  id: string;
  type: string;
  source?: Ref<RawSource>;
  amount: number;
  fee: number;
  net: number;
  fee_details?: { type: string; amount: number }[];
  created: number;
  available_on?: number | null;
  currency: string;
  reporting_category?: string | null;
}

export interface RawCharge {
  id: string;
  object?: string;
  payment_intent?: Ref<{ id: string }>;
  invoice?: Ref<{ id: string }>;
  balance_transaction?: Ref<RawBalanceTransaction>;
  /** Cents charged and cents refunded so far (Stripe always sends both). */
  amount?: number;
  amount_refunded?: number;
}

export interface RawPayout {
  id: string;
  amount: number;
  created: number;
  arrival_date?: number | null;
  status: string;
  automatic: boolean;
  currency: string;
  balance_transaction?: Ref<{ id: string }>;
  failure_balance_transaction?: Ref<{ id: string }>;
}

export interface RawFeeRefund {
  id: string;
  amount: number;
  created: number;
  currency: string;
  fee?: Ref<{ id: string }>;
}

/** What the sync reads from Stripe. Account calls use the Stripe-Account header (the church). */
export interface StripeReader {
  /** The account's balance transactions, newest first is fine; source expanded. */
  balanceTransactions(account: string, query: { createdGte?: number; payout?: string }): AsyncIterable<RawBalanceTransaction>;
  payouts(account: string, query: { createdGte: number }): AsyncIterable<RawPayout>;
  payout(account: string, id: string): Promise<RawPayout>;
  /** A charge with its balance_transaction expanded. */
  charge(account: string, id: string): Promise<RawCharge>;
  /** On the platform: the refunds of our application fee on this (connected account's) charge. */
  applicationFeeRefunds(charge: string): AsyncIterable<RawFeeRefund>;
  /** On the platform: every refund of our application fees created since then, from any church. */
  platformFeeRefunds(createdGte: number): AsyncIterable<RawFeeRefund>;
  /** On the platform: one of our application fees (which church, which charge). */
  applicationFee(id: string): Promise<RawApplicationFee>;
  /** The disputes on one of the account's charges. */
  disputes(account: string, charge: string): AsyncIterable<{ id: string; status: string }>;
  /** The account's balance as Stripe states it right now. */
  balance(account: string): Promise<RawBalance>;
}

export interface RawBalance {
  available: { amount: number; currency: string }[];
  pending: { amount: number; currency: string }[];
}

/** Stripe's balance for one currency: available plus pending, in cents. */
export function balanceCents(b: RawBalance, currency: string): number {
  const of = (rows: { amount: number; currency: string }[] | undefined) => (rows ?? []).filter((r) => r.currency.toLowerCase() === currency.toLowerCase()).reduce((s, r) => s + r.amount, 0);
  return of(b.available) + of(b.pending);
}

export interface RawApplicationFee {
  id: string;
  account: Ref<{ id: string }>;
  charge: Ref<{ id: string }>;
}

/** The parts of the official `stripe` package the reader uses (any recent version). */
export interface StripeSdkLike {
  balanceTransactions: { list(params: object, options?: { stripeAccount: string }): AsyncIterable<unknown> };
  disputes: { list(params: object, options: { stripeAccount: string }): AsyncIterable<unknown> };
  balance: { retrieve(params: object, options: { stripeAccount: string }): Promise<unknown> };
  payouts: {
    list(params: object, options: { stripeAccount: string }): AsyncIterable<unknown>;
    retrieve(id: string, params: object, options: { stripeAccount: string }): Promise<unknown>;
  };
  charges: { retrieve(id: string, params: object, options: { stripeAccount: string }): Promise<unknown> };
  applicationFees: {
    list(params: object): AsyncIterable<unknown>;
    listRefunds(id: string, params: object): AsyncIterable<unknown>;
    retrieve(id: string): Promise<unknown>;
  };
}

/** A StripeReader over the official client (`new Stripe(platformSecretKey)`). */
export function stripeReaderFromSdk(stripe: StripeSdkLike): StripeReader {
  return {
    balanceTransactions: (account, q) => stripe.balanceTransactions.list({
      limit: 100, expand: ["data.source"], ...(q.createdGte != null ? { created: { gte: q.createdGte } } : {}), ...(q.payout ? { payout: q.payout } : {}),
    }, { stripeAccount: account }) as AsyncIterable<RawBalanceTransaction>,
    payouts: (account, q) => stripe.payouts.list({ limit: 100, created: { gte: q.createdGte } }, { stripeAccount: account }) as AsyncIterable<RawPayout>,
    payout: async (account, id) => (await stripe.payouts.retrieve(id, {}, { stripeAccount: account })) as RawPayout,
    charge: async (account, id) => (await stripe.charges.retrieve(id, { expand: ["balance_transaction"] }, { stripeAccount: account })) as RawCharge,
    platformFeeRefunds: (createdGte) => (async function* () {
      // The platform's own balance: each refund of our fee is an application_fee_refund whose source is the fr_.
      for await (const bt of stripe.balanceTransactions.list({ limit: 100, type: "application_fee_refund", created: { gte: createdGte }, expand: ["data.source"] }) as AsyncIterable<RawBalanceTransaction>) {
        const fr = objOf(bt.source);
        if (fr) yield { id: fr.id, amount: Math.abs(bt.amount), created: bt.created, currency: bt.currency, fee: fr.fee ?? null };
      }
    })(),
    applicationFee: async (id) => (await stripe.applicationFees.retrieve(id)) as RawApplicationFee,
    balance: async (account) => (await stripe.balance.retrieve({}, { stripeAccount: account })) as RawBalance,
    disputes: (account, charge) => stripe.disputes.list({ limit: 100, charge }, { stripeAccount: account }) as AsyncIterable<{ id: string; status: string }>,
    applicationFeeRefunds: (charge) => (async function* () {
      for await (const fee of stripe.applicationFees.list({ limit: 100, charge }) as AsyncIterable<{ id: string }>) {
        yield* stripe.applicationFees.listRefunds(fee.id, { limit: 100 }) as AsyncIterable<RawFeeRefund>;
      }
    })(),
  };
}

// ---------------------------------------------------------------------------------------------
// Turning Stripe's objects into the poster's inputs (pure)

const idOf = (r: Ref<{ id: string }>): string | null => (r == null ? null : typeof r === "string" ? r : r.id);
const objOf = <T extends { id: string }>(r: Ref<T>): T | null => (r != null && typeof r === "object" ? r : null);
const CHARGE_TYPES = new Set(["charge", "payment"]);
const PAYOUT_TYPES = new Set(["payout", "payout_failure", "payout_cancel"]);
const isChargeId = (id: string | null) => !!id && /^(ch|py)_/.test(id);

/** The charge (and for a charge, its PaymentIntent and invoice) a balance transaction belongs to. */
export function chargeFacts(bt: RawBalanceTransaction): { charge: string | null; paymentIntent: string | null; invoice: string | null; known: boolean } {
  const src = objOf(bt.source);
  const sourceId = idOf(bt.source);
  if (!src) {
    // Not expanded: only the id is known. A charge's own id is its charge; the rest needs a fetch.
    return { charge: isChargeId(sourceId) ? sourceId : null, paymentIntent: null, invoice: null, known: !sourceId || (!CHARGE_TYPES.has(bt.type) && !needsCharge(bt)) };
  }
  if (src.object === "charge" || (!src.object && isChargeId(src.id))) {
    return { charge: src.id, paymentIntent: idOf(src.payment_intent), invoice: idOf(src.invoice), known: true };
  }
  return { charge: idOf(src.charge), paymentIntent: null, invoice: null, known: true };
}

/** Does this transaction belong to a charge the poster must find (a refund, dispute or our fee back)? */
function needsCharge(bt: RawBalanceTransaction): boolean {
  if (CHARGE_TYPES.has(bt.type) || PAYOUT_TYPES.has(bt.type)) return false;
  return /refund|dispute/.test(bt.type) || bt.type === "adjustment";
}

export function toBalanceTxnInput(account: string, bt: RawBalanceTransaction, opts: { payout?: string | null } = {}): StripeBalanceTransactionInput {
  const f = chargeFacts(bt);
  return {
    account, id: bt.id, type: bt.type, source: idOf(bt.source), amount: bt.amount, fee: bt.fee, net: bt.net, fee_details: bt.fee_details ?? [],
    created: bt.created, available_on: bt.available_on ?? null, currency: bt.currency, reporting_category: bt.reporting_category ?? null,
    charge: f.charge, payment_intent: f.paymentIntent, invoice: f.invoice, payout: opts.payout ?? null,
  };
}

export function toPayoutInput(account: string, p: RawPayout): StripePayoutInput {
  return {
    account, id: p.id, amount: p.amount, created: p.created, arrival_date: p.arrival_date ?? null, status: p.status, automatic: p.automatic,
    currency: p.currency, balance_transaction: idOf(p.balance_transaction), failure_balance_transaction: idOf(p.failure_balance_transaction),
  };
}

// ---------------------------------------------------------------------------------------------
// The sync

export interface StripeSyncDeps {
  db: Db;
  lookup: StripeGiftLookup;
  reader: StripeReader;
  /** Needed to return our fee when a gift is refunded or a church loses a dispute. */
  writer?: StripeFeeWriter;
}

/** The one thing we ever write to Stripe from here: returning our application fee (on the platform). */
export interface StripeFeeWriter {
  /** Our application fee on a church's charge, or null if there is none (an ACH gift, say). */
  applicationFeeForCharge(charge: string): Promise<{ id: string; amount: number; amount_refunded: number } | null>;
  refundApplicationFee(feeId: string, amount: number, idempotencyKey: string): Promise<{ id: string }>;
}

/** A StripeFeeWriter over the official client. */
export function stripeFeeWriterFromSdk(stripe: StripeFeeSdkLike): StripeFeeWriter {
  return {
    applicationFeeForCharge: async (charge) => {
      for await (const fee of stripe.applicationFees.list({ limit: 1, charge }) as AsyncIterable<{ id: string; amount: number; amount_refunded: number }>) return fee;
      return null;
    },
    refundApplicationFee: async (feeId, amount, idempotencyKey) => (await stripe.applicationFees.createRefund(feeId, { amount }, { idempotencyKey })) as { id: string },
  };
}

export interface StripeFeeSdkLike {
  applicationFees: {
    list(params: object): AsyncIterable<unknown>;
    createRefund(id: string, params: object, options: { idempotencyKey: string }): Promise<unknown>;
  };
}

export interface StripeSyncResult {
  status: "ok" | "errors" | "failed" | "skipped";
  churchId: string | null;
  stripeAccountId: string;
  /** Unix seconds the window started at. */
  since: number | null;
  balanceTxns: number;
  payouts: number;
  chargesFetched: number;
  feeRefunds: number;
  /** One line per object that couldn't go in (the rest still did), or the reason the sync stopped. */
  errors: string[];
  poster: StripeRunSummary | null;
}

/** The daily sync reads again this far back from where the last good one got to. */
export const SYNC_OVERLAP_SECONDS = 3 * 86_400;
/** A webhook's nudge reads this far back. */
export const RECENT_SECONDS = 2 * 86_400;
const SYNC_ALERT = "stripe_sync_failed";
const ENDED = new Set(["paid", "failed", "canceled"]);
const msg = (err: unknown) => String(err instanceof Error ? err.message : err).slice(0, 300);
const toUnix = (utc: string) => Math.floor(utcToMs(utc) / 1000);
/** How far back the daily sync looks for disputes that may have been lost since. */
export const DISPUTE_SWEEP_DAYS = 120;
/** How far back the daily sync looks for refunded gifts whose share of our fee hasn't gone back yet. */
export const REFUND_SWEEP_DAYS = 120;

/** Read one church's Stripe account and post what's new. Never throws for Stripe's or the poster's errors: they're in the result (and an alert). */
export async function syncStripeAccount(deps: StripeSyncDeps, opts: { stripeAccountId: string; mode: "daily" | "recent"; now?: Date }): Promise<StripeSyncResult> {
  const { db, lookup, reader } = deps;
  const now = opts.now ?? new Date();
  const account = checkStripeId(opts.stripeAccountId, "stripeAccountId", true)!;
  const result: StripeSyncResult = { status: "ok", churchId: null, stripeAccountId: account, since: null, balanceTxns: 0, payouts: 0, chargesFetched: 0, feeRefunds: 0, errors: [], poster: null };
  const link = await db.selectFrom("acctStripeAccounts").selectAll().where("stripeAccountId", "=", account).executeTakeFirst();
  if (!link) return { ...result, status: "skipped" };
  const churchId = result.churchId = link.churchId;
  const state = await db.selectFrom("acctStripeSync").selectAll().where("churchId", "=", churchId).executeTakeFirst();
  const goLive = toUnix(link.goLiveAt);
  const nowUnix = Math.floor(now.getTime() / 1000);
  const since = result.since = opts.mode === "recent"
    ? nowUnix - RECENT_SECONDS
    // Stripe's balance and what we have read disagreed last time: something is missing, maybe from
    // well before the usual overlap, so read everything since go-live again (re-reading is harmless).
    : state?.stripeBalanceCents != null && state.mirrorBalanceCents != null && Number(state.stripeBalanceCents) !== Number(state.mirrorBalanceCents) ? goLive
    : state?.syncedThrough ? Math.max(goLive, toUnix(state.syncedThrough) - SYNC_OVERLAP_SECONDS) : goLive;

  const fees = new Map<string, Promise<RawApplicationFee>>();
  const feeOf = (id: string) => { if (!fees.has(id)) fees.set(id, reader.applicationFee(id)); return fees.get(id)!; };
  const attempt = async (what: string, fn: () => Promise<unknown>) => {
    try { await fn(); return true; } catch (err) { result.errors.push(`${what}: ${msg(err)}`); return false; }
  };

  // Stripe's own balance, read before and after the transactions (daily only). If it is the same
  // both times nothing moved while we read, so it can be compared with what we read, to the cent.
  const settings = await db.selectFrom("acctSettings").select("currency").where("churchId", "=", churchId).executeTakeFirst();
  const currency = settings?.currency ?? "usd";
  let balanceBefore: number | null = null;
  let actual: { stripeCents: number; mirrorCents: number } | null = null;

  try {
    if (opts.mode === "daily") await attempt("Stripe's balance", async () => { balanceBefore = balanceCents(await reader.balance(account), currency); });

    // 1. Balance transactions in the window, oldest first.
    const txns: RawBalanceTransaction[] = [];
    for await (const bt of reader.balanceTransactions(account, { createdGte: since })) txns.push(bt);
    txns.sort((a, b) => a.created - b.created || (a.id < b.id ? -1 : 1));
    const chargesTouched = new Set<string>();
    const payoutIds = new Set<string>();
    for (const raw of txns) {
      let bt = raw;
      // A charge whose source wasn't expanded: fetch it, so B1's gift can be found by PaymentIntent.
      if (CHARGE_TYPES.has(bt.type) && !chargeFacts(bt).known && idOf(bt.source)) {
        const got = await attempt(`charge ${idOf(bt.source)}`, async () => {
          const c = await reader.charge(account, idOf(bt.source)!);
          result.chargesFetched++;
          bt = { ...bt, source: { id: c.id, object: "charge", payment_intent: c.payment_intent, invoice: c.invoice } };
        });
        if (!got) continue;
      }
      const input = toBalanceTxnInput(account, bt);
      // Our fee coming back listed as an application_fee_refund (source fr_): its charge is the fee's.
      if (bt.type === "application_fee_refund" && !input.charge) {
        const feeId = idOf(objOf(bt.source)?.fee);
        if (feeId) await attempt(`application fee ${feeId}`, async () => { input.charge = idOf((await feeOf(feeId)).charge); });
      }
      if (await attempt(`balance transaction ${bt.id}`, () => ingestBalanceTransaction(db, lookup, input, { now }))) result.balanceTxns++;
      if (input.charge && (needsCharge(bt) || bt.type === "application_fee_refund")) chargesTouched.add(input.charge);
      if (PAYOUT_TYPES.has(bt.type) && input.source && /^po_/.test(input.source)) payoutIds.add(input.source);
    }

    // 2. Charges the mirror is missing, for refunds, disputes and our fee coming back.
    for (const chargeId of chargesTouched) {
      const have = await db.selectFrom("acctStripeBalanceTxns").select("id").where("churchId", "=", churchId).where("origin", "=", "account")
        .where("chargeId", "=", chargeId).where("type", "in", [...CHARGE_TYPES]).executeTakeFirst();
      if (have) continue;
      await attempt(`charge ${chargeId}`, async () => {
        const c = await reader.charge(account, chargeId);
        result.chargesFetched++;
        const bt = objOf(c.balance_transaction);
        if (!bt) throw new Error("Stripe didn't return its balance transaction");
        await ingestBalanceTransaction(db, lookup, toBalanceTxnInput(account, { ...bt, source: { id: c.id, object: "charge", payment_intent: c.payment_intent, invoice: c.invoice } }), { now });
        result.balanceTxns++;
      });
    }

    // 3. Payouts.
    const payouts = new Map<string, RawPayout>();
    for await (const p of reader.payouts(account, { createdGte: since })) payouts.set(p.id, p);
    const unfinished = await db.selectFrom("acctPayouts").select("stripePayoutId").where("churchId", "=", churchId)
      .where((eb) => eb.or([eb("status", "in", ["pending", "in_transit"]), eb("postStatus", "=", "waiting")])).execute();
    for (const u of unfinished) payoutIds.add(u.stripePayoutId);
    for (const id of payoutIds) {
      if (!payouts.has(id)) await attempt(`payout ${id}`, async () => { payouts.set(id, await reader.payout(account, id)); });
    }
    for (const p of [...payouts.values()].sort((a, b) => a.created - b.created || (a.id < b.id ? -1 : 1))) {
      if (p.automatic && ENDED.has(p.status) && p.created >= goLive) {
        const inIt: RawBalanceTransaction[] = [];
        const listed = await attempt(`payout ${p.id}'s transactions`, async () => { for await (const bt of reader.balanceTransactions(account, { payout: p.id })) inIt.push(bt); });
        if (!listed) continue;
        inIt.sort((a, b) => a.created - b.created || (a.id < b.id ? -1 : 1));
        for (const bt of inIt) {
          await attempt(`balance transaction ${bt.id} in payout ${p.id}`, () => ingestBalanceTransaction(db, lookup, toBalanceTxnInput(account, bt, { payout: p.id }), { now }));
        }
      }
      if (await attempt(`payout ${p.id}`, () => ingestPayout(db, lookup, toPayoutInput(account, p), { now }))) result.payouts++;
    }

    // 4. Our application fee refunds, on the platform: for the charges touched, and every one made
    //    in the window (so a refund the church's account never shows is still compared and flagged).
    const seenFr = new Set<string>();
    const ingestFr = async (r: RawFeeRefund, chargeId: string) => {
      if (seenFr.has(r.id)) return;
      seenFr.add(r.id);
      if (await attempt(`application fee refund ${r.id}`, () => ingestApplicationFeeRefund(db, lookup, {
        account, id: r.id, amount: r.amount, created: r.created, currency: r.currency, fee: idOf(r.fee), charge: chargeId,
      }, { now }))) result.feeRefunds++;
    };
    for (const chargeId of chargesTouched) {
      await attempt(`our fee refunds on ${chargeId}`, async () => { for await (const r of reader.applicationFeeRefunds(chargeId)) await ingestFr(r, chargeId); });
    }
    await attempt("our fee refunds on the platform", async () => {
      for await (const r of reader.platformFeeRefunds(since)) {
        const feeId = idOf(r.fee);
        if (!feeId || seenFr.has(r.id)) continue;
        const f = await feeOf(feeId);
        const charge = idOf(f.charge);
        if (idOf(f.account) === account && charge) await ingestFr(r, charge);
      }
    });

    // 4b. Lost disputes (daily only): our fee goes back to the church. The webhook does this at
    //     once; this catches any it missed (a Stripe error, an outage). Safe to repeat: only what
    //     of the fee isn't refunded yet is returned.
    if (opts.mode === "daily") {
      const disputed = await db.selectFrom("acctStripeBalanceTxns").select("chargeId").distinct().where("churchId", "=", churchId).where("origin", "=", "account")
        .where("reportingCategory", "=", "dispute").where("chargeId", "is not", null).where("createdAt", ">=", unixToUtc(nowUnix - DISPUTE_SWEEP_DAYS * 86_400)).execute();
      for (const { chargeId } of disputed) {
        await attempt(`disputes on ${chargeId}`, async () => {
          for await (const d of reader.disputes(account, chargeId!)) {
            if (d.status !== "lost") continue;
            if (!deps.writer) throw new Error(`dispute ${d.id} was lost: our fee is owed back, but this sync has no writer to return it`);
            await returnFeeForDispute(deps.writer, { disputeId: d.id, charge: chargeId! });
          }
        });
      }
    }

    // 4c. Refunded gifts (daily only): our fee goes back with the refund, in proportion. A refund
    //     made through our own giving flow already returns it (refund_application_fee); this
    //     covers refunds made anywhere else, such as the church's Stripe Dashboard. Safe to
    //     repeat: only what is still owed is returned.
    if (opts.mode === "daily") {
      const refunded = await db.selectFrom("acctStripeBalanceTxns").select("chargeId").distinct().where("churchId", "=", churchId).where("origin", "=", "account")
        .where("reportingCategory", "=", "refund").where("chargeId", "is not", null).where("createdAt", ">=", unixToUtc(nowUnix - REFUND_SWEEP_DAYS * 86_400)).execute();
      for (const { chargeId } of refunded) {
        await attempt(`our fee on refunded ${chargeId}`, async () => {
          if (!deps.writer) throw new Error(`charge ${chargeId} was refunded: our fee may be owed back, but this sync has no writer to return it`);
          await returnFeeForRefund(deps.writer, reader, { account, charge: chargeId! });
        });
      }
    }

    // 4d. Stripe's balance again. Steady and nothing failed: keep it with what the transactions
    //     we hold add up to (the opening Stripe balance plus every net since go-live, payouts
    //     included, since Stripe takes a payout off the balance when it is created).
    if (opts.mode === "daily" && balanceBefore != null && !result.errors.length) {
      await attempt("Stripe's balance", async () => {
        const after = balanceCents(await reader.balance(account), currency);
        if (after !== balanceBefore) return; // money moved while we were reading: compare tomorrow
        actual = { stripeCents: after, mirrorCents: await mirrorBalance(db, churchId, link.goLiveAt) };
      });
    }

    // 5. Post whatever was waiting on these.
    result.poster = await runStripePoster(db, lookup, { churchId, now });
  } catch (err) {
    result.status = "failed";
    result.errors.push(`stopped: ${msg(err)}`);
  }
  if (result.status !== "failed" && result.errors.length) result.status = "errors";
  try {
    await saveState(db, { churchId, account, ok: result.status === "ok", mode: opts.mode, syncedThrough: unixToUtc(nowUnix), errors: result.errors, actual });
  } catch (err) {
    result.errors.push(`saving the sync state: ${msg(err)}`);
    if (result.status === "ok") result.status = "errors";
  }
  return result;
}

/** What the Stripe transactions we hold say the balance is: the opening Stripe balance plus every account transaction's net since go-live. */
async function mirrorBalance(db: Db, churchId: string, goLiveAt: string): Promise<number> {
  const acct = await db.selectFrom("acctAccounts").select("id").where("churchId", "=", churchId).where("systemRole", "=", "stripe_balance").executeTakeFirstOrThrow();
  const opening = await db.selectFrom("acctJournalLines as l").innerJoin("acctJournalEntries as e", "e.id", "l.entryId")
    .select((eb) => eb.fn.sum<string>("l.amountCents").as("s")).where("l.churchId", "=", churchId).where("l.accountId", "=", acct.id).where("e.sourceType", "=", "opening_balance").executeTakeFirst();
  const txns = await db.selectFrom("acctStripeBalanceTxns").select((eb) => eb.fn.sum<string>("netCents").as("s"))
    .where("churchId", "=", churchId).where("origin", "=", "account").where("createdAt", ">=", goLiveAt).executeTakeFirst();
  return Number(opening?.s ?? 0) + Number(txns?.s ?? 0);
}

async function saveState(db: Db, s: { churchId: string; account: string; ok: boolean; mode: "daily" | "recent"; syncedThrough: string; errors: string[]; actual?: { stripeCents: number; mirrorCents: number } | null }) {
  const at = nowUtc();
  const lastError = s.errors.length ? s.errors.join("; ").slice(0, 1000) : null;
  // The row exists before it's locked, so two first runs at once queue up instead of both inserting.
  await db.insertInto("acctStripeSync").ignore().values({ churchId: s.churchId, stripeAccountId: s.account, syncedThrough: null, lastRunAt: at, lastOkAt: null, lastError: null, stripeBalanceCents: null, mirrorBalanceCents: null, stripeBalanceAt: null }).execute();
  const cleanDaily = s.ok && s.mode === "daily";
  await db.transaction().execute(async (trx) => {
    const prev = await trx.selectFrom("acctStripeSync").selectAll().where("churchId", "=", s.churchId).forUpdate().executeTakeFirstOrThrow();
    // Only a clean daily sync moves syncedThrough on (never backwards), clears the error and the
    // alert: a webhook's clean two-day read says nothing about older gaps.
    const through = cleanDaily && (!prev.syncedThrough || prev.syncedThrough < s.syncedThrough) ? s.syncedThrough : prev.syncedThrough;
    await trx.updateTable("acctStripeSync").set({
      ...(s.actual ? { stripeBalanceCents: s.actual.stripeCents, mirrorBalanceCents: s.actual.mirrorCents, stripeBalanceAt: at } : {}),
      stripeAccountId: s.account, syncedThrough: through, lastRunAt: at, lastOkAt: s.ok ? at : prev.lastOkAt, lastError: cleanDaily ? null : s.ok ? prev.lastError : lastError,
    }).where("churchId", "=", s.churchId).execute();
    const open = await trx.selectFrom("acctAlerts").select("id").where("churchId", "=", s.churchId).where("kind", "=", SYNC_ALERT).where("resolvedAt", "is", null).execute();
    if (cleanDaily) {
      for (const a of open) await trx.updateTable("acctAlerts").set({ resolvedAt: at, resolvedBy: "stripe sync" }).where("id", "=", a.id).execute();
    } else if (!s.ok && !open.length) {
      await trx.insertInto("acctAlerts").values({
        id: newId(), churchId: s.churchId, kind: SYNC_ALERT, message: `Reading Stripe didn't finish: ${lastError ?? "unknown error"}`.slice(0, 1000), createdAt: at, resolvedAt: null, resolvedBy: null,
      }).execute();
    }
  });
}

/** The daily sync for every linked church, one at a time. */
export async function syncAllStripeAccounts(deps: StripeSyncDeps, opts: { now?: Date } = {}): Promise<StripeSyncResult[]> {
  const links = await deps.db.selectFrom("acctStripeAccounts").select("stripeAccountId").orderBy("createdAt").execute();
  const out: StripeSyncResult[] = [];
  for (const l of links) {
    try {
      out.push(await syncStripeAccount(deps, { stripeAccountId: l.stripeAccountId, mode: "daily", now: opts.now }));
    } catch (err) {
      // One church's trouble (its database row, say) never stops the others.
      out.push({ status: "failed", churchId: null, stripeAccountId: l.stripeAccountId, since: null, balanceTxns: 0, payouts: 0, chargesFetched: 0, feeRefunds: 0, errors: [`stopped: ${msg(err)}`], poster: null });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Webhooks

/** The events that mean "something on this church's Stripe balance changed". */
export const LEDGER_EVENT_PREFIXES = ["charge.", "payment_intent.", "payout.", "application_fee.", "balance.", "topup.", "transfer.", "refund."];

export interface StripeEventLike {
  id: string;
  type: string;
  account?: string | null;
  data: { object: { id?: string; object?: string; account?: Ref<{ id: string }>; status?: string; charge?: Ref<{ id: string }> } };
}

/**
 * On a lost dispute we give the church our fee back (decided Dec 13): whatever of the charge's
 * application fee isn't refunded yet. Keyed by the dispute, so Stripe's retries and a second
 * event never return it twice. The money then reaches the church's account as a `fee`
 * adjustment, which the sync posts like any other fee coming back.
 */
export async function returnFeeOnLostDispute(writer: StripeFeeWriter, event: StripeEventLike): Promise<{ feeId: string; refundedCents: number } | null> {
  const d = event.data?.object;
  if (event.type !== "charge.dispute.closed" || d?.object !== "dispute" || d.status !== "lost" || !d.id) return null;
  const charge = idOf(d.charge);
  if (!charge) return null;
  return returnFeeForDispute(writer, { disputeId: d.id, charge });
}

/** Return what's left of our fee on a lost dispute's charge. The key includes the amount, so a retry with a different amount left is a new request, never a rejected reuse. */
export async function returnFeeForDispute(writer: StripeFeeWriter, d: { disputeId: string; charge: string }): Promise<{ feeId: string; refundedCents: number } | null> {
  const fee = await writer.applicationFeeForCharge(d.charge);
  if (!fee) return null;
  const rest = fee.amount - fee.amount_refunded;
  if (rest <= 0) return { feeId: fee.id, refundedCents: 0 };
  await writer.refundApplicationFee(fee.id, rest, `fhg-dispute-lost:${d.disputeId}:${rest}`);
  return { feeId: fee.id, refundedCents: rest };
}

/**
 * How much of our fee is still owed back on a charge, given how much of the charge has been
 * refunded: the same share of the fee as of the gift (rounded to the cent, all of it on a full
 * refund), less what has already gone back. Never negative.
 */
export function feeOwedBack(fee: { amount: number; amount_refunded: number }, charge: { amount: number; amount_refunded: number }): number {
  if (!Number.isInteger(charge.amount) || charge.amount <= 0 || !Number.isInteger(charge.amount_refunded)) return 0;
  const refunded = Math.min(charge.amount, Math.max(0, charge.amount_refunded));
  const share = refunded >= charge.amount ? fee.amount : Math.round((fee.amount * refunded) / charge.amount);
  return Math.max(0, share - fee.amount_refunded);
}

/**
 * Return our fee on a refunded gift (decided Dec 12: refunds return our platform fee), however
 * the refund was made. Reads the charge and the fee from Stripe, so it never trusts our copy.
 * The key names the fee's refunded total after this return, so two runs that see the same state
 * ask for the same thing and Stripe answers the second from the first.
 */
export async function returnFeeForRefund(writer: StripeFeeWriter, reader: Pick<StripeReader, "charge">, r: { account: string; charge: string }): Promise<{ feeId: string; refundedCents: number } | null> {
  const fee = await writer.applicationFeeForCharge(r.charge);
  if (!fee) return null;
  const ch = await reader.charge(r.account, r.charge);
  if (ch.amount == null || ch.amount_refunded == null) throw new Error(`charge ${r.charge} came back without its amounts`);
  const owed = feeOwedBack(fee, { amount: ch.amount, amount_refunded: ch.amount_refunded });
  if (owed <= 0) return { feeId: fee.id, refundedCents: 0 };
  await writer.refundApplicationFee(fee.id, owed, `fhg-refund-fee:${fee.id}:${fee.amount_refunded + owed}`);
  return { feeId: fee.id, refundedCents: owed };
}

/**
 * Which church's account an event is about: event.account for Connect events; for our own
 * application-fee events (sent to the platform), the fee's account.
 */
export function stripeEventAccount(event: StripeEventLike): string | null {
  if (event.account) return event.account;
  const o = event.data?.object;
  return o && o.object === "application_fee" ? idOf(o.account) : null;
}

/**
 * Handle a verified webhook event (check the signature first: stripe.webhooks.constructEvent).
 * The work reads Stripe itself, so it can run from a queue and two events for one church can be
 * folded into one run. It throws only when returning our fee on a lost dispute fails: run it from
 * a queue that retries on a throw (or answer Stripe 500, so Stripe retries). The daily sync also
 * sweeps lost disputes, so a fee return missed here still happens within a day.
 */
export async function handleStripeEvent(deps: StripeSyncDeps, event: StripeEventLike, opts: { now?: Date } = {}): Promise<StripeSyncResult | null> {
  if (!LEDGER_EVENT_PREFIXES.some((p) => event.type.startsWith(p))) return null;
  const account = stripeEventAccount(event);
  if (!account) return null;
  const link = await deps.db.selectFrom("acctStripeAccounts").select("churchId").where("stripeAccountId", "=", account).executeTakeFirst();
  if (link && event.type === "charge.dispute.closed" && event.data?.object?.status === "lost") {
    if (!deps.writer) throw new Error("a lost dispute needs deps.writer to return our fee");
    await returnFeeOnLostDispute(deps.writer, event); // throws on a Stripe error (see above)
  }
  // A refund made outside our giving flow (the church's Stripe Dashboard): return our share now.
  // Without a writer here the daily sync reports it instead.
  const refundedCharge = event.type === "charge.refunded" && event.data?.object?.object === "charge" ? event.data.object.id : null;
  if (link && refundedCharge && deps.writer) await returnFeeForRefund(deps.writer, deps.reader, { account, charge: refundedCharge });
  return syncStripeAccount(deps, { stripeAccountId: account, mode: "recent", now: opts.now });
}

/** How the sync stands for a church (for month close and the treasurer's Stripe page). */
export async function stripeSyncStatus(db: Db, churchId: string) {
  return (await db.selectFrom("acctStripeSync").selectAll().where("churchId", "=", churchId).executeTakeFirst()) ?? null;
}
