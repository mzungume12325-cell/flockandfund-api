import { test } from "node:test";
import assert from "node:assert/strict";
import { setMonthlyGiftFee, subscriptionOfInvoice, type InvoiceClient } from "../ConnectInvoices.js";

const event = (object: Record<string, unknown>, type = "invoice.created") => ({ id: "evt_1", type, account: "acct_1", data: { object } });
function client(share: number | null) {
  const calls: { id: string; fee: number }[] = [];
  const c: InvoiceClient = {
    subscriptions: { retrieve: async () => ({ application_fee_percent: share }) },
    invoices: { update: async (id, p) => { calls.push({ id, fee: p.application_fee_amount }); return {}; } }
  };
  return { c, calls };
}
const fee = async (cents: number) => Math.round(cents * 0.0035);

test("the subscription is found on old and new Stripe versions", () => {
  assert.equal(subscriptionOfInvoice({ subscription: "sub_old" }), "sub_old");
  assert.equal(subscriptionOfInvoice({ subscription: { id: "sub_obj" } }), "sub_obj");
  assert.equal(subscriptionOfInvoice({ parent: { subscription_details: { subscription: "sub_new" } } }), "sub_new");
  assert.equal(subscriptionOfInvoice({}), null);
});

test("a monthly gift's draft invoice gets the banded fee", async () => {
  const { c, calls } = client(0.55);
  const set = await setMonthlyGiftFee(event({ id: "in_1", status: "draft", amount_due: 20000, parent: { subscription_details: { subscription: "sub_1" } } }), c, fee);
  assert.equal(set, 70);
  assert.deepEqual(calls, [{ id: "in_1", fee: 70 }]);
});

test("left alone: not a draft, not a monthly gift, nothing due, other events, bank gifts", async () => {
  const sub = { parent: { subscription_details: { subscription: "sub_1" } } };
  for (const [body, share] of [
    [event({ id: "in_1", status: "open", amount_due: 5000, ...sub }), 0.55],
    [event({ id: "in_1", status: "draft", amount_due: 5000 }), 0.55],
    [event({ id: "in_1", status: "draft", amount_due: 0, ...sub }), 0.55],
    [event({ id: "in_1", status: "draft", amount_due: 5000, ...sub }, "invoice.paid"), 0.55],
    [event({ id: "in_1", status: "draft", amount_due: 5000, ...sub }), null],
    [event({ id: "in_1", status: "draft", amount_due: 5000, billing_reason: "subscription_create", ...sub }), 0.55],
    ["not json", 0.55]
  ] as [unknown, number | null][]) {
    const { c, calls } = client(share);
    assert.equal(await setMonthlyGiftFee(body, c, fee), null);
    assert.equal(calls.length, 0);
  }
});
