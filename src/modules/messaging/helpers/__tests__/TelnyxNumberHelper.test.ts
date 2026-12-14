import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { TextingNumber } from "../../models/index.js";

type Call = { method: string; url: string; body?: Record<string, unknown> };
const calls: Call[] = [];
let fail: string | null = null;
let verificationStatus = "In Progress";
const answer = (method: string, url: string, body?: Record<string, unknown>) => {
  calls.push({ method, url, body });
  if (fail && url.includes(fail)) throw { response: { data: { errors: [{ code: "10015", title: "Bad Request", detail: "stand-in failure" }] } } };
  if (url.includes("/messaging_profiles")) return { data: { data: { id: "profile-1" } } };
  if (url.includes("/available_phone_numbers")) return { data: { data: [{ phone_number: "+18335550142" }] } };
  if (url.includes("/number_orders")) return { data: { data: { id: "order-1" } } };
  if (method === "post" && url.endsWith("/verification/requests")) return { data: { id: "ver-1", verificationStatus: "In Progress" } };
  if (method === "get" && url.includes("/verification/requests/")) return { data: { verificationStatus, reason: "The business name does not match the tax number." } };
  return { data: {} };
};
mock.module("axios", {
  exports: {
    default: {
      post: async (url: string, body: Record<string, unknown>) => answer("post", url, body),
      get: async (url: string) => answer("get", url),
      patch: async (url: string, body: Record<string, unknown>) => answer("patch", url, body)
    }
  }
});

const { TelnyxNumberHelper } = await import("../TelnyxNumberHelper.js");

const settings = { apiKey: "KEY_test", apiUrl: "https://telnyx.test/v2", dailySpendLimit: "5.00", optInUrl: "https://example.org/consent" };
const form = { legalName: " Hillside Fellowship ", address1: "410 Orchard Road", city: "Maple Grove", state: "il", zip: "62286", website: "hillsidefellowship.example", contactFirstName: "Dana", contactLastName: "Whitfield", contactEmail: "dana@hillsidefellowship.example", contactPhone: "(618) 555-0117", ein: "12-3456789", monthlyVolume: "1,000", promise: true };
const saves: string[] = [];
const save = async (row: TextingNumber) => { saves.push(JSON.stringify(row)); };
const fresh = (): TextingNumber => ({ id: "TN1", churchId: "CH1", status: "starting" });

