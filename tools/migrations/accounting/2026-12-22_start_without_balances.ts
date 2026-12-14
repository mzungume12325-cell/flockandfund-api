import { type Kysely, sql } from "kysely";

// A church with no earlier books starts with every balance at zero: no opening entry, just a
// start day (see startWithoutBalances). The cutover date may therefore also be set while the
// ledger is still empty. Everything else about the rule stays: it is set once, never moved or
// cleared, and once there are entries only the opening entry can set it.

const body = (emptyLedgerAllowed: boolean) => `
    CREATE TRIGGER trg_acctSettings_cutover_once BEFORE UPDATE ON acctSettings FOR EACH ROW
    BEGIN
      IF OLD.cutoverDate IS NOT NULL AND (NEW.cutoverDate IS NULL OR NEW.cutoverDate <> OLD.cutoverDate) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'the cutover date cannot change once set';
      END IF;
      IF OLD.cutoverDate IS NULL AND NEW.cutoverDate IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM acctJournalEntries e WHERE e.churchId = NEW.churchId AND e.entryNumber = 1
          AND e.sourceType = 'opening_balance' AND e.entryDate = NEW.cutoverDate
      )${emptyLedgerAllowed ? " AND EXISTS (SELECT 1 FROM acctJournalEntries e2 WHERE e2.churchId = NEW.churchId)" : ""} THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${emptyLedgerAllowed ? "the cutover date is set by posting opening balances, or before anything is posted" : "the cutover date is set only by posting opening balances"}';
      END IF;
      IF NEW.churchId <> OLD.churchId THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'settings cannot move to another church';
      END IF;
    END`;

export async function up(db: Kysely<any>): Promise<void> {
  await sql`DROP TRIGGER IF EXISTS trg_acctSettings_cutover_once`.execute(db);
  await sql.raw(body(true)).execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TRIGGER IF EXISTS trg_acctSettings_cutover_once`.execute(db);
  await sql.raw(body(false)).execute(db);
}
