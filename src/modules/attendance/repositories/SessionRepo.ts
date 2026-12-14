import { injectable } from "inversify";
import { sql } from "kysely";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { DateHelper } from "../../../shared/helpers/DateHelper.js";
import { getDb } from "../db/index.js";
import { Session } from "../models/index.js";

@injectable()
export class SessionRepo {
  public async save(model: Session) {
    return model.id ? this.update(model) : this.create(model);
  }

  private async create(session: Session): Promise<Session> {
    session.id = UniqueIdHelper.shortId();
    const sessionDate = DateHelper.toMysqlDateOnly(session.sessionDate);
    await getDb().insertInto("sessions").values({
      id: session.id,
      churchId: session.churchId,
      groupId: session.groupId,
      serviceTimeId: session.serviceTimeId,
      sessionDate: sessionDate,
      notes: session.notes
    }).execute();
    return session;
  }

  private async update(session: Session): Promise<Session> {
    const sessionDate = DateHelper.toMysqlDateOnly(session.sessionDate);
    await getDb().updateTable("sessions").set({
      groupId: session.groupId,
      serviceTimeId: session.serviceTimeId,
      sessionDate: sessionDate,
      notes: session.notes
    }).where("id", "=", session.id)
      .where("churchId", "=", session.churchId)
      .execute();
    return session;
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("sessions").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async load(churchId: string, id: string) {
    return (await getDb().selectFrom("sessions").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadAll(churchId: string) {
    return getDb().selectFrom("sessions").selectAll().where("churchId", "=", churchId).orderBy("sessionDate", "desc").execute();
  }

  public async loadByIds(churchId: string, ids: string[]) {
    if (ids.length === 0) return [];
    return getDb().selectFrom("sessions").selectAll().where("churchId", "=", churchId).where("id", "in", ids).execute();
  }

  public async loadByGroupServiceTimeDate(churchId: string, groupId: string, serviceTimeId: string, sessionDate: Date) {
    const sessDate = DateHelper.toMysqlDateOnly(sessionDate);
    const row = await sql<Session>`SELECT * FROM sessions WHERE churchId=${churchId} AND groupId = ${groupId} AND serviceTimeId = ${serviceTimeId} AND sessionDate = ${sessDate}`.execute(getDb());
    return row.rows.length > 0 ? this.rowToModel(row.rows[0]) : null;
  }

  // A group's own meeting on one day (no service time), which is what the weekly check-in files people under.
  public async loadGroupMeeting(churchId: string, groupId: string, day: string) {
    const row = await sql<Session>`SELECT * FROM sessions WHERE churchId=${churchId} AND groupId=${groupId} AND serviceTimeId IS NULL AND sessionDate=${day} ORDER BY id LIMIT 1`.execute(getDb());
    return row.rows.length > 0 ? this.rowToModel(row.rows[0]) : null;
  }

  // The group's meetings between two days, with how many are checked in and whether this person is one of them.
  public async loadWeekForPerson(churchId: string, groupId: string, from: string, to: string, personId: string) {
    const rows = await sql<{ id: string; sessionDate: Date; visitCount: number | string; mine: number | string }>`SELECT s.id, s.sessionDate, (SELECT COUNT(*) FROM visitSessions vs WHERE vs.churchId=s.churchId AND vs.sessionId=s.id) AS visitCount, (SELECT COUNT(*) FROM visitSessions vs INNER JOIN visits v ON v.id=vs.visitId AND v.churchId=vs.churchId WHERE vs.churchId=s.churchId AND vs.sessionId=s.id AND v.personId=${personId}) AS mine FROM sessions s WHERE s.churchId=${churchId} AND s.groupId=${groupId} AND s.serviceTimeId IS NULL AND s.sessionDate BETWEEN ${from} AND ${to} ORDER BY s.sessionDate DESC`.execute(getDb());
    return rows.rows;
  }

  public async loadByGroupIdWithNames(churchId: string, groupId: string) {
    const rows = await sql<Session>`select s.id, s.groupId, s.serviceTimeId, s.sessionDate, s.notes, (SELECT COUNT(*) FROM visitSessions vs WHERE vs.churchId=s.churchId AND vs.sessionId=s.id) AS visitCount, CASE WHEN st.name IS NULL THEN DATE_FORMAT(sessionDate, '%m/%d/%Y') ELSE concat(DATE_FORMAT(sessionDate, '%m/%d/%Y'), ' - ', st.name) END AS displayName FROM sessions s LEFT OUTER JOIN serviceTimes st on st.id = s.serviceTimeId WHERE s.churchId=${churchId} AND s.groupId=${groupId} ORDER by s.sessionDate desc`.execute(getDb());
    return rows.rows;
  }

  public convertToModel(_churchId: string, data: Session) {
    return data ? this.rowToModel(data) : data;
  }

  public convertAllToModel(_churchId: string, data: Session[]): Session[] {
    return data.map((row) => this.rowToModel(row));
  }

  protected rowToModel(data: Session): Session {
    const result: Session = {
      id: data.id,
      groupId: data.groupId,
      serviceTimeId: data.serviceTimeId,
      sessionDate: data.sessionDate,
      notes: data.notes,
      displayName: data.displayName,
      visitCount: data.visitCount === undefined ? undefined : Number(data.visitCount)
    };
    return result;
  }
}
