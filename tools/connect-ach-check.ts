// End-to-end check of BANK (ACH) gifts on Connect, against Stripe's SANDBOX and the LOCAL databases:
// the bank-rate Cover the Fees quote, a bank account saved through B1's own route on the church's account,
// a bank gift charged with our banded platform fee (since 2026-12-14), Stripe's events delivered to the local webhook, the gift
// recorded once and the books agreeing with Stripe; then a bank gift that the bank returns.
//
//   1. Run tools/connect-check.ts once first (it points the church's gateway at the sandbox account).
//   2. Start a copy of the server with the platform settings (sandbox keys only), e.g. on port 8099:
//        STRIPE_CONNECT_SECRET_KEY=sk_test_…  STRIPE_CONNECT_PUBLISHABLE_KEY=pk_test_…
//        STRIPE_CONNECT_WEBHOOK_SECRET=whsec_anything-local  SERVER_PORT=8099  SOCKET_PORT=8098
//   3. npx tsx --env-file=.env tools/connect-ach-check.ts acct_… [church name]
//      with the same three STRIPE_CONNECT_ variables in this shell, and API=http://localhost:8099.
//
// Stripe's test bank numbers only (routing 110000000; account 000123456789 succeeds, 000111111116 fails).
// Nothing here can run against live keys or a remote database.
import assert from "node:assert/strict";
import Stripe from "stripe";
import mysql from "mysql2/promise";
import { ChurchClock } from "../src/shared/helpers/ChurchClock.js";
import { platformFeeCents, quoteGift } from "../src/modules/giving/connect/fees.js";

const API = process.env.API || "http://localhost:8099";
const KEY = process.env.STRIPE_CONNECT_SECRET_KEY || "";
const WHSEC = process.env.STRIPE_CONNECT_WEBHOOK_SECRET || "";
const ACCOUNT = process.argv[2] || "";
const CHURCH = process.argv[3] || "Accra Community Church";
if (!/^(sk|rk)_test_/.test(KEY)) throw new Error("STRIPE_CONNECT_SECRET_KEY must be a sandbox (test) key");
if (!WHSEC) throw new Error("STRIPE_CONNECT_WEBHOOK_SECRET is needed (the same value the server was started with)");
if (!/^acct_/.test(ACCOUNT)) throw new Error("usage: connect-ach-check.ts acct_… [church name]");
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(API)) throw new Error("API must be a local server");

const stripe = new Stripe(KEY);
const onChurch = { stripeAccount: ACCOUNT };
const giving = await mysql.createConnection({ host: "127.0.0.1", user: "root", password: process.env.LOCAL_DB_PASSWORD || "password", database: "giving" });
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

// Stripe can't reach a local server, so its events are read from the church's account and handed to the local
// webhook, signed the way Stripe signs them. The webhook skips events it has already seen.
const delivered = new Set<string>();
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
    types.push(`${e.type}${(e.data.object as { id?: string }).id ? ":" + (e.data.object as { id?: string }).id : ""}`);
  }
  return types;
}
/** Deliver events until one of the given type arrives for this object (bank payments settle in Stripe's own time). */
async function deliverUntil(type: string, objectId: string, seconds = 180) {
  const seen: string[] = [];
  for (let i = 0; i < seconds / 3; i++) {
    seen.push(...(await deliverEvents()));
    if (seen.some((s) => s === `${type}:${objectId}`)) return seen;
    await sleep(3000);
  }
  throw new Error(`no ${type} for ${objectId} within ${seconds}s (saw: ${seen.map((s) => s.split(":")[0]).join(", ") || "none"})`);
}
const stripeBooks = async () => { await api("POST", "/accounting/gifts/refresh", {}); await api("POST", "/accounting/stripe/sync", {}); return api("GET", "/accounting/stripe"); };
const booksAgree = async () => {
  let s = await stripeBooks();
  for (let i = 0; i < 15 && (s.balance?.waiting || s.balance?.differenceCents); i++) { await sleep(2000); s = await stripeBooks(); }
  assert.equal(s.linked, true);
  assert.equal(s.balance.waiting, 0, `still waiting: ${JSON.stringify(s.balance)}`);
  assert.equal(s.balance.differenceCents, 0, JSON.stringify(s.balance));
  return s;
};

