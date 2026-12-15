import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Request, Response } from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { Conversation, Message, MessageReport } from "../../models/index.js";

// Flock & Fund: Report and Block for member messages (App Review guideline 1.2).

mock.module("../MessagingBaseController.js", {
  exports: {
    MessagingBaseController: class {
      json(obj: unknown, status: number) { return { obj, status }; }
      isAuthenticated(au?: { id?: string; churchId?: string }) { return !!(au && au.id && au.churchId); }
      // Members read their own groups' chat; nothing else matters for these tests.
      async canReadConversation(au: AuthenticatedUser, conv: Conversation) {
        return !!conv && conv.churchId === au.churchId && (conv.contentType !== "group" || !!au.groupIds?.includes(conv.contentId));
      }
    }
  }
});
const DeliveryHelper = { sendConversationMessages: mock.fn() };
mock.module("../../helpers/DeliveryHelper.js", { exports: { DeliveryHelper } });
const notifyStaff = mock.fn(async (): Promise<void> => undefined);
mock.module("../../helpers/ModerationHelper.js", {
  exports: {
    ModerationHelper: {
      notifyStaff,
      isReason: (r: unknown) => ["harassment", "inappropriate", "spam", "other"].includes(r as string),
      reasonWords: (r: string) => r,
      cleanNote: (n: unknown) => (typeof n === "string" && n.trim() ? n.trim().slice(0, 500) : null)
    }
  }
});
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { content: { edit: "contentEdit" } } } });
mock.module("../../../../shared/modules/MembershipModuleGateway.js", {
  exports: {
    getMembershipModuleGateway: () => ({
      loadPeople: async (_c: string, ids: string[]) => ids.map((id) => ({ id, displayName: "Name " + id })),
      loadGroup: async (_c: string, id: string) => ({ id, name: "Youth" }),
      loadPerson: async (_c: string, id: string) => (id === "ghost" ? null : { id })
    })
  }
});

const { MessageReportController } = await import("../MessageReportController.js");
const { PersonBlockController } = await import("../PersonBlockController.js");

interface JsonStub { obj?: { error?: string }; status?: number }
const res = {} as Response;
const groupConv: Conversation = { id: "conv1", churchId: "c1", contentType: "group", contentId: "g1" };
const theirMessage: Message = { id: "m1", churchId: "c1", conversationId: "conv1", personId: "p2", displayName: "Sam", content: "hello", timeSent: new Date("2026-12-14T10:00:00Z") };

function user(opts: { personId?: string; groupIds?: string[]; access?: string[] } = {}) {
  return { id: "u1", churchId: "c1", personId: opts.personId ?? "p1", groupIds: opts.groupIds ?? ["g1"], checkAccess: (perm: unknown) => (opts.access ?? []).includes(perm as string) } as unknown as AuthenticatedUser;
}

function reportController(au: AuthenticatedUser, opts: { message?: Message; existing?: MessageReport | null; report?: MessageReport | null; conversation?: Message[] } = {}) {
  const repos = {
    message: {
      loadById: mock.fn(async () => (opts.message === undefined ? theirMessage : opts.message)),
      loadForConversation: mock.fn(async () => opts.conversation ?? []),
      convertAllToModel: (m: Message[]) => m,
      delete: mock.fn(async (): Promise<void> => undefined)
    },
    conversation: { loadById: mock.fn(async () => groupConv), convertToModel: (c: Conversation) => c, updateStats: mock.fn(async (): Promise<void> => undefined) },
    messageReport: {
      loadForReporter: mock.fn(async () => opts.existing ?? null),
      create: mock.fn(async (r: MessageReport) => ({ ...r, id: "r1", status: "open" })),
      loadById: mock.fn(async () => (opts.report === undefined ? { id: "r1", churchId: "c1", messageId: "m1", conversationId: "conv1", contentType: "group", contentId: "g1", reportedByPersonId: "p1", reportedPersonId: "p2", reason: "spam", status: "open" } : opts.report)),
      loadForChurch: mock.fn(async () => [{ id: "r1", churchId: "c1", messageId: "m1", contentType: "group", contentId: "g1", reportedByPersonId: "p1", reportedPersonId: "p2", reason: "spam", status: "open" }]),
      countOpen: mock.fn(async () => 3),
      resolve: mock.fn(async (): Promise<void> => undefined),
      resolveForMessage: mock.fn(async (): Promise<void> => undefined)
    }
  };
  const controller = new MessageReportController();
  Object.assign(controller, { repos, actionWrapper: (_q: Request, _r: Response, action: (a: AuthenticatedUser) => unknown) => action(au) });
  return { controller, repos };
}

