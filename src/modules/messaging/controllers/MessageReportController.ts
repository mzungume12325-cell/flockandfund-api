import { controller, httpGet, httpPost, requestParam } from "inversify-express-utils";
import express from "express";
import { AuthenticatedUser } from "@churchapps/apihelper";
import { MessagingBaseController } from "./MessagingBaseController.js";
import { Message, MessageReport } from "../models/index.js";
import { DeliveryHelper } from "../helpers/DeliveryHelper.js";
import { ModerationHelper } from "../helpers/ModerationHelper.js";
import { Permissions } from "../../../shared/helpers/Permissions.js";

interface ReportBody { messageId?: string; reason?: string; note?: string }

// Flock & Fund: members report a message; church staff act on it (App Review guideline 1.2).
// Staff here means Content / Edit, the permission chat moderation already uses: whoever holds it may delete any
// message in any conversation (MessageController.canModerate), so the same people review reports.
@controller("/messaging/reports")
export class MessageReportController extends MessagingBaseController {
  // A member reports someone else's message in a conversation they can read. Reporting twice finds the first report.
  @httpPost("/")
  public async report(req: express.Request<{}, {}, ReportBody>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!this.isAuthenticated(au) || !au.personId) return this.json({ error: "Sign in to report a message" }, 401);
      const { messageId, reason } = req.body || {};
      if (!messageId || typeof messageId !== "string") return this.json({ error: "messageId is required" }, 400);
      if (!ModerationHelper.isReason(reason)) return this.json({ error: "Pick a reason" }, 400);
      const message: Message = await this.repos.message.loadById(au.churchId, messageId);
      if (!message?.id) return this.json({ error: "Message not found" }, 404);
      const conv = this.repos.conversation.convertToModel(await this.repos.conversation.loadById(au.churchId, message.conversationId));
      if (!conv?.id || !(await this.canReadConversation(au, conv))) return this.json({ error: "Message not found" }, 404);
      if (message.personId && message.personId === au.personId) return this.json({ error: "You can't report your own message" }, 400);

      const existing = await this.repos.messageReport.loadForReporter(au.churchId, messageId, au.personId);
      if (existing) return { id: existing.id, status: existing.status, alreadyReported: true };

