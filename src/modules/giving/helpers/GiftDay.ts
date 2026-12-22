import { ChurchClock } from "../../../shared/helpers/ChurchClock.js";

const DAY_SECONDS = 86400;

// The calendar day an online gift is filed under. Gateways report the moment of payment and donations keep only a day,
// so that day must be the church's: an 8 PM gift on December 31 belongs to that year, whatever day it is in UTC.
export class GiftDay {
  /** The church's day of a payment, as DonationRepo stores it. Never throws: an unreadable time counts as now, so the gift is still recorded. */
  static async of(churchId: string, paidAt: Date | string | number | null | undefined): Promise<Date> {
    // A gateway that names only a day already means that day.
    if (typeof paidAt === "string" && /^\d{4}-\d{2}-\d{2}$/.test(paidAt)) return ChurchClock.asDate(paidAt);
    const moment = new Date(paidAt ?? NaN);
    return ChurchClock.asDate(ChurchClock.day(await ChurchClock.zone(churchId), isNaN(moment.getTime()) ? new Date() : moment));
  }

  /**
   * The day of a Stripe charge, payment or invoice. Recurring gifts started with a chosen date used to be anchored at
   * midnight UTC of that date, which is the evening before in America. Their invoices keep the date the giver chose.
   */
  static async ofStripe(churchId: string, data: { created?: number; billing_reason?: string; period_end?: number }): Promise<Date> {
    const renewedAt = data.billing_reason === "subscription_cycle" ? Number(data.period_end) : 0;
    if (renewedAt > 0 && renewedAt % DAY_SECONDS === 0) return ChurchClock.asDate(new Date(renewedAt * 1000).toISOString().slice(0, 10));
    return this.of(churchId, Number(data.created) * 1000);
  }

  /** The day ("YYYY-MM-DD") a recurring gift starts. A date picked in a form can arrive as midnight UTC of that date; anything else is a moment on the church's clock. */
  static startDay(anchor: number | undefined, zone: string): string {
    const start = new Date(Number(anchor || Date.now()));
    if (isNaN(start.getTime())) return ChurchClock.day(zone);
    return start.getTime() % (DAY_SECONDS * 1000) === 0 ? start.toISOString().slice(0, 10) : ChurchClock.day(zone, start);
  }
}
