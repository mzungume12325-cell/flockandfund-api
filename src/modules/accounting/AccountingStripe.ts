import type { Kysely } from "kysely";
import type { AccountingDatabase } from "./core/db/types.js";
import { accountingDb, givingDb, type B1Database } from "./AccountingDb.js";
import { B1GivingSource } from "./B1GivingSource.js";
import { safeError } from "./AccountingRouter.js";
import type { Ctx } from "./AccountingService.js";
import { connectStripeAccount, stripeBalanceCheck } from "./core/stripe/stripePoster.js";
import {
  handleStripeEvent, stripeFeeWriterFromSdk, stripeReaderFromSdk, stripeSyncStatus, syncAllStripeAccounts, syncStripeAccount,
  type StripeEventLike, type StripeFeeSdkLike, type StripeSdkLike, type StripeSyncDeps
} from "./core/stripe/stripeSync.js";
import { ConnectPlatform, connectAccountOf } from "../giving/connect/ConnectPlatform.js";
import { onVerifiedConnectEvent } from "../giving/connect/ConnectWebhook.js";
import { EncryptionHelper } from "@churchapps/apihelper";

// Stripe and the books. B1 records each online gift; everything Stripe does after that (its
// fee, our fee, refunds, disputes, payouts to the bank) is read from Stripe and posted by the
// accounting core (core/stripe). This file only joins the two: it gives the core a Stripe
// client, links a church's Stripe account to its books once both exist, and runs the sync when
// a webhook arrives, once a night, and when the treasurer asks.

type Db = Kysely<AccountingDatabase>;

/** What the core needs, or null while Connect giving or accounting is off on this server. */
export function stripeDeps(): StripeSyncDeps | null {
  const db = accountingDb();
  const giving = givingDb();
  if (!db || !giving || !ConnectPlatform.enabled()) return null;
  const stripe = ConnectPlatform.client();
  return {
    db,
    lookup: new B1GivingSource(giving, db),
    reader: stripeReaderFromSdk(stripe as unknown as StripeSdkLike),
    writer: stripeFeeWriterFromSdk(stripe as unknown as StripeFeeSdkLike)
  };
}

/** Each church's Stripe account id, from B1's gateways (churches on Connect only). */
export async function connectAccounts(giving: Kysely<B1Database>): Promise<Map<string, string>> {
  const rows = await giving.selectFrom("gateways").select(["churchId", "privateKey"]).where("provider", "=", "stripe").execute();
  const out = new Map<string, string>();
  for (const r of rows) {
    let key = "";
    try { key = r.privateKey ? EncryptionHelper.decrypt(String(r.privateKey)) : ""; } catch { /* not ours */ }
    const account = connectAccountOf(key);
    if (account) out.set(String(r.churchId), account);
  }
  return out;
}

/**
 * Link every church that has both a Stripe account and books with a start day, and isn't linked
 * yet. Payouts go to the church's first bank account until the treasurer chooses another.
 * Returns the churches newly linked.
 */
export async function linkStripeAccounts(db: Db, giving: Kysely<B1Database>, only?: string): Promise<string[]> {
  const linked: string[] = [];
  for (const [churchId, stripeAccountId] of await connectAccounts(giving)) {
    if (only && only !== churchId) continue;
    const settings = await db.selectFrom("acctSettings").select("cutoverDate").where("churchId", "=", churchId).executeTakeFirst();
    if (!settings?.cutoverDate) continue;
    if (await db.selectFrom("acctStripeAccounts").select("id").where("churchId", "=", churchId).executeTakeFirst()) continue;
    const bank = await db.selectFrom("acctBankAccounts").select("id").where("churchId", "=", churchId).where("active", "=", 1).orderBy("name").executeTakeFirst();
    try {
      await connectStripeAccount(db, { churchId, stripeAccountId, payoutBankAccountId: bank?.id ?? null, createdBy: "system" });
      linked.push(churchId);
    } catch (err) { console.error(`[accounting] could not link Stripe for ${churchId}:`, safeError(err)); }
  }
  return linked;
}

// One run per Stripe account at a time; events that arrive meanwhile fold into one more run.
const running = new Set<string>();
const again = new Map<string, StripeEventLike>();

async function run(event: StripeEventLike) {
  const deps = stripeDeps();
  const account = event.account;
  if (!deps || !account) return;
  if (running.has(account)) { again.set(account, event); return; }
  running.add(account);
  try {
    await linkStripeAccounts(deps.db, givingDb()!);
    await handleStripeEvent(deps, event);
  } catch (err) {
    console.error(`[accounting] Stripe event ${event.type} failed:`, safeError(err));
  } finally {
    running.delete(account);
    const next = again.get(account);
    if (next) { again.delete(account); void run(next); }
  }
}

/** Called once at start-up: the books then hear every verified Connect event. */
export function listenForStripeEvents() {
  onVerifiedConnectEvent((event) => { void run(event as StripeEventLike); });
}

/** The nightly read of every linked church's Stripe account. */
export async function nightlyStripeSync() {
  const deps = stripeDeps();
  if (!deps) return;
  await linkStripeAccounts(deps.db, givingDb()!);
  for (const r of await syncAllStripeAccounts(deps)) {
    if (r.status !== "ok") console.error(`[accounting] Stripe sync ${r.status} for ${r.churchId ?? r.stripeAccountId}: ${r.errors.slice(0, 3).join("; ")}`);
  }
}

/** For the treasurer: is Stripe linked, how the last sync went, and does the balance agree. */
export async function stripeStatus(ctx: Ctx) {
  const link = await ctx.db.selectFrom("acctStripeAccounts").selectAll().where("churchId", "=", ctx.churchId).executeTakeFirst();
  if (!link) return { linked: false as const, available: ConnectPlatform.enabled() };
  return {
    linked: true as const,
    available: ConnectPlatform.enabled(),
    goLiveAt: link.goLiveAt,
    payoutBankAccountId: link.payoutBankAccountId,
    sync: await stripeSyncStatus(ctx.db, ctx.churchId),
    balance: await stripeBalanceCheck(ctx.db, ctx.churchId)
  };
}

/** The treasurer's "check Stripe now": link if needed, then read the last two days. */
export async function syncStripeNow(ctx: Ctx) {
  const deps = stripeDeps();
  if (!deps || !ctx.giving) return { status: "off" as const };
  await linkStripeAccounts(ctx.db, ctx.giving, ctx.churchId);
  const link = await ctx.db.selectFrom("acctStripeAccounts").select("stripeAccountId").where("churchId", "=", ctx.churchId).executeTakeFirst();
  if (!link) return { status: "not_linked" as const };
  const r = await syncStripeAccount(deps, { stripeAccountId: link.stripeAccountId, mode: "recent" });
  return { status: r.status, balanceTxns: r.balanceTxns, payouts: r.payouts, errors: r.errors.slice(0, 5) };
}
