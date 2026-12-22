import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { Repos } from "../../repositories/index.js";
import type { Assignment, Time } from "../../models/index.js";

process.env.TZ = "UTC"; // like the live server; set before any date is made

const day = (d: string) => new Date(d + "T00:00:00Z");
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: {} } });
mock.module("../../helpers/AssignmentWorkflowHelper.js", { exports: { AssignmentWorkflowHelper: { issuePlan: mock.fn() } } });
mock.module("../DoingBaseController.js", { exports: { DoingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { PlanAuth: { canEditMinistry: async () => true, canEditPlan: async () => true }, Permissions: undefined } });
const gateway = {
  loadChurch: mock.fn(async () => ({ id: "c1", timeZone: "America/Chicago" })),
  loadSetting: async (): Promise<string | null> => null,
  loadHouseholdPeople: async (): Promise<unknown[]> => [],
  loadGroupMemberPersonIds: async () => ["p1", "p2"]
};
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => gateway, getMessagingModuleGateway: undefined } });
mock.module("../../../../shared/events/InternalEventBus.js", { exports: { InternalEventBus: { publish: mock.fn() } } });
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService: { createNotifications: mock.fn(async (): Promise<void> => undefined) } } });
mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager: { getRepos: mock.fn() } } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });
mock.module("../../helpers/MatrixEmailHelper.js", { exports: { MatrixEmailHelper: {}, groupOverviewByPerson: undefined } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gen" } } });

const { PlanController } = await import("../PlanController.js");
const { PlanHelper } = await import("../../helpers/PlanHelper.js");

const req = (r: Partial<express.Request>) => r as express.Request;
const res = {} as express.Response;
function makeController(repos: object) {
  const controller = new PlanController();
  controller.repos = Object.assign({} as Repos, repos);
  controller.actionWrapper = async (_req, _res, action) => action({ churchId: "c1", personId: "p1" } as AuthenticatedUser);
  controller.actionWrapperAnon = async (_req, _res, action) => action();
  return controller;
}

describe("Plans on the church's clock (Chicago church, server in UTC)", () => {
  beforeEach(() => {
    gateway.loadChurch.mock.resetCalls();
    mock.timers.enable({ apis: ["Date"], now: new Date("2027-01-07T00:15:00Z") }); // Wed Jan 6, 6:15 PM
  });
  afterEach(() => mock.timers.reset());

  it("asks for plans from the church's day on, so tonight's stay on staff Home and volunteer sign-up", async () => {
    const load7Days = mock.fn(async (_churchId: string, _today: string): Promise<unknown[]> => []);
    const loadSignupPlans = mock.fn(async (_churchId: string, _today: string): Promise<unknown[]> => []);
    const controller = makeController({ plan: { load7Days, loadSignupPlans } });
    await controller.getForPresenter(req({}), res);
    await controller.getSignupPlans("c1", req({}), res);
    assert.deepEqual(load7Days.mock.calls[0].arguments, ["c1", "2027-01-06"]);
    assert.deepEqual(loadSignupPlans.mock.calls[0].arguments, ["c1", "2027-01-06"]);
  });

  it("keeps a copied 10:00 AM service at 10:00 AM after the clocks change, looking the zone up once", async () => {
    const saved: Time[] = [];
    const time = (id: string) => ({ id, startTime: new Date("2026-10-25T15:00:00Z"), endTime: new Date("2026-10-25T16:00:00Z") });
    const controller = makeController({
      plan: { load: async () => ({ id: "old", serviceDate: day("2026-10-25") }), save: async (p: object) => ({ ...p, id: "new" }) },
      time: { loadByPlanId: async () => [time("t1"), time("t2")], save: async (t: Time) => { saved.push({ ...t }); return { ...t, id: "n" + saved.length }; } },
      position: { loadByPlanId: async (): Promise<unknown[]> => [] },
      planItem: { loadForPlan: async (): Promise<unknown[]> => [] }
    });
    await controller.copy("old", req({ body: { ministryId: "m1", serviceDate: "2026-11-01T18:00:00Z", copyMode: "positions", copyServiceOrder: true } }), res);
    assert.deepEqual(saved.map((t) => [t.startTime.toISOString(), t.endTime.toISOString()]), [["2026-11-01T16:00:00.000Z", "2026-11-01T17:00:00.000Z"], ["2026-11-01T16:00:00.000Z", "2026-11-01T17:00:00.000Z"]]);
    assert.equal(gateway.loadChurch.mock.callCount(), 1);
  });

  // p2 asked for 9:00 am and p1 for 11:00 am; the only service is at 9:00 AM. p1 served longer ago, so p1 wins unless the wish is read right.
  const planRepos = (serviceDate: string, saved: Assignment[]) => ({
    plan: { load: async () => ({ id: "plan1", churchId: "c1", name: "Service", serviceDate: day(serviceDate), autoReplaceOnDecline: true }), updateLastAutofillRunId: async (): Promise<void> => undefined },
    position: { load: async () => ({ id: "pos1", churchId: "c1", planId: "plan1", name: "Vocals", count: 1, groupId: "g1" }), loadByPlanId: async () => [{ id: "pos1", churchId: "c1", planId: "plan1", count: 1 }] },
    assignment: {
      loadByPlanId: async (): Promise<unknown[]> => [],
      loadLastServed: async () => [{ personId: "p1", serviceDate: day("2026-11-01") }, { personId: "p2", serviceDate: day("2026-12-27") }],
      loadByServiceDate: async (): Promise<unknown[]> => [],
      loadMonthServeCounts: async (): Promise<unknown[]> => [],
      save: async (a: Assignment) => { saved.push(a); return a; }
    },
    blockoutDate: { loadUpcoming: async (): Promise<unknown[]> => [] },
    time: { loadByPlanId: async () => [{ startTime: new Date(serviceDate + "T15:00:00Z") }] },
    schedulingPreference: { loadByPersonIds: async () => [{ personId: "p1", preferredTimes: "11:00 am" }, { personId: "p2", preferredTimes: "9:00 am" }] }
  });

  it("auto-fill gives the 9:00 AM service to the person who asked for 9:00 am", async () => {
    const saved: Assignment[] = [];
    const repos = planRepos("2027-01-10", saved);
    const autofill = mock.method(PlanHelper, "autofill", async (ctx: Parameters<typeof PlanHelper.computeAssignments>[0]) => { saved.push(...PlanHelper.computeAssignments(ctx)); return saved; });
    await makeController(repos).autofill("plan1", req({ body: { teams: [{ positionId: "pos1", personIds: ["p1", "p2"] }] } }), res);
    autofill.mock.restore();
    assert.deepEqual(saved.map((a) => a.personId), ["p2"]);
  });

  it("finds a replacement, by preferred time too, when someone declines tonight's service after 6 PM", async () => {
    const saved: Assignment[] = [];
    const repos = Object.assign({} as Repos, planRepos("2027-01-06", saved));
    await PlanHelper.autoReplaceDeclined("c1", { id: "a1", churchId: "c1", positionId: "pos1", personId: "p9", status: "Declined" }, repos);
    assert.deepEqual(saved.map((a) => a.personId), ["p2"]);
  });

  it("does not look for a replacement for yesterday's service", async () => {
    const saved: Assignment[] = [];
    const repos = Object.assign({} as Repos, planRepos("2027-01-05", saved));
    assert.deepEqual(await PlanHelper.autoReplaceDeclined("c1", { id: "a1", churchId: "c1", positionId: "pos1", personId: "p9", status: "Declined" }, repos), []);
  });
});
