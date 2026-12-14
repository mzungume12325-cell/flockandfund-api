// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import { createHash } from "node:crypto";
import type { LineInput } from "../posting/PostingService.js";
import type { GivingDonation } from "./givingSource.js";
import { isIsoDate } from "../dates.js";
import { methodKey } from "../setup/paymentMethods.js";

// What one B1 gift should look like in the ledger ("Gifts from B1" in the data model).
// Pure: no database, so every rule here is easy to test and to read.
//
// - Only the gift itself: money in, split by fund, on the gift date.
// - Online:   Dr Stripe balance / Cr Tithes and offerings, per fund. If the splits are less than
//             the amount, the donor covered the fee: Cr Donor-covered fees in General.
// - By hand:  Dr the account mapped for the method (usually Undeposited funds) / Cr income, per fund.
// - Refunds, fees and disputes never come from here: for online gifts they come from Stripe, so
//   a Stripe gift B1 marks "refunded" still posts. Any other gift marked refunded, pending or
//   failed posts nothing (and any earlier posting is reversed).
// - Gifts that can't post cleanly still post, because the money is real, through
//   "Gifts needing attention" in General, with the reason kept for the treasurer:
//     * whole-gift problems (no splits, splits over the amount, an unknown or inactive fund,
//       another currency, an amount that isn't whole cents): Dr the money's account / Cr Gifts
//       needing attention, so no income is reported to a fund until the gift is fixed in B1;
//     * an unmapped payment method: Dr Gifts needing attention instead of the bank side;
//     * a hand-entered gift whose splits fall short: the shortfall goes through Gifts needing
//       attention the same way.
//   When both sides would be Gifts needing attention, the credit goes to Tithes and offerings
//   (General) so the amount still shows on the holding account.
// - Gifts dated on or before the cutover day post nothing: the opening balances hold them.

export interface GiftContext {
  churchCurrency: string;
  /** The day the opening balances were taken. Gifts dated on or before it are already in them. */
  cutoverDate: string | null;
  generalFundId: string;
  /** B1 fund id -> accounting fund. */
  funds: Map<string, { id: string; active: boolean }>;
  /** Where the method's money lands; mapped=false means it fell back to Gifts needing attention. */
  methodAccount: { accountId: string; mapped: boolean };
  accounts: { contributions: string; coveredFees: string; attention: string; stripe: string };
}

export interface DesiredGift {
  /** Empty means the gift should have nothing in the ledger. */
  lines: LineInput[];
  date: string;
  memo: string;
  /** Plain-language reasons the treasurer should look at this gift; null when clean. */
  problem: string | null;
  /** Why nothing posts when that is expected (not a problem, and never stored), e.g. covered by the opening balances. */
  note?: string;
  /** Fingerprint of B1's facts about the gift: a change here means the gift itself changed. */
  factsHash: string;
  /** Fingerprint of the lines worked out from those facts and the church's current setup. */
  linesHash: string;
}

export const NOTHING_HASH = "0".repeat(64);

function toCents(amount: number): { cents: number; exact: boolean } {
  if (typeof amount !== "number" || !Number.isFinite(amount)) return { cents: 0, exact: false };
  const raw = amount * 100;
  const cents = Math.round(raw);
  return { cents, exact: Math.abs(raw - cents) < 1e-6 && Number.isSafeInteger(cents) };
}

function dollars(cents: number) {
  return `$${(cents / 100).toFixed(2)}`;
}

const MAX_CENTS = 1_000_000_000_000; // the posting service's limit per line ($10 billion)

export function shouldPost(d: GivingDonation, ctx: GiftContext): boolean {
  if (d.status === "complete") return true;
  // B1 marks a whole online gift refunded even for a partial refund, so a Stripe gift stays on
  // the books and the Stripe poster posts the real refund. Other gateways (PayPal, Paystack...)
  // have no refund feed here, so for them B1's flag is all there is: the gift comes off.
  if (d.status === "refunded" && d.transactionId && ctx.methodAccount.accountId === ctx.accounts.stripe) return true;
  return false;
}

/** B1's facts about a gift that decide what it posts. Changes in the church's setup don't change this. */
export function giftFactsHash(d: GivingDonation, ctx: GiftContext): string {
  if (!shouldPost(d, ctx)) return NOTHING_HASH;
  const splits = d.splits.map((x) => [x.fundId, x.amount] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]));
  return createHash("sha256").update(JSON.stringify({
    v: 1, date: d.date, amount: d.amount, currency: (d.currency ?? "").trim().toUpperCase(),
    method: methodKey(d.method), online: !!d.transactionId, splits,
  })).digest("hex");
}

