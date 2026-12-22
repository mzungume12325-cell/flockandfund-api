import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ChurchClock } from "../ChurchClock.js";
import { RecurrenceHelper } from "../../../modules/content/helpers/RecurrenceHelper.js";

const CHI = "America/Chicago";
const iso = (d: Date) => d.toISOString();

describe("ChurchClock", () => {
  it("keeps the evening on the church's day", () => {
    assert.equal(ChurchClock.day(CHI, new Date("2026-12-24T00:05:00Z")), "2026-12-23");
    assert.equal(ChurchClock.day(CHI, new Date("2027-01-01T02:00:00Z")), "2026-12-31");
  });
  it("skips zones that are not real and falls back to Chicago", () => {
    assert.equal(ChurchClock.pick("Central", "", null, "America/Denver"), "America/Denver");
    assert.equal(ChurchClock.pick("Central"), CHI);
  });
  it("keeps the clock time across both clock changes", () => {
    assert.equal(iso(ChurchClock.shiftDays(CHI, new Date("2027-03-07T15:00:00Z"), 7)), "2027-03-14T14:00:00.000Z");
    assert.equal(iso(ChurchClock.shiftDays(CHI, new Date("2026-10-25T14:00:00Z"), 7)), "2026-11-01T15:00:00.000Z");
  });
  it("round-trips a wall clock and moves days across a month", () => {
    const at = new Date("2026-12-24T01:30:15Z");
    assert.equal(iso(ChurchClock.fromWall(CHI, ChurchClock.toWall(CHI, at))), iso(at));
    assert.equal(ChurchClock.addDays("2026-12-31", 1), "2027-01-01");
  });
});

describe("RecurrenceHelper on the church's clock", () => {
  const event = { start: "2026-12-03T01:00:00Z", end: "2026-12-03T02:00:00Z", recurrenceRule: "FREQ=WEEKLY;BYDAY=WE" }; // Wed 7 PM
  const run = (e: object, from: string, to: string) => RecurrenceHelper.getOccurrences({ ...event, ...e }, new Date(from), new Date(to), 200, CHI).map((o) => iso(o.start));
  it("keeps a Wednesday evening event on Wednesday", () => {
    assert.deepEqual(run({}, "2026-12-08T00:00:00Z", "2026-12-20T00:00:00Z"), ["2026-12-10T01:00:00.000Z", "2026-12-17T01:00:00.000Z"]);
  });
  it("stays at 7 PM after the March clock change", () => {
    assert.deepEqual(run({}, "2027-03-10T12:00:00Z", "2027-03-19T12:00:00Z"), ["2027-03-11T01:00:00.000Z", "2027-03-18T00:00:00.000Z"]);
  });
  it("sees a meeting that is already under way when the window opens", () => {
    assert.deepEqual(run({}, "2026-12-10T01:30:00Z", "2026-12-10T03:00:00Z"), ["2026-12-10T01:00:00.000Z"]);
    assert.deepEqual(run({}, "2026-12-10T02:00:00Z", "2026-12-10T03:00:00Z"), []); // just over
  });
  it("drops the cancelled evening only", () => {
    assert.deepEqual(run({ exceptionDates: ["2026-12-10T01:00:00Z"] }, "2026-12-08T00:00:00Z", "2026-12-20T00:00:00Z"), ["2026-12-17T01:00:00.000Z"]);
  });
  it("includes the last evening whether the series ends at noon (old) or end of day (new)", () => {
    for (const until of ["20261216T180000Z", "20261216T235959Z"]) {
      assert.deepEqual(run({ recurrenceRule: event.recurrenceRule + ";UNTIL=" + until }, "2026-12-12T00:00:00Z", "2027-01-20T00:00:00Z"), ["2026-12-17T01:00:00.000Z"]);
    }
  });
});
