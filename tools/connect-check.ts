// End-to-end check of Connect giving against Stripe's SANDBOX and the LOCAL databases:
// a card gift with our fee and Cover the Fees, Stripe's events delivered to the local webhook,
// the gift and Stripe's fees in the books, then a refund that gives our fee back.
//
//   1. Start a copy of the server with the platform settings (sandbox keys only), for example on port 8099:
//        STRIPE_CONNECT_SECRET_KEY=sk_test_…  STRIPE_CONNECT_PUBLISHABLE_KEY=pk_test_…
//        STRIPE_CONNECT_WEBHOOK_SECRET=whsec_anything-local
//   2. npx tsx --env-file=.env tools/connect-check.ts acct_… [church name]
//      with the same three variables in this shell, and API=http://localhost:8099.
//
// The church (default "Accra Community Church", a demo church) must have its books set up. Its
// Stripe gateway row is replaced with one pointing at the given sandbox account, which must
// already have cards switched on. Nothing here can run against live keys or a remote database.
import assert from "node:assert/strict";
import Stripe from "stripe";
import mysql from "mysql2/promise";
import { ChurchClock } from "../src/shared/helpers/ChurchClock.js";
import { EncryptionHelper, EnvironmentBase } from "@churchapps/apihelper";
import { platformFeeCents } from "../src/modules/giving/connect/fees.js";

const API = process.env.API || "http://localhost:8099";
const KEY = process.env.STRIPE_CONNECT_SECRET_KEY || "";
const WHSEC = process.env.STRIPE_CONNECT_WEBHOOK_SECRET || "";
const ACCOUNT = process.argv[2] || "";
const CHURCH = process.argv[3] || "Accra Community Church";
if (!/^(sk|rk)_test_/.test(KEY)) throw new Error("STRIPE_CONNECT_SECRET_KEY must be a sandbox (test) key");
if (!WHSEC) throw new Error("STRIPE_CONNECT_WEBHOOK_SECRET is needed (any local value, the same one the server was started with)");
if (!/^acct_/.test(ACCOUNT)) throw new Error("usage: connect-check.ts acct_… [church name]");
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(API)) throw new Error("API must be a local server");

