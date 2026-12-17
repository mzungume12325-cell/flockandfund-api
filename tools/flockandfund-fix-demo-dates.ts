// Flock & Fund one-off: the demo church Grace's dates (signed-in test, 2026-12-17).
//  - Church Info's Time Zone was blank while Grace's campus is America/Chicago: the church takes its first campus's zone.
//  - The demo seed put "next Sunday" on a Saturday (MySQL DAYOFWEEK counts Sunday as 1; the seed is fixed too), so the
//    Sunday Service plan and its service times showed Saturday, Dec 19. Grace's plans and times on a Saturday move to
//    the Sunday after.
//  - The seed stored service times as wall-clock times (10:00) on a server that keeps UTC, so a Chicago browser showed
//    4:00 AM. A time that moves is read as the church's own wall-clock time and stored as the real UTC instant.
//  - The order of service had an empty "Sermon:" line: the sample item's label was "Sermon:" itself; it becomes "Sermon".
//  - Launch check, same day: the sample events (Sunday Morning Service and the rest) had the same wall-clock-as-UTC
//    problem, so a Chicago visitor saw the 10:00 AM service at 4:00 AM. Each sample event still at its seed time moves
//    to the real instant. The seed also cancelled both Sunday services two weeks out (Dec 27 on the live server), which
//    read as a gap in the calendar: those two sample cancellations are removed.
// Only church CHU00000001. Prints what it would change; APPLY=1 writes. Safe to run twice (nothing is left on a Saturday).
// Run inside Railway with MEMBERSHIP_CONNECTION_STRING, DOING_CONNECTION_STRING and CONTENT_CONNECTION_STRING:
//   APPLY=1 npx tsx tools/flockandfund-fix-demo-dates.ts
import mysql from "mysql2/promise";
import { DatabaseUrlParser } from "../src/shared/helpers/DatabaseUrlParser.js";

const CHURCH = "CHU00000001";
const apply = process.env.APPLY === "1";
const DAY = 86400000;

// Minutes the zone is ahead of UTC at that instant (America/Chicago in December: -360).
export const zoneOffsetMinutes = (zone: string, at: Date): number => {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(at);
  const n = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second"));
  return Math.round((asUtc - at.getTime()) / 60000);
};

// The server reads database times in its own local zone (UTC on Railway), as this tool does: a stored value's local
// clock reading was meant as the church's wall-clock time. Moved a day on, it becomes the real instant.
export const sundayInstant = (stored: Date, zone: string): Date => wallInstant(stored, zone, 1);

// The same, without moving the day: the stored local clock reading becomes that wall-clock time in the zone.
export const wallInstant = (stored: Date, zone: string, plusDays = 0): Date => {
  const wall = Date.UTC(stored.getFullYear(), stored.getMonth(), stored.getDate() + plusDays, stored.getHours(), stored.getMinutes(), stored.getSeconds());
  const guess = new Date(wall);
  return new Date(wall - zoneOffsetMinutes(zone, guess) * 60000);
};

// The seed's sample events and their start and end clock times (tools/dbScripts/content/demo.sql). An event is moved
// only while its stored start still reads as its seed time, so a second run, or an event staff have edited, is left alone.
export const SEED_EVENT_TIMES: Record<string, [string, string]> = {
  EVT00000001: ["10:00", "11:30"], EVT00000002: ["18:00", "19:30"], EVT00000003: ["09:00", "09:45"], EVT00000004: ["09:00", "09:45"],
  EVT00000005: ["18:30", "20:30"], EVT00000006: ["09:00", "09:45"], EVT00000007: ["09:00", "09:45"], EVT00000008: ["19:00", "20:30"],
  EVT00000009: ["19:00", "20:30"], EVT00000010: ["07:00", "08:30"], EVT00000011: ["10:00", "11:30"], EVT00000012: ["19:00", "20:30"],
  EVT00000013: ["10:00", "12:00"], EVT00000014: ["16:00", "17:00"], EVT00000015: ["09:00", "12:00"], EVT00000016: ["18:00", "12:00"],
  EVT00000017: ["09:00", "12:00"], EVT00000018: ["19:00", "20:30"]
};
export const clockOf = (d: Date) => String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
export const stillAtSeedTime = (id: string, start: Date, end: Date | null): boolean => {
  const seed = SEED_EVENT_TIMES[id];
  return !!seed && clockOf(start) === seed[0] && (!end || clockOf(end) === seed[1]);
};
const SEED_CANCELLATIONS = ["EXC00000001", "EXC00000002"];

const open = (name: string) => {
  const cfg = DatabaseUrlParser.parseConnectionString(process.env[name] || "");
  return mysql.createConnection({ host: cfg.host, port: cfg.port || 3306, user: cfg.user, password: cfg.password, database: cfg.database });
};

