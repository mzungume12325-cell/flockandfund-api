import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { connectAccountOf, connectKeyFor, isConnectKey, readConnectSettings } from "../ConnectPlatform.js";
import { parseEvent } from "../ConnectWebhook.js";

const TEST = { STRIPE_CONNECT_SECRET_KEY: "sk_test_abc", STRIPE_CONNECT_PUBLISHABLE_KEY: "pk_test_abc" };

describe("Connect giving: platform settings", () => {
  it("is off when the keys are missing, and says why", () => {
    assert.deepEqual(readConnectSettings({}), { settings: null, reason: "not set up on this server" });
    assert.equal(readConnectSettings({ STRIPE_CONNECT_SECRET_KEY: "sk_test_abc" }).settings, null);
  });

  it("takes sandbox keys, with the standard card rate until told otherwise", () => {
    const s = readConnectSettings(TEST).settings!;
    assert.equal(s.cardRate, "standard");
    assert.equal(s.webhookSecret, "");
    assert.equal(readConnectSettings({ ...TEST, STRIPE_CONNECT_CARD_RATE: "nonprofit" }).settings!.cardRate, "nonprofit");
  });

  it("refuses live keys unless they are switched on by name", () => {
    const live = { STRIPE_CONNECT_SECRET_KEY: "sk_live_abc", STRIPE_CONNECT_PUBLISHABLE_KEY: "pk_live_abc" };
    assert.equal(readConnectSettings(live).settings, null);
    assert.match(readConnectSettings(live).reason, /live keys are refused/);
    assert.equal(readConnectSettings({ ...TEST, STRIPE_CONNECT_PUBLISHABLE_KEY: "pk_live_abc" }).settings, null);
    assert.ok(readConnectSettings({ ...live, STRIPE_CONNECT_ALLOW_LIVE: "true" }).settings);
  });
});

describe("Connect giving: the key marker", () => {
  it("round-trips a church's account id and ignores ordinary keys", () => {
    assert.equal(connectAccountOf(connectKeyFor("acct_1AbC")), "acct_1AbC");
    assert.equal(isConnectKey("sk_test_abc"), false);
    assert.equal(connectAccountOf("sk_test_abc"), null);
    assert.equal(connectAccountOf(""), null);
  });

  it("rejects a marker that does not hold an account id", () => {
    assert.equal(connectAccountOf("connect:"), null);
    assert.equal(connectAccountOf("connect:acct_1/../x"), null);
    assert.equal(connectAccountOf("connect:sk_test_abc"), null);
  });
});

describe("Connect giving: reading an event", () => {
  const event = { id: "evt_1", type: "charge.updated", account: "acct_1AbC", data: { object: { id: "ch_1" } } };

  it("reads a raw body, a string and an object alike", () => {
    assert.equal(parseEvent(Buffer.from(JSON.stringify(event)))?.account, "acct_1AbC");
    assert.equal(parseEvent(JSON.stringify(event))?.type, "charge.updated");
    assert.equal(parseEvent(event)?.id, "evt_1");
  });

  it("gives null for anything else", () => {
    assert.equal(parseEvent(Buffer.from("not json")), null);
    assert.equal(parseEvent({ type: "x" }), null);
    assert.equal(parseEvent(null), null);
  });
});
