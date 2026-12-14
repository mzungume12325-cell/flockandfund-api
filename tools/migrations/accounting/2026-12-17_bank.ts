import { type Kysely, sql } from "kysely";

// Build step 7 in docs/fund-accounting-data-model.md: bank files, matching and reconciliation.
//
// - acctBankAccounts: the church's real bank and card accounts, each tied to one ledger account
//   (an asset or liability with no system role).
// - acctBankImports + acctBankTxns: CSV files the treasurer downloads from the bank, one row per
//   statement line. A file is recorded once (by its hash) and a line once (by the bank's id, or
//   a fingerprint of date, amount and description), so overlapping files add nothing twice.
//   Bank lines never change, except being marked "ignore" (and unmarked).
// - acctBankMatches: which ledger items a bank line is. An item is one entry's total on that
//   ledger account (a deposit split over three funds is one item), or an outstanding check or
//   deposit in transit from the cutover. Matches can be undone; they only help reconciliation.
// - acctReconciliations + acctClearedItems: the monthly "does the bank agree with the books".
//   Items are ticked as cleared until starting balance + cleared items = the statement's
//   ending balance. A finished reconciliation is locked: it and its ticks never change.
//
// Amounts are debit-positive on the ledger account, as in journal lines: money into a checking
// account is positive, a charge on the church card is negative.

