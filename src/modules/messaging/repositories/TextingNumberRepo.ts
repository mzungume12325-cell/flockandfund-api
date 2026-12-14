import { injectable } from "inversify";
import { sql } from "kysely";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { getDb } from "../db/index.js";
import { TextingNumber } from "../models/index.js";

@injectable()
export class TextingNumberRepo {
  public async loadByChurchId(churchId: string): Promise<TextingNumber | null> {
    return (await getDb().selectFrom("textingNumbers").selectAll().where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  // One row per church (unique index), so a second create for the same church fails instead of buying a second number.
  public async create(churchId: string): Promise<TextingNumber> {
    const model: TextingNumber = { id: UniqueIdHelper.shortId(), churchId, status: "starting" };
    await getDb().insertInto("textingNumbers").values({ id: model.id, churchId, status: "starting" }).execute();
    return model;
  }

  public async update(model: TextingNumber): Promise<TextingNumber> {
    await getDb().updateTable("textingNumbers").set({
      phoneNumber: model.phoneNumber ?? null,
      messagingProfileId: model.messagingProfileId ?? null,
      numberOrderId: model.numberOrderId ?? null,
      verificationId: model.verificationId ?? null,
      status: model.status,
      reason: model.reason ?? null,
      details: model.details ?? null,
      requestedAt: model.requestedAt ?? null,
      checkedAt: model.checkedAt ?? null
    }).where("id", "=", model.id).where("churchId", "=", model.churchId).execute();
    return model;
  }

  public async sentThisMonth(churchId: string): Promise<number> {
    const row = await getDb().selectFrom("sentTexts")
      .select(sql<number>`COALESCE(SUM(successCount), 0)`.as("n"))
      .where("churchId", "=", churchId)
      .where("timeSent", ">=", sql<Date>`DATE_FORMAT(NOW(), '%Y-%m-01')`)
      .executeTakeFirst();
    return Number(row?.n ?? 0);
  }
}
