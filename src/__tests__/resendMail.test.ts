import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EmailHelper } from "@churchapps/apihelper";
import { installResendMail, resendPayload, sendThroughResend } from "../resendMail.js";

const mail = { from: "Flock & Fund <hello@example.org>", to: "pat@example.org", subject: "Welcome", body: "<p>Hi</p>" };

describe("email through Resend", () => {
  it("stays out of the way unless MAIL_SYSTEM is RESEND and a key is set", () => {
    const before = EmailHelper.sendEmail;
    assert.equal(installResendMail({}), false);
    assert.equal(installResendMail({ MAIL_SYSTEM: "SMTP", RESEND_API_KEY: "k" }), false);
    assert.equal(installResendMail({ MAIL_SYSTEM: "RESEND" }), false);
    assert.equal(EmailHelper.sendEmail, before);
  });

  it("sends one recipient, the HTML body and a reply-to only when given", () => {
    assert.deepEqual(resendPayload(mail), { from: mail.from, to: ["pat@example.org"], subject: "Welcome", html: "<p>Hi</p>" });
    assert.equal(resendPayload({ ...mail, replyTo: "office@example.org" }).reply_to, "office@example.org");
  });

  it("posts with the key in the header, and a refusal is an error that never repeats the key", async () => {
    const calls: { url: string; auth: string; body: string }[] = [];
    await sendThroughResend("secret-key", mail, async (url, init) => { calls.push({ url, auth: init.headers.authorization, body: init.body }); return { ok: true, status: 200, text: async () => "" }; });
    assert.equal(calls[0].url, "https://api.resend.com/emails");
    assert.equal(calls[0].auth, "Bearer secret-key");
    assert.equal(JSON.parse(calls[0].body).to[0], "pat@example.org");
    await assert.rejects(
      sendThroughResend("secret-key", mail, async () => ({ ok: false, status: 403, text: async () => "domain not verified" })),
      (e: Error) => /403/.test(e.message) && /domain not verified/.test(e.message) && !e.message.includes("secret-key")
    );
  });
});
