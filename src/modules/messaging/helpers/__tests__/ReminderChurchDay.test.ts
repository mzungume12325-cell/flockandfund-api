// Event reminders on the church's clock: a Chicago church, the server in UTC as it is live.
process.env.TZ = "UTC";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Repos } from "../../repositories/index.js";
import type { ReminderDefinition, ReminderOccurrence } from "../../models/index.js";

const sentTo: string[] = [];
let churchZone: string | null = "America/Chicago";
let campusZone: string | null = null;
let event: Record<string, unknown> = {};
let exceptions: { exceptionDate: Date }[] = [];
let plan: Record<string, unknown> = {};

mock.module("../NotificationHelper.js", { exports: { NotificationHelper: { createNotifications: async (_ids: string[], _churchId: string, _type: string, _id: string, message: string) => { sentTo.push(message); } } } });
mock.module("../../../../shared/modules/MembershipModuleGateway.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch: async () => ({ id: "CH1", timeZone: churchZone }), loadCampusTimeZone: async () => campusZone }) } });
mock.module("../../../../shared/infrastructure/RepoManager.js", {
  exports: {
    RepoManager: {
      getRepos: async (name: string) => {
        if (name === "content") return { event: { load: async () => ({ ...event }) }, eventException: { loadForEvents: async () => exceptions } };
        if (name === "doing") return { plan: { load: async () => ({ ...plan }), loadByPlanTypeIdInRange: async () => [{ ...plan }] } };
        return { groupMember: { loadForGroup: async () => [{ personId: "P1" }] } };
      }
    }
  }
});

const { ReminderEngine } = await import("../ReminderEngine.js");
const { ensureRemindersReady, scanReminders } = await import("../ReminderBootstrap.js");

// The reminderOccurrences table, with the repo's own rules for upsert, claim and cancel.
let now = new Date();
let table: ReminderOccurrence[] = [];
const isDue = (r: ReminderOccurrence) => r.fireAt.getTime() <= now.getTime();
const byId = (id: string) => table.find((r) => r.id === id)!;
const def: ReminderDefinition = { id: "D1", churchId: "CH1", entityType: "event", entityId: "E1", category: "event_reminders", offsets: "1440", sendLocalTime: "09:00:00", channels: "push", recipientMode: "auto", enabled: true };
let defs: ReminderDefinition[] = [def];
const repos = {
  reminderDefinition: { load: async () => defs[0], loadAllEnabled: async () => defs, loadForEntity: async () => defs, loadForScope: async () => defs },
  reminderSentLog: { loadPersonIdsForOccurrence: async (): Promise<string[]> => [], insertIgnore: async () => {} },
  reminderOccurrence: {
    upsert: async (row: ReminderOccurrence) => {
      const existing = table.find((r) => r.occurrenceKey === row.occurrenceKey);
      if (!existing) table.push({ ...row, id: `R${table.length + 1}`, status: "pending" });
      else if (existing.status === "pending" || existing.status === "cancelled") Object.assign(existing, { fireAt: row.fireAt, status: "pending" });
    },
    loadScheduledForDefinition: async (id: string, from: Date) => table.filter((r) => r.definitionId === id && r.fireAt >= from),
    cancelFuturePending: async (ids: string[]) => { table.filter((r) => ids.includes(r.id) && r.status === "pending" && !isDue(r)).forEach((r) => { r.status = "cancelled"; }); },
    cancelFuturePendingForDefinition: async (id: string) => { table.filter((r) => r.definitionId === id && r.status === "pending" && !isDue(r)).forEach((r) => { r.status = "cancelled"; }); },
    loadDue: async () => table.filter((r) => r.status === "pending" && isDue(r)),
    claim: async (id: string) => { byId(id).status = "processing"; return true; },
    markSent: async (id: string) => { byId(id).status = "sent"; },
    markCancelled: async (id: string) => { byId(id).status = "cancelled"; }
  }
};
ensureRemindersReady(repos as unknown as Repos);

const at = (iso: string) => { now = new Date(iso); mock.timers.setTime(now.getTime()); };
const pending = () => table.filter((r) => r.status === "pending").map((r) => r.fireAt.toISOString());
// A row the release before this one queued.
const queued = (iso: string, fireAt: string, status = "pending", offset = 1440): ReminderOccurrence => ({ id: `OLD${iso}${offset}`, definitionId: "D1", churchId: "CH1", entityType: "event", entityId: "E1", occurrenceKey: `D1:${iso}:${offset}`, occLocalISO: iso, fireAt: new Date(fireAt), status });

mock.timers.enable({ apis: ["Date"] });
beforeEach(() => {
  sentTo.length = 0;
  table = [];
  exceptions = [];
  churchZone = "America/Chicago";
  campusZone = null;
  defs = [def];
  // One-time potluck, Wednesday January 6 at 7 PM in Chicago.
  event = { id: "E1", churchId: "CH1", groupId: "G1", title: "Potluck", start: new Date("2027-01-07T01:00:00Z"), end: new Date("2027-01-07T03:00:00Z") };
});
const makeWeekly = (rule = "FREQ=WEEKLY;BYDAY=WE") => { event = { ...event, title: "Youth", recurrenceRule: rule }; };

describe("reminders queued before events moved to the church's clock", () => {
  // Runs the nightly rebuild and the 30-minute sender from one moment to another, and says when each reminder went out.
  const run = async (from: string, to: string) => {
    const sent: string[] = [];
    for (let t = Date.parse(from); t <= Date.parse(to); t += 30 * 60000) {
      at(new Date(t).toISOString());
      if (t === Date.parse(from) || now.toISOString().slice(11, 16) === "05:00") await ReminderEngine.expandAll(now);
      const before = sentTo.length;
      await ReminderEngine.scan();
      for (let i = before; i < sentTo.length; i++) sent.push(now.toISOString().slice(0, 16));
    }
    return sent;
  };

  // Must stay first: the rebuild happens once per process.
  it("rebuilds the queue before the first send after a restart", async () => {
    makeWeekly();
    exceptions = [{ exceptionDate: new Date("2027-01-07T01:00:00Z") }];
    table = [queued("2027-01-06T01:00:00", "2027-01-05T15:00:00Z")];
    at("2027-01-05T14:30:00Z");
    await scanReminders(repos as unknown as Repos);
    at("2027-01-05T15:00:00Z");
    await scanReminders(repos as unknown as Repos);
    assert.deepEqual(sentTo, []);
  });

  it("replaces a one-time event's late row, so it is sent once and on the right day", async () => {
    table = [queued("2027-01-07T01:00:00", "2027-01-06T15:00:00Z")];
    assert.deepEqual(await run("2027-01-04T18:00:00Z", "2027-01-08T00:00:00Z"), ["2027-01-05T15:00"]);
  });

  it("lets the late row go out when the right time had already passed at the deploy, once, even after an edit", async () => {
    table = [queued("2027-01-07T01:00:00", "2027-01-06T15:00:00Z")];
    at("2027-01-05T18:00:00Z");
    await ReminderEngine.handleBusEvent("CH1", "event.updated", { id: "E1" });
    assert.deepEqual(await run("2027-01-05T18:00:00Z", "2027-01-08T00:00:00Z"), ["2027-01-06T15:00"]);
  });

  it("never sends the old day-of row that would arrive after the event", async () => {
    defs = [{ ...def, offsets: "0" }];
    table = [queued("2027-01-07T01:00:00", "2027-01-07T15:00:00Z", "pending", 0)];
    assert.deepEqual(await run("2027-01-06T18:00:00Z", "2027-01-08T00:00:00Z"), []);
  });

  it("does not bring the old row back once the right one was sent", async () => {
    table = [queued("2027-01-07T01:00:00", "2027-01-06T15:00:00Z")];
    await run("2027-01-04T18:00:00Z", "2027-01-05T15:00:00Z");
    await ReminderEngine.handleBusEvent("CH1", "event.updated", { id: "E1" });
    assert.equal(sentTo.length, 1);
    await run("2027-01-05T15:30:00Z", "2027-01-08T00:00:00Z");
    assert.equal(sentTo.length, 1);
  });

  it("sends each week of an evening series once across the deploy", async () => {
    makeWeekly();
    table = [queued("2027-01-06T01:00:00", "2027-01-05T15:00:00Z"), queued("2027-01-13T01:00:00", "2027-01-12T15:00:00Z")];
    assert.deepEqual(await run("2027-01-04T18:00:00Z", "2027-01-14T00:00:00Z"), ["2027-01-05T15:00", "2027-01-12T15:00"]);
  });

  it("cancels the old row of a week that was cancelled", async () => {
    makeWeekly();
    exceptions = [{ exceptionDate: new Date("2027-01-07T01:00:00Z") }];
    table = [queued("2027-01-06T01:00:00", "2027-01-05T15:00:00Z")];
    assert.deepEqual(await run("2027-01-04T18:00:00Z", "2027-01-08T00:00:00Z"), []);
  });

  it("does not repeat a reminder already sent under its old key, east of UTC too", async () => {
    churchZone = "Pacific/Auckland";
    // Thursday 9 AM in Auckland is Wednesday 20:00 UTC: the old row fired a day early.
    event = { ...event, start: new Date("2027-01-06T20:00:00Z"), end: new Date("2027-01-06T21:00:00Z") };
    table = [queued("2027-01-06T20:00:00", "2027-01-04T20:00:00Z", "sent")];
    assert.deepEqual(await run("2027-01-04T21:00:00Z", "2027-01-08T00:00:00Z"), []);
  });
});

describe("event reminders on the church's day", () => {
  it("sends the day-before reminder on Tuesday and the day-of one on Wednesday for a Wednesday 7 PM event", async () => {
    at("2027-01-02T05:00:00Z");
    defs = [{ ...def, offsets: "0,1440" }];
    await ReminderEngine.expandAll(now);
    assert.deepEqual(pending().sort(), ["2027-01-05T15:00:00.000Z", "2027-01-06T15:00:00.000Z"]);
    assert.ok(table.some((r) => r.occurrenceKey === "D1:2027-01-06T19:00:00:1440"));
  });

  for (const rule of ["FREQ=WEEKLY;BYDAY=WE", "FREQ=WEEKLY"]) {
    it(`reminds on Tuesdays for a Wednesday evening series (${rule}), in winter and summer`, async () => {
      makeWeekly(rule);
      at("2027-01-02T05:00:00Z");
      await ReminderEngine.expandAll(now);
      assert.deepEqual(pending(), ["2027-01-05T15:00:00.000Z", "2027-01-12T15:00:00.000Z"]);
      table = [];
      at("2027-07-01T05:00:00Z");
      await ReminderEngine.expandAll(now);
      assert.deepEqual(pending(), ["2027-07-06T14:00:00.000Z", "2027-07-13T14:00:00.000Z"]);
    });
  }

  it("drops the reminder for a cancelled Wednesday as soon as it is cancelled", async () => {
    makeWeekly();
    at("2027-01-02T05:00:00Z");
    await ReminderEngine.expandAll(now);
    exceptions = [{ exceptionDate: new Date("2027-01-07T01:00:00Z") }];
    await ReminderEngine.handleBusEvent("CH1", "event.exceptionsChanged", { id: "E1" });
    assert.deepEqual(pending(), ["2027-01-12T15:00:00.000Z"]);
  });

  it("keeps the day-of reminder of an all-day event when the queue is rebuilt after midnight", async () => {
    defs = [{ ...def, offsets: "0" }];
    event = { ...event, start: new Date("2027-07-04T05:00:00Z"), end: new Date("2027-07-05T04:59:00Z") };
    at("2027-07-04T05:00:10Z");
    await ReminderEngine.expandAll(now);
    assert.deepEqual(pending(), ["2027-07-04T14:00:00.000Z"]);
  });

  it("uses the campus zone, then Chicago, when the church has none", async () => {
    churchZone = null;
    campusZone = "America/Denver";
    at("2027-01-02T05:00:00Z");
    await ReminderEngine.expandAll(now);
    assert.deepEqual(pending(), ["2027-01-05T16:00:00.000Z"]);
    table = [];
    campusZone = null;
    await ReminderEngine.expandAll(now);
    assert.deepEqual(pending(), ["2027-01-05T15:00:00.000Z"]);
  });
});

describe("serving reminders on the day itself", () => {
  it("keeps Sunday's 7 AM reminder when the plan is edited on Saturday evening", async () => {
    plan = { id: "PL1", churchId: "CH1", serviceDate: new Date("2027-01-10T00:00:00Z") };
    defs = [{ ...def, id: "S1", entityType: "plan", entityId: undefined, scopeId: "PT1", offsets: "0", sendLocalTime: "07:00:00" }];
    at("2027-01-08T05:00:00Z");
    await ReminderEngine.expandAll(now);
    at("2027-01-10T00:30:00Z"); // Saturday 6:30 PM
    await ReminderEngine.reExpandForScope("CH1", "plan", "PT1");
    assert.deepEqual(pending(), ["2027-01-10T13:00:00.000Z"]);
  });
});