export function desiredGift(d: GivingDonation, ctx: GiftContext): DesiredGift {
  const memoBase = `${(d.method ?? "").trim() || "Gift"}${d.transactionId ? " (online)" : ""}`.slice(0, 200).toWellFormed();
  const factsHash = giftFactsHash(d, ctx);
  const nothing = (problem: string | null): DesiredGift => ({ lines: [], date: d.date, memo: memoBase, problem, factsHash, linesHash: NOTHING_HASH });
  if (!shouldPost(d, ctx)) return nothing(null);
  // Gifts that can't be posted at all are held off the books with the reason, and post once fixed.
  if (!isIsoDate(d.date)) return nothing(`This gift needs attention: its date (${JSON.stringify(d.date)}) isn't a real date, so it wasn't posted.`);
  // The opening balances (undeposited cash, the Stripe balance) already hold it: posting it too would count it twice.
  // Skipped like a pending gift (no problem stored); the reason is only reported back.
  if (ctx.cutoverDate && d.date <= ctx.cutoverDate) {
    return { ...nothing(null), note: `Covered by the opening balances: dated ${d.date}, on or before the cutover (${ctx.cutoverDate}), so it isn't posted again.` };
  }

  const problems: string[] = [];
  const { cents: amount, exact } = toCents(d.amount);
  if (!exact) problems.push(`the amount (${d.amount}) isn't whole cents`);
  if (amount > MAX_CENTS) return nothing(`This gift needs attention: ${dollars(amount)} is more than one gift can be, so it wasn't posted.`);
  if (amount <= 0) return nothing(`the gift amount is ${dollars(amount)}, so nothing was posted`);
  if (d.currency && d.currency.trim().toUpperCase() !== ctx.churchCurrency.toUpperCase()) {
    problems.push(`it is in ${d.currency.toUpperCase()}, not ${ctx.churchCurrency.toUpperCase()}`);
  }

  const byFund = new Map<string, number>();
  let splitTotal = 0;
  if (!d.splits.length) problems.push("it has no fund split");
  for (const s of d.splits) {
    const { cents, exact: ok } = toCents(s.amount);
    const fund = ctx.funds.get(s.fundId);
    if (!ok || cents <= 0) problems.push(`a split of ${s.amount} isn't a positive amount in whole cents`);
    else if (!fund) problems.push("a split uses a fund that isn't set up in accounting");
    else if (!fund.active) problems.push("a split uses a fund that is switched off in accounting");
    else byFund.set(fund.id, (byFund.get(fund.id) ?? 0) + cents);
    splitTotal += cents;
  }
  if (splitTotal > amount) problems.push(`its splits (${dollars(splitTotal)}) add up to more than the gift (${dollars(amount)})`);

  const debit = ctx.methodAccount.accountId;
  const debitIsAttention = debit === ctx.accounts.attention;
  if (!ctx.methodAccount.mapped) problems.push(`payment method "${(d.method ?? "").trim() || "(none)"}" isn't mapped to an account`);
  const lines: LineInput[] = [];
  const line = (accountId: string, fundId: string, amountCents: number, memo: string) =>
    lines.push({ accountId, fundId, amountCents, memo, donationId: d.id });
  const general = ctx.generalFundId;

  const wholeGiftProblem = problems.length > (ctx.methodAccount.mapped ? 0 : 1);
  if (wholeGiftProblem) {
    line(debit, general, amount, "Gift needing attention");
    line(debitIsAttention ? ctx.accounts.contributions : ctx.accounts.attention, general, -amount, "Gift needing attention");
  } else {
    for (const [fundId, cents] of byFund) {
      line(debit, fundId, cents, "Gift");
      line(ctx.accounts.contributions, fundId, -cents, "Gift");
    }
    const short = amount - splitTotal;
    if (short > 0) {
      if (d.transactionId) {
        line(debit, general, short, "Fee covered by donor");
        line(ctx.accounts.coveredFees, general, -short, "Fee covered by donor");
      } else {
        problems.push(`its splits are ${dollars(short)} short of the gift`);
        line(debit, general, short, "Unsplit part of gift");
        line(debitIsAttention ? ctx.accounts.contributions : ctx.accounts.attention, general, -short, "Unsplit part of gift");
      }
    }
  }

  const problem = problems.length ? `This gift needs attention: ${problems.join("; ")}.`.slice(0, 500) : null;
  const linesHash = createHash("sha256").update(JSON.stringify({
    date: d.date, memo: memoBase,
    lines: lines.map((l) => [l.accountId, l.fundId, l.amountCents, l.memo]),
  })).digest("hex");
  return { lines, date: d.date, memo: memoBase, problem, factsHash, linesHash };
}
