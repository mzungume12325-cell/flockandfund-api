import "reflect-metadata";
import assert from "node:assert/strict";
import { after, it, mock } from "node:test";
import type express from "express";
import { DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler } from "kysely";

process.env.TZ = "UTC";
const queries: { sql: string; parameters: readonly unknown[] }[] = [];
const db = new Kysely<never>({
  dialect: { createAdapter: () => new MysqlAdapter(), createDriver: () => new DummyDriver(), createIntrospector: (d) => new MysqlIntrospector(d), createQueryCompiler: () => new MysqlQueryCompiler() },
  log: (e) => queries.push(e.query)
});
mock.module("../../../../shared/infrastructure/KyselyPool.js", { exports: { KyselyPool: { getDb: () => db } } });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: async () => undefined } } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch: async () => ({ timeZone: "America/Chicago" }) }) } });
mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", { exports: { Permissions: { groups: { edit: "g" }, plans: { edit: "p" } } } });
mock.module("../../models/index.js", { exports: {} });
const { GroupController } = await import("../GroupController.js");
after(() => mock.timers.reset());

it("keeps tonight's plan on the group page after 6 PM in Chicago", async () => {
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-24T00:05:00Z") }); // Wednesday, December 23, 6:05 PM
  const controller = new GroupController();
  const loadByGroup = async () => [{ contentId: "PT1", settings: "future" }, { contentId: "PT2", settings: "past" }];
  Object.assign(controller, {
    repos: { associatedGroup: { loadByGroup } },
    actionWrapper: (_req: unknown, _res: unknown, action: (au: unknown) => unknown) => action({ churchId: "c1", checkAccess: () => true })
  });
  await controller.getPlans("g1", {} as express.Request, {} as express.Response);
  assert.ok(!queries[0].sql.includes("CURDATE"));
  assert.deepEqual(queries[0].parameters.filter((p) => p === "2026-12-23").length, 2);
});