      const report = await this.repos.messageReport.create({
        churchId: au.churchId,
        messageId,
        conversationId: conv.id,
        contentType: conv.contentType,
        contentId: conv.contentId,
        reportedPersonId: message.personId || null,
        reportedDisplayName: message.displayName || null,
        reportedByPersonId: au.personId,
        reason,
        note: ModerationHelper.cleanNote(req.body?.note),
        messageContent: message.content ?? null,
        messageTimeSent: message.timeSent ?? null
      });
      await ModerationHelper.notifyStaff(report);
      return { id: report.id, status: report.status };
    });
  }

  @httpGet("/count")
  public async count(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!this.canReviewReports(au)) return this.json({}, 401);
      return { open: await this.repos.messageReport.countOpen(au.churchId) };
    });
  }

  // ?status=open|dismissed|removed, or all of them without it.
  @httpGet("/")
  public async list(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!this.canReviewReports(au)) return this.json({}, 401);
      const status = typeof req.query.status === "string" && ["open", "dismissed", "removed"].includes(req.query.status) ? req.query.status : undefined;
      const reports = await this.repos.messageReport.loadForChurch(au.churchId, status);
      return this.withNames(au.churchId, reports);
    });
  }

  // One report with the conversation around the message (up to five before and after), while it still exists.
  @httpGet("/:id")
  public async get(@requestParam("id") id: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!this.canReviewReports(au)) return this.json({}, 401);
      const report = await this.repos.messageReport.loadById(au.churchId, id);
      if (!report) return this.json({ error: "Report not found" }, 404);
      const [named] = await this.withNames(au.churchId, [report]);
      let context: Message[] = [];
      const message = await this.repos.message.loadById(au.churchId, report.messageId);
      if (message?.id && report.conversationId) {
        const all = this.repos.message.convertAllToModel(await this.repos.message.loadForConversation(au.churchId, report.conversationId))
          .filter((m) => m.messageType !== "subscription");
        const at = all.findIndex((m) => m.id === report.messageId);
        if (at >= 0) context = all.slice(Math.max(0, at - 5), at + 6);
      }
      return { ...named, messageExists: !!message?.id, context };
    });
  }

  // Removes the message for everyone and closes every open report of it. The report keeps its copy of the text.
  @httpPost("/:id/remove")
  public async remove(@requestParam("id") id: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!this.canReviewReports(au)) return this.json({}, 401);
      const report = await this.repos.messageReport.loadById(au.churchId, id);
      if (!report) return this.json({ error: "Report not found" }, 404);
      const message = await this.repos.message.loadById(au.churchId, report.messageId);
      if (message?.id) {
        await this.repos.message.delete(au.churchId, message.id);
        await this.repos.conversation.updateStats(message.conversationId);
        await DeliveryHelper.sendConversationMessages({ churchId: au.churchId, conversationId: message.conversationId, action: "deleteMessage", data: { id: message.id } });
      }
      await this.repos.messageReport.resolveForMessage(au.churchId, report.messageId, "removed", au.personId);
      await this.repos.messageReport.resolve(au.churchId, id, "removed", au.personId);
      return { id, status: "removed", messageRemoved: !!message?.id };
    });
  }

  // Leaves the message where it is and closes this report.
  @httpPost("/:id/dismiss")
  public async dismiss(@requestParam("id") id: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!this.canReviewReports(au)) return this.json({}, 401);
      const report = await this.repos.messageReport.loadById(au.churchId, id);
      if (!report) return this.json({ error: "Report not found" }, 404);
      await this.repos.messageReport.resolve(au.churchId, id, "dismissed", au.personId);
      return { id, status: "dismissed" };
    });
  }

  private canReviewReports(au: AuthenticatedUser) {
    return this.isAuthenticated(au) && !!au.checkAccess(Permissions.content.edit);
  }

  // Adds who reported, who wrote it (the name on the message when the person is gone) and the group's name.
  private async withNames(churchId: string, reports: MessageReport[]) {
    if (reports.length === 0) return [];
    const { getMembershipModuleGateway } = await import("../../../shared/modules/MembershipModuleGateway.js");
    const gateway = getMembershipModuleGateway();
    const ids = new Set<string>();
    reports.forEach((r) => { if (r.reportedByPersonId) ids.add(r.reportedByPersonId); if (r.reportedPersonId) ids.add(r.reportedPersonId); if (r.resolvedByPersonId) ids.add(r.resolvedByPersonId); });
    const people = new Map((await gateway.loadPeople(churchId, [...ids])).map((p) => [p.id, p.displayName]));
    const groupIds = [...new Set(reports.filter((r) => r.contentType === "group" || r.contentType === "groupAnnouncement").map((r) => r.contentId).filter(Boolean))];
    const groups = new Map<string, string>();
    for (const gid of groupIds) {
      const g = await gateway.loadGroup(churchId, gid);
      if (g?.name) groups.set(gid, g.name);
    }
    return reports.map((r) => ({
      ...r,
      reportedByName: people.get(r.reportedByPersonId) || "",
      reportedName: (r.reportedPersonId && people.get(r.reportedPersonId)) || r.reportedDisplayName || "",
      resolvedByName: (r.resolvedByPersonId && people.get(r.resolvedByPersonId)) || "",
      groupId: r.contentType === "group" || r.contentType === "groupAnnouncement" ? r.contentId : null,
      groupName: (r.contentId && groups.get(r.contentId)) || "",
      reasonLabel: ModerationHelper.reasonWords(r.reason)
    }));
  }
}
