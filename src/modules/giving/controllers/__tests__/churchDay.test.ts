import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type express from "express";

process.env.TZ = "UTC";

mock.module("../GivingBaseController.js", { exports: { GivingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: {} } });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: {} } });
mock.module("../../helpers/DunningHelper.js", { exports: { DunningHelper: {} } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch: async () => ({ timeZone: "America/Chicago" }) }) } });
const created = new Date("2027-01-01T02:00:00Z"); // 8 PM on December 31 in Chicago
const listReplayEvents = mock.fn(async (_gateway: unknown, _start: number, _end: number) => [{ id: "evt_1", type: "charge.succeeded", created, amount: 500, customerId: "cus_1" }]);
mock.module("../../../../shared/helpers/GatewayService.js", { exports: { GatewayService: { supportsReplayEvents: () => true, listReplayEvents } } });

const { DonateController } = await import("../DonateController.js");
const { CampaignController } = await import("../CampaignController.js");
const { DonationController } = await import("../DonationController.js");

const wire = <T extends object>(controller: T, repos: object): T => {
  const run = (_req: unknown, _res: unknown, action: (au: unknown) => unknown) => action({ churchId: "CHU1", personId: "PER1", checkAccess: () => true });
  return Object.assign(controller, { repos, actionWrapper: run, actionWrapperAnon: run, loadChurchRates: async () => ({ currency: "usd", rates: {} }) });
};
const res = {} as express.Response;

describe("Import missing gifts on the church's calendar", () => {
  const findMatchingDonation = mock.fn(async (_c: string, _a: number, _days: string[], _p?: string | null): Promise<unknown> => null);
  const controller = wire(new DonateController(), {
    gateway: { loadAll: async () => [{ id: "GAT1" }] },
    eventLog: { loadByProviderId: async (): Promise<null> => null },
    customer: { load: async () => ({ personId: "PER1" }) },
    donation: { loadByTransactionId: async (): Promise<null> => null, findMatchingDonation }
  });
  const replay = (startDate: string, endDate: string) => controller.replayStripeEvents({ body: { startDate, endDate, dryRun: true } } as never, res);
  const limits = () => listReplayEvents.mock.calls[0].arguments.slice(1).map((s) => new Date(Number(s) * 1000).toISOString());
  beforeEach(() => { listReplayEvents.mock.resetCalls(); findMatchingDonation.mock.resetCalls(); });

  it("covers the first day from midnight and the whole last day", async () => {
    await replay("2026-12-01", "2026-12-31");
    assert.deepEqual(limits(), ["2026-12-01T06:00:00.000Z", "2027-01-01T05:59:59.000Z"]);
  });
  it("covers the whole day the clocks go forward", async () => {
    await replay("2027-03-14", "2027-03-14");
    assert.deepEqual(limits(), ["2027-03-14T06:00:00.000Z", "2027-03-15T04:59:59.000Z"]);
  });
  it("leaves full timestamps alone and refuses nonsense", async () => {
    await replay("2026-12-01T10:00:00Z", "2026-12-02T11:00:00Z");
    assert.deepEqual(limits(), ["2026-12-01T10:00:00.000Z", "2026-12-02T11:00:00.000Z"]);
    assert.equal(((await replay("2026-12-01", "2026-13-45")) as { status: number }).status, 400);
  });
  it("looks for an evening gift on the church's day and on the UTC day it used to be filed under", async () => {
    await replay("2026-12-01", "2026-12-31");
    assert.deepEqual(findMatchingDonation.mock.calls[0].arguments, ["CHU1", 500, ["2026-12-31", "2027-01-01"], "PER1"]);
  });
});

describe("New Year's Eve at 8 PM in Chicago", () => {
  beforeEach(() => mock.timers.enable({ apis: ["Date"], now: created.getTime() }));
  afterEach(() => mock.timers.reset());

  it("still asks for campaigns that end today", async () => {
    const loadPublic = mock.fn(async (_c: string, _today: string): Promise<unknown[]> => []);
    await wire(new CampaignController(), { campaign: { loadPublic, convertAllToModel: () => [] as unknown[] } }).getPublic("CHU1", {} as never, res);
    assert.deepEqual(loadPublic.mock.calls[0].arguments, ["CHU1", "2026-12-31"]);
  });
  it("still sums up this year's giving", async () => {
    const loadPersonYearTotals = mock.fn(async (_c: string, _p: string, _year: number): Promise<unknown[]> => []);
    await wire(new DonationController(), { donation: { loadPersonYearTotals } }).getMySummary({ query: {} } as never, res);
    assert.equal(loadPersonYearTotals.mock.calls[0].arguments[2], 2026);
  });
});
