import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SelfCheckinHelper } from "../SelfCheckinHelper.js";

describe("SelfCheckinHelper", () => {
  it("reads the switch however the database hands it over", () => {
    for (const on of [true, 1, "1", Buffer.from([1])]) assert.equal(SelfCheckinHelper.isOn(on), true);
    for (const off of [false, 0, "0", null, undefined, Buffer.from([0]), Buffer.alloc(0)]) assert.equal(SelfCheckinHelper.isOn(off), false);
  });

  it("takes the member's own day when it is next to the server's", () => {
    const now = new Date("2026-12-17T02:30:00Z"); // Wednesday evening in Illinois
    assert.equal(SelfCheckinHelper.day("2026-12-16", now), "2026-12-16");
    assert.equal(SelfCheckinHelper.day("2026-12-18", now), "2026-12-18");
  });

  it("falls back to the server's day for a missing, odd or far-off date", () => {
    const now = new Date("2026-12-17T02:30:00Z");
    for (const bad of [undefined, "", "yesterday", "2026-12-01", "2027-01-01", "2026-13-40", 5]) assert.equal(SelfCheckinHelper.day(bad, now), "2026-12-17");
  });

  it("runs the week from Sunday to Saturday", () => {
    assert.deepEqual(SelfCheckinHelper.week("2026-12-16"), { from: "2026-12-13", to: "2026-12-19" });
    assert.deepEqual(SelfCheckinHelper.week("2026-12-13"), { from: "2026-12-13", to: "2026-12-19" });
    assert.deepEqual(SelfCheckinHelper.week("2026-12-19"), { from: "2026-12-13", to: "2026-12-19" });
    assert.deepEqual(SelfCheckinHelper.week("2027-01-01"), { from: "2026-12-27", to: "2027-01-02" });
  });
});
