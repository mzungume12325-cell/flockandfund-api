// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import { LedgerError } from "../errors.js";

// The Stripe objects the poster reads, as plain data shaped like Stripe's API. The accounting
// package never calls Stripe: the webhook handler and the daily sync (a later step, in the B1
// fork) fetch these and pass them in. Only the fields the poster needs are listed. Pure: no
// database.

export interface StripeFeeDetail {
  /** stripe_fee, application_fee, or tax. */
  type: string;
  amount: number;
}

/** A balance transaction on the church's connected account. */
export interface StripeBalanceTransactionInput {
  /** The connected account (event.account), acct_... */
  account: string;
  /** txn_... */
  id: string;
  /** charge, payment, refund, payment_refund, payment_failure_refund, refund_failure, adjustment, application_fee_refund, payout, payout_failure, payout_cancel, stripe_fee, ... */
  type: string;
  /** What made it: ch_, py_, re_, pyr_, du_/dp_, fr_, po_ ... */
  source: string | null;
  /** Cents, signed as Stripe reports them. net = amount - fee. */
  amount: number;
  fee: number;
  net: number;
  fee_details: StripeFeeDetail[];
  /** Unix seconds. */
  created: number;
  available_on?: number | null;
  currency: string;
  reporting_category?: string | null;
  /** Filled by the sync from the source object: the charge (ch_/py_) a charge, refund or dispute belongs to. */
  charge?: string | null;
  /** For charges: the PaymentIntent and invoice B1 keeps in donations.transactionId. */
  payment_intent?: string | null;
  invoice?: string | null;
  /** The payout this transaction was paid out in (from listing a payout's balance transactions). */
  payout?: string | null;
}

/** Our platform fee returned to the church (application_fee.refunded, on the platform). */
export interface StripeApplicationFeeRefundInput {
  /** The connected account the application fee came from. */
  account: string;
  /** fr_... */
  id: string;
  /** Cents returned, exactly as Stripe reports (never recomputed). */
  amount: number;
  created: number;
  currency: string;
  /** The application fee, fee_... */
  fee?: string | null;
  /** The charge the fee was on. */
  charge?: string | null;
}

export interface StripePayoutInput {
  account: string;
  /** po_... */
  id: string;
  /** Cents; negative when Stripe pulls money from the bank. */
  amount: number;
  created: number;
  /** Unix seconds. */
  arrival_date?: number | null;
  /** pending, in_transit, paid, failed, canceled */
  status: string;
  automatic: boolean;
  currency: string;
  balance_transaction?: string | null;
  failure_balance_transaction?: string | null;
}

export type TxnKind = "charge" | "refund" | "dispute" | "fee_refund" | "payout" | "other";

const CHARGES = new Set(["charge", "payment"]);
// Money going back to (or, for a failed refund, coming back from) the donor of a charge. An ACH
// payment that fails after it succeeded is a payment_failure_refund: posted like a refund.
const REFUNDS = new Set(["refund", "payment_refund", "payment_failure_refund", "refund_failure"]);
const PAYOUTS = new Set(["payout", "payout_cancel", "payout_failure"]);
const DISPUTE_CATEGORIES = new Set(["dispute", "dispute_reversal"]);

export function txnKind(t: { type: string; reportingCategory: string | null; chargeId: string | null; origin: string }): TxnKind {
  if (t.origin === "platform" || t.type === "application_fee_refund") return "fee_refund";
  // Our fee coming back, as Stripe lists it on the church's account: category "fee", on the charge.
  if (t.type === "adjustment" && t.reportingCategory === "fee" && t.chargeId) return "fee_refund";
  if (PAYOUTS.has(t.type)) return "payout";
  if (CHARGES.has(t.type)) return "charge";
  // Without a charge id yet these wait for the sync to fill it in (see the poster).
  if (REFUNDS.has(t.type)) return "refund";
  if ((t.type === "adjustment" || t.type === "dispute") && DISPUTE_CATEGORIES.has(t.reportingCategory ?? "")) return "dispute";
  return "other";
}

function fail(code: string, message: string): never {
  throw new LedgerError(code, message);
}

const STRIPE_ID = /^[A-Za-z0-9_]{1,100}$/;
const MAX_CENTS = 1_000_000_000_000;

export function checkStripeId(value: unknown, field: string, required: boolean): string | null {
  if (value === null || value === undefined || value === "") {
    if (required) fail("BAD_STRIPE_OBJECT", `${field} is required`);
    return null;
  }
  if (typeof value !== "string" || !STRIPE_ID.test(value)) fail("BAD_STRIPE_OBJECT", `${field} isn't a Stripe id: ${JSON.stringify(value)}`);
  return value;
}

