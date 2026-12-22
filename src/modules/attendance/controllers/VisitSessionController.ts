import { controller, httpPost, httpGet, requestParam, httpDelete } from "inversify-express-utils";
import express from "express";
import axios from "axios";
import { AttendanceBaseController } from "./AttendanceBaseController.js";
import { VisitSession, Visit, Session, ServiceTime } from "../models/index.js";
import { Permissions, Environment } from "../../../shared/helpers/index.js";
import { ChurchClock } from "../../../shared/helpers/ChurchClock.js";
import { WebhookDispatcher } from "../../../shared/webhooks/index.js";
import { CheckedInByHelper } from "../helpers/CheckedInByHelper.js";
import { SelfCheckinHelper } from "../helpers/SelfCheckinHelper.js";

// The fields read from membership's /groupmembers/basic/:groupId response.
export interface GroupMemberBasic {
  personId: string;
  displayName: string;
}

// One row of the session CSV download: every group member, present or absent.
export interface SessionDownloadRow {
  id: string;
  personId: string;
  visitId: string;
  sessionDate: Date;
  personName: string;
  status: "present" | "absent";
  checkinTime: Date | null;
  checkoutTime: Date | null;
  checkedOutBy: string;
  checkedInBy: string;
  checkinType: string;
}

export function toSessionDownloadRow(member: GroupMemberBasic, session: Session, visitSession?: VisitSession): SessionDownloadRow {
  const visit = visitSession?.visit;
  return {
    id: visitSession?.id || "",
    personId: member.personId,
    visitId: visitSession?.visitId || "",
    sessionDate: session.sessionDate,
    personName: member.displayName,
    status: visitSession ? "present" : "absent",
    checkinTime: visit?.checkinTime || null,
    checkoutTime: visit?.checkoutTime || null,
    checkedOutBy: visit?.checkedOutBy || "",
    checkedInBy: visit?.checkedInBy || "",
    checkinType: visit?.checkinType || ""
  };
}

