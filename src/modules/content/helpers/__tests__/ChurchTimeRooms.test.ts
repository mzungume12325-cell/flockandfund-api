// Room conflicts and calendar-file imports of a Chicago church, the server in UTC as it is live.
process.env.TZ = "UTC";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConflictHelper } from "../ConflictHelper.js";
import { IcsHelper } from "../IcsHelper.js";

const CHI = "America/Chicago";

describe("room conflicts on the church's evenings", () => {
  // The hall is booked every Wednesday 7 to 8 PM, first on December 2.
  const weekly = { id: "b1", eventId: "e2", roomId: "hall", eventTitle: "Bible study", eventStart: "2026-12-03T01:00:00Z", eventEnd: "2026-12-03T02:00:00Z", eventRecurrenceRule: "FREQ=WEEKLY;BYDAY=WE" };
  const conflictsAt = (start: string, eventExceptionDates: string[] = []) => ConflictHelper.findConflicts(
    { start, end: new Date(Date.parse(start) + 3600000), roomIds: ["hall"], resources: [] },
    { windowStart: new Date("2026-12-01"), windowEnd: new Date("2027-12-01"), roomBookings: [{ ...weekly, eventExceptionDates }], resourceBookings: [], rooms: [{ id: "hall", name: "Hall" }], resources: [], blockouts: [], timeZone: CHI }
  );

  it("warns about a one-time Wednesday 7 PM booking and names the right evening", () => {
    const conflicts = conflictsAt("2026-12-24T01:00:00Z");
    assert.equal(conflicts.length, 1);
    assert.ok(conflicts[0].message.includes("from 12/23/2026, 7:00:00 PM"), conflicts[0].message);
  });

  it("does not warn about Tuesday 7 PM", () => assert.equal(conflictsAt("2026-12-23T01:00:00Z").length, 0));

  it("holds the hour after the clocks change", () => {
    assert.equal(conflictsAt("2027-07-08T00:00:00Z").length, 1);
    assert.equal(conflictsAt("2027-07-08T01:00:00Z").length, 0);
  });

  it("frees the hall on a cancelled Wednesday", () => assert.equal(conflictsAt("2026-12-24T01:00:00Z", ["2026-12-24T01:00:00Z"]).length, 0));
});

describe("all-day events from a calendar file", () => {
  const read = (lines: string[], zone = CHI) => {
    const [ev] = IcsHelper.parseEvents(["BEGIN:VCALENDAR", "BEGIN:VEVENT", "SUMMARY:Closed", ...lines, "END:VEVENT", "END:VCALENDAR"].join("\r\n"), zone);
    return [ev.allDay, ev.start?.toISOString(), ev.end?.toISOString()];
  };
  const christmas = [true, "2026-12-25T06:00:00.000Z", "2026-12-26T05:59:00.000Z"];

  it("puts Christmas Day on December 25, whichever way the file gives its end", () => {
    const start = "DTSTART;VALUE=DATE:20261225";
    assert.deepEqual(read([start, "DTEND;VALUE=DATE:20261226"]), christmas);
    assert.deepEqual(read([start]), christmas);
    assert.deepEqual(read([start, "DURATION:P1D"]), christmas);
    assert.deepEqual(read([start, "DTEND;VALUE=DATE:20261225"]), christmas);
  });

  it("ends a few days away at 23:59 of the last day, across a clock change", () => {
    assert.deepEqual(read(["DTSTART;VALUE=DATE:20270312", "DTEND;VALUE=DATE:20270316"]), [true, "2027-03-12T06:00:00.000Z", "2027-03-16T04:59:00.000Z"]);
  });

  it("does not take VALUE=DATE-TIME for an all-day event", () => {
    assert.deepEqual(read(["DTSTART;VALUE=DATE-TIME:20261225T190000", "DTEND;VALUE=DATE-TIME:20261225T200000"]), [false, "2026-12-26T01:00:00.000Z", "2026-12-26T02:00:00.000Z"]);
  });
});
