import { Notification } from "../../messaging/models/Notification.js";
import { getMembershipModuleGateway, getMessagingModuleGateway } from "../../../shared/modules/index.js";
import { RepoManager } from "../../../shared/infrastructure/RepoManager.js";
import { KyselyPool } from "../../../shared/infrastructure/KyselyPool.js";
import { CalendarHelper } from "../../content/helpers/CalendarHelper.js";
import { RecurrenceHelper } from "../../content/helpers/RecurrenceHelper.js";
import { ChurchClock } from "../../../shared/helpers/ChurchClock.js";
import { AppUrlHelper } from "../../../shared/helpers/AppUrlHelper.js";
import type { Repos as MembershipRepos } from "../../membership/repositories/index.js";
import type { Repos as ContentRepos } from "../../content/repositories/index.js";
import type { AttendanceDatabase } from "../../attendance/db/DatabaseTypes.js";
import type { Event } from "../../content/models/index.js";

// Event rows always have start/end set; the model marks them optional.
type ScheduledEvent = Event & { start: Date; end: Date };

export class AutomationHelper {
  private static subdomainCache: { [key: string]: string } = {};

  private static async getSubDomain(churchId: string): Promise<string | undefined> {
    let subDomain = this.subdomainCache[churchId];
    if (!subDomain) {
      const church = await getMembershipModuleGateway().loadChurch(churchId);
      subDomain = church?.subDomain;
      if (subDomain) this.subdomainCache[churchId] = subDomain;
    }
    return subDomain;
  }

  // Midnight job: for groups with attendanceReminders on, if a group event
  // occurred yesterday but no attendance session was recorded, nudge the leaders.
  // "Yesterday" is the church's last finished day. The job runs at 05:00 UTC, 11 PM or midnight in Chicago depending on
  // the season, so a day in its last four hours counts as finished: each day is checked once, across clock changes too.
  public static async remindGroupAttendance(now: Date = new Date()): Promise<number> {
    const membershipRepos = await RepoManager.getRepos<MembershipRepos>("membership");
    const contentRepos = await RepoManager.getRepos<ContentRepos>("content");
    const attendanceDb = KyselyPool.getDb<AttendanceDatabase>("attendance");

    const groups = await membershipRepos.group.loadAttendanceReminderGroups();
    const notifications: Notification[] = [];
    const zones = new Map<string, string>();

    for (const group of groups) {
      try {
        if (!zones.has(group.churchId)) zones.set(group.churchId, await ChurchClock.zone(group.churchId));
        const zone = zones.get(group.churchId);
        const day = ChurchClock.addDays(ChurchClock.day(zone, new Date(now.getTime() + 4 * 60 * 60 * 1000)), -1);
        const nextDay = ChurchClock.addDays(day, 1);
        const dayStart = ChurchClock.instant(zone, day);
        const dayEnd = ChurchClock.instant(zone, nextDay);
        const events = (await contentRepos.event.loadForGroup(group.churchId, group.id)) as ScheduledEvent[];
        if (!events?.length) continue;
        await CalendarHelper.addExceptionDates(events, contentRepos);
        // A meeting belongs to the day it starts on; one that runs past midnight must not be asked about twice.
        const metYesterday = events.some((ev) => RecurrenceHelper.getOccurrences(ev, dayStart, dayEnd, 5, zone).some((o) => o.start >= dayStart && o.start < dayEnd));
        if (!metYesterday) continue;

        const sessions = await attendanceDb.selectFrom("sessions").select("id")
          .where("churchId", "=", group.churchId)
          .where("groupId", "=", group.id)
          .where("sessionDate", ">=", ChurchClock.asDate(day))
          .where("sessionDate", "<", ChurchClock.asDate(nextDay))
          .execute();
        if (sessions.length > 0) continue;

        const leaders = await membershipRepos.groupMember.loadLeadersForGroup(group.churchId, group.id);
        const leaderIds = leaders.map((l) => l.personId).filter(Boolean);
        if (!leaderIds.length) continue;

        const subDomain = await this.getSubDomain(group.churchId);
        const dateStr = ChurchClock.asDate(day).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" });
        for (const personId of leaderIds) {
          notifications.push({
            churchId: group.churchId,
            personId,
            contentType: "group",
            contentId: group.id,
            timeSent: new Date(),
            isNew: true,
            message: `Reminder: attendance hasn't been recorded for ${group.name} (${dateStr})`,
            link: subDomain ? AppUrlHelper.b1AppUrl(subDomain) + `/mobile/groups/${group.id}` : undefined
          });
        }
      } catch (e) {
        console.error(`[remindGroupAttendance] Failed for group ${group.id}:`, e);
      }
    }

    if (notifications.length > 0) await getMessagingModuleGateway().createNotifications(notifications);
    console.log(`Sent ${notifications.length} group attendance reminder notifications`);
    return notifications.length;
  }
}
