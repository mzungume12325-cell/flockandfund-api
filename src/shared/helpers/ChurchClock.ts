import { TimezoneHelper } from "../../modules/messaging/helpers/TimezoneHelper.js";
import { getMembershipModuleGateway } from "../modules/index.js";

// What day and time it is where the church is. The live server runs in UTC, so its own "today" becomes tomorrow at
// 6 PM in Chicago; anything filed or looked up by calendar day must ask here instead.
export class ChurchClock {
  static readonly DEFAULT_ZONE = "America/Chicago";

  /** The zone when it is a real one, else undefined (stored zones are free text). */
  static usable(zone?: string | null): string | undefined {
    return TimezoneHelper.usable(zone);
  }

  /** The first of these zones that is a real one, else the default. */
  static pick(...zones: (string | null | undefined)[]): string {
    for (const z of zones) {
      const usable = TimezoneHelper.usable(z);
      if (usable) return usable;
    }
    return this.DEFAULT_ZONE;
  }

  /** The church's zone, else its first campus's, else the default. Never throws: a failed lookup must not stop a gift or a check-in. */
  static async zone(churchId: string | null | undefined): Promise<string> {
    return (await this.savedZone(churchId)) ?? this.DEFAULT_ZONE;
  }

  /** The zone someone chose for the church or its first campus; undefined when there is none, for callers that must not pass off a guess as a fact. */
  static async savedZone(churchId: string | null | undefined): Promise<string | undefined> {
    if (!churchId) return undefined;
    try {
      const gateway = getMembershipModuleGateway();
      const own = TimezoneHelper.usable((await gateway.loadChurch(churchId))?.timeZone);
      if (own) return own;
      return TimezoneHelper.usable(await gateway.loadCampusTimeZone(churchId));
    } catch (error) {
      console.error("ChurchClock: time zone lookup failed", error);
      return undefined;
    }
  }

  /** The calendar day ("YYYY-MM-DD") of a moment on the church's clock. */
  static day(zone: string, instant: Date = new Date()): string {
    return TimezoneHelper.localDate(instant, zone);
  }

  /** "YYYY-MM-DD" as midnight in the server's own zone, the form DateHelper.toMysqlDateOnly and the DATE columns use. */
  static asDate(day: string): Date {
    const [y, m, d] = day.split("-").map(Number);
    return new Date(y, m - 1, d);
  }

  /** Moves a "YYYY-MM-DD" day by whole calendar days. */
  static addDays(day: string, days: number): string {
    const [y, m, d] = day.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
  }

  /** The moment a clock on the church's wall shows this day and time. */
  static instant(zone: string, day: string, hour = 0, minute = 0): Date {
    const [y, m, d] = day.split("-").map(Number);
    return TimezoneHelper.wallClockToUtc(y, m, d, hour, minute, zone);
  }

  /** Wall-clock fields of a moment, held in the UTC fields of a Date (so date arithmetic on them never meets a clock change). */
  static toWall(zone: string, instant: Date): Date {
    const p: Record<string, string> = {};
    const format = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    for (const part of format.formatToParts(instant)) p[part.type] = part.value;
    return new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second)));
  }

  /** The reverse of toWall. */
  static fromWall(zone: string, wall: Date): Date {
    const minutes = TimezoneHelper.wallClockToUtc(wall.getUTCFullYear(), wall.getUTCMonth() + 1, wall.getUTCDate(), wall.getUTCHours(), wall.getUTCMinutes(), zone);
    return new Date(minutes.getTime() + wall.getUTCSeconds() * 1000);
  }

  /** The same clock time a number of calendar days later, across clock changes. */
  static shiftDays(zone: string, instant: Date, days: number): Date {
    const wall = this.toWall(zone, instant);
    wall.setUTCDate(wall.getUTCDate() + days);
    return this.fromWall(zone, wall);
  }
}
