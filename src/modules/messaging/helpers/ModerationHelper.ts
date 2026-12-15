import { Environment } from "../../../shared/helpers/Environment.js";
import { Permissions } from "../../../shared/helpers/Permissions.js";
import { TransactionalEmailHelper } from "../../../shared/helpers/TransactionalEmailHelper.js";
import { MessageReport } from "../models/index.js";
import { NotificationHelper } from "./NotificationHelper.js";

// Flock & Fund: Report and Block for member messages (App Review guideline 1.2).
export const REPORT_REASONS = ["harassment", "inappropriate", "spam", "other"] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

const REASON_WORDS: Record<ReportReason, string> = {
  harassment: "Harassment or bullying",
  inappropriate: "Inappropriate or offensive",
  spam: "Spam",
  other: "Something else"
};

export class ModerationHelper {
  static isReason(value: unknown): value is ReportReason {
    return typeof value === "string" && (REPORT_REASONS as readonly string[]).includes(value);
  }

  static reasonWords(reason?: string) {
    return REASON_WORDS[reason as ReportReason] || REASON_WORDS.other;
  }

  static cleanNote(note: unknown): string | null {
    if (typeof note !== "string") return null;
    const trimmed = note.trim().slice(0, 500);
    return trimmed || null;
  }

  static adminLink(reportId?: string) {
    const root = (Environment.b1AdminRoot || "https://admin.flockandfund.com").replace(/\/$/, "");
    return `${root}/reported-messages${reportId ? "?report=" + encodeURIComponent(reportId) : ""}`;
  }

  // Who hears about a new report: everyone in the church who may moderate chat (Content / Edit). They get the
  // usual in-app notification, push and an email straight away, so a report is seen within the day.
  static async notifyStaff(report: MessageReport): Promise<void> {
    try {
      const { getMembershipModuleGateway } = await import("../../../shared/modules/MembershipModuleGateway.js");
      const staffIds = (await getMembershipModuleGateway().loadPersonIdsWithPermission(report.churchId, Permissions.content.edit.contentType, Permissions.content.edit.action))
        .filter((id) => id && id !== report.reportedByPersonId && id !== report.reportedPersonId);
      if (staffIds.length > 0) {
        const message = `A message was reported: ${ModerationHelper.reasonWords(report.reason)}`;
        await NotificationHelper.createNotifications(staffIds, report.churchId, "messageReport", report.id, message, ModerationHelper.adminLink(report.id), report.reportedByPersonId, {
          category: "tasks",
          emailImmediate: true,
          deliveryTitle: "A message was reported"
        });
      }
    } catch (e) {
      console.error("[moderation] staff notification failed", { churchId: report.churchId, reportId: report.id, error: (e as Error)?.message });
    }
    await ModerationHelper.notifyPlatform(report);
  }

  // A copy to our own support inbox, so we can step in when a church does not. Never to ChurchApps' address
  // (the sample .env still carries it) and never with the reporter's or sender's name: the report id is enough.
  static async notifyPlatform(report: MessageReport): Promise<void> {
    const to = (Environment.supportEmail || "").trim();
    if (!to || /churchapps\.org/i.test(to)) return;
    try {
      const subject = `Message reported (${ModerationHelper.reasonWords(report.reason)})`;
      const html = `<p>A member reported a message in church ${escapeHtml(report.churchId)}.</p>`
        + `<p>Reason: ${escapeHtml(ModerationHelper.reasonWords(report.reason))}<br/>Report: ${escapeHtml(report.id)}</p>`
        + `<p>The church's staff were told. If it is still open after 24 hours, follow it up.</p>`;
      await TransactionalEmailHelper.sendTransactional(to, to, "Flock & Fund", Environment.b1AdminRoot || "", subject, html);
    } catch (e) {
      console.error("[moderation] support email failed", { reportId: report.id, error: (e as Error)?.message });
    }
  }
}

function escapeHtml(value?: string | null) {
  return (value || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
