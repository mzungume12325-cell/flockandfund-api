import { type Kysely, sql } from "kysely";

// Build step 5 in docs/fund-accounting-data-model.md: budgets, for the budget-vs-actual report.
//
// One budget per fiscal year, per income or expense account and per fund (or for all funds,
// fundId NULL), by month. month is the month of the fiscal year (1 = its first month), and
// fiscalYear is the calendar year the fiscal year ends in, so with a July start FY2027 runs
// July 2026 to June 2027. Amounts are in the account's natural sign: what's expected to come
// in for income, to go out for expenses.
//
// Budgets are plans, not books: they can be changed and deleted freely. Triggers only keep
// each line on its own church's accounts and funds.

export async function up(db: Kysely<any>): Promise<void> {
  // Reports sum lines per account and fund; this index holds everything they read from a line,
  // so a report on a big ledger doesn't fetch each line's row.
  await sql`CREATE INDEX idx_acctLines_report ON acctJournalLines (churchId, accountId, fundId, entryId, amountCents)`.execute(db);

  await sql`
    CREATE TABLE acctBudgetLines (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      fiscalYear smallint NOT NULL,
      accountId char(11) NOT NULL,
      fundId char(11) NULL,
      fundKey char(11) AS (COALESCE(fundId, '')) STORED,
      month tinyint NOT NULL,
      amountCents bigint NOT NULL,
      updatedBy varchar(100) NOT NULL,
      updatedAt datetime(3) NOT NULL,
      UNIQUE KEY uq_acctBudgetLines (churchId, fiscalYear, accountId, fundKey, month),
      CONSTRAINT fk_acctBudgetLines_account FOREIGN KEY (accountId) REFERENCES acctAccounts (id),
      CONSTRAINT fk_acctBudgetLines_fund FOREIGN KEY (fundId) REFERENCES acctFunds (id),
      CONSTRAINT chk_acctBudgetLines_month CHECK (month BETWEEN 1 AND 12),
      CONSTRAINT chk_acctBudgetLines_year CHECK (fiscalYear BETWEEN 2000 AND 2200)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  for (const op of ["INSERT", "UPDATE"]) {
    await sql.raw(`
      CREATE TRIGGER trg_acctBudgetLines_${op.toLowerCase()} BEFORE ${op} ON acctBudgetLines FOR EACH ROW
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM acctAccounts a WHERE a.id = NEW.accountId AND a.churchId = NEW.churchId AND a.type IN ('income', 'expense')) THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctBudgetLines: budgets are for this church''s income and expense accounts';
        END IF;
        IF NEW.fundId IS NOT NULL AND NOT EXISTS (SELECT 1 FROM acctFunds f WHERE f.id = NEW.fundId AND f.churchId = NEW.churchId) THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctBudgetLines: the fund belongs to another church';
        END IF;
      END`).execute(db);
  }
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE IF EXISTS acctBudgetLines`.execute(db);
  await sql`DROP INDEX idx_acctLines_report ON acctJournalLines`.execute(db);
}
