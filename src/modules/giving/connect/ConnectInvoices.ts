import type { Gateway } from "../models/index.js";
import { parseEvent } from "./ConnectWebhook.js";
import { DateHelper } from "../../../shared/helpers/DateHelper.js";

// Monthly gifts and our fee. A monthly gift is started with a flat share (application_fee_percent, the first band),
// because that is all Stripe lets a subscription carry. Each later month Stripe first makes a draft invoice and waits
// about an hour before charging it. In that hour we put the real fee on it: banded on the church's online giving so
// far this month and capped per gift, exactly as for a one-time gift. The first payment of a new monthly gift is
// charged at once, so it keeps the flat share (never more than the first band or the cap).

export interface InvoiceClient {
  subscriptions: { retrieve(id: string): Promise<{ application_fee_percent?: number | null }> };
  invoices: { update(id: string, params: { application_fee_amount: number }): Promise<unknown> };
}

type Obj = Record<string, unknown>;
const text = (v: unknown): string | null => (typeof v === "string" && v ? v : v && typeof v === "object" && typeof (v as Obj).id === "string" ? ((v as Obj).id as string) : null);

/** The subscription a Stripe invoice belongs to, on old and new API versions. */
export function subscriptionOfInvoice(invoice: Obj): string | null {
  const parent = invoice.parent as Obj | undefined;
  const details = (parent?.subscription_details ?? invoice.subscription_details) as Obj | undefined;
  return text(invoice.subscription) ?? text(details?.subscription);
}

/**
 * Put our banded fee on a monthly gift's draft invoice. Returns the fee set, or null when the event is not one
 * to act on: not a draft invoice, not a monthly gift, nothing to pay, or a gift that carries no fee (bank gifts).
 */
export async function setMonthlyGiftFee(body: unknown, client: InvoiceClient, feeCents: (amountCents: number) => Promise<number>): Promise<number | null> {
  const event = parseEvent(body);
  if (!event || event.type !== "invoice.created") return null;
  const invoice = event.data?.object ?? {};
  if (invoice.status !== "draft" || typeof invoice.id !== "string") return null;
  // A new monthly gift's first invoice is charged at once: by the time we hear of it, it can no longer be changed.
  if (invoice.billing_reason === "subscription_create") return null;
  const amount = Number(invoice.amount_due);
  const subscription = subscriptionOfInvoice(invoice);
  if (!subscription || !(amount > 0)) return null;
  // Only gifts that were started with our share carry a fee: cards do, bank gifts do not.
  const share = Number((await client.subscriptions.retrieve(subscription)).application_fee_percent || 0);
  if (!(share > 0)) return null;
  const fee = await feeCents(amount);
  await client.invoices.update(invoice.id, { application_fee_amount: fee });
  return fee;
}

/** Called for every verified event of a church on Connect. Never throws: a missed fee must not lose the event. */
export async function onConnectEvent(body: unknown, churchId: string, gateway: Gateway): Promise<void> {
  try {
    if (parseEvent(body)?.type !== "invoice.created") return;
    const { ConnectPlatform, isConnectKey } = await import("./ConnectPlatform.js");
    const { ConnectService, gatewayKey } = await import("./ConnectService.js");
    const key = gatewayKey(gateway);
    if (!isConnectKey(key)) return;
    // The band goes by the month the gift is filed in, which for a renewal at midnight UTC on the 1st is not yet the church's.
    const { GiftDay } = await import("../helpers/GiftDay.js");
    const day = DateHelper.toMysqlDateOnly(await GiftDay.ofStripe(churchId, parseEvent(body)?.data?.object ?? {}))!;
    const fee = await setMonthlyGiftFee(body, ConnectPlatform.clientForKey(key) as unknown as InvoiceClient, (cents) => ConnectService.feeCents(churchId, cents, "card", day));
    if (fee !== null) console.log(`[connect] monthly gift invoice for church ${churchId}: fee set to ${fee}¢`);
  } catch (err) {
    console.error("[connect] could not set the fee on a monthly gift's invoice:", (err as Error)?.message);
  }
}