const body = (b: object) => ({ body: b, query: {} }) as unknown as Request;

beforeEach(() => {
  DeliveryHelper.sendConversationMessages = mock.fn();
  notifyStaff.mock.resetCalls();
});

describe("Reporting a message", () => {
  it("saves a report with a copy of the message and tells the staff", async () => {
    const { controller, repos } = reportController(user());
    const result = await controller.report(body({ messageId: "m1", reason: "harassment", note: "  keeps doing it  " }), res) as { id: string; status: string };
    assert.deepEqual(result, { id: "r1", status: "open" });
    const saved = repos.messageReport.create.mock.calls[0].arguments[0] as MessageReport;
    assert.equal(saved.reportedPersonId, "p2");
    assert.equal(saved.reportedByPersonId, "p1");
    assert.equal(saved.messageContent, "hello");
    assert.equal(saved.note, "keeps doing it");
    assert.equal(saved.contentId, "g1");
    assert.equal(notifyStaff.mock.callCount(), 1);
  });

  it("refuses a reason outside the list", async () => {
    const { controller, repos } = reportController(user());
    const result = await controller.report(body({ messageId: "m1", reason: "boring" }), res) as JsonStub;
    assert.equal(result.status, 400);
    assert.equal(repos.messageReport.create.mock.callCount(), 0);
  });

  it("refuses your own message", async () => {
    const { controller } = reportController(user({ personId: "p2" }));
    const result = await controller.report(body({ messageId: "m1", reason: "spam" }), res) as JsonStub;
    assert.equal(result.status, 400);
  });

  it("answers not found for a message in a chat you can't read", async () => {
    const { controller, repos } = reportController(user({ groupIds: ["other"] }));
    const result = await controller.report(body({ messageId: "m1", reason: "spam" }), res) as JsonStub;
    assert.equal(result.status, 404);
    assert.equal(repos.messageReport.create.mock.callCount(), 0);
  });

  it("finds the first report on a second tap instead of telling staff again", async () => {
    const { controller, repos } = reportController(user(), { existing: { id: "r0", status: "open" } });
    const result = await controller.report(body({ messageId: "m1", reason: "spam" }), res) as { id: string; alreadyReported: boolean };
    assert.equal(result.id, "r0");
    assert.equal(result.alreadyReported, true);
    assert.equal(repos.messageReport.create.mock.callCount(), 0);
    assert.equal(notifyStaff.mock.callCount(), 0);
  });

  it("needs a signed-in person", async () => {
    const { controller } = reportController({ id: "", churchId: "", checkAccess: () => false } as unknown as AuthenticatedUser);
    const result = await controller.report(body({ messageId: "m1", reason: "spam" }), res) as JsonStub;
    assert.equal(result.status, 401);
  });
});

