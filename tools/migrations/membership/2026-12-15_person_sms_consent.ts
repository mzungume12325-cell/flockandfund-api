import { type Kysely, sql } from "kysely";

async function columnExists(db: Kysely<any>, table: string, column: string): Promise<boolean> {
  const result = await sql<{ count: number }>`
    SELECT COUNT(*) as count
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${table} AND COLUMN_NAME = ${column}
  `.execute(db);
  return Number((result.rows[0] as any)?.count ?? 0) > 0;
}

// Flock & Fund: texting consent. A church may only text people who agreed to get texts: when and how they agreed
// ("member" in the app, "staff" for a yes in person or on paper, "text" for replying START). Nobody has agreed yet,
// so after this change no group text or text reminder goes out until people agree.
export async function up(db: Kysely<any>): Promise<void> {
  if (!(await columnExists(db, "people", "smsConsentDate"))) await sql.raw("ALTER TABLE `people` ADD COLUMN smsConsentDate datetime NULL").execute(db);
  if (!(await columnExists(db, "people", "smsConsentSource"))) await sql.raw("ALTER TABLE `people` ADD COLUMN smsConsentSource varchar(20) NULL").execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql.raw("ALTER TABLE people DROP COLUMN smsConsentSource").execute(db);
  await sql.raw("ALTER TABLE people DROP COLUMN smsConsentDate").execute(db);
}
