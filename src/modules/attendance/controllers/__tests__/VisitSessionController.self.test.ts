import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type express from "express";

process.env.TZ = "UTC"; // like the live server

let group: { id: string; selfCheckin?: unknown } | null = { id: "g1", selfCheckin: true };
mock.module("../AttendanceBaseController.js", { exports: { AttendanceBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Permissions: { attendance: { edit: "e", view: "v" } }, Environment: {} } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadPeople: mock.fn(async () => []), loadChurch: async () => ({ timeZone: "America/Chicago" }) }) } });
mock.module("../../../../shared/modules/MembershipModuleGateway.js", { exports: { getMembershipModuleGateway: () => ({ loadGroup: async () => group }) } });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });
mock.module("axios", { exports: { default: { post: mock.fn() } } });

const { VisitSessionController } = await import("../VisitSessionController.js");

type JsonResult = { obj: { error?: string }; status: number };
type Status = { enabled: boolean; checkedIn: boolean; count: number; sessionId: string | null };
const asReq = (r: Partial<express.Request>) => r as express.Request;
const res = {} as express.Response;

// A tiny stand-in for the attendance tables: one group meeting a day, people checked in to it.
function makeController(groupIds: string[] = ["g1"]) {
  const sessions: { id: string; groupId: string; sessionDate: string }[] = [];
  const here: { sessionId: string; personId: string; visitId: string; id: string }[] = [];
  const repos = {
    session: {
      loadGroupMeeting: mock.fn(async (_c: string, groupId: string, day: string) => sessions.find((s) => s.groupId === groupId && s.sessionDate === day) || null),
      loadWeekForPerson: mock.fn(async (_c: string, groupId: string, from: string, to: string, personId: string) => sessions
        .filter((s) => s.groupId === groupId && s.sessionDate >= from && s.sessionDate <= to)
        .map((s) => ({ id: s.id, sessionDate: s.sessionDate, visitCount: here.filter((h) => h.sessionId === s.id).length, mine: here.filter((h) => h.sessionId === s.id && h.personId === personId).length }))),
      load: mock.fn(async (_c: string, id: string) => sessions.find((s) => s.id === id) || null),
      delete: mock.fn(async (_c: string, id: string) => { sessions.splice(sessions.findIndex((s) => s.id === id), 1); }),
      save: mock.fn(async (s: { groupId: string; sessionDate: string }) => { const saved = { ...s, id: "s" + (sessions.length + 1) }; sessions.push(saved); return saved; })
    },
    visit: {
      loadForSessionPerson: mock.fn(async (_c: string, sessionId: string, personId: string) => { const h = here.find((x) => x.sessionId === sessionId && x.personId === personId); return h ? { id: h.visitId, personId } : null; }),
      save: mock.fn(async (v: { personId: string }) => ({ ...v, id: "v-" + v.personId })),
      delete: mock.fn(async () => undefined)
    },
    visitSession: {
      loadByVisitIdSessionId: mock.fn(async (_c: string, visitId: string, sessionId: string) => here.find((x) => x.visitId === visitId && x.sessionId === sessionId) || null),
      loadByVisitId: mock.fn(async (_c: string, visitId: string) => here.filter((x) => x.visitId === visitId)),
      save: mock.fn(async (vs: { sessionId: string; visitId: string }) => { here.push({ ...vs, personId: vs.visitId.slice(2), id: "vs" + (here.length + 1) }); return vs; }),
      delete: mock.fn(async (_c: string, id: string) => { here.splice(here.findIndex((x) => x.id === id), 1); })
    }
  };
  const au = { churchId: "c1", id: "u1", personId: "p1", groupIds, leaderGroupIds: [] as string[], checkAccess: () => false };
  const controller = Object.assign(new VisitSessionController(), {
    repos,
    actionWrapper: (_req: unknown, _res: unknown, action: (user: typeof au) => Promise<unknown>) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos, sessions, here };
}

const today = "2026-12-19";

describe("VisitSessionController weekly check-in", () => {
  // Saturday 7 PM in Chicago; already Sunday, and so next week, on the server.
  beforeEach(() => mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-20T01:00:00Z") }));
  afterEach(() => mock.timers.reset());

  it("files under the church's day and week, whatever date the phone sends", async () => {
    group = { id: "g1", selfCheckin: true };
    for (const date of [undefined, "2026-12-20"]) {
      const { controller, sessions } = makeController();
      const status = (await controller.postSelf(asReq({ body: { groupId: "g1", date } }), res)) as Status & { weekStart: string; weekEnd: string };
      assert.equal(sessions[0].sessionDate, "2026-12-19");
      assert.deepEqual([status.weekStart, status.weekEnd], ["2026-12-13", "2026-12-19"]);
    }
  });

  it("lets a member mark themselves here, once, with no attendance permission", async () => {
    group = { id: "g1", selfCheckin: true };
    const { controller, sessions, here } = makeController();
    const first = (await controller.postSelf(asReq({ body: { groupId: "g1", date: today } }), res)) as Status;
    assert.equal(first.checkedIn, true);
    assert.equal(first.count, 1);
    const again = (await controller.postSelf(asReq({ body: { groupId: "g1", date: today } }), res)) as Status;
    assert.equal(again.count, 1);
    assert.equal(sessions.length, 1);
    assert.equal(here.length, 1);
    assert.equal(here[0].personId, "p1");
  });

  it("refuses when the group has the weekly check-in switched off", async () => {
    group = { id: "g1", selfCheckin: Buffer.from([0]) };
    const { controller, sessions } = makeController();
    const result = (await controller.postSelf(asReq({ body: { groupId: "g1", date: today } }), res)) as JsonResult;
    assert.equal(result.status, 403);
    assert.equal(sessions.length, 0);
    const status = (await controller.getSelf(asReq({ query: { groupId: "g1", date: today } }), res)) as Status;
    assert.equal(status.enabled, false);
  });

  it("refuses someone who is not in the group", async () => {
    group = { id: "g1", selfCheckin: true };
    const { controller, sessions } = makeController(["other"]);
    for (const call of [controller.postSelf(asReq({ body: { groupId: "g1" } }), res), controller.getSelf(asReq({ query: { groupId: "g1" } }), res), controller.deleteSelf(asReq({ query: { groupId: "g1" } }), res)]) {
      assert.equal(((await call) as JsonResult).status, 401);
    }
    assert.equal(sessions.length, 0);
  });

  it("asks for a group", async () => {
    const { controller } = makeController();
    assert.equal(((await controller.postSelf(asReq({ body: {} }), res)) as JsonResult).status, 400);
  });

  it("undoes the member's own check-in and nobody else's", async () => {
    group = { id: "g1", selfCheckin: true };
    const { controller, here } = makeController();
    await controller.postSelf(asReq({ body: { groupId: "g1", date: today } }), res);
    here.push({ sessionId: "s1", personId: "p2", visitId: "v-p2", id: "vs-other" });
    const after = (await controller.deleteSelf(asReq({ query: { groupId: "g1", date: today } }), res)) as Status;
    assert.equal(after.checkedIn, false);
    assert.equal(after.count, 1);
    assert.deepEqual(here.map((h) => h.personId), ["p2"]);
  });

  it("leaves no empty meeting behind when the only person undoes", async () => {
    group = { id: "g1", selfCheckin: true };
    const { controller, sessions } = makeController();
    await controller.postSelf(asReq({ body: { groupId: "g1", date: today } }), res);
    assert.equal(sessions.length, 1);
    const after = (await controller.deleteSelf(asReq({ query: { groupId: "g1", date: today } }), res)) as Status;
    assert.equal(after.checkedIn, false);
    assert.equal(sessions.length, 0);
  });
});