describe("Staff acting on reports", () => {
  const staff = () => user({ personId: "s1", access: ["contentEdit"] });

  for (const [name, call] of [
    ["list", (c: InstanceType<typeof MessageReportController>) => c.list(body({}), res)],
    ["count", (c: InstanceType<typeof MessageReportController>) => c.count(body({}), res)],
    ["get", (c: InstanceType<typeof MessageReportController>) => c.get("r1", body({}), res)],
    ["remove", (c: InstanceType<typeof MessageReportController>) => c.remove("r1", body({}), res)],
    ["dismiss", (c: InstanceType<typeof MessageReportController>) => c.dismiss("r1", body({}), res)]
  ] as const) {
    it(`${name} is refused to a member without Content / Edit`, async () => {
      const { controller, repos } = reportController(user());
      const result = await call(controller) as JsonStub;
      assert.equal(result.status, 401);
      assert.equal(repos.message.delete.mock.callCount(), 0);
      assert.equal(repos.messageReport.resolve.mock.callCount(), 0);
    });
  }

  it("lists reports with names and the group", async () => {
    const { controller } = reportController(staff());
    const list = await controller.list(body({}), res) as Array<{ reportedByName: string; reportedName: string; groupName: string; groupId: string }>;
    assert.equal(list[0].reportedByName, "Name p1");
    assert.equal(list[0].reportedName, "Name p2");
    assert.equal(list[0].groupName, "Youth");
    assert.equal(list[0].groupId, "g1");
  });

  it("counts open reports", async () => {
    const { controller } = reportController(staff());
    assert.deepEqual(await controller.count(body({}), res), { open: 3 });
  });

  it("shows up to five messages either side of the reported one", async () => {
    const conversation = Array.from({ length: 20 }, (_, i) => ({ id: i === 10 ? "m1" : "x" + i, conversationId: "conv1", content: "msg" + i }));
    const { controller } = reportController(staff(), { conversation });
    const result = await controller.get("r1", body({}), res) as { context: Message[]; messageExists: boolean };
    assert.equal(result.messageExists, true);
    assert.equal(result.context.length, 11);
    assert.equal(result.context[5].id, "m1");
  });

  it("removes the message for everyone and closes its reports", async () => {
    const { controller, repos } = reportController(staff());
    const result = await controller.remove("r1", body({}), res) as { status: string; messageRemoved: boolean };
    assert.equal(result.status, "removed");
    assert.equal(result.messageRemoved, true);
    assert.deepEqual(repos.message.delete.mock.calls[0].arguments, ["c1", "m1"]);
    assert.deepEqual(repos.messageReport.resolveForMessage.mock.calls[0].arguments, ["c1", "m1", "removed", "s1"]);
    const sent = DeliveryHelper.sendConversationMessages.mock.calls[0].arguments[0] as { action: string; data: { id: string } };
    assert.equal(sent.action, "deleteMessage");
    assert.equal(sent.data.id, "m1");
  });

  it("still closes the report when the message is already gone", async () => {
    const { controller, repos } = reportController(staff(), { message: {} });
    const result = await controller.remove("r1", body({}), res) as { messageRemoved: boolean };
    assert.equal(result.messageRemoved, false);
    assert.equal(repos.message.delete.mock.callCount(), 0);
    assert.equal(repos.messageReport.resolve.mock.callCount(), 1);
  });

  it("dismisses a report and leaves the message", async () => {
    const { controller, repos } = reportController(staff());
    const result = await controller.dismiss("r1", body({}), res) as { status: string };
    assert.equal(result.status, "dismissed");
    assert.equal(repos.message.delete.mock.callCount(), 0);
    assert.deepEqual(repos.messageReport.resolve.mock.calls[0].arguments, ["c1", "r1", "dismissed", "s1"]);
  });

  it("answers 404 for a report in another church or one that doesn't exist", async () => {
    const { controller } = reportController(staff(), { report: null });
    const result = await controller.dismiss("nope", body({}), res) as JsonStub;
    assert.equal(result.status, 404);
  });
});

describe("Blocking people", () => {
  function blockController(au: AuthenticatedUser) {
    const repos = {
      personBlock: {
        loadForPerson: mock.fn(async () => [{ blockedPersonId: "p2", dateCreated: new Date() }]),
        block: mock.fn(async () => ({})),
        unblock: mock.fn(async (): Promise<void> => undefined)
      }
    };
    const controller = new PersonBlockController();
    Object.assign(controller, { repos, actionWrapper: (_q: Request, _r: Response, action: (a: AuthenticatedUser) => unknown) => action(au) });
    return { controller, repos };
  }

  it("blocks someone", async () => {
    const { controller, repos } = blockController(user());
    assert.deepEqual(await controller.block(body({ personId: "p2" }), res), { personId: "p2", blocked: true });
    assert.deepEqual(repos.personBlock.block.mock.calls[0].arguments, ["c1", "p1", "p2"]);
  });

  it("won't block yourself", async () => {
    const { controller } = blockController(user());
    const result = await controller.block(body({ personId: "p1" }), res) as JsonStub;
    assert.equal(result.status, 400);
  });

  it("won't block a person who isn't in the church", async () => {
    const { controller, repos } = blockController(user());
    const result = await controller.block(body({ personId: "ghost" }), res) as JsonStub;
    assert.equal(result.status, 404);
    assert.equal(repos.personBlock.block.mock.callCount(), 0);
  });

  it("lists my blocks with names", async () => {
    const { controller } = blockController(user());
    const list = await controller.mine(body({}), res) as Array<{ personId: string; name: string }>;
    assert.equal(list[0].personId, "p2");
    assert.equal(list[0].name, "Name p2");
  });

  it("unblocks", async () => {
    const { controller, repos } = blockController(user());
    assert.deepEqual(await controller.unblock("p2", body({}), res), { personId: "p2", blocked: false });
    assert.deepEqual(repos.personBlock.unblock.mock.calls[0].arguments, ["c1", "p1", "p2"]);
  });

  it("needs a signed-in person", async () => {
    const { controller, repos } = blockController({ id: "", churchId: "", checkAccess: () => false } as unknown as AuthenticatedUser);
    const result = await controller.block(body({ personId: "p2" }), res) as JsonStub;
    assert.equal(result.status, 401);
    assert.equal(repos.personBlock.block.mock.callCount(), 0);
  });
});
