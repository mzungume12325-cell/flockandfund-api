import * as rrulePkg from "rrule";
import { ChurchClock } from "../../../shared/helpers/ChurchClock.js";

// rrule ships CJS: under Node ESM only the default export is visible, while
// Jest's CJS transform exposes the named exports. Resolve both shapes.
type RRuleClass = typeof rrulePkg.RRule;
const rruleModule = rrulePkg as { RRule?: RRuleClass; default?: { RRule?: RRuleClass } };
const RRule = (rruleModule.RRule ?? rruleModule.default?.RRule) as RRuleClass;

interface OccurrenceSource {
  start: Date | string;
  end: Date | string;
  recurrenceRule?: string;
  exceptionDates?: Array<Date | string>;
}

export interface Occurrence {
  start: Date;
  end: Date;
}

// ponytail: rrule iterates in UTC; local dates are mapped to fake-UTC and back so BYDAY tracks local day across server timezone/DST.
// "Local" is the church's clock when a timeZone is passed. Without one it is the server's (UTC when live), which puts a
// Wednesday 7 PM Chicago event on Thursday; pass the zone for anything a church will see or be warned about.
export class RecurrenceHelper {
  public static getOccurrences(event: OccurrenceSource, windowStart: Date, windowEnd: Date, max = 200, timeZone?: string): Occurrence[] {
    const tz = ChurchClock.usable(timeZone);
    const start = new Date(event.start);
    const end = new Date(event.end);
    const duration = Math.max(end.getTime() - start.getTime(), 0);

    if (!event.recurrenceRule) {
      return start < windowEnd && end > windowStart ? [{ start, end }] : [];
    }

    let rule: rrulePkg.RRule;
    try {
      rule = new RRule({ ...RRule.parseString(event.recurrenceRule), dtstart: this.toFakeUtc(start, tz) });
      // Series saved before "ends on" meant the whole day stop at noon, which dropped an evening event's last meeting.
      const until = rule.origOptions.until;
      if (tz && until && !until.getUTCSeconds()) {
        until.setUTCHours(23, 59, 59, 0);
        rule = new RRule({ ...rule.origOptions, until });
      }
    } catch {
      return start < windowEnd && end > windowStart ? [{ start, end }] : [];
    }
    // No editor offers repeats more often than daily; walking hours, minutes or seconds from dtstart costs seconds of CPU per read.
    if (rule.options.freq > RRule.DAILY) return start < windowEnd && end > windowStart ? [{ start, end }] : [];

    // A meeting already under way when the window opens counts too, as for a one-time event.
    const from = new Date(windowStart.getTime() - duration);
    const dates = rule.between(this.toFakeUtc(from, tz), this.toFakeUtc(windowEnd, tz), true, (_d, i) => i < max);
    const occurrences = dates.map((d) => {
      if (tz) {
        const zoned = this.fromFakeUtc(d, tz);
        return { start: zoned, end: new Date(zoned.getTime() + duration) };
      }
      const local = this.fromFakeUtc(d);
      local.setHours(start.getHours(), start.getMinutes(), start.getSeconds(), 0);
      return { start: local, end: new Date(local.getTime() + duration) };
    });
    const inWindow = occurrences.filter((o) => o.end > windowStart || o.start >= windowStart);
    return this.withoutExceptions(inWindow, event.exceptionDates, tz);
  }

  private static calendarDateKey(d: Date | string, tz?: string) {
    const dt = new Date(d);
    if (isNaN(dt.getTime())) return "";
    if (tz) return ChurchClock.day(tz, dt);
    return `${dt.getFullYear()}-${dt.getMonth()}-${dt.getDate()}`;
  }

  private static withoutExceptions(occurrences: Occurrence[], exceptionDates?: Array<Date | string>, tz?: string) {
    if (!exceptionDates?.length) return occurrences;
    const excluded = new Set(exceptionDates.map((d) => this.calendarDateKey(d, tz)));
    return occurrences.filter((o) => !excluded.has(this.calendarDateKey(o.start, tz)));
  }

  private static toFakeUtc(d: Date, tz?: string): Date {
    if (tz) return ChurchClock.toWall(tz, d);
    return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()));
  }

  private static fromFakeUtc(d: Date, tz?: string): Date {
    if (tz) return ChurchClock.fromWall(tz, d);
    return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds());
  }

  public static overlaps(aStart: Date, aEnd: Date, bStart: Date, bEnd: Date): boolean {
    return aStart < bEnd && bStart < aEnd;
  }
}
