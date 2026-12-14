import { type Kysely, sql } from "kysely";

// Ledger core for the accounting module (build step 1 in docs/fund-accounting-data-model.md).
// Same format as B1's tools/migrations/<module>/*.ts so it can move into the Api fork as is.
//
// Guard rails that live in the database itself:
// - Journal entries, journal lines and the period-close log refuse UPDATE and DELETE (triggers).
// - Lines can't be 0, must belong to an existing entry of the same church, and point at
//   real accounts and funds (CHECK, foreign keys, trigger).
// - Accounts and funds with lines can't be deleted (foreign keys), can't change church, and
//   can't change type (accounts) or restriction (funds) once they have lines (triggers).
// - The journal counter only moves up by one, and only to an entry that exists; a new entry
//   must take the next number. So entries can't be removed from the end or skipped.
// - Every table uses a binary collation: ids and keys are case- and accent-sensitive
//   (Stripe ids like ch_ABC and ch_abc are different things).

const APPEND_ONLY = ["acctJournalEntries", "acctJournalLines", "acctPeriodCloses"];

export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE acctSettings (
      churchId char(11) NOT NULL PRIMARY KEY,
      currency char(3) NOT NULL DEFAULT 'USD',
      timeZone varchar(64) NOT NULL DEFAULT 'America/Chicago',
      fiscalYearStartMonth tinyint NOT NULL DEFAULT 1,
      generalFundId char(11) NULL,
      lockedThroughDate date NULL,
      CONSTRAINT chk_acctSettings_fyMonth CHECK (fiscalYearStartMonth BETWEEN 1 AND 12)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  await sql`
    CREATE TABLE acctAccounts (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      code varchar(20) NOT NULL,
      name varchar(100) NOT NULL,
      type enum('asset','liability','net_assets','income','expense') NOT NULL,
      systemRole varchar(40) NULL,
      active tinyint(1) NOT NULL DEFAULT 1,
      sort int NOT NULL DEFAULT 0,
      UNIQUE KEY uq_acctAccounts_code (churchId, code),
      UNIQUE KEY uq_acctAccounts_role (churchId, systemRole)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  await sql`
    CREATE TABLE acctFunds (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      givingFundId char(11) NULL,
      name varchar(100) NOT NULL,
      restriction enum('without_donor','with_donor') NOT NULL,
      restrictionNote varchar(500) NULL,
      releaseDate date NULL,
      boardDesignated tinyint(1) NOT NULL DEFAULT 0,
      active tinyint(1) NOT NULL DEFAULT 1,
      UNIQUE KEY uq_acctFunds_givingFund (churchId, givingFundId),
      KEY idx_acctFunds_church (churchId)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  await sql`
    CREATE TABLE acctCounters (
      churchId char(11) NOT NULL,
      name varchar(40) NOT NULL,
      value bigint NOT NULL DEFAULT 0,
      PRIMARY KEY (churchId, name)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  await sql`
    CREATE TABLE acctJournalEntries (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      entryNumber int NOT NULL,
      entryDate date NOT NULL,
      memo varchar(500) NULL,
      sourceType varchar(20) NOT NULL,
      sourceId varchar(255) NULL,
      sourceVersion int NULL,
      idempotencyKey varchar(191) NOT NULL,
      reversesEntryId char(11) NULL,
      postedAt datetime(3) NOT NULL,
      postedBy varchar(64) NOT NULL,
      prevHash char(64) NOT NULL,
      hash char(64) NOT NULL,
      UNIQUE KEY uq_acctEntries_number (churchId, entryNumber),
      UNIQUE KEY uq_acctEntries_idem (churchId, idempotencyKey),
      UNIQUE KEY uq_acctEntries_reverses (reversesEntryId),
      KEY idx_acctEntries_date (churchId, entryDate),
      KEY idx_acctEntries_source (churchId, sourceType, sourceId),
      CONSTRAINT fk_acctEntries_reverses FOREIGN KEY (reversesEntryId) REFERENCES acctJournalEntries (id),
      CONSTRAINT chk_acctEntries_number CHECK (entryNumber > 0)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  await sql`
    CREATE TABLE acctJournalLines (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      entryId char(11) NOT NULL,
      lineNo smallint NOT NULL,
      accountId char(11) NOT NULL,
      fundId char(11) NOT NULL,
      amountCents bigint NOT NULL,
      memo varchar(500) NULL,
      donationId char(11) NULL,
      payeeId char(11) NULL,
      UNIQUE KEY uq_acctLines_entryLine (entryId, lineNo),
      KEY idx_acctLines_accountFund (churchId, accountId, fundId),
      KEY idx_acctLines_fund (churchId, fundId),
      KEY idx_acctLines_donation (churchId, donationId),
      CONSTRAINT fk_acctLines_entry FOREIGN KEY (entryId) REFERENCES acctJournalEntries (id),
      CONSTRAINT fk_acctLines_account FOREIGN KEY (accountId) REFERENCES acctAccounts (id),
      CONSTRAINT fk_acctLines_fund FOREIGN KEY (fundId) REFERENCES acctFunds (id),
      CONSTRAINT chk_acctLines_nonzero CHECK (amountCents <> 0)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  await sql`
    CREATE TABLE acctPeriodCloses (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      action enum('close','reopen') NOT NULL,
      throughDate date NULL,
      previousThroughDate date NULL,
      reason varchar(500) NULL,
      doneBy varchar(64) NOT NULL,
      doneAt datetime(3) NOT NULL,
      KEY idx_acctPeriodCloses_church (churchId, doneAt)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  for (const table of APPEND_ONLY) {
    await sql.raw(`
      CREATE TRIGGER trg_${table}_no_update BEFORE UPDATE ON ${table} FOR EACH ROW
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${table} is append-only: post a reversing entry instead'`).execute(db);
    await sql.raw(`
      CREATE TRIGGER trg_${table}_no_delete BEFORE DELETE ON ${table} FOR EACH ROW
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${table} is append-only: post a reversing entry instead'`).execute(db);
  }

  await sql`
    CREATE TRIGGER trg_acctJournalLines_same_church BEFORE INSERT ON acctJournalLines FOR EACH ROW
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM acctJournalEntries e WHERE e.id = NEW.entryId AND e.churchId = NEW.churchId) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'journal line must belong to an entry of the same church';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM acctAccounts a WHERE a.id = NEW.accountId AND a.churchId = NEW.churchId) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'journal line account belongs to another church';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM acctFunds f WHERE f.id = NEW.fundId AND f.churchId = NEW.churchId) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'journal line fund belongs to another church';
      END IF;
    END`.execute(db);

  await sql`
    CREATE TRIGGER trg_acctJournalEntries_next_number BEFORE INSERT ON acctJournalEntries FOR EACH ROW
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM acctCounters c WHERE c.churchId = NEW.churchId AND c.name = 'journal' AND c.value + 1 = NEW.entryNumber) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a journal entry must take the next entry number';
      END IF;
    END`.execute(db);

  await sql`
    CREATE TRIGGER trg_acctCounters_journal_forward BEFORE UPDATE ON acctCounters FOR EACH ROW
    BEGIN
      IF NEW.churchId <> OLD.churchId OR NEW.name <> OLD.name THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a counter cannot be renamed or moved';
      END IF;
      IF OLD.name = 'journal' THEN
        IF NEW.value <> OLD.value + 1 THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'the journal counter only moves forward by one';
        END IF;
        IF NOT EXISTS (SELECT 1 FROM acctJournalEntries e WHERE e.churchId = NEW.churchId AND e.entryNumber = NEW.value) THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'the journal counter can only move to a posted entry';
        END IF;
      END IF;
    END`.execute(db);

  await sql`
    CREATE TRIGGER trg_acctCounters_no_delete BEFORE DELETE ON acctCounters FOR EACH ROW
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'counters cannot be deleted'`.execute(db);

  await sql`
    CREATE TRIGGER trg_acctAccounts_guard BEFORE UPDATE ON acctAccounts FOR EACH ROW
    BEGIN
      IF NEW.churchId <> OLD.churchId THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'an account cannot move to another church';
      END IF;
      IF NEW.type <> OLD.type AND EXISTS (SELECT 1 FROM acctJournalLines l WHERE l.accountId = OLD.id) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'account type cannot change once the account has lines';
      END IF;
    END`.execute(db);

  await sql`
    CREATE TRIGGER trg_acctFunds_guard BEFORE UPDATE ON acctFunds FOR EACH ROW
    BEGIN
      IF NEW.churchId <> OLD.churchId THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a fund cannot move to another church';
      END IF;
      IF NEW.restriction <> OLD.restriction AND EXISTS (SELECT 1 FROM acctJournalLines l WHERE l.fundId = OLD.id) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fund restriction cannot change once the fund has lines';
      END IF;
    END`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  // Dropping the ledger is only for a throwaway database. The app's database user has no
  // DROP right, so this can't run against a church's books by accident.
  for (const t of ["acctJournalLines", "acctJournalEntries", "acctPeriodCloses", "acctCounters", "acctFunds", "acctAccounts", "acctSettings"]) {
    await sql.raw(`DROP TABLE IF EXISTS ${t}`).execute(db);
  }
}
