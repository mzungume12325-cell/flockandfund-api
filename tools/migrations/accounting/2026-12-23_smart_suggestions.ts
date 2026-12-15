import { type Kysely, sql } from "kysely";

// The Smart plan's suggestion log: what the bookkeeper prepared, why, and what the treasurer did
// with it. It is how the feature is measured (accepted-as-is rate per kind) and how it learns (a
// church's own corrections go along as examples with its next request). Append-only, like the
// journal: a suggestion and its outcome are never edited or removed. No photo contents and no
// personal notes are kept here; a suggestion holds ledger ids, a bank payee key and the reason shown.

const APPEND_ONLY = ["acctSmartSuggestions", "acctSmartOutcomes", "acctSmartRequests"];

export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE acctSmartSuggestions (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      kind enum('sort','match','recurring','flag','month_end','board_report','photo_deposit','photo_bill') NOT NULL,
      source enum('last_time','ai','rule') NOT NULL,
      subjectKey varchar(120) NOT NULL,
      suggestion json NOT NULL,
      confidence tinyint unsigned NOT NULL,
      reason varchar(500) NOT NULL,
      model varchar(60) NULL,
      promptVersion varchar(20) NULL,
      createdBy varchar(100) NOT NULL,
      createdAt datetime(3) NOT NULL,
      KEY idx_acctSmartSuggestions_subject (churchId, kind, subjectKey),
      KEY idx_acctSmartSuggestions_when (churchId, createdAt)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  await sql`
    CREATE TABLE acctSmartOutcomes (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      suggestionId char(11) NOT NULL,
      outcome enum('accepted','changed','dismissed') NOT NULL,
      changedTo json NULL,
      entryId char(11) NULL,
      decidedBy varchar(100) NOT NULL,
      decidedAt datetime(3) NOT NULL,
      UNIQUE KEY uq_acctSmartOutcomes_suggestion (suggestionId),
      KEY idx_acctSmartOutcomes_when (churchId, decidedAt),
      CONSTRAINT fk_acctSmartOutcomes_suggestion FOREIGN KEY (suggestionId) REFERENCES acctSmartSuggestions (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  // One row per request sent to the model: the daily limit per church counts these, and the token
  // counts are what the monthly cost is worked out from. No prompt or answer text is kept.
  await sql`
    CREATE TABLE acctSmartRequests (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      day date NOT NULL,
      purpose varchar(30) NOT NULL,
      model varchar(60) NOT NULL,
      promptVersion varchar(20) NOT NULL,
      inputTokens int unsigned NOT NULL DEFAULT 0,
      outputTokens int unsigned NOT NULL DEFAULT 0,
      examplesSent smallint unsigned NOT NULL DEFAULT 0,
      ok tinyint(1) NOT NULL,
      at datetime(3) NOT NULL,
      KEY idx_acctSmartRequests_day (churchId, day)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  for (const table of APPEND_ONLY) {
    await sql.raw(`
      CREATE TRIGGER trg_${table}_no_update BEFORE UPDATE ON ${table} FOR EACH ROW
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${table} is append-only'`).execute(db);
    await sql.raw(`
      CREATE TRIGGER trg_${table}_no_delete BEFORE DELETE ON ${table} FOR EACH ROW
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${table} is append-only'`).execute(db);
  }
}

export async function down(db: Kysely<any>): Promise<void> {
  for (const table of APPEND_ONLY) {
    await sql.raw(`DROP TRIGGER IF EXISTS trg_${table}_no_update`).execute(db);
    await sql.raw(`DROP TRIGGER IF EXISTS trg_${table}_no_delete`).execute(db);
  }
  await sql`DROP TABLE IF EXISTS acctSmartOutcomes`.execute(db);
  await sql`DROP TABLE IF EXISTS acctSmartSuggestions`.execute(db);
  await sql`DROP TABLE IF EXISTS acctSmartRequests`.execute(db);
}
