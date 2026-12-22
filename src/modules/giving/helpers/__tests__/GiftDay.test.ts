import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Donation } from "../../models/index.js";

// The live server runs in UTC, where 8 PM in Chicago on December 31 is already January 1.
process.env.TZ = "UTC";

const loadChurch = mock.fn(async (_churchId: string): Promise<{ timeZone?: string } | null> => ({ timeZone: "America/Chicago" }));
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch, loadCampusTimeZone: async (): Promise<string | null> => null }) } });
mock.module("stripe", { exports: { default: class Stripe {} } });

const { GiftDay } = await import("../GiftDay.js");
const { ReceiptHelper } = await import("../ReceiptHelper.js");
const { DateHelper } = await import("../../../../shared/helpers/DateHelper.js");
const { StripeHelper } = await import("../../../../shared/helpers/StripeHelper.js");
const { SquareHelper } = await import("../../../../shared/helpers/SquareHelper.js");
const { PayPalHelper } = await import("../../../../shared/helpers/PayPalHelper.js");
const { EPayMintsHelper } = await import("../../../../shared/helpers/EPayMintsHelper.js");
const { PaystackGatewayProvider } = await import("../../../../shared/helpers/gateways/PaystackGatewayProvider.js");
const { KingdomFundingGatewayProvider } = await import("../../../../shared/helpers/gateways/KingdomFundingGatewayProvider.js");
mock.method(StripeHelper, "getPaymentDetails", async () => ({ method: "Card", methodDetails: "4242" }));

const NEW_YEARS_EVE_8PM = "2027-01-01T02:00:00Z";
const seconds = (iso: string) => Date.parse(iso) / 1000;

const makeRepos = () => {
  const rows: Donation[] = [];
  const repos = {
    customer: { load: async () => ({ personId: "PER1" }) },
    donationBatch: { getOrCreateCurrent: async () => ({ id: "BAT1" }) },
    fund: { getOrCreateGeneral: async () => ({ id: "FUN1" }) },
    subscription: { loadByCustomerId: async (): Promise<unknown[]> => [] },
    subscriptionFunds: { loadForSubscriptionLog: async (): Promise<unknown[]> => [], loadBySubscriptionId: async (): Promise<unknown[]> => [] },
    donation: { loadByTransactionId: async (): Promise<null> => null, save: async (d: Donation) => { rows.push(d); return d; } }
  };
  // What DonationRepo writes in the donationDate column.
  return { repos: repos as never, stored: () => rows.map((r) => DateHelper.toMysqlDateOnly(r.donationDate)) };
};
const stripeDay = async (data: object) => {
  const r = makeRepos();
  await StripeHelper.logDonation("sk", "CHU1", { id: "x", amount: 5000, currency: "usd", customer: "cus_1", metadata: {}, ...data }, r.repos);
  return r.stored()[0];
};

beforeEach(() => loadChurch.mock.mockImplementation(async () => ({ timeZone: "America/Chicago" })));

describe("An online gift is filed on the church's day", () => {
  const at = NEW_YEARS_EVE_8PM;
  const loggers: Record<string, (repos: never) => Promise<unknown>> = {
    Stripe: (repos) => StripeHelper.logDonation("sk", "CHU1", { id: "pi_1", amount: 50000, currency: "usd", customer: "cus_1", created: seconds(at), metadata: {} }, repos),
    Square: (repos) => SquareHelper.logDonation("t", "e", "CHU1", { id: "sq_1", amount_money: { amount: 50000 }, created_at: at } as never, repos),
    PayPal: (repos) => PayPalHelper.logDonation("a", "b", "CHU1", { id: "pp_1", amount: 500, create_time: at } as never, repos),
    ePayMints: (repos) => EPayMintsHelper.logDonation("a", "b", "CHU1", { transaction_id: "e1", amount: 50000, timestamp: at } as never, repos),
    Paystack: (repos) => new PaystackGatewayProvider().logDonation({} as never, "CHU1", { reference: "r1", amount: 50000, paid_at: at } as never, repos),
    "Kingdom Funding": (repos) => new KingdomFundingGatewayProvider().logDonation({} as never, "CHU1", { id: "k1", amount: 500, created_at: at } as never, repos)
  };
  for (const [name, log] of Object.entries(loggers)) {
    it(`${name}: 8 PM on December 31 stays in that year`, async () => {
      const r = makeRepos();
      await log(r.repos);
      assert.deepEqual(r.stored(), ["2026-12-31"]);
    });
  }

  it("uses the church's own zone", async () => {
    assert.equal(await stripeDay({ created: seconds("2027-01-01T05:30:00Z") }), "2026-12-31");
    loadChurch.mock.mockImplementation(async () => ({ timeZone: "America/New_York" }));
    assert.equal(await stripeDay({ created: seconds("2027-01-01T05:30:00Z") }), "2027-01-01");
  });

  it("still records the gift when the zone cannot be looked up", async () => {
    const error = mock.method(console, "error", () => {});
    loadChurch.mock.mockImplementation(async () => { throw new Error("database down"); });
    assert.equal(await stripeDay({ created: seconds(at) }), "2026-12-31");
    error.mock.restore();
  });

  it("counts an unreadable time as now, and keeps a bare day as it is", async () => {
    const today = DateHelper.toMysqlDateOnly(await GiftDay.of("CHU1", new Date()));
    assert.equal(DateHelper.toMysqlDateOnly(await GiftDay.of("CHU1", undefined)), today);
    assert.equal(DateHelper.toMysqlDateOnly(await GiftDay.of("CHU1", "soon")), today);
    assert.equal(DateHelper.toMysqlDateOnly(await GiftDay.of("CHU1", "2027-01-01")), "2027-01-01");
  });
});

describe("Recurring Stripe gifts that were anchored at midnight UTC", () => {
  const midnight = seconds("2027-01-01T00:00:00Z"); // 6 PM on December 31 in Chicago
  it("keep the start date the giver chose", async () => {
    assert.equal(await stripeDay({ billing_reason: "subscription_cycle", period_end: midnight, created: midnight + 40 }), "2027-01-01");
  });
  it("do not change any other gift around that time", async () => {
    assert.equal(await stripeDay({ billing_reason: "subscription_cycle", period_end: midnight + 7, created: midnight + 40 }), "2026-12-31");
    assert.equal(await stripeDay({ billing_reason: "subscription_create", period_end: midnight, created: midnight }), "2026-12-31");
    assert.equal(await stripeDay({ created: midnight }), "2026-12-31");
  });
});

describe("The start date on a recurring gift's email", () => {
  const from = (anchor?: number) => /\(from ([^)]*)\)/.exec(ReceiptHelper.recurringTable([{ name: "General", amount: 50 }], 50, "USD", { interval: "month" }, GiftDay.startDay(anchor, "America/Chicago")))![1];
  it("is the church's day for a gift that starts at once", () => assert.equal(from(Date.parse("2027-01-06T02:00:00Z")), "Jan 5, 2027"));
  it("is the picked day when the form sent midnight UTC", () => assert.equal(from(Date.parse("2027-01-10")), "Jan 10, 2027"));
});
