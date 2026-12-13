// Flock & Fund: the mobile app's "Delete account" screen calls DELETE /membership/users (App Store Guideline 5.1.1(v)).
import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";

const { UserController } = await import("../UserController.js");

type JsonResult = { obj: unknown; status: number };
const req = {} as express.Request;
const res = {} as express.Response;

function wire(au: { id?: string }, sole: string[] = []) {
  const repos = {
    roleMember: { loadSoleDomainAdminChurchIds: mock.fn(async () => sole), deleteUser: mock.fn() },
    church: { loadByIds: mock.fn(async () => [{ name: "Breath of Hope" }]) },
    user: { delete: mock.fn() },
    userChurch: { delete: mock.fn() }
  };
  const controller = new UserController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (user: typeof au) => unknown) => action(au),
    json: (obj: unknown, status = 200) => ({ obj, status })
  });
  return { controller, repos };
}

describe("Deleting your own account", () => {
  it("refuses a call with no login and deletes nothing", async () => {
    const { controller, repos } = wire({});
    const result = (await controller.Delete(req as never, res)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(repos.user.delete.mock.callCount(), 0);
    assert.equal(repos.userChurch.delete.mock.callCount(), 0);
  });

  it("deletes the signed-in user's login, church links and roles", async () => {
    const { controller, repos } = wire({ id: "u1" });
    const result = (await controller.Delete(req as never, res)) as JsonResult;
    assert.equal(result.status, 200);
    assert.deepEqual(repos.user.delete.mock.calls[0].arguments, ["u1"]);
    assert.deepEqual(repos.userChurch.delete.mock.calls[0].arguments, ["u1"]);
    assert.deepEqual(repos.roleMember.deleteUser.mock.calls[0].arguments, ["u1"]);
  });

  it("refuses when the user is a church's only Domain Admin", async () => {
    const { controller, repos } = wire({ id: "u1" }, ["c1"]);
    const result = (await controller.Delete(req as never, res)) as JsonResult;
    assert.equal(result.status, 400);
    assert.equal(repos.user.delete.mock.callCount(), 0);
  });
});
