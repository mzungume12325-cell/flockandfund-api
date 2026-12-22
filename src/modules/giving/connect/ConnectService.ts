import type Stripe from "stripe";
import { EncryptionHelper } from "@churchapps/apihelper";
import { sql } from "kysely";
import { ChurchClock } from "../../../shared/helpers/ChurchClock.js";
import { getDb } from "../db/index.js";
import type { Gateway } from "../models/index.js";
import type { GatewayRepo } from "../repositories/GatewayRepo.js";
import { ConnectPlatform, connectAccountOf, connectKeyFor, isConnectKey } from "./ConnectPlatform.js";
import { PLATFORM_BANDS, PLATFORM_FEE_CAP_CENTS, platformFeeCents, quoteGift, STRIPE_RATES, type PaymentMethodKind } from "./fees.js";

// What a church's own Stripe account looks like to us, and the fee on each gift.

export type ConnectState = "off" | "not_started" | "needs_details" | "in_review" | "ready";

export interface ConnectStatus {
  /** False when this server has no platform keys: the screen then says so and offers nothing. */
  available: boolean;
  state: ConnectState;
  accountId: string | null;
  cards: boolean;
  bank: boolean;
  /** What Stripe still needs from the church, in Stripe's own field names: show the count, not the names. */
  stillNeeded: string[];
  testMode: boolean;
}

/** The parts of an Accounts v2 account we read. */
export interface V2Account {
  id: string;
  configuration?: { merchant?: { capabilities?: Record<string, { status?: string } | undefined> } };
  requirements?: { entries?: { description?: string; minimum_deadline?: { status?: string } }[] };
}

/** Where a church stands, from Stripe's account (pure, so it can be tested without Stripe). */
export function stateOf(account: V2Account): Pick<ConnectStatus, "state" | "cards" | "bank" | "stillNeeded"> {
  const caps = account.configuration?.merchant?.capabilities ?? {};
  const cards = caps.card_payments?.status === "active";
  const bank = caps.ach_debit_payments?.status === "active";
  const due = (account.requirements?.entries ?? []).filter((e) => ["currently_due", "past_due"].includes(e.minimum_deadline?.status ?? ""));
  const stillNeeded = [...new Set(due.map((e) => (e.description || "").trim()).filter(Boolean))];
  const state: ConnectState = cards ? "ready" : stillNeeded.length ? "needs_details" : "in_review";
  return { state, cards, bank, stillNeeded };
}

/** The decrypted gateway key, or "" (a church on Connect stores "connect:acct_…" there). */
export function gatewayKey(gateway: Gateway): string {
  if (!gateway?.privateKey) return "";
  try { return EncryptionHelper.decrypt(gateway.privateKey); } catch { return ""; }
}

export const connectAccountOfGateway = (gateway: Gateway): string | null => connectAccountOf(gatewayKey(gateway));

/**
 * What the staff app may show from the church's Stripe account: the balance and the payouts list (a payout opens its
 * details). Look only: no payouts started, no schedule changes, no instant payouts from our screens; the church can do
 * those on its own Stripe dashboard. Our accounts are Stripe-collected (Standard-style), so Stripe asks the treasurer
 * to sign in to Stripe before anything sensitive, and changing the bank account must stay allowed.
 */
export const PAYOUT_COMPONENTS: Stripe.AccountSessionCreateParams.Components = {
  balances: { enabled: true, features: { edit_payout_schedule: false, standard_payouts: false, instant_payouts: false, external_account_collection: true } },
  payouts_list: { enabled: true }
};

// Gifts are filed on the church's calendar day, so the month is counted on the church's calendar too.
const firstOfMonth = async (churchId: string, at: Date | string) => (typeof at === "string" ? at : ChurchClock.day(await ChurchClock.zone(churchId), at)).slice(0, 7) + "-01";

export class ConnectService {
  /** The church's online giving so far this calendar month (the church's), in cents: what sets the fee band. */
  static async monthToDateCents(churchId: string, at: Date | string = new Date()): Promise<number> {
    const rows = await getDb().selectFrom("donations").select(["amount", "status"])
      .where("churchId", "=", churchId).where(sql.ref<string>("donationDate"), ">=", await firstOfMonth(churchId, at))
      .where("transactionId", "is not", null).where("transactionId", "<>", "").execute();
    let cents = 0;
    for (const r of rows) if (r.status !== "failed" && r.status !== "refunded") cents += Math.round(Number(r.amount || 0) * 100);
    return Math.max(0, cents);
  }

  /** Our fee, in cents, on a gift about to be charged, card or bank. `at` is now, or the day ("YYYY-MM-DD") the gift will be filed under. */
  static async feeCents(churchId: string, chargeCents: number, method: PaymentMethodKind, at: Date | string = new Date()): Promise<number> {
    if (!(chargeCents > 0)) return 0;
    return platformFeeCents(chargeCents, await this.monthToDateCents(churchId, at), method);
  }

  /** Cover the Fees: what the giver adds, in major units, so the church receives the whole gift. */
  static async coverFees(churchId: string, amount: number, method: PaymentMethodKind): Promise<number> {
    const giftCents = Math.round(amount * 100);
    if (!(giftCents > 0)) return 0;
    const cardRate = ConnectPlatform.settings()?.cardRate === "nonprofit" ? STRIPE_RATES.cardNonprofit : STRIPE_RATES.cardStandard;
    const quote = quoteGift({ giftCents, monthToDateCents: await this.monthToDateCents(churchId), method, coverFees: true, stripeRate: method === "ach" ? STRIPE_RATES.ach : cardRate });
    return quote.coveredCents / 100;
  }

