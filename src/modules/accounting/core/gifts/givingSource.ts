// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import { isIsoDate } from "../dates.js";

// The gift poster's only window into B1's giving database. In our B1 fork this is a thin
// wrapper around DonationRepo and FundDonationRepo; tests use an in-memory one. Keeping it this
// small means the poster never depends on B1's internals, only on these few facts per gift.

export interface GivingSplit {
  /** B1 funds.id; matched to acctFunds.givingFundId. */
  fundId: string;
  /** B1 stores money as a double in dollars (fundDonations.amount). */
  amount: number;
}

export interface GivingDonation {
  id: string;
  churchId: string;
  /** The gift's calendar date in the church's time zone, YYYY-MM-DD (see donationDay). */
  date: string;
  /** donations.amount, a double in dollars. Can exceed the splits when the donor covered the fee. */
  amount: number;
  /** donations.currency; NULL means the church's currency. Case varies in B1. */
  currency: string | null;
  /** donations.method, free text ("Cash", "Check", "Credit Card", ...). */
  method: string | null;
  /** Set for gateway (online) gifts. Their refunds, fees and disputes come from Stripe, not B1. */
  transactionId: string | null;
  /** complete | pending | failed | refunded */
  status: string;
  splits: GivingSplit[];
}

export type LoadResult = { found: true; donation: GivingDonation } | { found: false };

export interface GivingSource {
  /**
   * Load one gift by its own id. Return { found: false } ONLY when B1 confirms the row is gone;
   * throw on any read error, so a database hiccup is retried and never taken as a deletion.
   */
  loadDonation(churchId: string, donationId: string): Promise<LoadResult>;
  /** Gifts entered since a time (B1 has no updatedAt on donations, so edits rely on the hooks and the nightly full sweep). */
  listRecentDonationIds(churchId: string, sinceUtc: string): Promise<string[]>;
  /** Every gift id for the church, for the nightly full sweep. */
  listAllDonationIds(churchId: string): Promise<string[]>;
}

/**
 * B1's donations.donationDate is a DATETIME written two ways: a plain date for gifts typed in by
 * hand (stored at midnight), and the moment of payment for online gifts. A value at exactly
 * midnight, or a bare date, is taken as the date entered; anything else is a moment in time
 * (UTC unless it carries an offset) and becomes the calendar date in the church's time zone.
 * (An online gift at exactly 00:00:00.000 UTC would be read as hand-entered, a few hours early
 * at most; to confirm against B1's writes in the fork.)
 *
 * Read the column with mysql2's `timezone: "Z"` (or dateStrings), as the accounting connection
 * does: a Date built in the server's local zone would move a midnight date by a day.
 *
 * Something that isn't a date at all (B1 allows "0000-00-00") is returned unchanged; the poster
 * then holds the gift back as "needs attention" instead of failing on it forever.
 */
export function donationDay(value: string | Date, timeZone: string): string {
  let d: Date;
  if (typeof value === "string") {
    const v = value.trim();
    const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(v);
    if (!m || !isIsoDate(m[1])) return v;
    const midnight = m[2] === "00" && m[3] === "00" && m[4] === "00" && !Number(m[5] ?? 0);
    if (!m[2] || (midnight && (!m[6] || m[6] === "Z" || /^[+-]00:?00$/.test(m[6])))) return m[1];
    const offset = !m[6] || m[6] === "Z" ? "Z" : m[6].includes(":") ? m[6] : `${m[6].slice(0, 3)}:${m[6].slice(3)}`;
    d = new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}${m[5] ? "." + m[5] : ""}${offset}`);
  } else {
    d = value;
    if (Number.isNaN(d.getTime())) return "invalid";
    if (d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0) {
      return d.toISOString().slice(0, 10);
    }
  }
  if (Number.isNaN(d.getTime())) return typeof value === "string" ? value.trim() : "invalid";
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
