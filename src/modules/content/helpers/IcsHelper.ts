import { ChurchClock } from "../../../shared/helpers/ChurchClock.js";

interface ParsedIcsEvent {
  title?: string;
  description?: string;
  location?: string;
  start?: Date;
  end?: Date;
  allDay?: boolean;
  recurrenceRule?: string;
}

export class IcsHelper {
  public static parseEvents(icsText: string, defaultTimeZone?: string): ParsedIcsEvent[] {
    const lines = this.unfoldLines(icsText);
    const result: ParsedIcsEvent[] = [];
    let current: Record<string, { params: string; value: string }> | null = null;

    for (const line of lines) {
      if (line === "BEGIN:VEVENT") {
        current = {};
        continue;
      }
      if (line === "END:VEVENT") {
        if (current) {
          const ev = this.buildEvent(current, defaultTimeZone);
          if (ev.start) result.push(ev);
        }
        current = null;
        continue;
      }
      if (!current) continue;
      const colon = line.indexOf(":");
      if (colon === -1) continue;
      const nameAndParams = line.substring(0, colon);
      const semi = nameAndParams.indexOf(";");
      const name = (semi === -1 ? nameAndParams : nameAndParams.substring(0, semi)).toUpperCase();
      const params = semi === -1 ? "" : nameAndParams.substring(semi + 1);
      current[name] = { params, value: line.substring(colon + 1) };
    }
    return result;
  }

  private static unfoldLines(icsText: string): string[] {
    const raw = icsText.split(/\r?\n/);
    const result: string[] = [];
    for (const line of raw) {
      if ((line.startsWith(" ") || line.startsWith("\t")) && result.length > 0) result[result.length - 1] += line.substring(1);
      else result.push(line);
    }
    return result.map((l) => l.trim()).filter((l) => l.length > 0);
  }

  private static buildEvent(props: Record<string, { params: string; value: string }>, defaultTimeZone?: string): ParsedIcsEvent {
    const ev: ParsedIcsEvent = {};
    const dtStart = props["DTSTART"];
    if (dtStart) {
      ev.allDay = this.isDateOnly(dtStart.value);
      ev.start = this.parseDate(dtStart.value, [this.getTzid(dtStart.params), defaultTimeZone]);
    }
    const dtEnd = props["DTEND"];
    if (ev.allDay) ev.end = this.parseDate(this.lastDay(dtStart.value, dtEnd?.value, props["DURATION"]?.value), [this.getTzid(dtStart.params), defaultTimeZone], [23, 59]);
    else if (dtEnd) ev.end = this.parseDate(dtEnd.value, [this.getTzid(dtEnd.params), defaultTimeZone]);
    else if (props["DURATION"] && ev.start) ev.end = new Date(ev.start.getTime() + this.parseDuration(props["DURATION"].value));
    else if (ev.start) ev.end = new Date(ev.start.getTime() + 60 * 60 * 1000);

    if (props["SUMMARY"]) ev.title = this.unescapeText(props["SUMMARY"].value);
    if (props["DESCRIPTION"]) ev.description = this.unescapeText(props["DESCRIPTION"].value);
    if (props["LOCATION"]) ev.location = this.unescapeText(props["LOCATION"].value).slice(0, 255);
    // An all-day series names its last day itself, whatever time follows it.
    if (props["RRULE"] && ev.allDay) ev.recurrenceRule = props["RRULE"].value.replace(/UNTIL=(\d{8})(?:T\d{6}Z?)?/i, "UNTIL=$1T235959Z");
    else if (props["RRULE"]) ev.recurrenceRule = this.wallClockUntil(props["RRULE"].value, ChurchClock.pick(this.getTzid(dtStart?.params ?? ""), defaultTimeZone));
    return ev;
  }

  // A file's UNTIL is a true moment, which for an evening series is already the next day in UTC. We store it as the last
  // day on the church's clock (see RecurrenceHelper).
  private static wallClockUntil(rule: string, zone: string): string {
    return rule.replace(/UNTIL=(\d{8}T\d{6}Z)/i, (whole, value: string) => {
      const at = this.parseDate(value);
      return at ? `UNTIL=${ChurchClock.day(zone, at).replace(/-/g, "")}T235959Z` : whole;
    });
  }

  private static isDateOnly(value: string): boolean {
    return /^\d{8}$/.test(value);
  }

  // Our all-day events run from 00:00 to 23:59 of their last day, while a calendar file names the day after it. Some files
  // name the start day itself; the event still lasts that day.
  private static lastDay(start: string, end?: string, duration?: string): string {
    const dayMs = 24 * 60 * 60 * 1000;
    const time = (value: string) => Date.UTC(Number(value.slice(0, 4)), Number(value.slice(4, 6)) - 1, Number(value.slice(6, 8)));
    let after = time(start) + dayMs;
    if (end && /^\d{8}/.test(end)) after = time(end);
    else if (duration) after = time(start) + this.parseDuration(duration);
    return new Date(Math.max(after - dayMs, time(start))).toISOString().slice(0, 10).replace(/-/g, "");
  }

  private static getTzid(params: string): string | undefined {
    const match = params.match(/(?:^|;)TZID="?([^;"]+)"?/i);
    return match ? match[1] : undefined;
  }

  // A date without a time is that day on the church's clock, at midnight unless another [hour, minute] is given.
  private static parseDate(value: string, timeZones: string[] = [], dateOnlyTime = [0, 0]): Date | undefined {
    if (this.isDateOnly(value)) value += `T${dateOnlyTime.map((n) => String(n).padStart(2, "0")).join("")}00`;
    const dateTime = value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
    if (!dateTime) return undefined;
    const parts = dateTime.slice(1, 7).map((p) => parseInt(p, 10));
    const wallUtc = Date.UTC(parts[0], parts[1] - 1, parts[2], parts[3], parts[4], parts[5]);
    if (dateTime[7] === "Z") return new Date(wallUtc);
    const timeZone = timeZones.find((tz) => tz && this.zoneOffsetMs(wallUtc, tz) !== null);
    if (!timeZone) return new Date(parts[0], parts[1] - 1, parts[2], parts[3], parts[4], parts[5]);
    const offset = this.zoneOffsetMs(wallUtc, timeZone);
    const guess = wallUtc - offset;
    const corrected = this.zoneOffsetMs(guess, timeZone);
    return new Date(wallUtc - (corrected ?? offset));
  }

  // Offset of the zone from UTC at the given instant; null for an unknown zone (e.g. Outlook's Windows zone names).
  private static zoneOffsetMs(instant: number, timeZone: string): number | null {
    try {
      const parts = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(instant));
      const get = (type: string) => parseInt(parts.find((p) => p.type === type)?.value || "0", 10);
      const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
      return asUtc - Math.floor(instant / 1000) * 1000;
    } catch {
      return null;
    }
  }

  private static parseDuration(value: string): number {
    const match = value.match(/^-?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
    if (!match) return 60 * 60 * 1000;
    const num = (idx: number) => parseInt(match[idx] || "0", 10);
    return (num(1) * 7 * 24 * 3600 + num(2) * 24 * 3600 + num(3) * 3600 + num(4) * 60 + num(5)) * 1000;
  }

  private static unescapeText(value: string): string {
    return value.replace(/\\n/gi, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\");
  }
}
