// Flock & Fund one-off: tidy the demo church Grace's website so it agrees with itself (signed-out test, 2026-12-17).
//  - Service times on Home and in the footer said 9:00 & 11:00 AM; Grace's weekly services are at 10:00 AM and 6:00 PM.
//  - "Plan Your Visit" on About went to the top of Home; it now opens Home's "Visit Us This Sunday" section (#visit).
// Only church CHU00000001, only the content database. Prints what it would change; APPLY=1 writes. Safe to run twice.
// Run inside Railway with CONTENT_CONNECTION_STRING (see docs/ios-release.md, "Hosting"):
//   APPLY=1 npx tsx tools/flockandfund-fix-demo-content.ts
import mysql from "mysql2/promise";
import { DatabaseUrlParser } from "../src/shared/helpers/DatabaseUrlParser.js";

const CHURCH = "CHU00000001";
const VISIT_SECTION = "SEC00000009";
const apply = process.env.APPLY === "1";

export const fixText = (json: string): string =>
  json
    .replace(/9:00 &amp; 11:00 AM/g, "10:00 AM &amp; 6:00 PM")
    .replace(/Sunday School at 10:00 AM/g, "Sunday School at 9:00 AM")
    .replace(/href='\/'>Plan Your Visit/g, "href='/#visit'>Plan Your Visit")
    .replace(/href=''\/''>Plan Your Visit/g, "href=''/#visit''>Plan Your Visit");

async function main() {
  const cfg = DatabaseUrlParser.parseConnectionString(process.env.CONTENT_CONNECTION_STRING || "");
  const db = await mysql.createConnection({ host: cfg.host, port: cfg.port || 3306, user: cfg.user, password: cfg.password, database: cfg.database });
  try {
    const [rows] = await db.query("SELECT id, answersJSON FROM elements WHERE churchId = ? AND (answersJSON LIKE '%11:00 AM%' OR answersJSON LIKE '%Sunday School at 10:00%' OR answersJSON LIKE '%Plan Your Visit%')", [CHURCH]);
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
    console.log(changed ? `${changed} change(s) ${apply ? "written" : "found (dry run; APPLY=1 writes them)"}` : "Nothing to change.");
  } finally {
    await db.end();
  }
}

if (process.argv[1] && process.argv[1].includes("flockandfund-fix-demo-content")) main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
