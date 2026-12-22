import { ChurchClock } from "../../../shared/helpers/ChurchClock.js";

export class DueDateHelper {
  /** A due date this many days from the church's today, at noon there: the form the staff screens save when a person picks a day. */
  static async inDays(churchId: string | undefined, days: number): Promise<Date> {
    const zone = await ChurchClock.zone(churchId);
    return ChurchClock.instant(zone, ChurchClock.addDays(ChurchClock.day(zone), days), 12);
  }
}
