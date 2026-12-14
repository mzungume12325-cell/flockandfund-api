import type { Kysely } from "kysely";
import type { AccountingDatabase } from "./core/db/types.js";
import { donationDay, type GivingSource, type LoadResult } from "./core/gifts/givingSource.js";
import type { StripeGiftLookup } from "./core/stripe/stripePoster.js";
import type { B1Database } from "./AccountingDb.js";

/**
 * The gift poster's window into B1's giving database: the few facts it needs about a gift, read
 * fresh each time. It only reads. Any database error is thrown, so a hiccup is retried and never
 * taken to mean the gift was deleted.
 */
export class B1GivingSource implements GivingSource, StripeGiftLookup {
  constructor(private readonly giving: Kysely<B1Database>, private readonly accounting: Kysely<AccountingDatabase>) {}

  async loadDonation(churchId: string, donationId: string): Promise<LoadResult> {
    const d = await this.giving.selectFrom("donations")
      .select([
        "id", "churchId", "donationDate", "amount", "currency", "method", "transactionId", "status"
      ])
      .where("churchId", "=", churchId).where("id", "=", donationId).executeTakeFirst();
    if (!d) return { found: false };
    const splits = await this.giving.selectFrom("fundDonations").select(["fundId", "amount"])
      .where("churchId", "=", churchId).where("donationId", "=", donationId).execute();
    const settings = await this.accounting.selectFrom("acctSettings").select("timeZone").where("churchId", "=", churchId).executeTakeFirst();
    return {
      found: true,
      donation: {
        id: String(d.id),
        churchId: String(d.churchId),
        date: donationDay(String(d.donationDate ?? ""), settings?.timeZone ?? "America/Chicago"),
        amount: Number(d.amount),
        currency: (d.currency as string | null) || null,
        method: (d.method as string | null) || null,
        transactionId: (d.transactionId as string | null) || null,
        // B1 leaves status empty on older hand-entered gifts and treats that as complete.
        status: (d.status as string | null) || "complete",
        splits: splits.map((s) => ({ fundId: String(s.fundId), amount: Number(s.amount) }))
      }
    };
  }

  /** Which B1 gift a Stripe charge is: B1 keeps the PaymentIntent id (or the invoice or charge id) as the gift's transactionId. */
  async donationForCharge(churchId: string, charge: { chargeId: string; paymentIntentId: string | null; invoiceId: string | null }): Promise<string | null> {
    const ids = [charge.paymentIntentId, charge.invoiceId, charge.chargeId].filter((v): v is string => !!v);
    if (!ids.length) return null;
    const rows = await this.giving.selectFrom("donations").select(["id", "transactionId"]).where("churchId", "=", churchId).where("transactionId", "in", ids).execute();
    for (const id of ids) { const hit = rows.find((r) => r.transactionId === id); if (hit) return String(hit.id); }
    return null;
  }

  async listRecentDonationIds(churchId: string, sinceUtc: string): Promise<string[]> {
    const rows = await this.giving.selectFrom("donations").select("id").where("churchId", "=", churchId)
      .where((eb) => eb.or([eb("entryTime", ">=", sinceUtc.slice(0, 19).replace("T", " ")), eb("entryTime", "is", null)])).execute();
    return rows.map((r) => String(r.id));
  }

  async listAllDonationIds(churchId: string): Promise<string[]> {
    const rows = await this.giving.selectFrom("donations").select("id").where("churchId", "=", churchId).execute();
    return rows.map((r) => String(r.id));
  }
}
