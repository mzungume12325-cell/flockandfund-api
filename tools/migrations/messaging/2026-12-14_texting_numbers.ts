import { type Kysely, sql } from "kysely";

// Flock & Fund: a toll-free texting number we hold for a church on our own Telnyx account, and where its carrier verification stands.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema.createTable("textingNumbers")
    .ifNotExists()
    .addColumn("id", sql`char(11)`, (col) => col.notNull().primaryKey())
    .addColumn("churchId", sql`char(11)`, (col) => col.notNull())
    .addColumn("phoneNumber", sql`varchar(20)`)
    .addColumn("messagingProfileId", sql`varchar(64)`)
    .addColumn("numberOrderId", sql`varchar(64)`)
    .addColumn("verificationId", sql`varchar(64)`)
    .addColumn("status", sql`varchar(12)`, (col) => col.notNull().defaultTo("starting"))
    .addColumn("reason", sql`varchar(1000)`)
    .addColumn("details", sql`text`)
    .addColumn("requestedAt", sql`datetime`)
    .addColumn("checkedAt", sql`datetime`)
    .addColumn("dateCreated", sql`datetime`, (col) => col.defaultTo(sql`CURRENT_TIMESTAMP`))
    .modifyEnd(sql`ENGINE=InnoDB`)
    .execute();
  await db.schema.createIndex("ux_textingNumbers_church").on("textingNumbers").columns(["churchId"]).unique().execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable("textingNumbers").ifExists().execute();
}
