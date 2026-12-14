import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";

type Call = { url: string; body?: unknown; options?: { headers?: Record<string, string> } };
const posts: Call[] = [];
const gets: Call[] = [];
let postImpl: (call: Call) => Promise<unknown> = async () => ({ status: 200, data: { data: { id: "msg-1" } } });
let getImpl: (call: Call) => Promise<unknown> = async () => ({ status: 200, data: {} });
const axios = {
  post: async (url: string, body: unknown, options: Call["options"]) => { const call = { url, body, options }; posts.push(call); return postImpl(call); },
  get: async (url: string, options: Call["options"]) => { const call = { url, options }; gets.push(call); return getImpl(call); }
};
mock.module("axios", { exports: { default: axios } });

const { TelnyxProvider, registerTelnyx } = await import("../TelnyxProvider.js");
const { getProvider, getSupportedProviders } = await import("@churchapps/texting");

const config = { churchId: "CH1", apiKey: "KEY_test", apiSecret: "", fromNumber: "(833) 555-0002" };

describe("TelnyxProvider", () => {
  beforeEach(() => {
    posts.length = 0;
    gets.length = 0;
    postImpl = async () => ({ status: 200, data: { data: { id: "msg-1" } } });
    getImpl = async () => ({ status: 200, data: {} });
  });

  it("joins the provider list under the name the settings screen saves", () => {
    registerTelnyx();
    assert.ok(getSupportedProviders().includes("telnyx"));
    assert.equal(getProvider("Telnyx").name, "Telnyx");
    assert.equal(getProvider("twilio").name, "Twilio");
  });

  it("writes numbers the way Telnyx wants them", () => {
    assert.equal(TelnyxProvider.normalizeNumber("(618) 555-0101"), "+16185550101");
    assert.equal(TelnyxProvider.normalizeNumber("+44 20 7946 0000"), "+442079460000");
    assert.equal(TelnyxProvider.normalizeNumber("1-618-555-0101"), "+16185550101");
  });

  it("sends one text with the key as a bearer token and returns Telnyx's message id", async () => {
    const result = await new TelnyxProvider().sendMessage(config, "618-555-0101", "Service is at 10 this Sunday.");
    assert.deepEqual(result, { success: true, providerMessageId: "msg-1" });
    assert.equal(posts.length, 1);
    assert.equal(posts[0].url, "https://api.telnyx.com/v2/messages");
    assert.deepEqual(posts[0].body, { from: "+18335550002", to: "+16185550101", text: "Service is at 10 this Sunday." });
    assert.equal(posts[0].options?.headers?.Authorization, "Bearer KEY_test");
  });

  it("reports Telnyx's own reason when a text is refused", async () => {
    postImpl = async () => { throw { response: { data: { errors: [{ code: "40305", title: "Invalid 'from' address", detail: "The number is not on this account." }] } }, message: "Request failed with status code 400" }; };
    const result = await new TelnyxProvider().sendMessage(config, "6185550101", "Hi");
    assert.equal(result.success, false);
    assert.equal(result.error, "40305: Invalid 'from' address: The number is not on this account.");
  });

  it("falls back to the network error when Telnyx sent no body", async () => {
    postImpl = async () => { throw { message: "timeout of 10000ms exceeded" }; };
    assert.deepEqual(await new TelnyxProvider().sendMessage(config, "6185550101", "Hi"), { success: false, error: "timeout of 10000ms exceeded" });
  });

  it("does not call Telnyx at all without a key or a from number", async () => {
    const provider = new TelnyxProvider();
    assert.equal((await provider.sendMessage({ ...config, apiKey: "" }, "6185550101", "Hi")).success, false);
    assert.equal((await provider.sendMessage({ ...config, fromNumber: "" }, "6185550101", "Hi")).success, false);
    assert.equal(posts.length, 0);
  });

  it("sends a group text one person at a time and keeps going after a failure", async () => {
    postImpl = async (call) => {
      if ((call.body as { to: string }).to === "+16185550102") throw { response: { data: { errors: [{ code: "40300", title: "Blocked due to STOP message" }] } } };
      return { status: 200, data: { data: { id: "ok" } } };
    };
    const results = await new TelnyxProvider().sendBulk(config, ["6185550101", "6185550102", "6185550103"], "Hi");
    assert.deepEqual(results.map((r) => r.success), [true, false, true]);
    assert.equal(results[1].error, "40300: Blocked due to STOP message");
    assert.equal(posts.length, 3);
  });

  it("checks a key by asking Telnyx for the account's messaging profiles", async () => {
    const provider = new TelnyxProvider();
    assert.equal(await provider.validateCredentials(config), true);
    assert.equal(gets[0].url, "https://api.telnyx.com/v2/messaging_profiles?page[size]=1");
    assert.equal(gets[0].options?.headers?.Authorization, "Bearer KEY_test");
    getImpl = async () => { throw { response: { status: 401 } }; };
    assert.equal(await provider.validateCredentials(config), false);
    assert.equal(await provider.validateCredentials({ ...config, fromNumber: "" }), false);
  });

  it("has no subscriber lists", async () => {
    const provider = new TelnyxProvider();
    assert.deepEqual(provider.capabilities, { addSubscriber: false, getLists: false });
    assert.equal((await provider.addSubscriber()).success, false);
    assert.equal((await provider.getLists()).success, false);
  });
});
