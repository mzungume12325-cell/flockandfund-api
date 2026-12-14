// Copied from spikes/stripe-connect/src/fees.ts in the main repo (the trial that checked these
// numbers against Stripe's sandbox to the cent). Change both together.

// Platform fee and Cover the Fees math. All money is integer cents.
//
// Decided by Luca, 2026-12-12 (see CLAUDE.md):
// - Our fee is tiered on the church's online giving in the calendar month,
//   tax-bracket style: 0.55% on the first $10,000, 0.35% from $10,000 to
//   $30,000, 0.20% above $30,000. Only the part of a gift inside each band
//   gets that band's rate.
// - Capped at $5 per gift.
// - Our fee is on card gifts only. Bank (ACH) gifts carry no platform fee,
//   but they still count toward the month's giving, so they move a church
//   into the lower bands sooner.
//
// Stripe's own fee here is an ESTIMATE, used only to size Cover the Fees.
// The ledger always records the actual fee from the Stripe balance
// transaction, never this estimate.
//
// NOT FINAL: whether churches keep Stripe's 2.2% nonprofit rate once we add
// an application fee is still unconfirmed. Until then the card rate is a
// parameter, not a constant.

export type PaymentMethodKind = "card" | "ach";

export interface Band {
  /** Upper edge of the band in cents of month-to-date giving; null = no limit. */
  upToCents: number | null;
  /** Rate in hundredths of a percent: 55 = 0.55%. */
  basisPoints: number;
}

export const PLATFORM_BANDS: readonly Band[] = [
  { upToCents: 1_000_000, basisPoints: 55 },
  { upToCents: 3_000_000, basisPoints: 35 },
  { upToCents: null, basisPoints: 20 }
];

export const PLATFORM_FEE_CAP_CENTS = 500;

export interface StripeRate {
  /** Percent part in hundredths of a percent: 220 = 2.2%. */
  basisPoints: number;
  fixedCents: number;
  /** Per-payment cap (ACH is capped at $5). */
  capCents: number | null;
}

export const STRIPE_RATES = {
  cardNonprofit: { basisPoints: 220, fixedCents: 30, capCents: null as number | null },
  cardStandard: { basisPoints: 290, fixedCents: 30, capCents: null as number | null },
  ach: { basisPoints: 80, fixedCents: 0, capCents: 500 }
} as const satisfies Record<string, StripeRate>;

function assertCents(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative whole number of cents, got ${value}`);
  }
}

/** amount * bp / 10000, rounded half up, in exact integer math. */
function applyBasisPoints(amountTimesBp: number): number {
  return Math.floor((amountTimesBp + 5_000) / 10_000);
}

/**
 * Our application fee on one gift.
 * @param amountCents what the donor is charged (after Cover the Fees)
 * @param monthToDateCents church's online giving this calendar month BEFORE this gift
 */
export function platformFeeCents(
  amountCents: number,
  monthToDateCents: number,
  method: PaymentMethodKind = "card",
  bands: readonly Band[] = PLATFORM_BANDS,
  capCents: number = PLATFORM_FEE_CAP_CENTS
): number {
  assertCents("amountCents", amountCents);
  assertCents("monthToDateCents", monthToDateCents);
  if (method !== "card" || amountCents === 0) return 0;

  let start = monthToDateCents;
  const end = monthToDateCents + amountCents;
  let weighted = 0; // sum of (cents in band * band bp)
  let bandStart = 0;
  for (const band of bands) {
    const bandEnd = band.upToCents ?? Number.MAX_SAFE_INTEGER;
    const lo = Math.max(start, bandStart);
    const hi = Math.min(end, bandEnd);
    if (hi > lo) {
      weighted += (hi - lo) * band.basisPoints;
      start = hi;
    }
    if (bandEnd >= end) break;
    bandStart = bandEnd;
  }
  return Math.min(applyBasisPoints(weighted), capCents);
}

/** Estimated Stripe processing fee on a charge of amountCents. */
export function estimateStripeFeeCents(amountCents: number, rate: StripeRate): number {
  assertCents("amountCents", amountCents);
  if (amountCents === 0) return 0;
  const fee = applyBasisPoints(amountCents * rate.basisPoints) + rate.fixedCents;
  return rate.capCents === null ? fee : Math.min(fee, rate.capCents);
}

export interface GiftQuote {
  /** What the donor is charged. */
  chargeCents: number;
  stripeFeeCents: number;
  platformFeeCents: number;
  /** What the church keeps: charge - Stripe fee - our fee. */
  netToChurchCents: number;
  /** Extra the donor adds by covering fees (0 when not covering). */
  coveredCents: number;
}

export interface QuoteInput {
  /** The gift the donor wants the church to receive (or to give, if not covering). */
  giftCents: number;
  monthToDateCents: number;
  method: PaymentMethodKind;
  coverFees: boolean;
  /** Defaults: nonprofit card rate for card, ACH rate for ach. */
  stripeRate?: StripeRate;
}

function rateFor(input: QuoteInput): StripeRate {
  if (input.stripeRate) return input.stripeRate;
  return input.method === "ach" ? STRIPE_RATES.ach : STRIPE_RATES.cardNonprofit;
}

function build(chargeCents: number, giftCents: number, input: QuoteInput, rate: StripeRate): GiftQuote {
  const stripeFee = estimateStripeFeeCents(chargeCents, rate);
  const platformFee = platformFeeCents(chargeCents, input.monthToDateCents, input.method);
  return {
    chargeCents,
    stripeFeeCents: stripeFee,
    platformFeeCents: platformFee,
    netToChurchCents: chargeCents - stripeFee - platformFee,
    coveredCents: chargeCents - giftCents
  };
}

/**
 * Price one gift. With coverFees, finds the smallest charge whose estimated
 * net to the church is at least the gift, so the church receives the full
 * gift and our fee is covered too (it is charged on the grossed-up amount).
 */
export function quoteGift(input: QuoteInput): GiftQuote {
  assertCents("giftCents", input.giftCents);
  assertCents("monthToDateCents", input.monthToDateCents);
  if (input.giftCents === 0) throw new RangeError("giftCents must be more than zero");
  const rate = rateFor(input);
  if (!input.coverFees) return build(input.giftCents, input.giftCents, input, rate);

  const net = (charge: number) => build(charge, input.giftCents, input, rate).netToChurchCents;

  // Fixed point: charge = (gift + fixed + our fee) / (1 - stripe %). Converges in a few rounds.
  let charge = input.giftCents;
  for (let i = 0; i < 20; i++) {
    const platform = platformFeeCents(charge, input.monthToDateCents, input.method);
    let next = Math.ceil(((input.giftCents + rate.fixedCents + platform) * 10_000) / (10_000 - rate.basisPoints));
    if (rate.capCents !== null) {
      next = Math.min(next, input.giftCents + rate.capCents + platform);
    }
    if (next === charge) break;
    charge = next;
  }
  // Rounding can leave us a cent or two off either way; settle on the smallest charge that works.
  while (net(charge) < input.giftCents) charge++;
  while (charge - 1 >= input.giftCents && net(charge - 1) >= input.giftCents) charge--;
  return build(charge, input.giftCents, input, rate);
}

/** Effective platform fee for a whole month of giving, for pricing pages and reports. */
export function monthlyPlatformFeeCents(totalCardCents: number, bands: readonly Band[] = PLATFORM_BANDS): number {
  return platformFeeCents(totalCardCents, 0, "card", bands, Number.MAX_SAFE_INTEGER);
}
