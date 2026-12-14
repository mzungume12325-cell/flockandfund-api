import crypto from "crypto";

// Flock & Fund: sign in with a code texted to the mobile number on a person's record.
//
// The code is never stored. The server hands the phone a sealed token that carries the church, the number,
// an expiry and an HMAC of the code under the server's secret. Only the server can check a code against it,
// so a stolen token can't be brute-forced offline, and no table is needed. Guess limits come from
// LoginRateLimiter (per number), and a used token is marked spent in the same attempts table.

export const PHONE_CODE_TTL_MS = 10 * 60 * 1000;
export const PHONE_CODE_LENGTH = 6;

export interface PhoneTokenPayload {
  c: string; // churchId
  p: string; // phone digits
  n: string; // nonce: one per code, used to mark the token spent
  e: number; // expires, ms since epoch
  m: string; // HMAC of the code
}

export interface PhoneCandidate {
  personId: string;
  name: string;
  userId?: string;
  userEmail?: string | null;
}

export class PhoneSignInHelper {
  /** Digits only, US numbers without the leading 1. Null when it can't be a mobile number. */
  static digits(phone: string): string | null {
    const d = (phone || "").replace(/\D/g, "");
    const local = d.length === 11 && d.startsWith("1") ? d.slice(1) : d;
    if (local.length < 10 || local.length > 15) return null;
    return local;
  }

  static generateCode(): string {
    return crypto.randomInt(0, 10 ** PHONE_CODE_LENGTH).toString().padStart(PHONE_CODE_LENGTH, "0");
  }

  private static key(secret: string): Buffer {
    return crypto.createHash("sha256").update("flockandfund-phone-sign-in:" + secret).digest();
  }

  private static mac(secret: string, text: string): string {
    return crypto.createHmac("sha256", PhoneSignInHelper.key(secret)).update(text).digest("base64url");
  }

  static makeToken(secret: string, churchId: string, phoneDigits: string, code: string, now = Date.now()): string {
    const n = crypto.randomBytes(12).toString("base64url");
    const payload: PhoneTokenPayload = { c: churchId, p: phoneDigits, n, e: now + PHONE_CODE_TTL_MS, m: PhoneSignInHelper.mac(secret, "code:" + n + ":" + code) };
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return body + "." + PhoneSignInHelper.mac(secret, "token:" + body);
  }

  /** The payload when the token is ours, unaltered and unexpired; otherwise null. */
  static readToken(secret: string, token: string, now = Date.now()): PhoneTokenPayload | null {
    if (!secret || typeof token !== "string" || token.length > 2000) return null;
    const [body, sig] = token.split(".");
    if (!body || !sig) return null;
    if (!PhoneSignInHelper.safeEqual(sig, PhoneSignInHelper.mac(secret, "token:" + body))) return null;
    try {
      const payload = JSON.parse(Buffer.from(body, "base64url").toString()) as PhoneTokenPayload;
      if (!payload?.c || !payload.p || !payload.n || !payload.m || typeof payload.e !== "number") return null;
      if (payload.e < now) return null;
      return payload;
    } catch {
      return null;
    }
  }

  static codeMatches(secret: string, payload: PhoneTokenPayload, code: string): boolean {
    const clean = (code || "").replace(/\D/g, "");
    if (clean.length !== PHONE_CODE_LENGTH) return false;
    return PhoneSignInHelper.safeEqual(payload.m, PhoneSignInHelper.mac(secret, "code:" + payload.n + ":" + clean));
  }

  private static safeEqual(a: string, b: string): boolean {
    const ab = Buffer.from(a || "");
    const bb = Buffer.from(b || "");
    return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
  }

  /**
   * Who may sign in with this number. A person whose account already has an email address keeps signing in
   * with it: a number a staff member typed onto a record must not open an account that may reach other churches.
   */
  static split(candidates: PhoneCandidate[]): { eligible: PhoneCandidate[]; emailAccounts: PhoneCandidate[] } {
    const eligible = candidates.filter((c) => !c.userId || !c.userEmail);
    const emailAccounts = candidates.filter((c) => c.userId && c.userEmail);
    return { eligible, emailAccounts };
  }

  /** j•••@gmail.com, enough for someone to recognise their own address. */
  static maskEmail(email: string): string {
    const [name, domain] = (email || "").split("@");
    if (!name || !domain) return "";
    return name.slice(0, 1) + "•••@" + domain;
  }

  static codeText(churchName: string, code: string): string {
    return `${code} is your ${churchName || "church"} sign-in code. It expires in 10 minutes. If you didn't ask for it, ignore this text.`;
  }

  static emailHintText(churchName: string, maskedEmails: string[]): string {
    const list = maskedEmails.filter(Boolean).join(" or ");
    return `Someone asked to sign in to ${churchName || "your church"} with this number. Your account signs in with your email${list ? " (" + list + ")" : ""}, so use that instead.`;
  }

}