/** Save a test bank account through B1's own route: a SetupIntent on the church's account, confirmed as the browser would. */
async function saveBank(accountNumber: string) {
  const si = await api("POST", "/giving/paymentmethods/ach-setup-intent", { personId, email: "giver@example.com", name: "Test Giver" });
  assert.ok(si.clientSecret && si.setupIntentId, "no SetupIntent came back");
  // The SetupIntent must be on the church's account, not ours.
  const onAccount = await stripe.setupIntents.retrieve(si.setupIntentId, {}, onChurch);
  let confirmed = await stripe.setupIntents.confirm(si.setupIntentId, {
    payment_method_data: {
      type: "us_bank_account",
      us_bank_account: { routing_number: "110000000", account_number: accountNumber, account_holder_type: "individual" },
      billing_details: { name: "Test Giver", email: "giver@example.com" }
    },
    mandate_data: { customer_acceptance: { type: "online", online: { ip_address: "127.0.0.1", user_agent: "connect-ach-check" } } }
  }, onChurch);
  if (confirmed.status === "requires_action") {
    // Typed-in numbers are checked with two small deposits; Stripe's sandbox accepts 32 and 45.
    confirmed = await stripe.setupIntents.verifyMicrodeposits(si.setupIntentId, { amounts: [32, 45] }, onChurch);
  }
  assert.equal(confirmed.status, "succeeded", `SetupIntent is ${confirmed.status}`);
  saved.push(String(confirmed.payment_method));
  return { paymentMethodId: String(confirmed.payment_method), customerId: String(onAccount.customer) };
}

async function chargeBank(bank: { paymentMethodId: string; customerId: string }, dollars: number, note: string) {
  const result = await api("POST", "/giving/donate/charge", {
    provider: "stripe", id: bank.paymentMethodId, customerId: bank.customerId, type: "bank", amount: dollars,
    funds: [{ id: fundId, amount: dollars }], person: { id: personId, email: "giver@example.com", name: "Test Giver" }, notes: note, church: { churchURL: "http://accra.localhost:3301/donate" }
  });
  assert.ok(result?.id?.startsWith("pi_"), `no payment came back: ${JSON.stringify(result).slice(0, 200)}`);
  return result.id as string;
}

/** The church's online giving so far this month, counted the way the server counts it for the fee bands. */
const monthToDateCents = async () => {
  const { timeZone } = await (await fetch(`${API}/membership/churches/lookup/?id=${churchId}`)).json() as { timeZone?: string };
  const monthStart = ChurchClock.day(ChurchClock.pick(timeZone)).slice(0, 7) + "-01"; // the church's month, as the server counts it
  const [rows] = await giving.execute("SELECT COALESCE(SUM(amount),0) AS total FROM donations WHERE churchId = ? AND donationDate >= ? AND transactionId IS NOT NULL AND transactionId <> '' AND COALESCE(status,'complete') NOT IN ('failed','refunded')", [churchId, monthStart]);
  return Math.round(Number((rows as any[])[0].total) * 100);
};
const donationsFor = async (pi: string) => (await giving.execute("SELECT id, amount, status, method FROM donations WHERE churchId = ? AND transactionId = ?", [churchId, pi]))[0] as any[];

let churchId = "";
let personId = "";
let fundId = "";
let bank: { paymentMethodId: string; customerId: string } | null = null;
const saved: string[] = []; // test bank accounts this run saved, taken off the giver again at the end
let goodPi = "";
let badPi = "";

