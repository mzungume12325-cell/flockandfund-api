import { type Kysely, sql } from "kysely";

// Build step 2 in docs/fund-accounting-data-model.md: the payment-method map, cutover date,
// and the cutover items behind opening balances.
//
// - acctPaymentMethodAccounts maps B1's free-text gift methods ("Cash", "Check", "Credit Card")
//   to the account the money lands in. The key is the method lower-cased and trimmed.
// - acctSettings.cutoverDate is the day the church's books start here. Opening balances post on
//   it and the books are then closed through it.
// - acctCutoverItems is the detail behind opening bank balances (outstanding checks, deposits in
//   transit, undeposited cash, the Stripe balance), so the first reconciliation can clear them.
//   Like the ledger, it is append-only.

export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE acctPaymentMethodAccounts (
      churchId char(11) NOT NULL,
      methodKey varchar(50) NOT NULL,
      accountId char(11) NOT NULL,
      PRIMARY KEY (churchId, methodKey),
      CONSTRAINT fk_acctPma_account FOREIGN KEY (accountId) REFERENCES acctAccounts (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  await sql`ALTER TABLE acctSettings ADD COLUMN cutoverDate date NULL AFTER lockedThroughDate`.execute(db);

  // The last entry number when a close or reopen happened, so the nightly check knows exactly
  // which close date applied to each entry (timestamps can tie within a millisecond).
  await sql`ALTER TABLE acctPeriodCloses ADD COLUMN afterEntryNumber int NULL AFTER previousThroughDate`.execute(db);

  await sql`
    CREATE TABLE acctCutoverItems (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      entryId char(11) NOT NULL,
      kind enum('outstanding_check','deposit_in_transit','undeposited','stripe_balance') NOT NULL,
      accountId char(11) NOT NULL,
      fundId char(11) NULL,
      itemDate date NOT NULL,
      amountCents bigint NOT NULL,
      payeeOrMemo varchar(200) NULL,
      checkNumber varchar(20) NULL,
      KEY idx_acctCutoverItems_account (churchId, accountId),
      CONSTRAINT fk_acctCutover_entry FOREIGN KEY (entryId) REFERENCES acctJournalEntries (id),
      CONSTRAINT fk_acctCutover_account FOREIGN KEY (accountId) REFERENCES acctAccounts (id),
      CONSTRAINT fk_acctCutover_fund FOREIGN KEY (fundId) REFERENCES acctFunds (id),
      CONSTRAINT chk_acctCutover_amount CHECK (amountCents > 0 OR (kind = 'stripe_balance' AND amountCents <> 0))
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  for (const op of ["UPDATE", "DELETE"]) {
    await sql.raw(`
      CREATE TRIGGER trg_acctCutoverItems_no_${op.toLowerCase()} BEFORE ${op} ON acctCutoverItems FOR EACH ROW
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctCutoverItems is append-only: reverse the opening entry and enter the cutover again'`).execute(db);
  }

  // Cutover items can only be added while the opening entry is being posted: before the cutover
  // date is set, on this church's opening entry, with this church's account and fund. So nobody
  // can slip an extra "undeposited" item in afterwards.
  await sql`
    CREATE TRIGGER trg_acctCutoverItems_insert BEFORE INSERT ON acctCutoverItems FOR EACH ROW
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM acctJournalEntries e WHERE e.id = NEW.entryId AND e.churchId = NEW.churchId AND e.sourceType = 'opening_balance') THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'cutover items belong to this church''s opening entry';
      END IF;
      IF EXISTS (SELECT 1 FROM acctSettings s WHERE s.churchId = NEW.churchId AND s.cutoverDate IS NOT NULL) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'cutover items can only be added while opening balances are entered';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM acctAccounts a WHERE a.id = NEW.accountId AND a.churchId = NEW.churchId) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'cutover item account belongs to another church';
      END IF;
      IF NEW.fundId IS NOT NULL AND NOT EXISTS (SELECT 1 FROM acctFunds f WHERE f.id = NEW.fundId AND f.churchId = NEW.churchId) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'cutover item fund belongs to another church';
      END IF;
    END`.execute(db);

  // A payment method can only point at the same church's account.
  for (const op of ["INSERT", "UPDATE"]) {
    await sql.raw(`
      CREATE TRIGGER trg_acctPaymentMethodAccounts_${op.toLowerCase()} BEFORE ${op} ON acctPaymentMethodAccounts FOR EACH ROW
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM acctAccounts a WHERE a.id = NEW.accountId AND a.churchId = NEW.churchId) THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a payment method must point at this church''s account';
        END IF;
      END`).execute(db);
  }

  // Churches set up before this migration get the default methods too (same list as
  // src/setup/paymentMethods.ts DEFAULT_METHODS, copied so this migration never changes).
  const defaults: [string, string][] = [
    ["cash", "undeposited_funds"], ["check", "undeposited_funds"], ["cheque", "undeposited_funds"],
    ["credit card", "stripe_balance"], ["card", "stripe_balance"], ["ach debit", "stripe_balance"], ["ach", "stripe_balance"], ["pad", "stripe_balance"],
  ];
  for (const [key, role] of defaults) {
    await sql`
      INSERT IGNORE INTO acctPaymentMethodAccounts (churchId, methodKey, accountId)
      SELECT s.churchId, ${key}, a.id FROM acctSettings s JOIN acctAccounts a ON a.churchId = s.churchId AND a.systemRole = ${role}`.execute(db);
  }

  // cutoverDate is set once, and only by the opening entry (entry 1, an opening_balance, on that
  // date); it can't move or be cleared afterwards.
  await sql`
    CREATE TRIGGER trg_acctSettings_cutover_once BEFORE UPDATE ON acctSettings FOR EACH ROW
    BEGIN
      IF OLD.cutoverDate IS NOT NULL AND (NEW.cutoverDate IS NULL OR NEW.cutoverDate <> OLD.cutoverDate) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'the cutover date cannot change once set';
      END IF;
      IF OLD.cutoverDate IS NULL AND NEW.cutoverDate IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM acctJournalEntries e WHERE e.churchId = NEW.churchId AND e.entryNumber = 1
          AND e.sourceType = 'opening_balance' AND e.entryDate = NEW.cutoverDate
      ) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'the cutover date is set only by posting opening balances';
      END IF;
      IF NEW.churchId <> OLD.churchId THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'settings cannot move to another church';
      END IF;
    END`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TRIGGER IF EXISTS trg_acctSettings_cutover_once`.execute(db);
  await sql`DROP TRIGGER IF EXISTS trg_acctPaymentMethodAccounts_insert`.execute(db);
  await sql`DROP TRIGGER IF EXISTS trg_acctPaymentMethodAccounts_update`.execute(db);
  await sql`DROP TABLE IF EXISTS acctCutoverItems`.execute(db);
  await sql`ALTER TABLE acctPeriodCloses DROP COLUMN afterEntryNumber`.execute(db);
  await sql`ALTER TABLE acctSettings DROP COLUMN cutoverDate`.execute(db);
  await sql`DROP TABLE IF EXISTS acctPaymentMethodAccounts`.execute(db);
}
