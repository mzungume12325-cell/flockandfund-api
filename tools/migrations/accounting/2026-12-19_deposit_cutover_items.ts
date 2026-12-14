import { type Kysely, sql } from "kysely";

// Depositing the opening undeposited cash (build step 4 follow-up, found reviewing step 6).
//
// The opening balances list cash and checks that were waiting to go to the bank at the cutover
// as acctCutoverItems of kind 'undeposited', in Undeposited funds. A deposit can now take them
// to the bank, fund by fund: its acctDepositItems row has kind 'cutover', and
// acctDepositedCutoverItems makes sure each item is deposited once only (freed again if the
// deposit is voided), exactly like acctDepositedGifts does for gifts.

// "This entry is the church's newest" (copied from 2026-12-15 so this migration never changes).
const IS_LATEST = (entryIdExpr: string) => `EXISTS (SELECT 1 FROM acctJournalEntries e JOIN acctCounters c ON c.churchId = e.churchId AND c.name = 'journal'
          WHERE e.id = ${entryIdExpr} AND e.entryNumber = c.value)`;

export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE acctDepositItems MODIFY COLUMN kind enum('gifts','other','cutover') NOT NULL`.execute(db);

  // activeCutoverItemId is the item's id while the deposit stands, NULL once it's voided: the
  // unique key then lets the item be deposited again.
  await sql`
    CREATE TABLE acctDepositedCutoverItems (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      depositId char(11) NOT NULL,
      cutoverItemId char(11) NOT NULL,
      activeCutoverItemId char(11) NULL,
      UNIQUE KEY uq_acctDepositedCutoverItems_active (churchId, activeCutoverItemId),
      KEY idx_acctDepositedCutoverItems_deposit (depositId),
      CONSTRAINT fk_acctDepositedCutoverItems_parent FOREIGN KEY (depositId) REFERENCES acctDeposits (id),
      CONSTRAINT fk_acctDepositedCutoverItems_item FOREIGN KEY (cutoverItemId) REFERENCES acctCutoverItems (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  await sql.raw(`
    CREATE TRIGGER trg_acctDepositedCutoverItems_insert BEFORE INSERT ON acctDepositedCutoverItems FOR EACH ROW
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM acctDeposits p WHERE p.id = NEW.depositId AND p.churchId = NEW.churchId AND p.voidEntryId IS NULL
          AND ${IS_LATEST("p.entryId")}) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctDepositedCutoverItems: rows are added only with their acctDeposits row, in the same church';
      END IF;
      IF NOT (NEW.activeCutoverItemId <=> NEW.cutoverItemId) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctDepositedCutoverItems: a new row is active for its own item';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM acctCutoverItems i WHERE i.id = NEW.cutoverItemId AND i.churchId = NEW.churchId AND i.kind = 'undeposited') THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctDepositedCutoverItems: only this church''s undeposited cutover items can be deposited';
      END IF;
    END`).execute(db);
  await sql`
    CREATE TRIGGER trg_acctDepositedCutoverItems_release_only BEFORE UPDATE ON acctDepositedCutoverItems FOR EACH ROW
    BEGIN
      IF NEW.activeCutoverItemId IS NOT NULL OR NEW.id <> OLD.id OR NEW.churchId <> OLD.churchId OR NEW.depositId <> OLD.depositId
          OR NEW.cutoverItemId <> OLD.cutoverItemId THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a deposited cutover item can only be freed, by voiding its deposit';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM acctDeposits d WHERE d.id = OLD.depositId AND d.voidEntryId IS NOT NULL) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a deposited cutover item can only be freed, by voiding its deposit';
      END IF;
    END`.execute(db);
  await sql`
    CREATE TRIGGER trg_acctDepositedCutoverItems_no_delete BEFORE DELETE ON acctDepositedCutoverItems FOR EACH ROW
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctDepositedCutoverItems is append-only'`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE IF EXISTS acctDepositedCutoverItems`.execute(db);
  // Fails while deposit items of kind 'cutover' exist, which is what we want.
  await sql`ALTER TABLE acctDepositItems MODIFY COLUMN kind enum('gifts','other') NOT NULL`.execute(db);
}
