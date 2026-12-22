import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Group } from "../../../membership/models/index.js";
import type { Event } from "../../../content/models/index.js";

mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: {} } });
const createNotificationsMock = mock.fn(async (..._args: unknown[]): Promise<unknown> => undefined);

let groupsFixture: Group[] = [];
let eventsFixture: Event[] = [];
let sessionsResult: { id: string }[] = [];
// When set, sessions answer like the table: only a session dated inside the asked-for window is found.
let sessionDate: Date | null = null;

mock.module("../../../../shared/modules/index.js", {
  exports: {
    getMembershipModuleGateway: () => ({ loadChurch: async () => ({ subDomain: "demo", timeZone: "America/Chicago" }), loadCampusTimeZone: async (): Promise<string | null> => null }),
    getMessagingModuleGateway: () => ({ createNotifications: createNotificationsMock }),
    getDoingModuleGateway: () => ({})
  }
});

mock.module("../../../../shared/infrastructure/RepoManager.js", {
  exports: {
    RepoManager: {
      getRepos: mock.fn((moduleName: string) => {
        if (moduleName === "membership") {
          return {
            group: { loadAttendanceReminderGroups: async () => groupsFixture },
            groupMember: { loadLeadersForGroup: async () => [{ personId: "PER1" }] }
          };
        }
        if (moduleName === "content") {
          return { event: { loadForGroup: async () => eventsFixture } };
        }
        return {};
      })
    }
  }
});

mock.module("../../../../shared/infrastructure/KyselyPool.js", {
  exports: {
    KyselyPool: {
      getDb: () => {
      interface BuilderStub { selectFrom: () => BuilderStub; select: () => BuilderStub; where: (column: string, operator: string, value: unknown) => BuilderStub; execute: () => Promise<{ id: string }[]> }
      const builder = {} as BuilderStub;
      builder.selectFrom = () => builder;
      builder.select = () => builder;
      const matches: boolean[] = [];
      builder.where = (_column, operator, value) => {
        if (sessionDate && operator !== "=") matches.push(operator === ">=" ? sessionDate >= (value as Date) : sessionDate < (value as Date));
        return builder;
      };
      builder.execute = async () => (sessionDate ? (matches.every(Boolean) ? [{ id: "S1" }] : []) : sessionsResult);
      return builder;
      }
    }
  }
});

mock.module("../../../content/helpers/CalendarHelper.js", { exports: { CalendarHelper: { addExceptionDates: async () => {} } } });

process.env.TZ = "UTC"; // as on the live server
const { AutomationHelper } = await import("../AutomationHelper.js");

// 05:00 UTC, when the job runs: Thursday January 7, 11 PM in Chicago.
const RUN = new Date("2027-01-08T05:00:00Z");
const yesterday = new Date("2027-01-07T00:00:00Z");

function makeYesterdayEvent() {
  const start = new Date(yesterday);
  start.setHours(16, 0, 0, 0);
  const end = new Date(yesterday);
  end.setHours(17, 0, 0, 0);
  return { id: "EVT1", churchId: "CHU1", start, end };
}

describe("AutomationHelper.remindGroupAttendance", () => {
  beforeEach(() => {
    createNotificationsMock.mock.resetCalls();
    groupsFixture = [{ id: "GRP1", churchId: "CHU1", name: "Sample Group" }];
    eventsFixture = [makeYesterdayEvent()];
    sessionsResult = [];
    sessionDate = null;
    AutomationHelper["subdomainCache"] = {};
  });

  it("returns 1 and calls createNotifications when event occurred but no session exists", async () => {
    sessionsResult = [];
    const count = await AutomationHelper.remindGroupAttendance(RUN);
    assert.equal(count, 1);
    assert.equal(createNotificationsMock.mock.callCount(), 1);
    const notifications = createNotificationsMock.mock.calls[0].arguments[0] as { personId: string; churchId: string }[];
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].personId, "PER1");
    assert.equal(notifications[0].churchId, "CHU1");
  });

  it("returns 0 and does not call createNotifications when a session already exists", async () => {
    sessionsResult = [{ id: "S1" }];
    const count = await AutomationHelper.remindGroupAttendance(RUN);
    assert.equal(count, 0);
    assert.equal(createNotificationsMock.mock.callCount(), 0);
  });

  it("returns 0 and does not call createNotifications when no groups have reminders enabled", async () => {
    groupsFixture = [];
    const count = await AutomationHelper.remindGroupAttendance(RUN);
    assert.equal(count, 0);
    assert.equal(createNotificationsMock.mock.callCount(), 0);
  });
});

describe("AutomationHelper.remindGroupAttendance on the church's day", () => {
  const messages = () => createNotificationsMock.mock.calls.flatMap((c) => (c.arguments[0] as { message: string }[]).map((n) => n.message));
  // Runs the job every night from one date to another, at 05:00 UTC.
  const nights = async (from: string, to: string) => {
    for (let t = Date.parse(`${from}T05:00:00Z`); t <= Date.parse(`${to}T05:00:00Z`); t += 86400000) await AutomationHelper.remindGroupAttendance(new Date(t));
  };
  const meeting = (start: string, end: string, more: Partial<Event> = {}): Event => ({ id: "EVT1", churchId: "CHU1", start: new Date(start), end: new Date(end), ...more });

  beforeEach(() => {
    createNotificationsMock.mock.resetCalls();
    groupsFixture = [{ id: "GRP1", churchId: "CHU1", name: "Young Adults" }];
    sessionsResult = [];
    sessionDate = null;
  });

  it("finds the attendance recorded for a Wednesday 7 PM meeting", async () => {
    eventsFixture = [meeting("2027-01-07T01:00:00Z", "2027-01-07T02:00:00Z")];
    sessionDate = new Date(2027, 0, 6);
    await nights("2027-01-05", "2027-01-10");
    assert.deepEqual(messages(), []);
  });

  it("says Wednesday, once, when it is missing, also for a meeting that crosses 6 PM", async () => {
    eventsFixture = [meeting("2027-01-06T23:30:00Z", "2027-01-07T01:00:00Z")];
    await nights("2027-01-05", "2027-01-10");
    assert.deepEqual(messages(), ["Reminder: attendance hasn't been recorded for Young Adults (Wednesday, January 6)"]);
  });

  it("asks once a week for an evening series and skips a cancelled week", async () => {
    eventsFixture = [meeting("2027-03-04T01:00:00Z", "2027-03-04T02:00:00Z", { recurrenceRule: "FREQ=WEEKLY;BYDAY=WE", exceptionDates: [new Date("2027-03-11T01:00:00Z")] })];
    await nights("2027-03-01", "2027-03-20");
    assert.deepEqual(messages().map((m) => m.match(/\((.*)\)/)?.[1]), ["Wednesday, March 3", "Wednesday, March 17"]);
  });

  it("checks every day exactly once around the clock changes", async () => {
    eventsFixture = [meeting("2027-03-01T01:00:00Z", "2027-03-01T02:00:00Z", { recurrenceRule: "FREQ=DAILY" })];
    await nights("2027-03-13", "2027-03-16");
    await nights("2027-11-06", "2027-11-09");
    assert.deepEqual(messages().map((m) => m.match(/, (.*)\)/)?.[1]), [
      "March 12", "March 13", "March 14", "March 15", "November 5", "November 6", "November 7", "November 8"
    ]);
  });
});
