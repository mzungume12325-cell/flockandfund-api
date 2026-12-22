import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

// The service reads B1's giving database and decrypts gateway keys; neither is needed here.
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch: async () => ({ timeZone: "America/Chicago" }) }) } });
mock.module("../../db/index.js", { exports: { getDb: () => { throw new Error("no database in this test"); } } });
mock.module("@churchapps/apihelper", { exports: { EncryptionHelper: { encrypt: (v: string) => "enc:" + v, decrypt: (v: string) => v.replace(/^enc:/, "") } } });
mock.module("../../../../corsPolicy.js", { exports: await import("../../../../corsPolicy.js") });

const { ConnectService, stateOf, connectAccountOfGateway } = await import("../ConnectService.js");

describe("Connect giving: where a church stands with Stripe", () => {
  const account = (cards: string, due: string[]) => ({
    id: "acct_1",
    configuration: { merchant: { capabilities: { card_payments: { status: cards }, ach_debit_payments: { status: "pending" } } } },
    requirements: { entries: due.map((d) => ({ description: d, minimum_deadline: { status: "currently_due" } })) }
  });

  it("is ready once cards are active, even with bank gifts still pending", () => {
    assert.deepEqual(stateOf(account("active", [])), { state: "ready", cards: true, bank: false, stillNeeded: [] });
  });

  it("needs details while Stripe is waiting on the church, listing each thing once", () => {
    const s = stateOf(account("restricted", ["Bank account", "Bank account", "Tax ID"]));
    assert.equal(s.state, "needs_details");
    assert.deepEqual(s.stillNeeded, ["Bank account", "Tax ID"]);
  });

  it("is in review when nothing is due but cards are not on yet", () => {
    assert.equal(stateOf(account("pending", [])).state, "in_review");
    assert.equal(stateOf({ id: "acct_1" }).state, "in_review");
  });

  it("ignores requirements that are only due later", () => {
    const a = { id: "acct_1", requirements: { entries: [{ description: "Later", minimum_deadline: { status: "eventually_due" } }] } };
    assert.deepEqual(stateOf(a).stillNeeded, []);
  });
});

describe("Connect giving: our share of a monthly gift", () => {
  it("is 0.55% of a card gift", () => {
    assert.equal(ConnectService.subscriptionFeePercent(100, "card"), 0.55);
    // $25.00 at 0.55% is 13.75¢; the rate must not be worked back from the rounded 14¢.
    assert.equal(ConnectService.subscriptionFeePercent(25, "card"), 0.55);
  });

  it("never comes to more than the $5 cap", () => {
    const percent = ConnectService.subscriptionFeePercent(2000, "card");
    assert.equal(percent, 0.25);
    assert.ok((2000 * percent) / 100 <= 5);
  });

  it("is the same on a bank gift, and nothing on a zero amount", () => {
    assert.equal(ConnectService.subscriptionFeePercent(100, "ach"), 0.55);
    assert.equal(ConnectService.subscriptionFeePercent(2000, "ach"), 0.25);
    assert.equal(ConnectService.subscriptionFeePercent(0, "card"), 0);
  });
});

describe("Connect giving: a church's gateway", () => {
  it("gives the account id for a church on Connect and null for one with its own key", () => {
    assert.equal(connectAccountOfGateway({ privateKey: "enc:connect:acct_9Z" }), "acct_9Z");
    assert.equal(connectAccountOfGateway({ privateKey: "enc:sk_test_own" }), null);
    assert.equal(connectAccountOfGateway({}), null);
  });
});

describe("Connect giving: a session for the balance and payouts views", () => {
  const repo = (gateways: object[]) => ({ loadAll: async (churchId: string) => { assert.equal(churchId, "CHU1"); return gateways; } });
  const fakeStripe = () => {
    const calls: unknown[] = [];
    return { calls, client: { accountSessions: { create: async (params: unknown) => { calls.push(params); return { client_secret: "accs_secret_1" }; } } } };
  };
  const withKeys = async (fn: () => Promise<void>) => {
    const before = { ...process.env };
    process.env.STRIPE_CONNECT_SECRET_KEY = "sk_test_abc";
    process.env.STRIPE_CONNECT_PUBLISHABLE_KEY = "pk_test_abc";
    try { await fn(); } finally { process.env = before; }
  };

  it("asks Stripe for the church's own account only, and gives back the secret and our publishable key", () => withKeys(async () => {
    const s = fakeStripe();
    const out = await ConnectService.accountSession("CHU1", repo([{ privateKey: "enc:sk_test_other" }, { privateKey: "enc:connect:acct_9Z" }]), s.client as never);
    assert.deepEqual(out, { clientSecret: "accs_secret_1", publishableKey: "pk_test_abc" });
    assert.equal(s.calls.length, 1);
    assert.equal((s.calls[0] as { account: string }).account, "acct_9Z");
  }));

  it("turns on the balance and payouts list only, and keeps money moves off", () => withKeys(async () => {
    const s = fakeStripe();
    await ConnectService.accountSession("CHU1", repo([{ privateKey: "enc:connect:acct_9Z" }]), s.client as never);
    const c = (s.calls[0] as { components: Record<string, { enabled: boolean; features?: Record<string, unknown> }> }).components;
    assert.deepEqual(Object.keys(c).sort(), ["balances", "payouts_list"]);
    assert.equal(c.balances.enabled, true);
    assert.equal(c.payouts_list.enabled, true);
    assert.equal(c.balances.features?.standard_payouts, false);
    assert.equal(c.balances.features?.instant_payouts, false);
    assert.equal(c.balances.features?.edit_payout_schedule, false);
    // Stripe-collected accounts: Stripe's own sign-in stays on and the bank account can still be changed.
    assert.equal(c.balances.features?.disable_stripe_user_authentication, undefined);
    assert.equal(c.balances.features?.external_account_collection, true);
  }));

  it("gives null, without asking Stripe, when the church has no Stripe account through us", () => withKeys(async () => {
    const s = fakeStripe();
    assert.equal(await ConnectService.accountSession("CHU1", repo([]), s.client as never), null);
    assert.equal(await ConnectService.accountSession("CHU1", repo([{ privateKey: "enc:sk_test_own" }]), s.client as never), null);
    assert.equal(s.calls.length, 0);
  }));

  it("passes Stripe's failure on to the route", () => withKeys(async () => {
    const client = { accountSessions: { create: async () => { throw new Error("No such account"); } } };
    await assert.rejects(ConnectService.accountSession("CHU1", repo([{ privateKey: "enc:connect:acct_9Z" }]), client as never), /No such account/);
  }));
});
