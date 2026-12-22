// Calendar feeds of a Chicago church, the server in UTC as it is live.
process.env.TZ = "UTC";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as rrulePkg from "rrule";
import { ChurchClock } from "../../../../shared/helpers/ChurchClock.js";
import type { Event } from "../../models/index.js";
import { IcsFeedHelper } from "../IcsFeedHelper.js";

const CHI = "America/Chicago";
const RRule = (rrulePkg as { default?: typeof rrulePkg }).default?.RRule ?? rrulePkg.RRule;

// Reads a feed the way a calendar app does: a repeat rule runs on the clock of DTSTART's zone (UTC when it ends in Z),
// UNTIL is a true moment, and EXDATE removes the meeting that starts exactly then. Returns the meetings' moments.
function readFeed(ics: string, from: string, to: string) {
  const all = ics.replace(/\r\n[ \t]/g, "").split("\r\n");
  const lines = all.slice(all.indexOf("BEGIN:VEVENT"));
  const wall = (v: string) => new Date(v.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/, "$1-$2-$3T$4:$5:$6Z"));
  const moment = (zone: string | undefined, value: string) => {
    if (!zone) assert.ok(value.endsWith("Z"), `no zone on ${value}`);
    return zone ? ChurchClock.fromWall(zone, wall(value)) : wall(value);
  };
  const parts = (line: string) => line.match(/^[A-Z]+(?:;TZID=([^:]+))?:(.*)$/)!.slice(1);
  const [zone, start] = parts(lines.find((l) => /^DTSTART[;:]/.test(l))!);
  const options = RRule.parseString(lines.find((l) => l.startsWith("RRULE:"))!.slice(6));
  if (options.until && zone) options.until = ChurchClock.toWall(zone, options.until);
  const skipped = new Set(lines.filter((l) => /^EXDATE[;:]/.test(l)).flatMap((l) => {
    const [z, list] = parts(l);
    return list.split(",").map((v) => moment(z, v).getTime());
  }));
  return new RRule({ ...options, dtstart: wall(start) }).all((_d, i) => i < 400)
    .map((d) => (zone ? ChurchClock.fromWall(zone, d) : d))
    .filter((d) => !skipped.has(d.getTime()) && d >= new Date(from) && d <= new Date(to));
}

const inChicago = (d: Date) => d.toLocaleString("en-US", { timeZone: CHI, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const feed = (events: Event[]) => {
  const { error, value } = IcsFeedHelper.create(events, CHI);
  assert.ok(!error, String(error));
  return value!;
};
const study: Event = { id: "e1", churchId: "c1", title: "Bible study", start: new Date("2026-12-03T01:00:00Z"), end: new Date("2026-12-03T02:00:00Z"), recurrenceRule: "FREQ=WEEKLY;INTERVAL=1;BYDAY=WE" };

describe("IcsFeedHelper", () => {
  it("repeats a Wednesday 7 PM meeting on Wednesdays at 7 PM, in December and in July", () => {
    const ics = feed([study]);
    assert.deepEqual(readFeed(ics, "2026-12-01", "2026-12-20").map(inChicago), ["Wed, Dec 2, 7:00 PM", "Wed, Dec 9, 7:00 PM", "Wed, Dec 16, 7:00 PM"]);
    assert.deepEqual(readFeed(ics, "2027-07-02", "2027-07-16").map(inChicago), ["Wed, Jul 7, 7:00 PM", "Wed, Jul 14, 7:00 PM"]);
    assert.ok(ics.includes("DTEND;TZID=America/Chicago:20261202T200000"));
  });

  it("keeps a Sunday 10 AM service at 10 AM after the clocks change", () => {
    const ics = feed([{ ...study, start: new Date("2026-12-06T16:00:00Z"), end: new Date("2026-12-06T17:00:00Z"), recurrenceRule: "FREQ=WEEKLY;BYDAY=SU" }]);
    assert.deepEqual(readFeed(ics, "2027-07-01", "2027-07-12").map(inChicago), ["Sun, Jul 4, 10:00 AM", "Sun, Jul 11, 10:00 AM"]);
  });

  it("leaves out skipped days, whether saved at the start time or at noon", () => {
    const exceptionDates = [new Date("2026-12-24T01:00:00Z"), new Date("2026-12-30T18:00:00Z"), new Date("2026-12-31T01:00:00Z")];
    assert.deepEqual(readFeed(feed([{ ...study, exceptionDates }]), "2026-12-11", "2027-01-08").map(inChicago), ["Wed, Dec 16, 7:00 PM", "Wed, Jan 6, 7:00 PM"]);
  });

  it("writes a long list of skipped days without breaking lines", () => {
    const exceptionDates = Array.from({ length: 12 }, (_, i) => new Date(Date.parse("2026-12-03T01:00:00Z") + i * 7 * 86400000));
    const ics = feed([{ ...study, exceptionDates }]);
    assert.equal(ics.match(/^EXDATE;TZID=America\/Chicago:\d{8}T190000\r$/gm)?.length, 12);
    assert.deepEqual(readFeed(ics, "2026-12-01", "2027-02-26").map(inChicago), ["Wed, Feb 24, 7:00 PM"]);
  });

  for (const [saved, until] of [["end of day", "20261230T235959Z"], ["noon", "20261230T120000Z"], ["date only", "20261230"]]) {
    it(`includes the last evening of a series that ends that day (${saved})`, () => {
      const dates = readFeed(feed([{ ...study, recurrenceRule: `FREQ=WEEKLY;BYDAY=WE;UNTIL=${until}` }]), "2026-12-20", "2027-02-01");
      assert.deepEqual(dates.map(inChicago), ["Wed, Dec 23, 7:00 PM", "Wed, Dec 30, 7:00 PM"]);
    });
  }

  it("keeps a one-time event a plain UTC moment, with a steady id and no zone block", () => {
    const ics = feed([{ ...study, recurrenceRule: undefined }]);
    assert.ok(ics.includes("\r\nDTSTART:20261203T010000Z\r\n"));
    assert.ok(ics.includes("\r\nUID:e1\r\n"));
    assert.ok(!ics.includes("VTIMEZONE"));
  });

  it("lists an event that reaches the feed twice only once", () => {
    assert.equal(feed([study, { ...study }]).match(/BEGIN:VEVENT/g)?.length, 1);
  });

  it("does not touch text that looks like a date line in a description", () => {
    assert.ok(feed([{ ...study, description: "Notes\nDTSTART:20260101T000000" }]).includes("DESCRIPTION:Notes\\nDTSTART:20260101T000000"));
  });

  it("describes the zone's clock changes", () => {
    const block = IcsFeedHelper.timeZoneBlock(CHI, 2027);
    assert.ok(block.includes("BEGIN:DAYLIGHT\r\nDTSTART:19700308T020000\r\nRRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU\r\nTZOFFSETFROM:-0600\r\nTZOFFSETTO:-0500"), block);
    assert.ok(block.includes("BEGIN:STANDARD\r\nDTSTART:19701101T020000\r\nRRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU\r\nTZOFFSETFROM:-0500\r\nTZOFFSETTO:-0600"), block);
    assert.ok(IcsFeedHelper.timeZoneBlock("Europe/Bucharest", 2027).includes("DTSTART:19700329T030000\r\nRRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU\r\nTZOFFSETFROM:+0200"));
    assert.ok(IcsFeedHelper.timeZoneBlock("America/Phoenix", 2027).includes("BEGIN:STANDARD\r\nDTSTART:19700101T000000\r\nTZOFFSETFROM:-0700\r\nTZOFFSETTO:-0700"));
  });
});