  /**
   * The share of a monthly gift that is our fee, as Stripe wants it for a subscription (a
   * percentage, two decimals, rounded down). It honours the $5 cap but always uses the first
   * band: per-month bands on recurring gifts need the invoice hook, which is not built yet.
   */
  static subscriptionFeePercent(amount: number, method: PaymentMethodKind): number {
    const cents = Math.round(amount * 100);
    if (!(cents > 0)) return 0;
    // The first band's rate, or less when that would pass the cap. Never worked back from rounded cents, which could round up.
    const capPercent = Math.floor((PLATFORM_FEE_CAP_CENTS / cents) * 10_000) / 100;
    return Math.min(PLATFORM_BANDS[0].basisPoints / 100, capPercent);
  }

  static async status(churchId: string, repo: Pick<GatewayRepo, "loadAll" | "save">): Promise<ConnectStatus> {
    const off: ConnectStatus = { available: false, state: "off", accountId: null, cards: false, bank: false, stillNeeded: [], testMode: true };
    const settings = ConnectPlatform.settings();
    if (!settings) return off;
    const base = { ...off, available: true, testMode: /_test_/.test(settings.secretKey) };
    const gateway = ((await repo.loadAll(churchId)) as Gateway[]).find((g) => isConnectKey(gatewayKey(g)));
    const accountId = gateway ? connectAccountOfGateway(gateway) : null;
    if (!accountId) return { ...base, state: "not_started" };
    const account = await ConnectPlatform.v2<V2Account>("GET", `/v2/core/accounts/${accountId}?include[0]=configuration.merchant&include[1]=requirements`);
    const status = { ...base, accountId, ...stateOf(account) };
    if (status.state === "ready" && !gateway!.productId) await this.ensureProduct(gateway!, repo);
    return status;
  }

  /** Monthly gifts need a "Donation" product on the church's account (B1 makes one when a key is saved). */
  static async ensureProduct(gateway: Gateway, repo: Pick<GatewayRepo, "save">): Promise<void> {
    try {
      const product = await ConnectPlatform.clientForKey(gatewayKey(gateway)).products.create({ name: "Donation", metadata: { churchId: gateway.churchId || "" } });
      await repo.save({ ...gateway, productId: product.id });
    } catch (err) {
      console.error("[connect] could not make the Donation product:", (err as Error)?.message);
    }
  }

  /** Open the church's own Stripe account (once) and remember it as the church's gateway. */
  static async start(churchId: string, church: { name: string; email: string }, repo: Pick<GatewayRepo, "loadAll" | "save">): Promise<string> {
    const gateways = (await repo.loadAll(churchId)) as Gateway[];
    const existing = gateways.find((g) => isConnectKey(gatewayKey(g)));
    if (existing) return connectAccountOfGateway(existing)!;
    if (gateways.some((g) => (g.provider || "").toLowerCase() === "stripe")) {
      throw new Error("This church already takes online gifts with its own Stripe key. Remove that first.");
    }
    const account = await ConnectPlatform.v2<V2Account>("POST", "/v2/core/accounts", {
      display_name: church.name.slice(0, 100),
      contact_email: church.email,
      dashboard: "full",
      identity: { country: "us", entity_type: "non_profit" },
      // Stripe bills the church for processing and the church carries its own disputes. These can't be changed later.
      defaults: { currency: "usd", locales: ["en-US"], responsibilities: { fees_collector: "stripe", losses_collector: "stripe" } },
      configuration: { merchant: { capabilities: { card_payments: { requested: true }, ach_debit_payments: { requested: true } } } },
      metadata: { churchId }
    });
    await repo.save({
      churchId,
      provider: "stripe",
      publicKey: ConnectPlatform.publishableKey(),
      privateKey: EncryptionHelper.encrypt(connectKeyFor(account.id)),
      webhookKey: "",
      productId: "",
      payFees: true,
      currency: "usd",
      settings: { connectAccountId: account.id },
      environment: null
    } as Gateway);
    return account.id;
  }

  /**
   * A short-lived Account Session for the church's own Stripe account, so the staff app can show its balance and
   * payouts with Stripe's embedded components. The account comes from the church's gateway row, never from the
   * request. Null when the church has no Stripe account through us yet.
   */
  static async accountSession(churchId: string, repo: Pick<GatewayRepo, "loadAll">, client: Pick<Stripe, "accountSessions"> = ConnectPlatform.client()): Promise<{ clientSecret: string; publishableKey: string } | null> {
    const gateway = ((await repo.loadAll(churchId)) as Gateway[]).find((g) => isConnectKey(gatewayKey(g)));
    const accountId = gateway ? connectAccountOfGateway(gateway) : null;
    if (!accountId) return null;
    const session = await client.accountSessions.create({ account: accountId, components: PAYOUT_COMPONENTS });
    return { clientSecret: session.client_secret, publishableKey: ConnectPlatform.publishableKey() };
  }

  /** A Stripe-hosted page where the treasurer fills in (or finishes) the church's details. */
  static async onboardingLink(accountId: string, returnUrl: string): Promise<string> {
    const sep = returnUrl.includes("?") ? "&" : "?";
    const link = await ConnectPlatform.v2<{ url: string }>("POST", "/v2/core/account_links", {
      account: accountId,
      use_case: {
        type: "account_onboarding",
        account_onboarding: { refresh_url: `${returnUrl}${sep}stripe=again`, return_url: `${returnUrl}${sep}stripe=back`, collection_options: { fields: "eventually_due" } }
      }
    });
    return link.url;
  }
}
