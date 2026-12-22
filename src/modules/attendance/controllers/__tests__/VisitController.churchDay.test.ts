/** Wednesday kids' night at a Chicago church on a UTC server: everything that evening belongs to Wednesday, before and after 6 PM (midnight UTC). */
import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { Session, Visit, VisitSession } from "../../models/index.js";

process.env.TZ = "UTC"; // like the live server; set before any date is made

mock.module("../AttendanceBaseController.js", { exports: { AttendanceBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Permissions: { attendance: { edit: "e", checkin: "c", view: "v" } } } });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });

const gateway = {
  loadPeople: async () => [] as unknown[],
  loadGroupsForCheckin: async () => [] as unknown[],
  loadSetting: async (): Promise<string | null> => null,
  loadHouseholdAdults: async () => [] as unknown[],
  loadChurch: async () => ({ id: "c1", timeZone: "America/Chicago" }),
  loadCampusTimeZones: mock.fn(async (): Promise<Record<string, string>> => ({})),
  loadCampusTimeZone: async (): Promise<string | null> => null
};
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => gateway, getMessagingModuleGateway: () => ({ sendBulkText: async () => ({ ok: true, sent: 0 }) }) } });
mock.module("../../helpers/BroadcastRateLimiter.js", { exports: { BroadcastRateLimiter: { consume: async () => true } } });

const { DateHelper } = await import("../../../../shared/helpers/DateHelper.js");
const { VisitController } = await import("../VisitController.js");
const { CheckinController } = await import("../CheckinController.js");

const BEFORE = new Date("2026-12-23T23:50:00Z"); // Wednesday 5:50 PM
const AFTER = new Date("2026-12-24T00:05:00Z"); // Wednesday 6:05 PM
const PICKUP = new Date("2026-12-24T02:00:00Z"); // Wednesday 8:00 PM
const WEDNESDAY = "2026-12-23";
const res = {} as express.Response;
const asReq = (r: Partial<express.Request>) => r as express.Request;

// A tiny stand-in for the attendance tables, matching rows by calendar day as the queries do.
function makeStack() {
  const visits: Visit[] = [];
  const visitSessions: VisitSession[] = [];
  const sessions: Session[] = [];
  const counted: string[] = [];
  const streakDays: string[] = [];
  let n = 0;
  const day = (d: Date) => DateHelper.toMysqlDateOnly(d);
  const pass = <T>(_c: string, rows: T[]) => rows;
  const repos = {
    visit: {
      convertAllToModel: pass,
      loadLastLoggedDate: async (_c: string, _s: string, ids: string[], today: string) => visits.filter((v) => ids.includes(v.personId)).map((v) => v.visitDate).pop() ?? new Date(today + "T00:00:00"),
      loadByServiceDatePeopleIds: async (_c: string, _s: string, date: Date, ids: string[]) => visits.filter((v) => day(v.visitDate) === day(date) && ids.includes(v.personId)).map((v) => ({ ...v })),
      loadByCodeToday: async (_c: string, code: string, days: string[]) => visits.filter((v) => v.securityCode === code && days.includes(day(v.visitDate))),
      loadActiveTodayByPeople: async (_c: string, ids: string[], days: string[]) => visits.filter((v) => ids.includes(v.personId) && days.includes(day(v.visitDate))),
      loadActiveByServiceToday: mock.fn(async (_c: string, _s: string, today: string) => visits.filter((v) => day(v.visitDate) === today)),
      countActiveByGroupToday: async (_c: string, _g: string[], today: string) => { counted.push(today); return []; },
      loadConsecutiveWeekStreaks: async (_c: string, _p: string[], today: string) => { streakDays.push(today); return {}; },
      save: async (v: Visit) => { v.id = "v" + ++n; visits.push(v); return v; },
      delete: async (_c: string, id: string) => { visits.splice(visits.findIndex((v) => v.id === id), 1); }
    },
    visitSession: {
      convertAllToModel: pass,
      loadByVisitIds: async (_c: string, ids: string[]) => visitSessions.filter((vs) => ids.includes(vs.visitId)).map((vs) => ({ ...vs })),
      save: async (vs: VisitSession) => { vs.id = "vs" + ++n; visitSessions.push(vs); return vs; },
      delete: async () => undefined as void
    },
    session: {
      convertAllToModel: pass,
      loadByIds: async (_c: string, ids: string[]) => sessions.filter((s) => ids.includes(s.id)),
      loadByGroupServiceTimeDate: async (_c: string, groupId: string, stId: string, date: Date) => sessions.find((s) => s.groupId === groupId && s.serviceTimeId === stId && day(s.sessionDate) === day(date)) ?? null,
      save: async (s: Session) => { s.id = "s" + ++n; sessions.push(s); return s; }
    },
    serviceTime: { loadByIds: async (): Promise<unknown[]> => [] },
    service: { loadAll: async (): Promise<{ id: string; campusId?: string | null }[]> => [{ id: "s1", campusId: "cam1" }] }
  };
  const au = { churchId: "c1", id: "u1", checkAccess: () => true };
  const wiring = { repos, actionWrapper: (_req: unknown, _res: unknown, action: (user: typeof au) => Promise<unknown>) => action(au), json: (obj: unknown, status: number) => ({ obj, status }) };
  const controller = Object.assign(new VisitController(), wiring);
  const checkIn = (personId: string) => controller.postCheckin(asReq({ query: { serviceId: "s1", peopleIds: personId }, body: [{ personId, checkinType: "member", visitSessions: [{ session: { serviceTimeId: "st1", groupId: "g1" } }] }] }), res) as Promise<{ securityCode: string }>;
  return { controller, checkinController: Object.assign(new CheckinController(), wiring), repos, visits, sessions, counted, streakDays, checkIn };
}

