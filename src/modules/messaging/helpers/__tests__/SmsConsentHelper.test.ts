import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SmsConsentHelper, SMS_MONTHLY_MAX } from "../SmsConsentHelper.js";

describe("SmsConsentHelper", () => {
  it("only lets a church text people who agreed and did not reply STOP", () => {
    const agreed = new Date("2026-12-15");
    assert.equal(SmsConsentHelper.mayText({ smsConsentDate: agreed, smsOptedOut: false }), true);
    assert.equal(SmsConsentHelper.mayText({ smsConsentDate: "2026-12-15T10:00:00Z", smsOptedOut: 0 }), true);
    assert.equal(SmsConsentHelper.mayText({ smsConsentDate: null, smsOptedOut: false }), false);
    assert.equal(SmsConsentHelper.mayText({}), false);
    assert.equal(SmsConsentHelper.mayText({ smsConsentDate: agreed, smsOptedOut: true }), false);
    assert.equal(SmsConsentHelper.mayText({ smsConsentDate: agreed, smsOptedOut: 1 }), false);
    assert.equal(SmsConsentHelper.mayText(null), false);
  });

  it("knows HELP and INFO, whatever the case and spacing", () => {
    for (const t of ["HELP", "help", " Help ", "info", "HELP!"]) assert.equal(SmsConsentHelper.isHelp(t), true, t);
    for (const t of ["", "STOP", "help me please", "hello"]) assert.equal(SmsConsentHelper.isHelp(t), false, t);
  });

  it("accepts only the three ways of agreeing", () => {
    for (const s of ["member", "staff", "text"]) assert.equal(SmsConsentHelper.isSource(s), true);
    for (const s of ["", "admin", null, 1]) assert.equal(SmsConsentHelper.isSource(s), false);
  });

  it("writes a HELP reply with who, how often, rates, a contact and STOP, in one text", () => {
    const t = SmsConsentHelper.helpText("Breath of Hope Church", "office@example.org");
    assert.match(t, /^Breath of Hope Church: /);
    assert.match(t, new RegExp(`up to ${SMS_MONTHLY_MAX} texts a month`));
    assert.match(t, /office@example\.org/);
    assert.match(t, /Msg & data rates may apply/);
    assert.match(t, /Reply STOP to stop\.$/);
    assert.ok(t.length <= 160, `${t.length} characters`);
    assert.doesNotMatch(SmsConsentHelper.helpText("", ""), /Questions:/);
  });

  it("writes a sign-up confirmation that says how to get help and stop, in one text", () => {
    const t = SmsConsentHelper.confirmText("Breath of Hope Church");
    assert.match(t, /Breath of Hope Church/);
    assert.match(t, /Reply HELP for help, STOP to stop\.$/);
    assert.ok(t.length <= 160, `${t.length} characters`);
  });
});