describe("TelnyxNumberHelper", () => {
  beforeEach(() => { calls.length = 0; saves.length = 0; fail = null; verificationStatus = "In Progress"; });

  it("tidies a good form into what the carriers want", () => {
    const { details, errors } = TelnyxNumberHelper.check(form);
    assert.deepEqual(errors, []);
    assert.equal(details.legalName, "Hillside Fellowship");
    assert.equal(details.state, "Illinois");
    assert.equal(details.website, "https://hillsidefellowship.example");
    assert.equal(details.contactPhone, "6185550117");
    assert.equal(details.ein, "123456789");
  });

  it("names each thing that is missing or wrong, in plain words", () => {
    const { errors } = TelnyxNumberHelper.check({ ...form, legalName: "", state: "Narnia", zip: "622", contactEmail: "dana", contactPhone: "555", ein: "1234", website: "nope", promise: false });
    assert.deepEqual(errors.map((e) => e.field), [
      "legalName", "state", "zip", "website", "contactEmail", "contactPhone", "ein", "promise"
    ]);
    assert.equal(errors[6].message, "The tax number (EIN) has 9 digits.");
  });

  it("never hands the tax number back whole, and keeps it when the hidden one comes back", () => {
    const { details } = TelnyxNumberHelper.check(form);
    const masked = TelnyxNumberHelper.maskEin(details.ein);
    assert.equal(masked, "•••••6789");
    const again = TelnyxNumberHelper.check({ ...form, ein: masked }, details);
    assert.deepEqual(again.errors, []);
    assert.equal(again.details.ein, "123456789");
    assert.equal(TelnyxNumberHelper.check({ ...form, ein: masked }).errors[0].field, "ein");
  });

  it("turns Telnyx's six statuses into the three a church sees", () => {
    assert.equal(TelnyxNumberHelper.statusFrom("Verified"), "ready");
    for (const s of ["Rejected", "Waiting For Customer"]) assert.equal(TelnyxNumberHelper.statusFrom(s), "needs_fix");
    for (const s of ["In Progress", "Waiting For Vendor", "Waiting For Telnyx", undefined]) assert.equal(TelnyxNumberHelper.statusFrom(s), "waiting");
  });

  it("makes a profile with a spending cap, buys one toll-free number onto it and sends the form in the church's name", async () => {
    const { details } = TelnyxNumberHelper.check(form);
    const row = await TelnyxNumberHelper.request(settings, fresh(), details, "https://api.test/messaging/texting/inbound/CH1/tok", save);
    assert.deepEqual(calls.map((c) => c.method + " " + c.url.replace("https://telnyx.test/v2", "").split("?")[0]), ["post /messaging_profiles", "get /available_phone_numbers", "post /number_orders", "post /messaging_tollfree/verification/requests"]);
    assert.deepEqual(calls[0].body, { name: "Church CH1", whitelisted_destinations: ["US"], webhook_url: "https://api.test/messaging/texting/inbound/CH1/tok", daily_spend_limit: "5.00", daily_spend_limit_enabled: true });
    assert.ok(calls[1].url.includes("filter[phone_number_type]=toll_free"));
    assert.deepEqual(calls[2].body, { phone_numbers: [{ phone_number: "+18335550142" }], messaging_profile_id: "profile-1", customer_reference: "CH1" });
    const sent = calls[3].body!;
    assert.equal(sent.businessName, "Hillside Fellowship");
    assert.equal(sent.businessState, "Illinois");
    assert.equal(sent.businessRegistrationNumber, "12-3456789");
    assert.equal(sent.businessRegistrationType, "EIN");
    assert.equal(sent.entityType, "NON_PROFIT");
    assert.equal(sent.useCase, "Religious Services");
    assert.equal(sent.isvReseller, "Flock & Fund");
    assert.deepEqual(sent.phoneNumbers, [{ phoneNumber: "+18335550142" }]);
    assert.deepEqual(sent.optInWorkflowImageURLs, [{ url: "https://example.org/consent" }]);
    assert.equal(row.status, "waiting");
    assert.equal(row.phoneNumber, "+18335550142");
    assert.equal(row.verificationId, "ver-1");
  });

  it("does not buy a second number when the last step failed and the church tries again", async () => {
    const { details } = TelnyxNumberHelper.check(form);
    const row = fresh();
    fail = "/verification/requests";
    await assert.rejects(TelnyxNumberHelper.request(settings, row, details, "https://hook", save));
    assert.equal(row.phoneNumber, "+18335550142");
    assert.equal(row.status, "starting");
    assert.ok(saves.some((s) => s.includes("order-1")), "the bought number was saved before the failing step");
    assert.equal(TelnyxNumberHelper.errorText({ response: { data: { errors: [{ code: "10015", title: "Bad Request", detail: "stand-in failure" }] } } }), "10015: Bad Request: stand-in failure");
    fail = null;
    calls.length = 0;
    await TelnyxNumberHelper.request(settings, row, details, "https://hook", save);
    assert.deepEqual(calls.map((c) => c.method), ["post"]);
    assert.ok(calls[0].url.endsWith("/verification/requests"));
    assert.equal(row.status, "waiting");
  });

  it("sends a correction on the same request, so the church keeps its number", async () => {
    const { details } = TelnyxNumberHelper.check(form);
    const row: TextingNumber = { ...fresh(), messagingProfileId: "profile-1", phoneNumber: "+18335550142", verificationId: "ver-1", status: "needs_fix", reason: "Name mismatch" };
    await TelnyxNumberHelper.request(settings, row, { ...details, legalName: "Hillside Fellowship Inc" }, "https://hook", save);
    assert.deepEqual(calls.map((c) => c.method + " " + c.url.replace("https://telnyx.test/v2", "")), ["patch /messaging_tollfree/verification/requests/ver-1"]);
    assert.equal(calls[0].body!.businessName, "Hillside Fellowship Inc");
    assert.equal(row.status, "waiting");
    assert.equal(row.reason, null);
  });

  it("reads the carriers' answer: approved, or their note when they want a correction", async () => {
    const row: TextingNumber = { ...fresh(), verificationId: "ver-1", phoneNumber: "+18335550142", status: "waiting" };
    await TelnyxNumberHelper.refresh(settings, row, save);
    assert.equal(row.status, "waiting");
    verificationStatus = "Waiting For Customer";
    await TelnyxNumberHelper.refresh(settings, row, save);
    assert.equal(row.status, "needs_fix");
    assert.equal(row.reason, "The business name does not match the tax number.");
    verificationStatus = "Verified";
    await TelnyxNumberHelper.refresh(settings, row, save);
    assert.equal(row.status, "ready");
    assert.equal(row.reason, null);
  });
});
