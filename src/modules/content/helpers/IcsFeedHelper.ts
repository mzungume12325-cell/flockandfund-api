import * as ics from "ics";
import { ChurchClock } from "../../../shared/helpers/ChurchClock.js";
import type { Event } from "../models/index.js";
import { CalendarHelper } from "./CalendarHelper.js";

const pad = (n: number) => String(n).padStart(2, "0");
// Wall-clock fields kept in a Date's UTC fields (ChurchClock.toWall) as an ICS local time, "20261202T190000".
const stamp = (wall: Date) => wall.toISOString().slice(0, 19).replace(/[-:]/g, "");

// Calendar files members subscribe to. A repeat rule names days on the church's clock (BYDAY=WE), so a repeating event is
// written as church local time with its zone; in UTC a Wednesday 7 PM in Chicago would repeat on Tuesdays, and every
// event would move an hour when the clocks change. One-time events stay plain UTC moments.
export class IcsFeedHelper {
  static create(events: Event[], zone: string): { error?: Error | null; value?: string } {
    const { error, value } = ics.createEvents(this.toAttributes(events, zone));
    return error || !value ? { error, value } : { value: this.addZone(value, zone) };
  }

  private static toAttributes(events: Event[], zone: string): ics.EventAttributes[] {
    const result: ics.EventAttributes[] = [];
    const seen = new Set<string>();
    for (const ev of events) {
      if (!ev.start) continue;
      const uid = CalendarHelper.eventKey(ev);
      // The same event can reach a feed twice (two bookings of a room, a curated group and event).
      if (uid && seen.has(uid)) continue;
      if (uid) seen.add(uid);
      const start = new Date(ev.start);
      const end = new Date(ev.end || ev.start);
      const attributes: ics.EventAttributes = {
        start: ev.recurrenceRule ? stamp(ChurchClock.toWall(zone, start)) : start.getTime(),
        end: ev.recurrenceRule ? stamp(ChurchClock.toWall(zone, end)) : end.getTime(),
        title: ev.title,
        description: ev.description || ""
      };
      // Without a steady id, every download is a new copy of the event.
      if (uid) attributes.uid = uid;
      if (ev.location) attributes.location = ev.location;
      if (ev.recurrenceRule) {
        attributes.recurrenceRule = this.withUtcUntil(ev.recurrenceRule, zone);
        // A skipped day may be saved at noon, but must name the event's own start time to match. Written here as wall
        // time labelled UTC, the only form the library takes; addZone corrects the label. An empty list breaks strict clients.
        const time = stamp(ChurchClock.toWall(zone, start)).slice(9);
        const skipped = [...new Set((ev.exceptionDates || []).map((d) => ChurchClock.day(zone, new Date(d))))];
        if (skipped.length > 0) attributes.exclusionDates = skipped.map((day) => Date.parse(`${day}T${time.slice(0, 2)}:${time.slice(2, 4)}:${time.slice(4, 6)}Z`));
      }
      result.push(attributes);
    }
    return result;
  }

  // The app saves UNTIL as church wall-clock time labelled Z; a calendar app reads it as a true moment. Without seconds it
  // is an older save that meant the whole day (as in RecurrenceHelper).
  private static withUtcUntil(rule: string, zone: string): string {
    return rule.replace(/UNTIL=(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?/i, (_match, y, mo, d, h, mi, s) => {
      const time = Number(s) ? [Number(h), Number(mi), Number(s)] : [23, 59, 59];
      const wall = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), time[0], time[1], time[2]));
      return `UNTIL=${stamp(ChurchClock.fromWall(zone, wall))}Z`;
    });
  }

  private static addZone(value: string, zone: string): string {
    if (!/^RRULE:/m.test(value)) return value;
    const zoned = value
      .replace(/^(DTSTART|DTEND):(\d{8}T\d{6})(?=\r?$)/gm, `$1;TZID=${zone}:$2`)
      .replace(/^EXDATE:((?:[^\r\n]|\r\n[ \t])*)/gm, (_line, list: string) =>
        list.replace(/\r\n[ \t]/g, "").split(",").map((d) => `EXDATE;TZID=${zone}:${d.replace("Z", "")}`).join("\r\n"));
    return zoned.replace("BEGIN:VEVENT", () => this.timeZoneBlock(zone) + "BEGIN:VEVENT");
  }

  // The zone's current clock changes as yearly rules ("second Sunday of March"), for apps that don't know the zone by name.
  static timeZoneBlock(zone: string, year = new Date().getUTCFullYear()): string {
    const minute = 60000;
    const offsetAt = (t: number) => (ChurchClock.toWall(zone, new Date(t)).getTime() - Math.floor(t / 1000) * 1000) / minute;
    const changes: { at: number; from: number; to: number }[] = [];
    for (let t = Date.UTC(year, 0, 1); t < Date.UTC(year + 1, 0, 1); t += 1440 * minute) {
      const from = offsetAt(t);
      const to = offsetAt(t + 1440 * minute);
      if (from === to) continue;
      let low = t;
      let high = t + 1440 * minute;
      while (high - low > minute) {
        const middle = low + Math.floor((high - low) / 2 / minute) * minute;
        if (offsetAt(middle) === from) low = middle;
        else high = middle;
      }
      changes.push({ at: high, from, to });
    }

    const offset = (m: number) => `${m < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(m) / 60))}${pad(Math.abs(m) % 60)}`;
    const part = (name: string, start: string, from: number, to: number, rule?: string) =>
      [`BEGIN:${name}`, `DTSTART:${start}`, ...(rule ? [rule] : []), `TZOFFSETFROM:${offset(from)}`, `TZOFFSETTO:${offset(to)}`, `END:${name}`];
    const lines = [`BEGIN:VTIMEZONE`, `TZID:${zone}`];
    if (changes.length === 2) {
      for (const { at, from, to } of changes) {
        const wall = new Date(at + from * minute);
        const month = wall.getUTCMonth();
        const last = wall.getUTCDate() + 7 > new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
        const nth = Math.ceil(wall.getUTCDate() / 7);
        // The same rule's day in 1970, so the zone also covers events that began years ago.
        const first = new Date(Date.UTC(1970, month + (last ? 1 : 0), last ? 0 : 1, wall.getUTCHours(), wall.getUTCMinutes()));
        const ahead = (wall.getUTCDay() - first.getUTCDay() + 7) % 7;
        first.setUTCDate(first.getUTCDate() + (last ? (ahead === 0 ? 0 : ahead - 7) : ahead + (nth - 1) * 7));
        const day = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"][wall.getUTCDay()];
        lines.push(...part(to > from ? "DAYLIGHT" : "STANDARD", stamp(first), from, to, `RRULE:FREQ=YEARLY;BYMONTH=${month + 1};BYDAY=${last ? -1 : nth}${day}`));
      }
    } else {
      const now = offsetAt(Date.now());
      lines.push(...part("STANDARD", "19700101T000000", now, now));
    }
    return [...lines, "END:VTIMEZONE", ""].join("\r\n");
  }
}
