import "reflect-metadata";
import assert from "node:assert/strict";
import { after, beforeEach, describe, it, mock } from "node:test";
import { DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler } from "kysely";

process.env.TZ = "UTC";

// Keeps the SQL and its values; no database is touched.
const queries: { sql: string; parameters: readonly unknown[] }[] = [];
const db = new Kysely<never>({
  dialect: { createAdapter: () => new MysqlAdapter(), createDriver: () => new DummyDriver(), createIntrospector: (d) => new MysqlIntrospector(d), createQueryCompiler: () => new MysqlQueryCompiler() },
  log: (e) => queries.push(e.query)
});
mock.module("../../db/index.js", { exports: { getDb: () => db } });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: async () => undefined } } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch: async () => ({ timeZone: "America/Chicago" }) }) } });

const { DonationRepo } = await import("../DonationRepo.js");
const { DonationBatchRepo } = await import("../DonationBatchRepo.js");
const { CampaignRepo } = await import("../CampaignRepo.js");
const { ConnectService } = await import("../../connect/ConnectService.js");

describe("Giving queries ask for the church's day", () => {
  beforeEach(() => { queries.length = 0; });
  after(() => mock.timers.reset());

  it("finds an evening gift stored on the church's day or, from before, on the UTC day", async () => {
    await new DonationRepo().findMatchingDonation("CHU1", 500, ["2026-12-31", "2027-01-01"], "PER1");
    assert.deepEqual(queries[0].parameters.slice(0, 5), ["CHU1", 500, "2026-12-31 00:00:00", "2027-01-01 23:59:59", ""]);
    assert.ok(queries[0].parameters.includes("PER1"));
    assert.match(queries[0].sql, /`transactionId` is null or `transactionId` = \?/); // a row with its own id is another gift
  });

  it("counts the fee month of the day a gift is filed under", async () => {
    await ConnectService.monthToDateCents("CHU1", "2027-02-01");
    assert.ok(queries[0].parameters.includes("2027-02-01"));
  });

  it("counts the fee month on the church's calendar", async () => {
    await ConnectService.monthToDateCents("CHU1", new Date("2027-01-01T02:00:00Z"));
    assert.ok(queries[0].parameters.includes("2026-12-01"));
    await ConnectService.monthToDateCents("CHU1", new Date("2027-01-01T06:00:00Z"));
    assert.ok(queries[1].parameters.includes("2027-01-01"));
  });

  it("compares a campaign's last day with the day it is given", async () => {
    await new CampaignRepo().loadPublic("CHU1", "2026-12-31");
    assert.deepEqual(queries[0].parameters, ["CHU1", "2026-12-31"]);
  });

  it("dates a new online batch on the church's day", async () => {
    mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-01T02:00:00Z") });
    await new DonationBatchRepo().getOrCreateCurrent("CHU1");
    mock.timers.reset();
    assert.ok(queries.find((q) => q.sql.startsWith("insert"))!.parameters.includes("2026-12-31"));
  });
});