EnvironmentBase.encryptionKey = process.env.ENCRYPTION_KEY || "";
if (!EnvironmentBase.encryptionKey) throw new Error("ENCRYPTION_KEY is needed (run with --env-file=.env)");
const stripe = new Stripe(KEY);
const onChurch = { stripeAccount: ACCOUNT };
const dbPassword = process.env.LOCAL_DB_PASSWORD || "password";
const giving = await mysql.createConnection({ host: "127.0.0.1", user: "root", password: dbPassword, database: "giving" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
async function step(name: string, fn: () => Promise<void>) {
  try { await fn(); passed++; console.log(`ok   ${name}`); } catch (err) { console.log(`FAIL ${name}\n     ${(err as Error).message}`); throw err; }
}

let jwt = "";
async function api(method: string, path: string, body?: unknown, anon = false) {
  const res = await fetch(API + path, {
    method, headers: { "Content-Type": "application/json", ...(anon ? {} : { Authorization: "Bearer " + jwt }) }, body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${text.slice(0, 300)}`);
  return data;
}

// Stripe can't reach a local server, so its events are read from the church's account and
// handed to the local webhook, signed the way Stripe signs them.
const delivered = new Set<string>();
// Three hours back, so events an earlier, interrupted run never delivered arrive too (the webhook skips ones it has seen).
const startedAt = Math.floor(Date.now() / 1000) - 3 * 3600;
async function deliverEvents(): Promise<string[]> {
  const events: Stripe.Event[] = [];
  for await (const e of stripe.events.list({ created: { gte: startedAt }, limit: 100 }, onChurch)) events.push(e);
  const types: string[] = [];
  for (const e of events.reverse()) {
    if (delivered.has(e.id)) continue;
    const payload = JSON.stringify({ ...e, account: ACCOUNT });
    const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: WHSEC });
    const res = await fetch(API + "/giving/donate/webhook/stripe", { method: "POST", headers: { "Content-Type": "application/json", "stripe-signature": signature }, body: payload });
    if (res.status !== 200) throw new Error(`webhook answered ${res.status} for ${e.type}: ${(await res.text()).slice(0, 200)}`);
    delivered.add(e.id);
    types.push(e.type);
  }
  return types;
}
async function deliverUntil(type: string, seconds = 40) {
  const seen: string[] = [];
  for (let i = 0; i < seconds / 2; i++) {
    seen.push(...(await deliverEvents()));
    if (seen.includes(type)) return seen;
    await sleep(2000);
  }
  throw new Error(`no ${type} event within ${seconds}s (saw: ${seen.join(", ") || "none"})`);
}
/** The church's online giving this month, in cents, counted the way the server counts it for the fee band. */
const monthToDateCents = async () => {
  const { timeZone } = await (await fetch(`${API}/membership/churches/lookup/?id=${churchId}`)).json() as { timeZone?: string };
  const monthStart = ChurchClock.day(ChurchClock.pick(timeZone)).slice(0, 7) + "-01"; // the church's month, as the server counts it
  const [rows] = await giving.execute("SELECT COALESCE(SUM(amount),0) AS total FROM donations WHERE churchId = ? AND donationDate >= ? AND transactionId IS NOT NULL AND transactionId <> '' AND COALESCE(status,'complete') NOT IN ('failed','refunded')", [churchId, monthStart]);
  return Math.round(Number((rows as any[])[0].total) * 100);
};
const stripeBooks = async () => { await api("POST", "/accounting/gifts/refresh", {}); await api("POST", "/accounting/stripe/sync", {}); return api("GET", "/accounting/stripe"); };

let churchId = "";
let personId = "";
let donationId = "";
let paymentIntentId = "";
let chargeCents = 0;
let expectedFee = 0;
let card: { customerId: string; paymentMethod: { id: string } } | null = null;
let fundId = "";

try {
  await step("log in to the demo church", async () => {
    const login = await api("POST", "/membership/users/login", { email: "demo@b1.church", password: process.env.DEMO_PASSWORD || "password" }, true);
    const uc = login.userChurches.find((u: any) => u.church.name === CHURCH);
    assert.ok(uc, `demo login has no church named ${CHURCH}`);
    churchId = uc.church.id; personId = uc.person.id; jwt = uc.jwt;
    const status = await api("GET", "/accounting/status");
    assert.equal(status.enabled, true, "the church's books must be set up first");
  });

  await step("point the church's gateway at the sandbox account", async () => {
    await giving.execute("DELETE FROM gateways WHERE churchId = ? AND provider = 'stripe'", [churchId]);
    await giving.execute(
      "INSERT INTO gateways (id, churchId, provider, publicKey, privateKey, webhookKey, productId, payFees, currency, settings) VALUES (?, ?, 'stripe', ?, ?, '', '', 1, 'usd', ?)",
      ["cnct" + churchId.slice(0, 7), churchId, process.env.STRIPE_CONNECT_PUBLISHABLE_KEY || "pk_test_local", EncryptionHelper.encrypt("connect:" + ACCOUNT), JSON.stringify({ connectAccountId: ACCOUNT })]
    );
  });

  await step("events an earlier run left undelivered are caught up", async () => { await deliverEvents(); });

  await step("the staff app is told the church is ready for cards", async () => {
    const s = await api("GET", "/giving/connect/status");
    assert.equal(s.available, true);
    assert.equal(s.accountId, ACCOUNT);
    assert.equal(s.state, "ready", `state is ${s.state}; still needed: ${s.stillNeeded.join("; ")}`);
    assert.equal(s.testMode, true);
  });

  await step("the giving form is told which Stripe account to charge on, and no secrets", async () => {
    const { gateways } = await api("GET", `/giving/donate/gateways/${churchId}`, undefined, true);
    const ours = gateways.filter((g: any) => g.provider === "stripe");
    assert.equal(ours.length, 1);
    assert.equal(ours[0].settings.stripeAccount, ACCOUNT);
    assert.ok(!("privateKey" in ours[0]) && !("webhookKey" in ours[0]));
  });

  await step("Cover the Fees is sized so the church gets the whole $100", async () => {
    const monthToDate = await monthToDateCents();
    const fee = await api("POST", `/giving/donate/fee?churchId=${churchId}`, { provider: "stripe", amount: 100 }, true);
    chargeCents = 10_000 + Math.round(fee.calculatedFee * 100);
    expectedFee = platformFeeCents(chargeCents, monthToDate, "card");
    assert.ok(fee.calculatedFee > 3 && fee.calculatedFee < 4.5, `covered fee was ${fee.calculatedFee}`);
    console.log(`     giver adds $${fee.calculatedFee.toFixed(2)}; our fee should be ${expectedFee}¢ (month so far $${(monthToDate / 100).toFixed(2)})`);
  });

  await step("a card gift is charged on the church's account with our fee", async () => {
    const funds = await api("GET", "/giving/funds");
    fundId = funds[0].id;
    card = await api("POST", "/giving/paymentmethods/addcard", { id: "pm_card_visa", personId, email: "giver@example.com", name: "Test Giver", provider: "stripe" });
    assert.ok(card?.customerId, "no customer came back");
    const result = await api("POST", "/giving/donate/charge", {
      provider: "stripe", id: card!.paymentMethod.id, customerId: card!.customerId, type: "card", amount: chargeCents / 100,
      funds: [{ id: funds[0].id, amount: 100 }], person: { id: personId, email: "giver@example.com", name: "Test Giver" }, notes: "connect-check", church: { churchURL: "http://grace.localhost:3301/donate" }
    });
    paymentIntentId = result.id;
    const pi = await stripe.paymentIntents.retrieve(paymentIntentId, {}, onChurch);
    assert.equal(pi.status, "succeeded");
    assert.equal(pi.amount, chargeCents);
    assert.equal(pi.application_fee_amount, expectedFee);
  });

  await step("Stripe's events reach the webhook and B1 records the gift once", async () => {
    await deliverUntil("charge.updated");
    const [rows] = await giving.execute("SELECT id, amount, status FROM donations WHERE churchId = ? AND transactionId = ?", [churchId, paymentIntentId]);
    assert.equal((rows as any[]).length, 1, "the gift should be recorded exactly once");
    donationId = (rows as any[])[0].id;
    assert.equal(Math.round(Number((rows as any[])[0].amount) * 100), chargeCents);
  });

  await step("a forged event is refused", async () => {
    const payload = JSON.stringify({ id: "evt_forged", type: "payment_intent.succeeded", account: ACCOUNT, data: { object: { id: "pi_forged", amount: 999900 } } });
    const res = await fetch(API + "/giving/donate/webhook/stripe", { method: "POST", headers: { "Content-Type": "application/json", "stripe-signature": stripe.webhooks.generateTestHeaderString({ payload, secret: "whsec_wrong" }) }, body: payload });
    assert.equal(res.status, 401);
    const unknown = await fetch(API + "/giving/donate/webhook/stripe", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: "evt_x", type: "x", account: "acct_nobody" }) });
    assert.equal(unknown.status, 400);
  });

  await step("the church nets exactly $100.00, per Stripe's own record", async () => {
    const pi = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ["latest_charge.balance_transaction"] }, onChurch);
    const bt = (pi.latest_charge as Stripe.Charge).balance_transaction as Stripe.BalanceTransaction;
    console.log(`     charged ${bt.amount}¢, fees ${bt.fee}¢ (ours ${expectedFee}¢), church nets ${bt.net}¢`);
    assert.ok(bt.net >= 10_000 && bt.net <= 10_002, `net was ${bt.net}`);
  });

  await step("the books show the gift and agree with Stripe to the cent", async () => {
    let s = await stripeBooks();
    for (let i = 0; i < 10 && (s.balance?.waiting || s.balance?.differenceCents); i++) { await sleep(2000); s = await stripeBooks(); }
    assert.equal(s.linked, true);
    assert.equal(s.balance.waiting, 0, `still waiting: ${JSON.stringify(s.balance)}`);
    assert.equal(s.balance.differenceCents, 0, JSON.stringify(s.balance));
    console.log(`     Stripe balance on the books: $${(s.balance.ledgerCents / 100).toFixed(2)}`);
  });

  await step("a refund gives the gift back and our fee with it", async () => {
    await api("POST", `/giving/donate/refund/${donationId}`, {});
    const pi = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ["latest_charge"] }, onChurch);
    const charge = pi.latest_charge as Stripe.Charge;
    assert.equal(charge.amount_refunded, chargeCents);
    const fee = await stripe.applicationFees.retrieve(charge.application_fee as string);
    assert.equal(fee.amount_refunded, fee.amount, "our fee should be fully returned");
    await deliverUntil("charge.refunded");
    const [rows] = await giving.execute("SELECT status FROM donations WHERE id = ?", [donationId]);
    assert.equal((rows as any[])[0].status, "refunded");
  });

  await step("after the refund the books still agree with Stripe", async () => {
    let s = await stripeBooks();
    for (let i = 0; i < 10 && (s.balance?.waiting || s.balance?.differenceCents); i++) { await sleep(2000); await deliverEvents(); s = await stripeBooks(); }
    assert.equal(s.balance.waiting, 0, `still waiting: ${JSON.stringify(s.balance)}`);
    assert.equal(s.balance.differenceCents, 0, JSON.stringify(s.balance));
  });

  await step("a monthly gift carries our share and its first payment lands in the books", async () => {
    const sub = await api("POST", "/giving/donate/subscribe", {
      provider: "stripe", id: card!.paymentMethod.id, customerId: card!.customerId, type: "card", amount: 25,
      interval: { interval: "month", interval_count: 1 }, funds: [{ id: fundId, amount: 25 }], person: { id: personId, email: "giver@example.com", name: "Test Giver" }
    });
    try {
      const live = await stripe.subscriptions.retrieve(sub.id, { expand: ["latest_invoice"] }, onChurch);
      assert.equal(live.application_fee_percent, 0.55);
      const invoice = live.latest_invoice as Stripe.Invoice;
      assert.equal(invoice.status, "paid");
      await deliverUntil("invoice.paid");
      await sleep(3000); await deliverEvents();
      const charges = await stripe.charges.list({ customer: card!.customerId, limit: 1 }, onChurch);
      const [rows] = await giving.execute("SELECT amount FROM donations WHERE churchId = ? AND transactionId IN (?, ?, ?)", [churchId, invoice.id, String(charges.data[0].payment_intent), charges.data[0].id]);
      assert.equal((rows as any[]).length, 1, "the monthly gift's first payment should be recorded once, not once per Stripe event");
      assert.equal(Number((rows as any[])[0].amount), 25);
      const fees = await stripe.applicationFees.list({ limit: 1 });
      assert.equal(fees.data[0].amount, 14, "0.55% of $25.00, as Stripe rounds it");
      await sleep(4000); await deliverEvents();
      let s = await stripeBooks();
      for (let i = 0; i < 10 && (s.balance?.waiting || s.balance?.differenceCents); i++) { await sleep(2000); await deliverEvents(); s = await stripeBooks(); }
      assert.equal(s.balance.waiting, 0, `still waiting: ${JSON.stringify(s.balance)}`);
      assert.equal(s.balance.differenceCents, 0, JSON.stringify(s.balance));
    } finally {
      await api("DELETE", `/giving/subscriptions/${sub.id}?provider=stripe`);
    }
  });

  await step("a later month of a monthly gift gets the banded, capped fee before Stripe charges it", async () => {
    // Stripe's test clock lets a month pass in seconds. $950 a month: the flat share a new monthly gift starts with
    // is 0.52% ($4.94, kept under the $5 cap); a later month gets the banded fee on the church's giving so far this
    // month, capped at $5.00 (the capped $5.00 while the month is under $10,000; less once repeated runs pass that).
    const now = Math.floor(Date.now() / 1000);
    const clock = await stripe.testHelpers.testClocks.create({ frozen_time: now, name: "connect-check" }, onChurch);
    const ready = async () => { for (let i = 0; i < 60; i++) { if ((await stripe.testHelpers.testClocks.retrieve(clock.id, onChurch)).status === "ready") return; await sleep(2000); } throw new Error("the test clock never finished advancing"); };
    try {
      const customer = await stripe.customers.create({ test_clock: clock.id, email: "giver@example.com", name: "Test Giver" }, onChurch);
      const pm = await stripe.paymentMethods.attach("pm_card_visa", { customer: customer.id }, onChurch);
      const sub = await api("POST", "/giving/donate/subscribe", {
        provider: "stripe", id: pm.id, customerId: customer.id, type: "card", amount: 950,
        interval: { interval: "month", interval_count: 1 }, funds: [{ id: fundId, amount: 950 }], person: { id: personId, email: "giver@example.com", name: "Test Giver" }
      });
      const first = await stripe.subscriptions.retrieve(sub.id, onChurch);
      assert.equal(first.customer, customer.id, "the monthly gift should be on the test-clock giver");
      assert.equal(first.application_fee_percent, 0.52);
      await deliverUntil("invoice.paid");

      // Stop a minute after the month turns: Stripe has made the draft and will not charge it for about an hour.
      const renews = Number((first as any).items?.data?.[0]?.current_period_end ?? (first as any).current_period_end);
      assert.ok(renews > now, "could not read when the monthly gift renews");
      await stripe.testHelpers.testClocks.advance(clock.id, { frozen_time: renews + 60 }, onChurch);
      await ready();
      const seen = await deliverUntil("invoice.created");
      const drafts = await stripe.invoices.list({ subscription: sub.id, status: "draft", limit: 1 }, onChurch);
      assert.equal(drafts.data.length, 1, "expected next month's draft invoice (saw " + seen.join(", ") + ")");
      const draft = await stripe.invoices.retrieve(drafts.data[0].id, onChurch);
      const later = platformFeeCents(95_000, await monthToDateCents(), "card");
      assert.equal(draft.application_fee_amount, later, `our fee on the draft should be the banded, capped ${later}¢`);

      await stripe.testHelpers.testClocks.advance(clock.id, { frozen_time: renews + 3 * 3600 }, onChurch);
      await ready();
      const paid = await stripe.invoices.retrieve(draft.id, onChurch);
      assert.equal(paid.status, "paid");
      const fees = await stripe.applicationFees.list({ limit: 2 });
      assert.deepEqual(fees.data.map((x) => x.amount), [later, 494], "newest first: the later month banded and capped, the first payment at 0.52%");
      await sleep(3000); await deliverEvents();
      let s = await stripeBooks();
      for (let i = 0; i < 10 && (s.balance?.waiting || s.balance?.differenceCents); i++) { await sleep(2000); await deliverEvents(); s = await stripeBooks(); }
      console.log("     books after two test-clock payments: " + JSON.stringify({ waiting: s.balance.waiting, differenceCents: s.balance.differenceCents }));
      assert.equal(s.balance.differenceCents, 0, JSON.stringify(s.balance));
      assert.equal(s.balance.waiting, 0, `still waiting: ${JSON.stringify(s.balance)}`);
      await api("DELETE", `/giving/subscriptions/${sub.id}?provider=stripe`).catch(() => undefined);
    } finally {
      await stripe.testHelpers.testClocks.del(clock.id, onChurch).catch(() => undefined);
    }
  });

  console.log(`\nAll ${passed} steps passed.`);
} finally {
  await giving.end();
}
