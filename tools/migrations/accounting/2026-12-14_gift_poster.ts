import { type Kysely, sql } from "kysely";

// Build step 3 in docs/fund-accounting-data-model.md: the gift poster.
//
// - acctPostingQueue: donation ids waiting to post. B1's hooks and the sweeps only add ids here;
//   the poster reads the gift itself from B1 when it runs, so a hook can never post stale data.
// - acctPostedSources: what the ledger last posted for each donation (a fingerprint of B1's facts
//   about the gift, and of the lines posted). `version` only goes up,
//   and the poster locks this row while it decides, so two runs can't post the same gift twice.
// - acctAlerts: things a person must look at (the deletion limit was hit, a gift keeps failing).
// - acctAnchorSends: a log of ledger fingerprints sent out of this database (the copy that counts
//   is the one in the treasurer's email; this log only says when the last one went).

export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE acctPostingQueue (
      churchId char(11) NOT NULL,
      donationId char(11) NOT NULL,
      queuedAt datetime(3) NOT NULL,
      notBefore datetime(3) NOT NULL,
      attempts int NOT NULL DEFAULT 0,
      lastError varchar(500) NULL,
      PRIMARY KEY (churchId, donationId),
      KEY idx_acctPostingQueue_due (notBefore)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  await sql`
    CREATE TABLE acctPostedSources (
      churchId char(11) NOT NULL,
      sourceType varchar(20) NOT NULL,
      sourceId char(11) NOT NULL,
      version int NOT NULL DEFAULT 0,
      lastPostedHash char(64) NULL,
      lastLinesHash char(64) NULL,
      removedAt datetime(3) NULL,
      lastEntryId char(11) NULL,
      problem varchar(500) NULL,
      updatedAt datetime(3) NOT NULL,
      PRIMARY KEY (churchId, sourceType, sourceId),
      KEY idx_acctPostedSources_problem (churchId, problem(1)),
      KEY idx_acctPostedSources_removed (churchId, removedAt),
      CONSTRAINT fk_acctPostedSources_entry FOREIGN KEY (lastEntryId) REFERENCES acctJournalEntries (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  // The version only goes up and the row stays with its church and source, so an old idempotency
  // key (gift:<id>:<version>) can never be reused for different lines.
  await sql`
    CREATE TRIGGER trg_acctPostedSources_forward BEFORE UPDATE ON acctPostedSources FOR EACH ROW
    BEGIN
      IF NEW.version < OLD.version THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctPostedSources.version only goes up';
      END IF;
      IF NEW.churchId <> OLD.churchId OR NEW.sourceType <> OLD.sourceType OR NEW.sourceId <> OLD.sourceId THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctPostedSources rows cannot move';
      END IF;
    END`.execute(db);
  await sql`
    CREATE TRIGGER trg_acctPostedSources_no_delete BEFORE DELETE ON acctPostedSources FOR EACH ROW
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctPostedSources rows are never deleted'`.execute(db);

  await sql`
    CREATE TABLE acctAlerts (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      kind varchar(40) NOT NULL,
      message varchar(1000) NOT NULL,
      createdAt datetime(3) NOT NULL,
      resolvedAt datetime(3) NULL,
      resolvedBy varchar(100) NULL,
      KEY idx_acctAlerts_open (churchId, resolvedAt)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  await sql`
    CREATE TABLE acctAnchorSends (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      entryNumber int NOT NULL,
      hash char(64) NOT NULL,
      sentAt datetime(3) NOT NULL,
      sentTo varchar(255) NOT NULL,
      KEY idx_acctAnchorSends_church (churchId, sentAt)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE IF EXISTS acctAnchorSends`.execute(db);
  await sql`DROP TABLE IF EXISTS acctAlerts`.execute(db);
  await sql`DROP TABLE IF EXISTS acctPostedSources`.execute(db);
  await sql`DROP TABLE IF EXISTS acctPostingQueue`.execute(db);
}