@controller("/attendance/visitsessions")
export class VisitSessionController extends AttendanceBaseController {
  @httpPost("/log")
  public async log(req: express.Request<{}, {}, Visit>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const sessionId = (req.body as Visit)?.visitSessions?.[0]?.sessionId;
      const personId = (req.body as Visit)?.personId;
      if (!sessionId || !personId) return this.json({ error: "personId and visitSessions[0].sessionId are required" }, 400);

      // Check if user is a leader of the group this session belongs to
      const session: Session = await this.repos.session.load(au.churchId, sessionId);
      const isGroupLeader = session?.groupId && au.leaderGroupIds?.includes(session.groupId);

      if (!au.checkAccess(Permissions.attendance.edit) && !isGroupLeader) return this.json({}, 401);
      else if (!session) return this.json({ error: "Session not found" }, 404);
      else {
        let newVisit = false;
        let visit: Visit = await this.repos.visit.loadForSessionPerson(au.churchId, sessionId, personId);
        if (visit == null) {
          visit = {
            addedBy: au.id,
            checkinTime: new Date(),
            churchId: au.churchId,
            personId,
            visitDate: session.sessionDate
          };

          if (session.serviceTimeId === null) visit.groupId = session.groupId;
          else {
            const st: ServiceTime = await this.repos.serviceTime.load(au.churchId, session.serviceTimeId);
            visit.serviceId = st?.serviceId;
          }
          visit = await this.repos.visit.save(visit);
          newVisit = true;
        }
        let existingSession: VisitSession = null;
        if (!newVisit) existingSession = await this.repos.visitSession.loadByVisitIdSessionId(au.churchId, visit.id, sessionId);
        if (existingSession == null) {
          const vs: VisitSession = { churchId: au.churchId, sessionId, visitId: visit.id };
          await this.repos.visitSession.save(vs);
          await WebhookDispatcher.emit(au.churchId, "attendance.recorded", { ...visit, visitSessions: [vs] });
        }
        return {};
      }
    });
  }

  // Weekly check-in. A member of a group that has it switched on marks themselves here for this week:
  // no attendance permission needed, and only ever for themselves.
  private async selfCheckinGate(au: { churchId: string; personId?: string; groupIds?: string[]; leaderGroupIds?: string[] }, groupId: string) {
    if (!groupId || !au.personId) return { status: 400, error: "groupId is required" };
    if (!au.groupIds?.includes(groupId) && !au.leaderGroupIds?.includes(groupId)) return { status: 401, error: "Not a member of this group" };
    // Lazy import: the gateway chain pulls in DB/env modules the unit-test harness doesn't stub.
    const { getMembershipModuleGateway } = await import("../../../shared/modules/MembershipModuleGateway.js");
    const group = await getMembershipModuleGateway().loadGroup(au.churchId, groupId);
    if (!group) return { status: 404, error: "Group not found" };
    return { status: 200, enabled: SelfCheckinHelper.isOn(group.selfCheckin) };
  }

  // The church's day, not the phone's or the server's: everyone in the group shares one week.
  private async churchDay(churchId: string) {
    return ChurchClock.day(await ChurchClock.zone(churchId));
  }

  private async selfCheckinStatus(churchId: string, groupId: string, personId: string, day: string, enabled: boolean) {
    const { from, to } = SelfCheckinHelper.week(day);
    const sessions = await this.repos.session.loadWeekForPerson(churchId, groupId, from, to, personId);
    const mine = sessions.find((s) => Number(s.mine) > 0);
    const latest = mine || sessions[0];
    return { enabled, checkedIn: !!mine, sessionId: latest?.id || null, sessionDate: latest?.sessionDate || null, count: latest ? Number(latest.visitCount) : 0, weekStart: from, weekEnd: to };
  }

  @httpGet("/self")
  public async getSelf(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const groupId = req.query.groupId?.toString() || "";
      const gate = await this.selfCheckinGate(au, groupId);
      if (gate.status !== 200) return this.json({ error: gate.error }, gate.status);
      return this.selfCheckinStatus(au.churchId, groupId, au.personId, await this.churchDay(au.churchId), !!gate.enabled);
    });
  }

  @httpPost("/self")
  public async postSelf(req: express.Request<{}, {}, { groupId?: string; date?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const groupId = req.body?.groupId || "";
      const gate = await this.selfCheckinGate(au, groupId);
      if (gate.status !== 200) return this.json({ error: gate.error }, gate.status);
      if (!gate.enabled) return this.json({ error: "Weekly check-in is off for this group" }, 403);
      const day = await this.churchDay(au.churchId);
      const before = await this.selfCheckinStatus(au.churchId, groupId, au.personId, day, true);
      if (before.checkedIn) return before;

      let session: Session = await this.repos.session.loadGroupMeeting(au.churchId, groupId, day);
      if (!session) {
        session = await this.repos.session.save({ churchId: au.churchId, groupId, sessionDate: day as unknown as Date });
        await WebhookDispatcher.emit(au.churchId, "session.created", session);
      }
      let visit: Visit = await this.repos.visit.loadForSessionPerson(au.churchId, session.id, au.personId);
      if (visit == null) visit = await this.repos.visit.save({ addedBy: au.id, checkinTime: new Date(), churchId: au.churchId, personId: au.personId, visitDate: day as unknown as Date, groupId });
      const existing = await this.repos.visitSession.loadByVisitIdSessionId(au.churchId, visit.id, session.id);
      if (existing == null) {
        const vs: VisitSession = { churchId: au.churchId, sessionId: session.id, visitId: visit.id };
        await this.repos.visitSession.save(vs);
        await WebhookDispatcher.emit(au.churchId, "attendance.recorded", { ...visit, visitSessions: [vs] });
      }
      return this.selfCheckinStatus(au.churchId, groupId, au.personId, day, true);
    });
  }

  // Undo: takes the member back out of this week's meeting. Works with the switch off too, so nobody is stuck.
  // authz-exempt: selfCheckinGate() checks group membership, and only au.personId's own check-in is removed
  @httpDelete("/self")
  public async deleteSelf(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const groupId = req.query.groupId?.toString() || "";
      const gate = await this.selfCheckinGate(au, groupId);
      if (gate.status !== 200) return this.json({ error: gate.error }, gate.status);
      const day = await this.churchDay(au.churchId);
      const { from, to } = SelfCheckinHelper.week(day);
      const sessions = await this.repos.session.loadWeekForPerson(au.churchId, groupId, from, to, au.personId);
      for (const s of sessions.filter((x) => Number(x.mine) > 0)) {
        const visit: Visit = await this.repos.visit.loadForSessionPerson(au.churchId, s.id, au.personId);
        if (visit === null) continue;
        const existing = await this.repos.visitSession.loadByVisitIdSessionId(au.churchId, visit.id, s.id);
        if (existing !== null) await this.repos.visitSession.delete(au.churchId, existing.id);
        const left: VisitSession[] = ((await this.repos.visitSession.loadByVisitId(au.churchId, visit.id)) as VisitSession[]) || [];
        if (left.length === 0) await this.repos.visit.delete(au.churchId, visit.id);
        // A meeting that only existed because of this check-in goes too, so leaders see no empty meeting.
        if (Number(s.visitCount) <= 1) {
          const meeting: Session = await this.repos.session.load(au.churchId, s.id);
          if (meeting && !meeting.notes) await this.repos.session.delete(au.churchId, s.id);
        }
      }
      return this.selfCheckinStatus(au.churchId, groupId, au.personId, day, !!gate.enabled);
    });
  }

  @httpGet("/download/:sessionId")
  public async download(@requestParam("sessionId") sessionId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.attendance.view)) return this.json([], 401);
      else {
        const result: SessionDownloadRow[] = [];
        const apiUrl = Environment.membershipApi;
        const visitSessions: VisitSession[] = ((await this.repos.visitSession.loadForSession(au.churchId, sessionId)) as VisitSession[]) || [];
        const session: Session = await this.repos.session.load(au.churchId, sessionId);

        if (visitSessions.length > 0 && session) {
          await CheckedInByHelper.attachNames(au.churchId, visitSessions.map((vs) => vs.visit));
          const url = apiUrl + `/groupmembers/basic/${session.groupId}`;
          const config = { headers: { Authorization: "Bearer " + au.jwt } };
          const groupMembers = (await axios.get<GroupMemberBasic[]>(url, config)).data;

          groupMembers?.forEach((member) => {
            const visitSession = visitSessions.find((vs) => vs.visit?.personId === member.personId);
            result.push(toSessionDownloadRow(member, session, visitSession));
          });
        }
        return result;
      }
    });
  }

  @httpGet("/:id")
  public async get(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.attendance.view)) return this.json([], 401);
      else {
        const data = await this.repos.visitSession.load(au.churchId, id);
        return this.repos.visitSession.convertToModel(au.churchId, data);
      }
    });
  }

  @httpGet("/")
  public async getAll(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const sessionId = req.query.sessionId === undefined ? "" : req.query.sessionId.toString();

      // Check if user is a leader of the group this session belongs to
      let isGroupLeader = false;
      if (sessionId !== "") {
        const session: Session = await this.repos.session.load(au.churchId, sessionId);
        isGroupLeader = session?.groupId && au.leaderGroupIds?.includes(session.groupId);
      }

      if (!au.checkAccess(Permissions.attendance.view) && !isGroupLeader) return this.json([], 401);
      else {
        if (sessionId !== "") {
          const visitSessions: VisitSession[] = (await this.repos.visitSession.loadForSession(au.churchId, sessionId)) || [];
          await CheckedInByHelper.attachNames(au.churchId, visitSessions.map((vs) => vs.visit));
          return visitSessions;
        } else {
          const data = await this.repos.visitSession.loadAll(au.churchId);
          return this.repos.visitSession.convertAllToModel(au.churchId, data) || [];
        }
      }
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, VisitSession[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.attendance.edit)) return this.json({}, 401);
      else {
        const promises: Promise<VisitSession>[] = [];
        req.body.forEach((visitsession) => {
          visitsession.churchId = au.churchId;
          promises.push(this.repos.visitSession.save(visitsession));
        });
        const data = await Promise.all(promises);
        return this.repos.visitSession.convertAllToModel(au.churchId, data);
      }
    });
  }

  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.attendance.edit)) return this.json({}, 401);
      else {
        await this.repos.visitSession.delete(au.churchId, id);
        return this.json({});
      }
    });
  }

  @httpDelete("/")
  public async deleteSessionPerson(@requestParam("id") _id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const personId = req.query.personId.toString();
      const sessionId = req.query.sessionId.toString();

      // Check if user is a leader of the group this session belongs to
      const session: Session = await this.repos.session.load(au.churchId, sessionId);
      const isGroupLeader = session?.groupId && au.leaderGroupIds?.includes(session.groupId);

      if (!au.checkAccess(Permissions.attendance.edit) && !isGroupLeader) return this.json({}, 401);
      else {
        const visit: Visit = await this.repos.visit.loadForSessionPerson(au.churchId, sessionId, personId);
        if (visit !== null) {
          const existingSession = await this.repos.visitSession.loadByVisitIdSessionId(au.churchId, visit.id, sessionId);
          if (existingSession !== null) await this.repos.visitSession.delete(au.churchId, existingSession.id);
          const visitSessions: VisitSession[] = ((await this.repos.visitSession.loadByVisitId(au.churchId, visit.id)) as VisitSession[]) || [];
          if (visitSessions.length === 0) await this.repos.visit.delete(au.churchId, visit.id);
        }
        return this.json({});
      }
    });
  }
}
