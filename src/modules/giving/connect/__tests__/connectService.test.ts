import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

// The service reads B1's giving database and decrypts gateway keys; neither is needed here.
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

  it("is nothing on a bank gift or a zero amount", () => {
    assert.equal(ConnectService.subscriptionFeePercent(100, "ach"), 0);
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
