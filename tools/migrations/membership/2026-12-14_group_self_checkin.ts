import { type Kysely, sql } from "kysely";

async function columnExists(db: Kysely<any>, table: string, column: string): Promise<boolean> {
  const result = await sql<{ count: number }>`
    SELECT COUNT(*) as count
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${table} AND COLUMN_NAME = ${column}
  `.execute(db);
  return Number((result.rows[0] as any)?.count ?? 0) > 0;
}

// Flock & Fund: a per-group switch for the weekly check-in, where members of a team (a worship team, say)
// tap "I'm here" themselves. Off for every group until a leader turns it on. bit(1) like the chat toggles.
export async function up(db: Kysely<any>): Promise<void> {
  if (await columnExists(db, "groups", "selfCheckin")) return;
  // `groups` is a reserved word since MySQL 8.0.2, so it is backtick-quoted.
  await sql.raw("ALTER TABLE `groups` ADD COLUMN selfCheckin bit(1) NOT NULL DEFAULT b'0' AFTER announcementsEnabled").execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.alterTable("groups").dropColumn("selfCheckin").execute();
}