try {
  await step("log in to the demo church; its books are set up", async () => {
    const login = await api("POST", "/membership/users/login", { email: "demo@b1.church", password: process.env.DEMO_PASSWORD || "password" }, true);
    const uc = login.userChurches.find((u: any) => u.church.name === CHURCH);
    assert.ok(uc, `demo login has no church named ${CHURCH}`);
    churchId = uc.church.id; personId = uc.person.id; jwt = uc.jwt;
    assert.equal((await api("GET", "/accounting/status")).enabled, true, "the church's books must be set up first");
    fundId = (await api("GET", "/giving/funds"))[0].id;
  });

  await step("the church's Stripe account can take bank payments", async () => {
    const s = await api("GET", "/giving/connect/status");
    assert.equal(s.accountId, ACCOUNT, "run tools/connect-check.ts first: the gateway points elsewhere");
    assert.equal(s.state, "ready");
    assert.equal(s.bank, true, "bank payments are not switched on for this account");
  });

  await step("earlier undelivered events are caught up", async () => { await deliverEvents(); });

  await step("Cover the Fees on a bank gift is Stripe's bank rate (0.8%) plus our banded fee, not the card rate", async () => {
    const mtd = await monthToDateCents();
    const covered = (gift: number) => quoteGift({ giftCents: gift * 100, monthToDateCents: mtd, method: "ach", coverFees: true }).coveredCents / 100;
    const bankFee = await api("POST", `/giving/donate/fee?churchId=${churchId}`, { provider: "stripe", type: "ach", amount: 100 }, true);
    const cardFee = await api("POST", `/giving/donate/fee?churchId=${churchId}`, { provider: "stripe", type: "card", amount: 100 }, true);
    console.log(`     $100 gift: bank adds $${bankFee.calculatedFee.toFixed(2)}, card adds $${cardFee.calculatedFee.toFixed(2)}`);
    assert.equal(bankFee.calculatedFee, covered(100));
    assert.ok(bankFee.calculatedFee > 0.81, "our fee is in the bank quote");
    assert.ok(cardFee.calculatedFee > 3, "the card quote is unchanged");
    const big = await api("POST", `/giving/donate/fee?churchId=${churchId}`, { provider: "stripe", type: "ach", amount: 2000 }, true);
    assert.equal(big.calculatedFee, covered(2000), "both $5 caps hold");
    assert.ok(big.calculatedFee <= 10.01, `a $2,000 bank gift adds ${big.calculatedFee}`);
  });

  await step("a bank account is saved on the church's account through the giving routes", async () => {
    bank = await saveBank("000123456789");
    const pm = await stripe.paymentMethods.retrieve(bank.paymentMethodId, {}, onChurch);
    assert.equal(pm.type, "us_bank_account");
    assert.equal(pm.us_bank_account?.last4, "6789");
  });

  await step("a $50 bank gift is charged on the church's account with our banded fee", async () => {
    const expected = platformFeeCents(5000, await monthToDateCents(), "ach");
    goodPi = await chargeBank(bank!, 50, "connect-ach-check");
    const pi = await stripe.paymentIntents.retrieve(goodPi, {}, onChurch);
    assert.ok(["processing", "succeeded"].includes(pi.status), `payment is ${pi.status}`);
    assert.equal(pi.amount, 5000);
    assert.ok(expected > 0);
    assert.equal(pi.application_fee_amount ?? 0, expected, `our fee should be ${expected}¢`);
    console.log(`     ${goodPi} is ${pi.status}, our fee ${expected}¢`);
  });

  await step("when the bank payment clears, B1 records the gift exactly once", async () => {
    await deliverUntil("payment_intent.succeeded", goodPi);
    await deliverEvents();
    const rows = await donationsFor(goodPi);
    assert.equal(rows.length, 1, `the gift is recorded ${rows.length} times`);
    assert.equal(Number(rows[0].amount), 50);
    assert.notEqual(rows[0].status, "failed");
  });

  await step("the books show the bank gift and agree with Stripe to the cent", async () => {
    const s = await booksAgree();
    console.log(`     Stripe balance on the books: $${(s.balance.ledgerCents / 100).toFixed(2)}`);
  });

  await step("a bank gift the bank returns is not counted as given", async () => {
    const bad = await saveBank("000111111116");
    badPi = await chargeBank(bad, 25, "connect-ach-check (returned)");
    await deliverUntil("payment_intent.payment_failed", badPi);
    await deliverEvents();
    const rows = await donationsFor(badPi);
    assert.ok(rows.every((r) => r.status === "failed"), `recorded as ${JSON.stringify(rows)}`);
    // The church must not end up paying our fee on money it never got.
    const pi = await stripe.paymentIntents.retrieve(badPi, { expand: ["latest_charge.application_fee"] }, onChurch);
    const fee = (pi.latest_charge as Stripe.Charge | null)?.application_fee as Stripe.ApplicationFee | null;
    console.log(`     returned gift: our fee ${fee ? `${fee.amount}¢, given back ${fee.amount_refunded}¢` : "never taken"}`);
    assert.ok(!fee || fee.amount_refunded === fee.amount, "our fee on a returned bank gift is given back in full");
  });

  await step("after the returned gift the books still agree with Stripe", async () => { await booksAgree(); });

  console.log(`\n${passed} passed. Bank gifts: ${goodPi} (cleared), ${badPi} (returned).`);
} finally {
  // Leave the demo giver as it was: Stripe's always-failing test account must not be offered in the give form.
  for (const pm of saved) await stripe.paymentMethods.detach(pm, {}, onChurch).catch(() => {});
  await giving.end();
}
