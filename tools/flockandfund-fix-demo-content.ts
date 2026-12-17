// Flock & Fund one-off: tidy the demo church Grace's website so it agrees with itself (signed-out test, 2026-12-17).
//  - Service times on Home and in the footer said 9:00 & 11:00 AM; Grace's weekly services are at 10:00 AM and 6:00 PM.
//    Home's "Sunday School for all ages at 10:00 AM" missed the first run (launch check, same day); it says 9:00 AM too.
//  - "Plan Your Visit" on About went to the top of Home; it now opens Home's "Visit Us This Sunday" section (#visit).
//  - The newest sample sermon was from January 2026 (signed-in test, same day): all of Grace's sermons move forward by
//    whole weeks so the newest falls in the past week, keeping their weekday, order and spacing.
//  - Every sample sermon was flagged as a permanent live link, so its edit form was titled "Edit Permanent Live Url"
//    and had no date field: the flag comes off the eleven sample sermons (the seed is fixed too).
// Only church CHU00000001, only the content database. Prints what it would change; APPLY=1 writes. Safe to run twice.
// Run inside Railway with CONTENT_CONNECTION_STRING (see docs/ios-release.md, "Hosting"):
//   APPLY=1 npx tsx tools/flockandfund-fix-demo-content.ts
import mysql from "mysql2/promise";
import { DatabaseUrlParser } from "../src/shared/helpers/DatabaseUrlParser.js";

const CHURCH = "CHU00000001";
const VISIT_SECTION = "SEC00000009";
const apply = process.env.APPLY === "1";

const DAY = 86400000;
// Whole weeks to add so the newest date lands in the week up to the latest Sunday (0 when it is already recent).
export const weeksToShift = (newest: Date, today: Date): number => {
  const lastSunday = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()) - today.getUTCDay() * DAY;
  const newestDay = Date.UTC(newest.getUTCFullYear(), newest.getUTCMonth(), newest.getUTCDate());
  if (lastSunday - newestDay < 14 * DAY) return 0;
  return Math.floor((lastSunday - newestDay) / (7 * DAY));
};

export const fixText = (json: string): string =>
  json
    .replace(/9:00 &amp; 11:00 AM/g, "10:00 AM &amp; 6:00 PM")
    .replace(/Sunday School at 10:00 AM/g, "Sunday School at 9:00 AM")
    .replace(/Sunday School for all ages at 10:00 AM/g, "Sunday School for all ages at 9:00 AM")
    .replace(/href='\/'>Plan Your Visit/g, "href='/#visit'>Plan Your Visit")
    .replace(/href=''\/''>Plan Your Visit/g, "href=''/#visit''>Plan Your Visit");

async function main() {
  const cfg = DatabaseUrlParser.parseConnectionString(process.env.CONTENT_CONNECTION_STRING || "");
  const db = await mysql.createConnection({ host: cfg.host, port: cfg.port || 3306, user: cfg.user, password: cfg.password, database: cfg.database });
  try {
    const [rows] = await db.query("SELECT id, answersJSON FROM elements WHERE churchId = ? AND (answersJSON LIKE '%11:00 AM%' OR answersJSON LIKE '%Sunday School at 10:00%' OR answersJSON LIKE '%Sunday School for all ages at 10:00%' OR answersJSON LIKE '%Plan Your Visit%')", [CHURCH]);
    let changed = 0;
    for (const r of rows as { id: string; answersJSON: string }[]) {
      const after = fixText(r.answersJSON || "");
      if (after === r.answersJSON) continue;
      JSON.parse(after);
      changed++;
      console.log(`element ${r.id}: ${apply ? "updated" : "would update"}`);
      if (apply) await db.execute("UPDATE elements SET answersJSON = ? WHERE id = ? AND churchId = ?", [after, r.id, CHURCH]);
    }

    const [secRows] = await db.query("SELECT id, answersJSON FROM sections WHERE id = ? AND churchId = ?", [VISIT_SECTION, CHURCH]);
    const sec = (secRows as { id: string; answersJSON: string | null }[])[0];
    if (!sec) console.log(`section ${VISIT_SECTION} not found; the #visit anchor was not added`);
    else {
      const answers = sec.answersJSON ? JSON.parse(sec.answersJSON) : {};
      if (answers.sectionId !== "visit") {
        answers.sectionId = "visit";
        changed++;
        console.log(`section ${VISIT_SECTION}: ${apply ? "anchor #visit added" : "would add anchor #visit"}`);
        if (apply) await db.execute("UPDATE sections SET answersJSON = ? WHERE id = ? AND churchId = ?", [JSON.stringify(answers), VISIT_SECTION, CHURCH]);
      }
    }
    const [flagged] = await db.query("SELECT id FROM sermons WHERE churchId = ? AND permanentUrl = 1 AND id BETWEEN 'SER00000001' AND 'SER00000011'", [CHURCH]);
    const flaggedIds = (flagged as { id: string }[]).map((r) => r.id);
    if (flaggedIds.length) {
      changed += flaggedIds.length;
      console.log(`${flaggedIds.length} sample sermon(s): ${apply ? "no longer" : "would no longer be"} marked as a permanent live link`);
      if (apply) await db.execute("UPDATE sermons SET permanentUrl = 0 WHERE churchId = ? AND permanentUrl = 1 AND id BETWEEN 'SER00000001' AND 'SER00000011'", [CHURCH]);
    }

    const [sermons] = await db.query("SELECT id, publishDate FROM sermons WHERE churchId = ? AND publishDate IS NOT NULL", [CHURCH]);
    const list = sermons as { id: string; publishDate: Date }[];
    if (list.length) {
      const newest = new Date(Math.max(...list.map((r) => new Date(r.publishDate).getTime())));
      const weeks = weeksToShift(newest, new Date());
      if (weeks > 0) {
        changed += list.length;
        console.log(`${list.length} sermon(s): ${apply ? "moved" : "would move"} forward ${weeks} week(s); newest was ${newest.toISOString().slice(0, 10)}`);
        if (apply) await db.execute("UPDATE sermons SET publishDate = DATE_ADD(publishDate, INTERVAL ? WEEK) WHERE churchId = ? AND publishDate IS NOT NULL", [weeks, CHURCH]);
      }
    }

    console.log(changed ? `${changed} change(s) ${apply ? "written" : "found (dry run; APPLY=1 writes them)"}` : "Nothing to change.");
  } finally {
    await db.end();
  }
}

if (process.argv[1] && process.argv[1].includes("flockandfund-fix-demo-content")) main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
