// The send dates shown on the reminder screen: a Chicago church, the server in UTC as it is live.
process.env.TZ = "UTC";
import "reflect-metadata";
import assert from "node:assert/strict";
import { after, describe, it, mock } from "node:test";
import type express from "express";
import type { ReminderAdapter } from "../../helpers/ReminderAdapter.js";

let churchZone: string | null = "America/Chicago";
const event = { id: "E1", title: "Potluck", start: new Date("2027-01-07T01:00:00Z"), end: new Date("2027-01-07T03:00:00Z") };
mock.module("../../../../shared/infrastructure/index.js", { exports: { BaseController: class { constructor(_module?: string) {} } } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: async () => ({ event: { load: async () => event }, eventException: { loadForEvents: async (): Promise<unknown[]> => [] } }) } } });
mock.module("../../../../shared/modules/MembershipModuleGateway.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch: async () => ({ timeZone: churchZone }), loadCampusTimeZone: async (): Promise<string | null> => null }) } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { content: { edit: "contentEdit" }, texting: { send: "textingSend" } } } });
mock.module("../../helpers/ReminderEngine.js", { exports: { ReminderEngine: { parseOffsets: (csv: string) => csv.split(",").map(Number) } } });
mock.module("../../helpers/ReminderBootstrap.js", { exports: { ensureRemindersReady: mock.fn() } });

const { ReminderController } = await import("../ReminderController.js");
const { ReminderAdapterRegistry } = await import("../../helpers/ReminderAdapter.js");
const { EventReminderAdapter } = await import("../../helpers/adapters/EventReminderAdapter.js");
ReminderAdapterRegistry.register(EventReminderAdapter as ReminderAdapter);

describe("ReminderController event preview", () => {
  mock.timers.enable({ apis: ["Date"], now: new Date("2027-01-04T18:00:00Z") });
  after(() => mock.timers.reset());

  // A church with no zone saved is taken to be in Chicago, not New York.
  for (const zone of ["America/Chicago", null]) {
    it(`shows Tuesday and Wednesday 9 AM for a Wednesday 7 PM event (church zone ${zone})`, async () => {
      churchZone = zone;
      const controller = new ReminderController();
      Object.assign(controller, { repos: {}, actionWrapper: (_req: express.Request, _res: express.Response, action: (a: unknown) => unknown) => action({ churchId: "c1", checkAccess: () => true }) });
      const result = (await controller.preview("E1", { query: { offsets: "0,1440" } } as unknown as express.Request, {} as express.Response)) as { nextFires: string[] };
      assert.deepEqual(result.nextFires, ["2027-01-05T15:00:00.000Z", "2027-01-06T15:00:00.000Z"]);
    });
  }
});