describe("check-in on the church's day", () => {
  beforeEach(() => mock.timers.enable({ apis: ["Date"], now: BEFORE }));
  afterEach(() => mock.timers.reset());

  it("files check-ins from both sides of 6 PM under Wednesday, in one session", async () => {
    const s = makeStack();
    await s.checkIn("smith");
    mock.timers.setTime(AFTER.getTime());
    await s.checkIn("jones");
    assert.deepEqual(s.visits.map((v) => DateHelper.toMysqlDateOnly(v.visitDate)), [WEDNESDAY, WEDNESDAY]);
    assert.equal(s.sessions.length, 1);
    assert.equal(DateHelper.toMysqlDateOnly(s.sessions[0].sessionDate), WEDNESDAY);
    assert.deepEqual(s.counted, [WEDNESDAY, WEDNESDAY]);
    assert.deepEqual(s.streakDays, [WEDNESDAY, WEDNESDAY]);
    assert.deepEqual(s.visits[1].checkinTime, AFTER); // still the real moment
  });

  it("finds the 5:50 PM child by code, by household and for a broadcast at 8 PM pickup", async () => {
    const s = makeStack();
    const { securityCode } = await s.checkIn("smith");
    mock.timers.setTime(PICKUP.getTime());
    const byCode = (await s.controller.getByCode(securityCode, asReq({}), res)) as Visit[];
    assert.deepEqual(byCode.map((v) => v.personId), ["smith"]);
    const active = (await s.controller.getActive(asReq({ query: { peopleIds: "smith" } }), res)) as Visit[];
    assert.deepEqual(active.map((v) => v.personId), ["smith"]);
    await s.checkinController.broadcast(asReq({ body: { serviceId: "s1", message: "Pickup now" } }), res);
    assert.equal(s.repos.visit.loadActiveByServiceToday.mock.calls[0].arguments[2], WEDNESDAY);
  });

  it("still knows the 5:50 PM check-in as today's after 6 PM, and checking in again adds no second visit", async () => {
    const s = makeStack();
    const { securityCode } = await s.checkIn("smith");
    mock.timers.setTime(AFTER.getTime());
    const again = (await s.controller.getCheckin(asReq({ query: { serviceId: "s1", peopleIds: "smith" } }), res)) as Visit[];
    assert.equal(again[0].securityCode, securityCode); // only today's visit keeps its code
    await s.checkIn("smith");
    assert.equal(s.visits.length, 1);
  });

  it("starts a new day at the church's midnight", async () => {
    const s = makeStack();
    mock.timers.setTime(new Date("2026-12-24T06:01:00Z").getTime()); // Thursday 12:01 AM
    await s.checkIn("smith");
    assert.equal(DateHelper.toMysqlDateOnly(s.visits[0].visitDate), "2026-12-24");
  });

  it("uses the day at the service's own campus", async () => {
    gateway.loadCampusTimeZones.mock.mockImplementationOnce(async () => ({ cam1: "Pacific/Auckland" }));
    const s = makeStack();
    await s.checkIn("smith");
    assert.equal(DateHelper.toMysqlDateOnly(s.visits[0].visitDate), "2026-12-24");
  });
});