export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE acctBankAccounts (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      accountId char(11) NOT NULL,
      name varchar(100) NOT NULL,
      last4 varchar(4) NULL,
      active tinyint(1) NOT NULL DEFAULT 1,
      UNIQUE KEY uq_acctBankAccounts_account (accountId),
      KEY idx_acctBankAccounts_church (churchId),
      CONSTRAINT fk_acctBankAccounts_account FOREIGN KEY (accountId) REFERENCES acctAccounts (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  await sql`
    CREATE TABLE acctBankImports (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      bankAccountId char(11) NOT NULL,
      fileName varchar(255) NOT NULL,
      fileHash char(64) NOT NULL,
      rowCount int NOT NULL,
      addedCount int NOT NULL,
      importedBy varchar(100) NOT NULL,
      importedAt datetime(3) NOT NULL,
      UNIQUE KEY uq_acctBankImports_file (bankAccountId, fileHash),
      CONSTRAINT fk_acctBankImports_bank FOREIGN KEY (bankAccountId) REFERENCES acctBankAccounts (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  await sql`
    CREATE TABLE acctBankTxns (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      bankAccountId char(11) NOT NULL,
      importId char(11) NOT NULL,
      txnDate date NOT NULL,
      amountCents bigint NOT NULL,
      description varchar(500) NOT NULL,
      checkNumber varchar(20) NULL,
      externalId varchar(100) NOT NULL,
      ignoredReason varchar(200) NULL,
      ignoredBy varchar(100) NULL,
      UNIQUE KEY uq_acctBankTxns_external (bankAccountId, externalId),
      KEY idx_acctBankTxns_date (bankAccountId, txnDate),
      CONSTRAINT fk_acctBankTxns_bank FOREIGN KEY (bankAccountId) REFERENCES acctBankAccounts (id),
      CONSTRAINT fk_acctBankTxns_import FOREIGN KEY (importId) REFERENCES acctBankImports (id),
      CONSTRAINT chk_acctBankTxns_amount CHECK (amountCents <> 0)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  // itemKey is "<entryId>" or "cutover:<cutoverItemId>", so one unique key covers both kinds.
  await sql`
    CREATE TABLE acctBankMatches (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      bankTxnId char(11) NOT NULL,
      accountId char(11) NOT NULL,
      entryId char(11) NULL,
      cutoverItemId char(11) NULL,
      itemKey varchar(20) AS (COALESCE(entryId, CONCAT('cutover:', cutoverItemId))) STORED,
      amountCents bigint NOT NULL,
      matchedBy varchar(100) NOT NULL,
      matchedAt datetime(3) NOT NULL,
      UNIQUE KEY uq_acctBankMatches_item (accountId, itemKey),
      KEY idx_acctBankMatches_txn (bankTxnId),
      CONSTRAINT fk_acctBankMatches_txn FOREIGN KEY (bankTxnId) REFERENCES acctBankTxns (id),
      CONSTRAINT fk_acctBankMatches_entry FOREIGN KEY (entryId) REFERENCES acctJournalEntries (id),
      CONSTRAINT fk_acctBankMatches_cutover FOREIGN KEY (cutoverItemId) REFERENCES acctCutoverItems (id),
      CONSTRAINT chk_acctBankMatches_kind CHECK ((entryId IS NULL) <> (cutoverItemId IS NULL))
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  // openKey is set only while in progress, so each bank account has at most one open reconciliation.
  await sql`
    CREATE TABLE acctReconciliations (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      bankAccountId char(11) NOT NULL,
      accountId char(11) NOT NULL,
      statementEndDate date NOT NULL,
      statementEndCents bigint NOT NULL,
      startingCents bigint NOT NULL,
      status enum('in_progress','done') NOT NULL,
      openKey char(11) AS (IF(status = 'in_progress', bankAccountId, NULL)) STORED,
      createdBy varchar(100) NOT NULL,
      createdAt datetime(3) NOT NULL,
      completedBy varchar(100) NULL,
      completedAt datetime(3) NULL,
      UNIQUE KEY uq_acctReconciliations_open (openKey),
      KEY idx_acctReconciliations_bank (bankAccountId, statementEndDate),
      CONSTRAINT fk_acctReconciliations_bank FOREIGN KEY (bankAccountId) REFERENCES acctBankAccounts (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  await sql`
    CREATE TABLE acctClearedItems (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      reconciliationId char(11) NOT NULL,
      accountId char(11) NOT NULL,
      entryId char(11) NULL,
      cutoverItemId char(11) NULL,
      itemKey varchar(20) AS (COALESCE(entryId, CONCAT('cutover:', cutoverItemId))) STORED,
      amountCents bigint NOT NULL,
      UNIQUE KEY uq_acctClearedItems_item (accountId, itemKey),
      KEY idx_acctClearedItems_rec (reconciliationId),
      CONSTRAINT fk_acctClearedItems_rec FOREIGN KEY (reconciliationId) REFERENCES acctReconciliations (id),
      CONSTRAINT fk_acctClearedItems_entry FOREIGN KEY (entryId) REFERENCES acctJournalEntries (id),
      CONSTRAINT fk_acctClearedItems_cutover FOREIGN KEY (cutoverItemId) REFERENCES acctCutoverItems (id),
      CONSTRAINT chk_acctClearedItems_kind CHECK ((entryId IS NULL) <> (cutoverItemId IS NULL))
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  const raw = (q: string) => sql.raw(q).execute(db);

  // Bank accounts: on one of the church's own asset or liability accounts with no system role.
  for (const op of ["INSERT", "UPDATE"]) {
    await raw(`
      CREATE TRIGGER trg_acctBankAccounts_${op.toLowerCase()} BEFORE ${op} ON acctBankAccounts FOR EACH ROW
      BEGIN
        ${op === "UPDATE" ? `IF NEW.churchId <> OLD.churchId OR NEW.accountId <> OLD.accountId THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a bank account stays on its ledger account';
        END IF;` : ""}
        IF NOT EXISTS (SELECT 1 FROM acctAccounts a WHERE a.id = NEW.accountId AND a.churchId = NEW.churchId
            AND a.type IN ('asset', 'liability') AND a.systemRole IS NULL) THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctBankAccounts: a bank or card account of this church, with no system role';
        END IF;
      END`);
  }
  await raw(`CREATE TRIGGER trg_acctBankAccounts_no_delete BEFORE DELETE ON acctBankAccounts FOR EACH ROW
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctBankAccounts: switch it off instead'`);

  // Imports and bank lines: same church as their bank account; append-only (lines may only be ignored or unignored).
  for (const table of ["acctBankImports", "acctBankTxns"]) {
    await raw(`
      CREATE TRIGGER trg_${table}_insert BEFORE INSERT ON ${table} FOR EACH ROW
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM acctBankAccounts b WHERE b.id = NEW.bankAccountId AND b.churchId = NEW.churchId) THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${table}: the bank account belongs to another church';
        END IF;
        ${table === "acctBankTxns" ? `IF NOT EXISTS (SELECT 1 FROM acctBankImports i WHERE i.id = NEW.importId AND i.bankAccountId = NEW.bankAccountId) THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctBankTxns: the import is for another bank account';
        END IF;` : ""}
      END`);
    await raw(`CREATE TRIGGER trg_${table}_no_delete BEFORE DELETE ON ${table} FOR EACH ROW
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${table} is append-only'`);
  }
  await raw(`CREATE TRIGGER trg_acctBankImports_no_update BEFORE UPDATE ON acctBankImports FOR EACH ROW
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctBankImports is append-only'`);
  const txnCols = ["id", "churchId", "bankAccountId", "importId", "txnDate", "amountCents", "description", "checkNumber", "externalId"];
  await raw(`
    CREATE TRIGGER trg_acctBankTxns_ignore_only BEFORE UPDATE ON acctBankTxns FOR EACH ROW
    BEGIN
      IF ${txnCols.map((c) => `NOT (NEW.${c} <=> OLD.${c})`).join(" OR ")} THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a bank line can only be ignored or unignored';
      END IF;
    END`);

  // Matches and cleared items point at this church's entries and cutover items on that account,
  // never the opening entry, and carry the item's real amount (the entry's total on the account,
  // or the cutover item signed: a check takes money out).
  const itemCheck = (table: string) => `
        IF (NEW.entryId IS NULL) = (NEW.cutoverItemId IS NULL) THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${table}: exactly one of entryId and cutoverItemId';
        END IF;
        IF NEW.entryId IS NOT NULL AND NOT EXISTS (SELECT 1 FROM acctJournalLines l WHERE l.entryId = NEW.entryId AND l.churchId = NEW.churchId AND l.accountId = NEW.accountId) THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${table}: the entry has no lines on this account';
        END IF;
        IF NEW.entryId IS NOT NULL AND EXISTS (SELECT 1 FROM acctJournalEntries e WHERE e.id = NEW.entryId AND e.sourceType = 'opening_balance') THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${table}: the opening entry is the starting balance, not an item';
        END IF;
        IF NEW.entryId IS NOT NULL AND NEW.amountCents <> (SELECT SUM(l.amountCents) FROM acctJournalLines l WHERE l.entryId = NEW.entryId AND l.accountId = NEW.accountId) THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${table}: the amount isn''t the entry''s total on this account';
        END IF;
        IF NEW.cutoverItemId IS NOT NULL AND NOT EXISTS (SELECT 1 FROM acctCutoverItems c WHERE c.id = NEW.cutoverItemId AND c.churchId = NEW.churchId
            AND c.accountId = NEW.accountId AND c.kind IN ('outstanding_check', 'deposit_in_transit')
            AND NEW.amountCents = IF(c.kind = 'outstanding_check', -c.amountCents, c.amountCents)) THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${table}: not an outstanding check or deposit in transit on this account, at its amount';
        END IF;`;
  await raw(`
    CREATE TRIGGER trg_acctBankMatches_insert BEFORE INSERT ON acctBankMatches FOR EACH ROW
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM acctBankTxns t JOIN acctBankAccounts b ON b.id = t.bankAccountId
          WHERE t.id = NEW.bankTxnId AND t.churchId = NEW.churchId AND b.accountId = NEW.accountId) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctBankMatches: the bank line is on another account or church';
      END IF;${itemCheck("acctBankMatches")}
    END`);
  await raw(`CREATE TRIGGER trg_acctBankMatches_no_update BEFORE UPDATE ON acctBankMatches FOR EACH ROW
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctBankMatches: unmatch and match again instead'`);

  await raw(`
    CREATE TRIGGER trg_acctClearedItems_insert BEFORE INSERT ON acctClearedItems FOR EACH ROW
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM acctReconciliations r WHERE r.id = NEW.reconciliationId AND r.churchId = NEW.churchId
          AND r.accountId = NEW.accountId AND r.status = 'in_progress') THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctClearedItems: only an open reconciliation of this account can clear items';
      END IF;${itemCheck("acctClearedItems")}
      -- On this statement: dated by its end, or matched to a bank line dated by its end.
      IF COALESCE((SELECT e.entryDate FROM acctJournalEntries e WHERE e.id = NEW.entryId),
                  (SELECT c.itemDate FROM acctCutoverItems c WHERE c.id = NEW.cutoverItemId)) > (SELECT r.statementEndDate FROM acctReconciliations r WHERE r.id = NEW.reconciliationId)
          AND NOT EXISTS (SELECT 1 FROM acctBankMatches m JOIN acctBankTxns t ON t.id = m.bankTxnId
            WHERE m.accountId = NEW.accountId AND m.entryId <=> NEW.entryId AND m.cutoverItemId <=> NEW.cutoverItemId AND t.txnDate <= (SELECT r.statementEndDate FROM acctReconciliations r WHERE r.id = NEW.reconciliationId)) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctClearedItems: the item is after the statement''s end';
      END IF;
    END`);
  await raw(`CREATE TRIGGER trg_acctClearedItems_no_update BEFORE UPDATE ON acctClearedItems FOR EACH ROW
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctClearedItems: untick and tick again instead'`);
  await raw(`
    CREATE TRIGGER trg_acctClearedItems_delete BEFORE DELETE ON acctClearedItems FOR EACH ROW
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM acctReconciliations r WHERE r.id = OLD.reconciliationId AND r.status = 'in_progress') THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a finished reconciliation is locked';
      END IF;
    END`);

  // Reconciliations: the bank account's own ledger account; open ones can be abandoned, finished ones never change.
  await raw(`
    CREATE TRIGGER trg_acctReconciliations_insert BEFORE INSERT ON acctReconciliations FOR EACH ROW
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM acctBankAccounts b WHERE b.id = NEW.bankAccountId AND b.churchId = NEW.churchId AND b.accountId = NEW.accountId) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctReconciliations: the bank account belongs to another church';
      END IF;
      IF NEW.status <> 'in_progress' THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a reconciliation starts in progress';
      END IF;
      IF EXISTS (SELECT 1 FROM acctReconciliations r WHERE r.bankAccountId = NEW.bankAccountId AND r.status = 'done' AND r.statementEndDate >= NEW.statementEndDate) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a reconciliation must end after the last finished one';
      END IF;
      -- It starts where the last finished one ended; the first starts at the bank's balance on the
      -- cutover day (opening book balance, plus outstanding checks, less deposits in transit).
      IF NEW.startingCents <> COALESCE(
          (SELECT r.statementEndCents FROM acctReconciliations r WHERE r.bankAccountId = NEW.bankAccountId AND r.status = 'done'
            ORDER BY r.statementEndDate DESC LIMIT 1),
          (SELECT COALESCE(SUM(l.amountCents), 0) FROM acctJournalLines l JOIN acctJournalEntries e ON e.id = l.entryId
            WHERE l.churchId = NEW.churchId AND l.accountId = NEW.accountId AND e.sourceType = 'opening_balance')
          + (SELECT COALESCE(SUM(IF(c.kind = 'outstanding_check', c.amountCents, -c.amountCents)), 0) FROM acctCutoverItems c
            WHERE c.churchId = NEW.churchId AND c.accountId = NEW.accountId AND c.kind IN ('outstanding_check', 'deposit_in_transit'))) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a reconciliation starts where the last finished one ended';
      END IF;
    END`);
  const recCols = ["id", "churchId", "bankAccountId", "accountId", "statementEndDate", "statementEndCents", "startingCents", "createdBy", "createdAt"];
  await raw(`
    CREATE TRIGGER trg_acctReconciliations_update BEFORE UPDATE ON acctReconciliations FOR EACH ROW
    BEGIN
      IF OLD.status = 'done' OR NEW.status <> 'done' OR NEW.completedBy IS NULL OR NEW.completedAt IS NULL
          OR ${recCols.map((c) => `NOT (NEW.${c} <=> OLD.${c})`).join(" OR ")} THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a reconciliation changes only by being finished, once';
      END IF;
      IF NEW.statementEndCents <> NEW.startingCents + (SELECT COALESCE(SUM(c.amountCents), 0) FROM acctClearedItems c WHERE c.reconciliationId = NEW.id) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a reconciliation finishes only when it balances';
      END IF;
    END`);
  await raw(`
    CREATE TRIGGER trg_acctReconciliations_delete BEFORE DELETE ON acctReconciliations FOR EACH ROW
    BEGIN
      IF OLD.status = 'done' THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a finished reconciliation is locked';
      END IF;
    END`);
}

export async function down(db: Kysely<any>): Promise<void> {
  for (const t of ["acctClearedItems", "acctReconciliations", "acctBankMatches", "acctBankTxns", "acctBankImports", "acctBankAccounts"]) {
    await sql.raw(`DROP TABLE IF EXISTS ${t}`).execute(db);
  }
}
