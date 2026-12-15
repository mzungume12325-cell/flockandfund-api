import { injectable } from "inversify";
import { sql } from "kysely";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { getDb } from "../db/index.js";
import { MessageReport } from "../models/index.js";

@injectable()
export class MessageReportRepo {
  public async create(model: MessageReport): Promise<MessageReport> {
    model.id = UniqueIdHelper.shortId();
    model.status = "open";
    await getDb().insertInto("messageReports").values({
      id: model.id,
      churchId: model.churchId,
      messageId: model.messageId,
      conversationId: model.conversationId ?? null,
      contentType: model.contentType ?? null,
      contentId: model.contentId ?? null,
      reportedPersonId: model.reportedPersonId ?? null,
      reportedDisplayName: model.reportedDisplayName ?? null,
      reportedByPersonId: model.reportedByPersonId,
      reason: model.reason,
      note: model.note ?? null,
      messageContent: model.messageContent ?? null,
      messageTimeSent: model.messageTimeSent ?? null,
      status: "open",
      dateCreated: sql<Date>`NOW()`
    }).execute();
    return model;
  }

  public async loadById(churchId: string, id: string): Promise<MessageReport | null> {
    return (await getDb().selectFrom("messageReports").selectAll().where("churchId", "=", churchId).where("id", "=", id).executeTakeFirst()) ?? null;
  }

  // One report per person per message: a second tap finds the first.
  public async loadForReporter(churchId: string, messageId: string, personId: string): Promise<MessageReport | null> {
    return (await getDb().selectFrom("messageReports").selectAll()
      .where("churchId", "=", churchId).where("messageId", "=", messageId).where("reportedByPersonId", "=", personId)
      .executeTakeFirst()) ?? null;
  }

  // Open first, newest first within each status.
  public async loadForChurch(churchId: string, status?: string): Promise<MessageReport[]> {
    let q = getDb().selectFrom("messageReports").selectAll().where("churchId", "=", churchId);
    if (status) q = q.where("status", "=", status);
    return q.orderBy(sql`status = 'open'`, "desc").orderBy("dateCreated", "desc").limit(200).execute();
  }

  public async countOpen(churchId: string): Promise<number> {
    const row = await getDb().selectFrom("messageReports").select(sql<number>`COUNT(*)`.as("n"))
      .where("churchId", "=", churchId).where("status", "=", "open").executeTakeFirst();
    return Number(row?.n ?? 0);
  }

  // Closing one report closes every open report of the same message, so staff never act twice.
  public async resolveForMessage(churchId: string, messageId: string, status: string, personId: string): Promise<void> {
    await getDb().updateTable("messageReports").set({ status, resolvedByPersonId: personId, resolvedAt: sql<Date>`NOW()` })
      .where("churchId", "=", churchId).where("messageId", "=", messageId).where("status", "=", "open").execute();
  }

  public async resolve(churchId: string, id: string, status: string, personId: string): Promise<void> {
    await getDb().updateTable("messageReports").set({ status, resolvedByPersonId: personId, resolvedAt: sql<Date>`NOW()` })
      .where("churchId", "=", churchId).where("id", "=", id).execute();
  }

  public async delete(churchId: string, id: string): Promise<void> {
    await getDb().deleteFrom("messageReports").where("churchId", "=", churchId).where("id", "=", id).execute();
  }
}
