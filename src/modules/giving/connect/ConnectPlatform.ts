import Stripe from "stripe";

// Flock & Fund's own Stripe account (the "platform"). Each church has its own connected account
// under it: Stripe bills the church directly and pays the church directly; we only add our fee.
//
// B1's Stripe code takes "the church's secret key" everywhere. A church on Connect has no key of
// its own, so its gateway stores the marker "connect:acct_…" in the key's place and
// StripeHelper turns that into our platform key plus the Stripe-Account header. Every existing
// call (customers, saved cards, gifts, monthly gifts, refunds) then runs on the church's account.
//
// Switched off unless STRIPE_CONNECT_SECRET_KEY and STRIPE_CONNECT_PUBLISHABLE_KEY are set.
// Live keys are refused unless STRIPE_CONNECT_ALLOW_LIVE=true: no live dollar before the legal
// body and terms are in place.

export const CONNECT_PREFIX = "connect:";
/** B1's pinned version, for the ordinary (v1) calls. */
const V1_API_VERSION = "2025-02-24.acacia";
/** Accounts v2 needs a newer version than B1's Stripe package knows; those calls go by fetch. */
export const V2_API_VERSION = "2026-11-18.endive";

export type Env = Record<string, string | undefined>;

export interface ConnectSettings {
  secretKey: string;
  publishableKey: string;
  webhookSecret: string;
  /** Stripe's card rate assumed when sizing Cover the Fees. Standard until Stripe confirms the nonprofit rate. */
  cardRate: "standard" | "nonprofit";
}

/** Our platform settings from the environment, or null (with the reason) when Connect giving is off. */
export function readConnectSettings(env: Env): { settings: ConnectSettings | null; reason: string } {
  const secretKey = (env.STRIPE_CONNECT_SECRET_KEY || "").trim();
  const publishableKey = (env.STRIPE_CONNECT_PUBLISHABLE_KEY || "").trim();
  if (!secretKey || !publishableKey) return { settings: null, reason: "not set up on this server" };
  const live = !/^(sk|rk)_test_/.test(secretKey) || !/^pk_test_/.test(publishableKey);
  if (live && env.STRIPE_CONNECT_ALLOW_LIVE !== "true") return { settings: null, reason: "live keys are refused until STRIPE_CONNECT_ALLOW_LIVE=true" };
  return {
    settings: {
      secretKey,
      publishableKey,
      webhookSecret: (env.STRIPE_CONNECT_WEBHOOK_SECRET || "").trim(),
      cardRate: env.STRIPE_CONNECT_CARD_RATE === "nonprofit" ? "nonprofit" : "standard"
    },
    reason: ""
  };
}

export const isConnectKey = (key: string | null | undefined): boolean => !!key && key.startsWith(CONNECT_PREFIX);
export const connectKeyFor = (accountId: string) => CONNECT_PREFIX + accountId;
/** The church's Stripe account id from its gateway key, or null for a church with its own key. */
export function connectAccountOf(key: string | null | undefined): string | null {
  if (!isConnectKey(key)) return null;
  const id = key!.slice(CONNECT_PREFIX.length);
  return /^acct_[A-Za-z0-9]+$/.test(id) ? id : null;
}

export class ConnectPlatform {
  static settings(): ConnectSettings | null { return readConnectSettings(process.env).settings; }
  static offReason(): string { return readConnectSettings(process.env).reason; }
  static enabled(): boolean { return !!this.settings(); }

  private static need(): ConnectSettings {
    const s = this.settings();
    if (!s) throw new Error("Online giving through Flock & Fund is " + (this.offReason() || "switched off") + ".");
    return s;
  }

  /** Our own account: application fees, fee refunds, events sent to the platform. */
  static client(): Stripe {
    return new Stripe(this.need().secretKey, { apiVersion: V1_API_VERSION });
  }

  /** A church's account, by its gateway key ("connect:acct_…"). */
  static clientForKey(key: string): Stripe {
    const account = connectAccountOf(key);
    if (!account) throw new Error("This church's Stripe account id is not valid.");
    return new Stripe(this.need().secretKey, { apiVersion: V1_API_VERSION, stripeAccount: account });
  }

  static publishableKey(): string { return this.need().publishableKey; }
  static webhookSecret(): string { return this.settings()?.webhookSecret || ""; }

  /** One Accounts v2 call. Stripe's error message is passed on; our key never is. */
  static async v2<T>(method: "GET" | "POST", path: string, body?: unknown, send: typeof fetch = fetch): Promise<T> {
    const s = this.need();
    const res = await send("https://api.stripe.com" + path, {
      method,
      headers: { Authorization: "Bearer " + s.secretKey, "Stripe-Version": V2_API_VERSION, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    const data = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
    if (!res.ok) throw new Error(data?.error?.message || `Stripe answered ${res.status}`);
    return data as T;
  }
}
