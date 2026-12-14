// Flock & Fund: send the server's emails through Resend's web API.
//
// B1 knows two ways to send mail, Amazon SES and SMTP. Railway blocks SMTP on its smaller plans,
// so with MAIL_SYSTEM=RESEND and RESEND_API_KEY set, every email B1 sends (welcome codes, password
// resets, invitations) goes out over HTTPS instead. Without those two settings nothing changes.
import { EmailHelper } from "@churchapps/apihelper";

interface Mail { from: string; to: string; subject: string; body: string; replyTo?: string }
type Send = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export function resendPayload(m: Mail) {
  return { from: m.from, to: [m.to], subject: m.subject, html: m.body, ...(m.replyTo ? { reply_to: m.replyTo } : {}) };
}

export async function sendThroughResend(apiKey: string, m: Mail, send: Send = fetch as unknown as Send): Promise<void> {
  const res = await send("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify(resendPayload(m))
  });
  // The reply can name the address; the key is never in it. Keep the log short either way.
  if (!res.ok) throw new Error(`Resend refused the email (${res.status}): ${(await res.text()).slice(0, 200)}`);
}

/** Call once at start-up. Returns true when Resend took over B1's email sending. */
export function installResendMail(env: Record<string, string | undefined> = process.env): boolean {
  if ((env.MAIL_SYSTEM ?? "").toUpperCase() !== "RESEND") return false;
  const apiKey = env.RESEND_API_KEY;
  if (!apiKey) { console.error("[mail] MAIL_SYSTEM=RESEND but RESEND_API_KEY is missing: emails will not be sent"); return false; }
  (EmailHelper as unknown as { sendEmail: (m: Mail) => Promise<void> }).sendEmail = (m) => sendThroughResend(apiKey, m);
  console.warn("[mail] sending through Resend");
  return true;
}