export function checkStripeCents(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || Math.abs(value) > MAX_CENTS) fail("BAD_STRIPE_OBJECT", `${field} must be whole cents`);
  return value;
}

export function checkUnix(value: unknown, field: string): number {
  // 2000-01-01 to 2999: Stripe times are seconds, never milliseconds.
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 946_684_800 || value > 32_503_680_000) fail("BAD_STRIPE_OBJECT", `${field} must be a Unix time in seconds`);
  return value;
}

export function checkCurrency(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z]{3}$/.test(value)) fail("BAD_STRIPE_OBJECT", "currency must be a 3-letter code");
  return value.toUpperCase();
}

/** Stripe's fee split into its own fee (with any tax on it) and our platform fee, checked against the total. */
export function splitFees(fee: number, details: StripeFeeDetail[]): { stripeFeeCents: number; applicationFeeCents: number } {
  if (!Array.isArray(details)) fail("BAD_STRIPE_OBJECT", "fee_details must be a list");
  let total = 0;
  let app = 0;
  for (const d of details) {
    const amount = checkStripeCents(d?.amount, "fee_details amount");
    if (typeof d.type !== "string") fail("BAD_STRIPE_OBJECT", "fee_details type must be text");
    total += amount;
    if (d.type === "application_fee") app += amount;
  }
  if (total !== fee) fail("BAD_STRIPE_OBJECT", `fee_details add up to ${total}, not the fee ${fee}`);
  return { stripeFeeCents: fee - app, applicationFeeCents: app };
}

/** Unix seconds as MySQL DATETIME(3) text in UTC. */
export function unixToUtc(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace("T", " ").slice(0, 23);
}

/** A stored UTC DATETIME(3) as milliseconds. */
export function utcToMs(value: string): number {
  return new Date(`${value.replace(" ", "T")}Z`).getTime();
}

/** The church's calendar date for a stored UTC time. */
export function churchDay(utc: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(utcToMs(utc)));
}

/**
 * The UTC moment a calendar day starts in a time zone, as DATETIME(3) text: the first instant
 * whose local date is that day. Usually local midnight; where clocks spring forward at midnight
 * (Beirut, Cairo, Santiago...) midnight doesn't exist and the day starts at 01:00.
 */
export function dayStartUtc(isoDate: string, timeZone: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) throw new Error(`Not a date: ${isoDate}`);
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  const localDate = (ms: number) => fmt.format(new Date(ms));
  const [y, m, d] = isoDate.split("-").map(Number);
  const utcMidnight = Date.UTC(y, m - 1, d);
  // Every zone's offset is within -12h..+14h, so the day starts somewhere in this window.
  let lo = utcMidnight - 15 * 3_600_000; // local date is before the target here
  let hi = utcMidnight + 13 * 3_600_000; // and on or after it here
  if (!(localDate(lo) < isoDate && localDate(hi) >= isoDate)) throw new Error(`Can't find the start of ${isoDate} in ${timeZone}`);
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (localDate(mid) >= isoDate) hi = mid; else lo = mid;
  }
  return new Date(hi).toISOString().replace("T", " ").slice(0, 23);
}

/**
 * Split `total` cents over weights in proportion, rounding to the cent by largest remainder (ties
 * go to the earlier weight), so the parts always add up to the total exactly. Weights must be
 * positive. The parts carry the total's sign.
 */
export function spread<K>(total: number, weights: { key: K; weight: number }[]): { key: K; cents: number }[] {
  if (!weights.length) fail("NOTHING_TO_SPREAD", "nothing to spread over");
  const sum = weights.reduce((s, w) => s + BigInt(w.weight), 0n);
  if (weights.some((w) => !Number.isSafeInteger(w.weight) || w.weight <= 0) || sum <= 0n) fail("NOTHING_TO_SPREAD", "weights must be positive cents");
  const abs = BigInt(Math.abs(total));
  const parts = weights.map((w, i) => {
    const q = abs * BigInt(w.weight);
    return { i, key: w.key, cents: q / sum, rem: q % sum };
  });
  let left = abs - parts.reduce((s, p) => s + p.cents, 0n);
  for (const p of [...parts].sort((a, b) => (a.rem === b.rem ? a.i - b.i : a.rem > b.rem ? -1 : 1))) {
    if (left <= 0n) break;
    p.cents += 1n;
    left -= 1n;
  }
  const sign = total < 0 ? -1 : 1;
  return parts.map((p) => ({ key: p.key, cents: sign * Number(p.cents) }));
}
