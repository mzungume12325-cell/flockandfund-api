import { test } from "node:test";
import assert from "node:assert/strict";
import {
  estimateStripeFeeCents,
  monthlyPlatformFeeCents,
  platformFeeCents,
  quoteGift,
  STRIPE_RATES
} from "../fees.js";

test("0.55% in the first band, rounded half up", () => {
  assert.equal(platformFeeCents(10_000, 0), 55); // $100 -> 55¢
  assert.equal(platformFeeCents(10_314, 0), 57); // 56.727 -> 57 (doc example)
  assert.equal(platformFeeCents(100, 0), 1); // 0.55 -> 1
  assert.equal(platformFeeCents(90, 0), 0); // 0.495 -> 0
});

test("lower bands once the month passes $10k and $30k", () => {
  assert.equal(platformFeeCents(10_000, 1_000_000), 35);
  assert.equal(platformFeeCents(10_000, 3_000_000), 20);
});

test("a gift crossing a band edge is split, like tax brackets", () => {
  // $9,950 already this month, then a $100 gift: $50 at 0.55% + $50 at 0.35% = 27.5¢ + 17.5¢ = 45¢
  assert.equal(platformFeeCents(10_000, 995_000), 45);
});

test("$5 cap per gift", () => {
  assert.equal(platformFeeCents(500_000, 0), 500); // $5,000 gift would be $27.50
  assert.equal(platformFeeCents(90_909, 0), 500); // exactly at the cap
});

test("bank (ACH) gifts carry the same banded fee and cap as cards", () => {
  assert.equal(platformFeeCents(10_000, 0, "ach"), 55);
  assert.equal(platformFeeCents(10_000, 995_000, "ach"), platformFeeCents(10_000, 995_000, "card"));
  assert.equal(platformFeeCents(500_000, 0, "ach"), 500);
});

test("whole-month fees match the pricing doc", () => {
  assert.equal(monthlyPlatformFeeCents(500_000), 2_750); // $5k -> $27.50
  assert.equal(monthlyPlatformFeeCents(1_000_000), 5_500); // $10k -> $55
  assert.equal(monthlyPlatformFeeCents(2_000_000), 9_000); // $20k -> $55 + $35
  assert.equal(monthlyPlatformFeeCents(5_000_000), 16_500); // $50k -> $55 + $70 + $40
});

test("no church pays more for giving one more dollar", () => {
  let prev = 0;
  for (let total = 0; total <= 6_000_000; total += 10_000) {
    const fee = monthlyPlatformFeeCents(total);
    assert.ok(fee >= prev);
    prev = fee;
  }
});

test("Stripe fee estimates", () => {
  assert.equal(estimateStripeFeeCents(10_000, STRIPE_RATES.cardNonprofit), 250);
  assert.equal(estimateStripeFeeCents(10_314, STRIPE_RATES.cardNonprofit), 257);
  assert.equal(estimateStripeFeeCents(10_000, STRIPE_RATES.cardStandard), 320);
  assert.equal(estimateStripeFeeCents(10_000, STRIPE_RATES.ach), 80);
  assert.equal(estimateStripeFeeCents(100_000, STRIPE_RATES.ach), 500); // capped
});

test("uncovered $100 card gift matches the data model worked example", () => {
  const q = quoteGift({ giftCents: 10_000, monthToDateCents: 0, method: "card", coverFees: false });
  assert.deepEqual(q, {
    chargeCents: 10_000,
    stripeFeeCents: 250,
    platformFeeCents: 55,
    netToChurchCents: 9_695,
    coveredCents: 0
  });
});

test("covered $100 card gift is $103.14 and the church nets $100", () => {
  const q = quoteGift({ giftCents: 10_000, monthToDateCents: 0, method: "card", coverFees: true });
  assert.equal(q.chargeCents, 10_314);
  assert.equal(q.stripeFeeCents, 257);
  assert.equal(q.platformFeeCents, 57);
  assert.equal(q.netToChurchCents, 10_000);
  assert.equal(q.coveredCents, 314);
});

test("covered bank gift carries our fee and respects both $5 caps", () => {
  const small = quoteGift({ giftCents: 10_000, monthToDateCents: 0, method: "ach", coverFees: true });
  assert.equal(small.platformFeeCents, 56);
  assert.equal(small.stripeFeeCents, 81);
  assert.equal(small.netToChurchCents, 10_000);
  assert.equal(small.chargeCents, 10_137);
  const big = quoteGift({ giftCents: 1_000_000, monthToDateCents: 0, method: "ach", coverFees: true });
  assert.equal(big.platformFeeCents, 500);
  assert.equal(big.chargeCents, 1_001_000);
  assert.equal(big.netToChurchCents, 1_000_000);
});

test("Cover the Fees always nets at least the gift, overshooting by 2¢ at most, and is the smallest such charge", () => {
  const months = [0, 999_000, 1_000_000, 2_999_500, 3_000_000, 9_000_000];
  for (const method of ["card", "ach"] as const) {
    for (const mtd of months) {
      for (let gift = 100; gift <= 200_000; gift += gift < 5_000 ? 7 : 997) {
        const q = quoteGift({ giftCents: gift, monthToDateCents: mtd, method, coverFees: true });
        assert.ok(q.netToChurchCents >= gift, `${method} gift ${gift} mtd ${mtd}: net ${q.netToChurchCents}`);
        assert.ok(q.netToChurchCents - gift <= 2, `${method} gift ${gift} mtd ${mtd}: overshoot ${q.netToChurchCents - gift}`);
        const oneLess = quoteGift({ giftCents: q.chargeCents - 1, monthToDateCents: mtd, method, coverFees: false });
        assert.ok(oneLess.netToChurchCents < gift, `${method} gift ${gift} mtd ${mtd}: ${q.chargeCents - 1} would do`);
      }
    }
  }
});

test("bad input is refused, not rounded", () => {
  assert.throws(() => platformFeeCents(10.5, 0), RangeError);
  assert.throws(() => platformFeeCents(-1, 0), RangeError);
  assert.throws(() => quoteGift({ giftCents: 0, monthToDateCents: 0, method: "card", coverFees: true }), RangeError);
});
