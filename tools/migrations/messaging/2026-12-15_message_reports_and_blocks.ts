import { type Kysely, sql } from "kysely";

// Flock & Fund: Report and Block for member messages (App Review guideline 1.2).
// messageReports: a member flags a message; church staff remove it or dismiss the report. The message text is copied
// in, so the report still shows what was said after the message is removed.
// personBlocks: one row per blocker and blocked person; the blocked person's messages are hidden from the blocker.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema.createTable("messageReports")
    .ifNotExists()
    .addColumn("id", sql`char(11)`, (col) => col.notNull().primaryKey())
    .addColumn("churchId", sql`char(11)`, (col) => col.notNull())
    .addColumn("messageId", sql`char(11)`, (col) => col.notNull())
    .addColumn("conversationId", sql`char(11)`)
    .addColumn("contentType", sql`varchar(50)`)
    .addColumn("contentId", sql`varchar(255)`)
    .addColumn("reportedPersonId", sql`char(11)`)
    .addColumn("reportedDisplayName", sql`varchar(255)`)
    .addColumn("reportedByPersonId", sql`char(11)`, (col) => col.notNull())
    .addColumn("reason", sql`varchar(20)`, (col) => col.notNull())
    .addColumn("note", sql`varchar(500)`)
    .addColumn("messageContent", sql`text`)
    .addColumn("messageTimeSent", sql`datetime`)
    .addColumn("status", sql`varchar(12)`, (col) => col.notNull().defaultTo("open"))
    .addColumn("resolvedByPersonId", sql`char(11)`)
    .addColumn("resolvedAt", sql`datetime`)
    .addColumn("dateCreated", sql`datetime`, (col) => col.defaultTo(sql`CURRENT_TIMESTAMP`))
    .modifyEnd(sql`ENGINE=InnoDB`)
    .execute();
  await db.schema.createIndex("ix_messageReports_church_status").on("messageReports").columns(["churchId", "status", "dateCreated"]).execute();
  await db.schema.createIndex("ux_messageReports_message_reporter").on("messageReports").columns(["churchId", "messageId", "reportedByPersonId"]).unique().execute();

  await db.schema.createTable("personBlocks")
    .ifNotExists()
    .addColumn("id", sql`char(11)`, (col) => col.notNull().primaryKey())
    .addColumn("churchId", sql`char(11)`, (col) => col.notNull())
    .addColumn("personId", sql`char(11)`, (col) => col.notNull())
    .addColumn("blockedPersonId", sql`char(11)`, (col) => col.notNull())
    .addColumn("dateCreated", sql`datetime`, (col) => col.defaultTo(sql`CURRENT_TIMESTAMP`))
    .modifyEnd(sql`ENGINE=InnoDB`)
    .execute();
  await db.schema.createIndex("ux_personBlocks_pair").on("personBlocks").columns(["churchId", "personId", "blockedPersonId"]).unique().execute();
  await db.schema.createIndex("ix_personBlocks_blocked").on("personBlocks").columns(["churchId", "blockedPersonId"]).execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable("personBlocks").ifExists().execute();
  await db.schema.dropTable("messageReports").ifExists().execute();
}
