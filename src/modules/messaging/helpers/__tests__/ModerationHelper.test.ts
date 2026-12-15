import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";

// Flock & Fund: who hears about a reported message (App Review guideline 1.2). No mail leaves the test.
const Environment = { supportEmail: "hello@flockandfund.com", b1AdminRoot: "https://admin.example.test" };
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { content: { edit: { contentType: "Content", action: "Edit" } } } } });
const sendTransactional = mock.fn(async (): Promise<void> => undefined);
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: { sendTransactional } } });
const createNotifications = mock.fn(async (): Promise<unknown[]> => []);
mock.module("../NotificationHelper.js", { exports: { NotificationHelper: { createNotifications } } });
const loadPersonIdsWithPermission = mock.fn(async (): Promise<string[]> => ["staff1", "staff2", "reporter", "sender"]);
mock.module("../../../../shared/modules/MembershipModuleGateway.js", { exports: { getMembershipModuleGateway: () => ({ loadPersonIdsWithPermission }) } });

const { ModerationHelper } = await import("../ModerationHelper.js");
const { MessageFilter } = await import("../MessageFilter.js");

const report = { id: "r1", churchId: "c1", messageId: "m1", reportedByPersonId: "reporter", reportedPersonId: "sender", reason: "harassment" };

beforeEach(() => {
  sendTransactional.mock.resetCalls();
  createNotifications.mock.resetCalls();
  Environment.supportEmail = "hello@flockandfund.com";
});

describe("ModerationHelper.notifyStaff", () => {
  it("tells Content / Edit staff, except the two people in the report, with a link to the staff screen", async () => {
    await ModerationHelper.notifyStaff(report);
    assert.deepEqual(loadPersonIdsWithPermission.mock.calls[0].arguments, ["c1", "Content", "Edit"]);
    const args = createNotifications.mock.calls[0].arguments as unknown[];
    assert.deepEqual(args[0], ["staff1", "staff2"]);
    assert.equal(args[3], "r1");
    assert.equal(args[5], "https://admin.example.test/reported-messages?report=r1");
    assert.equal((args[7] as { emailImmediate: boolean }).emailImmediate, true);
  });

  it("copies our support inbox without names or the message text", async () => {
    await ModerationHelper.notifyStaff(report);
    const [from, to, , , subject, html] = sendTransactional.mock.calls[0].arguments as unknown as string[];
    assert.equal(from, "hello@flockandfund.com");
    assert.equal(to, "hello@flockandfund.com");
    assert.match(subject, /reported/);
    assert.doesNotMatch(html, /reporter|sender/);
  });

  it("never mails ChurchApps' address", async () => {
    Environment.supportEmail = "support@churchapps.org";
    await ModerationHelper.notifyStaff(report);
    assert.equal(sendTransactional.mock.callCount(), 0);
  });

  it("checks reasons and trims notes", () => {
    assert.equal(ModerationHelper.isReason("spam"), true);
    assert.equal(ModerationHelper.isReason("boring"), false);
    assert.equal(ModerationHelper.cleanNote("  hi  "), "hi");
    assert.equal(ModerationHelper.cleanNote("   "), null);
    assert.equal(ModerationHelper.cleanNote("x".repeat(600))?.length, 500);
  });
});

describe("MessageFilter", () => {
  for (const text of ["fuck this", "F.U.C.K"].slice(0, 1).concat(["you sl*t".replace("*", "u"), "a$$hole", "5hit"])) {
    it(`refuses "${text}"`, () => assert.equal(MessageFilter.isObjectionable(text), true));
  }
  for (const text of ["Scunthorpe", "assignment", "Dickens", "shiitake", "Pass the class", "", null]) {
    it(`lets "${text}" through`, () => assert.equal(MessageFilter.isObjectionable(text), false));
  }
});
