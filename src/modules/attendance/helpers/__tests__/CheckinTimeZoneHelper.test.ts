import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";

let church: { timeZone?: string | null } = {};
let campuses: Record<string, string> = {};
let firstCampus: string | null = null;
let campusLookupFails = false;
mock.module("../../../../shared/modules/index.js", {
  exports: {
    getMembershipModuleGateway: () => ({
      loadChurch: async () => church,
      loadCampusTimeZone: async () => firstCampus,
      loadCampusTimeZones: async () => { if (campusLookupFails) throw new Error("no database"); return campuses; }
    })
  }
});

const { ChurchClock } = await import("../../../../shared/helpers/ChurchClock.js");
const { CheckinTimeZoneHelper } = await import("../CheckinTimeZoneHelper.js");
const services = { loadAll: async () => [{ id: "s1", campusId: "cam1" }] };
const zone = async (serviceId?: string) => (await CheckinTimeZoneHelper.load("c1", services))({ serviceId });

describe("CheckinTimeZoneHelper", () => {
  beforeEach(() => { church = {}; campuses = {}; firstCampus = null; campusLookupFails = false; });

  it("puts the service's campus before the church", async () => {
    church = { timeZone: "America/New_York" };
    campuses = { cam1: "America/Denver" };
    assert.equal(await zone("s1"), "America/Denver");
    assert.equal(await zone(), "America/New_York");
  });

  it("looks on both days when a campus is still on Christmas Eve and the church's zone is not", async () => {
    church = { timeZone: "America/New_York" };
    campuses = { cam1: "America/Chicago", cam2: "Nowhere" };
    mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-25T05:15:00Z") });
    const days = await CheckinTimeZoneHelper.todays("c1");
    mock.timers.reset();
    assert.deepEqual(days, ["2026-12-25", "2026-12-24"]);
  });

  it("skips zones that are not real ones", async () => {
    church = { timeZone: "America/Denver" };
    campuses = { cam1: "Central Time" };
    assert.equal(await zone("s1"), "America/Denver");
    church = { timeZone: "Mountain" };
    firstCampus = "America/Phoenix";
    assert.equal(await zone("s1"), "America/Phoenix");
  });

  it("ends at the same default as ChurchClock when nothing is set", async () => {
    assert.equal(await zone("s1"), "America/Chicago");
    assert.equal(await zone("s1"), await ChurchClock.zone("c1"));
  });

  it("falls back to the church when the campus lookup fails", async (t) => {
    t.mock.method(console, "error", () => undefined);
    church = { timeZone: "America/Denver" };
    campusLookupFails = true;
    assert.equal(await zone("s1"), "America/Denver");
  });
});
