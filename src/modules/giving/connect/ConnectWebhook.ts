import type { Gateway } from "../models/index.js";
import type { GatewayRepo } from "../repositories/GatewayRepo.js";
import { ConnectPlatform } from "./ConnectPlatform.js";

// Stripe sends every connected church's events to one address on our platform
// (/giving/donate/webhook/stripe, with no churchId). The church is found from the event's
// `account`; the signature is then checked with our platform's secret before anything is done.

export interface ConnectEvent {
  id: string;
  type: string;
  account?: string | null;
  data: { object: Record<string, unknown> };
}

/** The event as sent, from a raw body (Buffer or string) or an already parsed one. Null if unreadable. */
export function parseEvent(body: unknown): ConnectEvent | null {
  try {
    const value = Buffer.isBuffer(body) ? JSON.parse(body.toString("utf8")) : typeof body === "string" ? JSON.parse(body) : body;
    if (!value || typeof value !== "object" || typeof value.id !== "string" || typeof value.type !== "string") return null;
    return value as ConnectEvent;
  } catch { return null; }
}

/** The church whose Stripe account an (unverified) event names, or null. */
export async function churchForEvent(body: unknown, repo: Pick<GatewayRepo, "loadByProvider">): Promise<string | null> {
  if (!ConnectPlatform.enabled()) return null;
  const account = parseEvent(body)?.account;
  if (!account || !/^acct_[A-Za-z0-9]+$/.test(account)) return null;
  const gateways = (await repo.loadByProvider("stripe")) as Gateway[];
  // The account id is also kept in the gateway's settings, so no key has to be decrypted for an unverified request.
  return gateways.find((g) => g.settings?.connectAccountId === account)?.churchId ?? null;
}

type Listener = (event: ConnectEvent) => void;
const listeners: Listener[] = [];
/** The books listen here (see modules/accounting/AccountingStripe.ts). Giving never imports accounting. */
export const onVerifiedConnectEvent = (fn: Listener) => { listeners.push(fn); };
/** Tell the listeners about an event whose signature has been checked. Never throws. */
export function announce(body: unknown) {
  const event = parseEvent(body);
  if (!event?.account) return;
  for (const fn of listeners) { try { fn(event); } catch (err) { console.error("[connect] listener failed:", (err as Error)?.message); } }
}