async function main() {
  const membership = await open("MEMBERSHIP_CONNECTION_STRING");
  const doing = await open("DOING_CONNECTION_STRING");
  const content = await open("CONTENT_CONNECTION_STRING");
  let changed = 0;
  try {
    const [churchRows] = await membership.query("SELECT timeZone FROM churches WHERE id = ?", [CHURCH]);
    const [campusRows] = await membership.query("SELECT timeZone FROM campuses WHERE churchId = ? AND timeZone IS NOT NULL AND timeZone <> '' AND (removed = 0 OR removed IS NULL) ORDER BY id", [CHURCH]);
    let zone = (churchRows as { timeZone: string | null }[])[0]?.timeZone || "";
    const campusZone = (campusRows as { timeZone: string }[])[0]?.timeZone || "";
    if (!zone && campusZone) {
      zone = campusZone;
      changed++;
      console.log(`church time zone: ${apply ? "set" : "would set"} to ${zone} (from its campus)`);
      if (apply) await membership.execute("UPDATE churches SET timeZone = ? WHERE id = ? AND (timeZone IS NULL OR timeZone = '')", [zone, CHURCH]);
    }
    if (!zone) zone = "America/Chicago";

    const [plans] = await doing.query("SELECT id, name, serviceDate FROM plans WHERE churchId = ? AND DAYOFWEEK(serviceDate) = 7", [CHURCH]);
    for (const p of plans as { id: string; name: string; serviceDate: Date }[]) {
      changed++;
      console.log(`plan ${p.id} "${p.name}": ${apply ? "moved" : "would move"} from ${p.serviceDate.toDateString()} to the Sunday after`);
      if (apply) await doing.execute("UPDATE plans SET serviceDate = DATE_ADD(serviceDate, INTERVAL 1 DAY) WHERE id = ? AND churchId = ?", [p.id, CHURCH]);
    }

    const [times] = await doing.query("SELECT id, displayName, startTime, endTime FROM times WHERE churchId = ? AND DAYOFWEEK(startTime) = 7", [CHURCH]);
    for (const t of times as { id: string; displayName: string; startTime: Date; endTime: Date | null }[]) {
      const start = sundayInstant(t.startTime, zone);
      const end = t.endTime ? sundayInstant(t.endTime, zone) : null;
      changed++;
      console.log(`time ${t.id} "${t.displayName}": ${apply ? "moved" : "would move"} to ${start.toISOString()} (${zone} wall-clock ${String(t.startTime.getHours()).padStart(2, "0")}:${String(t.startTime.getMinutes()).padStart(2, "0")})`);
      if (apply) await doing.execute("UPDATE times SET startTime = ?, endTime = ? WHERE id = ? AND churchId = ?", [start, end, t.id, CHURCH]);
    }

    const [items] = await doing.query("SELECT id FROM planItems WHERE churchId = ? AND id = 'PLI00000011' AND label = 'Sermon:'", [CHURCH]);
    if ((items as { id: string }[]).length) {
      changed++;
      console.log(`plan item PLI00000011: label ${apply ? "changed" : "would change"} from "Sermon:" to "Sermon"`);
      if (apply) await doing.execute("UPDATE planItems SET label = 'Sermon' WHERE churchId = ? AND id = 'PLI00000011' AND label = 'Sermon:'", [CHURCH]);
    }

    const [events] = await content.query("SELECT id, title, start, end FROM events WHERE churchId = ? AND id BETWEEN 'EVT00000001' AND 'EVT00000018'", [CHURCH]);
    for (const e of events as { id: string; title: string; start: Date | null; end: Date | null }[]) {
      if (!e.start || !stillAtSeedTime(e.id, e.start, e.end)) continue;
      const start = wallInstant(e.start, zone);
      const end = e.end ? wallInstant(e.end, zone) : null;
      changed++;
      console.log(`event ${e.id} "${e.title}": ${apply ? "moved" : "would move"} to ${start.toISOString()} (${zone} wall-clock ${clockOf(e.start)})`);
      if (apply) await content.execute("UPDATE events SET start = ?, end = ? WHERE id = ? AND churchId = ?", [start, end, e.id, CHURCH]);
    }

    const [cancels] = await content.query("SELECT id, eventId, exceptionDate FROM eventExceptions WHERE churchId = ? AND id IN (?, ?) AND eventId IN ('EVT00000001', 'EVT00000002')", [CHURCH, ...SEED_CANCELLATIONS]);
    for (const x of cancels as { id: string; eventId: string; exceptionDate: Date }[]) {
      changed++;
      console.log(`sample cancellation ${x.id} (${x.eventId} on ${x.exceptionDate.toDateString()}): ${apply ? "removed" : "would be removed"}`);
      if (apply) await content.execute("DELETE FROM eventExceptions WHERE id = ? AND churchId = ?", [x.id, CHURCH]);
    }

    console.log(changed ? `${changed} change(s) ${apply ? "written" : "found (dry run; APPLY=1 writes them)"}` : "Nothing to change.");
  } finally {
    await membership.end();
    await doing.end();
    await content.end();
  }
}

if (process.argv[1] && process.argv[1].includes("flockandfund-fix-demo-dates")) main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
