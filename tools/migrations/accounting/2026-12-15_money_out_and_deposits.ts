import { randomInt } from "node:crypto";
import { type Kysely, sql } from "kysely";

const ID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const newId = () => Array.from({ length: 11 }, () => ID_CHARS[randomInt(ID_CHARS.length)]).join("");

// Every column of each header except the two a void sets.
const FROZEN: Record<string, string[]> = {
  acctMoneyOut: ["id", "churchId", "paidOn", "payeeId", "paidFromAccountId", "method", "checkNumber", "memo", "totalCents", "entryId", "createdBy", "createdAt"],
  acctDeposits: ["id", "churchId", "depositedOn", "bankAccountId", "memo", "totalCents", "entryId", "createdBy", "createdAt"],
  acctTransfers: ["id", "churchId", "movedOn", "fromAccountId", "fromFundId", "toAccountId", "toFundId", "amountCents", "reason", "entryId", "createdBy", "createdAt"],
  acctReleases: ["id", "churchId", "releasedOn", "fundId", "kind", "amountCents", "reason", "entryId", "createdBy", "createdAt"],
};

const SOURCE: Record<string, string> = { acctMoneyOut: "money_out", acctDeposits: "deposit", acctTransfers: "transfer", acctReleases: "release" };

// "This entry is the church's newest": rows are written in the same transaction as the entry
// they describe, under the journal lock, so nothing can be attached to an older entry later.
const IS_LATEST = (entryIdExpr: string) => `EXISTS (SELECT 1 FROM acctJournalEntries e JOIN acctCounters c ON c.churchId = e.churchId AND c.name = 'journal'
          WHERE e.id = ${entryIdExpr} AND e.entryNumber = c.value)`;

// Build step 4 in docs/fund-accounting-data-model.md: money out, deposits, transfers and releases.
//
// Each of these is a form the treasurer fills in; its row keeps what they typed (payee, check
// number, the lines) and points at the one journal entry it posted. The rows are append-only
// like the ledger: a mistake is a void, which posts a reversing entry and records it here.
//
// - acctPayees: who money is paid to (vendors, missionaries, staff). Tax ids for 1099s come
//   later, encrypted; nothing sensitive is stored yet.
// - acctMoneyOut + acctMoneyOutLines: "write a check / pay a bill". Lines hit expense or
//   liability accounts (payroll withholding is a negative liability line).
// - acctDeposits + acctDepositItems: "I took this to the bank". Gift items take B1 gifts out of
//   Undeposited funds, fund by fund; other items cover rent, a fundraiser, cash over/short.
//   acctDepositedGifts makes sure no gift is deposited twice (freed again if the deposit is voided).
// - acctTransfers: between funds (the board moves General into a reserve) or between accounts
//   (checking to savings, paying the church credit card).
// - acctReleases: donor-restricted money becoming unrestricted, when its purpose is met or its
//   release date passes.
//
// Also adds the two system accounts these post through to every church that has accounting.

export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE acctPayees (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      name varchar(200) NOT NULL,
      email varchar(255) NULL,
      address varchar(500) NULL,
      is1099 tinyint(1) NOT NULL DEFAULT 0,
      notes varchar(1000) NULL,
      active tinyint(1) NOT NULL DEFAULT 1,
      KEY idx_acctPayees_church (churchId, name)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  await sql`
    CREATE TABLE acctMoneyOut (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      paidOn date NOT NULL,
      payeeId char(11) NULL,
      paidFromAccountId char(11) NOT NULL,
      method enum('check','card','ach','cash','other') NOT NULL,
      checkNumber varchar(20) NULL,
      memo varchar(500) NULL,
      totalCents bigint NOT NULL,
      entryId char(11) NOT NULL,
      createdBy varchar(100) NOT NULL,
      createdAt datetime(3) NOT NULL,
      voidEntryId char(11) NULL,
      voidReason varchar(500) NULL,
      UNIQUE KEY uq_acctMoneyOut_check (churchId, paidFromAccountId, checkNumber),
      UNIQUE KEY uq_acctMoneyOut_entry (entryId),
      KEY idx_acctMoneyOut_date (churchId, paidOn),
      CONSTRAINT fk_acctMoneyOut_payee FOREIGN KEY (payeeId) REFERENCES acctPayees (id),
      CONSTRAINT fk_acctMoneyOut_from FOREIGN KEY (paidFromAccountId) REFERENCES acctAccounts (id),
      CONSTRAINT fk_acctMoneyOut_entry FOREIGN KEY (entryId) REFERENCES acctJournalEntries (id),
      CONSTRAINT fk_acctMoneyOut_void FOREIGN KEY (voidEntryId) REFERENCES acctJournalEntries (id),
      CONSTRAINT chk_acctMoneyOut_total CHECK (totalCents > 0),
      CONSTRAINT chk_acctMoneyOut_check CHECK (method <> 'check' OR checkNumber IS NOT NULL)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  await sql`
    CREATE TABLE acctMoneyOutLines (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      moneyOutId char(11) NOT NULL,
      lineNo int NOT NULL,
      accountId char(11) NOT NULL,
      fundId char(11) NOT NULL,
      amountCents bigint NOT NULL,
      memo varchar(500) NULL,
      UNIQUE KEY uq_acctMoneyOutLines_no (moneyOutId, lineNo),
      CONSTRAINT fk_acctMoneyOutLines_parent FOREIGN KEY (moneyOutId) REFERENCES acctMoneyOut (id),
      CONSTRAINT fk_acctMoneyOutLines_account FOREIGN KEY (accountId) REFERENCES acctAccounts (id),
      CONSTRAINT fk_acctMoneyOutLines_fund FOREIGN KEY (fundId) REFERENCES acctFunds (id),
      CONSTRAINT chk_acctMoneyOutLines_amount CHECK (amountCents <> 0)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  await sql`
    CREATE TABLE acctDeposits (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      depositedOn date NOT NULL,
      bankAccountId char(11) NOT NULL,
      memo varchar(500) NULL,
      totalCents bigint NOT NULL,
      entryId char(11) NOT NULL,
      createdBy varchar(100) NOT NULL,
      createdAt datetime(3) NOT NULL,
      voidEntryId char(11) NULL,
      voidReason varchar(500) NULL,
      UNIQUE KEY uq_acctDeposits_entry (entryId),
      KEY idx_acctDeposits_date (churchId, depositedOn),
      CONSTRAINT fk_acctDeposits_bank FOREIGN KEY (bankAccountId) REFERENCES acctAccounts (id),
      CONSTRAINT fk_acctDeposits_entry FOREIGN KEY (entryId) REFERENCES acctJournalEntries (id),
      CONSTRAINT fk_acctDeposits_void FOREIGN KEY (voidEntryId) REFERENCES acctJournalEntries (id),
      CONSTRAINT chk_acctDeposits_total CHECK (totalCents > 0)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  await sql`
    CREATE TABLE acctDepositItems (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      depositId char(11) NOT NULL,
      kind enum('gifts','other') NOT NULL,
      donationBatchId char(11) NULL,
      accountId char(11) NOT NULL,
      fundId char(11) NOT NULL,
      amountCents bigint NOT NULL,
      memo varchar(500) NULL,
      CONSTRAINT fk_acctDepositItems_parent FOREIGN KEY (depositId) REFERENCES acctDeposits (id),
      CONSTRAINT fk_acctDepositItems_account FOREIGN KEY (accountId) REFERENCES acctAccounts (id),
      CONSTRAINT fk_acctDepositItems_fund FOREIGN KEY (fundId) REFERENCES acctFunds (id),
      CONSTRAINT chk_acctDepositItems_amount CHECK (amountCents <> 0)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  // activeDonationId is the donation id while the deposit stands, NULL once it's voided: the
  // unique key then lets the gift be deposited again.
  await sql`
    CREATE TABLE acctDepositedGifts (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      depositId char(11) NOT NULL,
      donationId char(11) NOT NULL,
      activeDonationId char(11) NULL,
      UNIQUE KEY uq_acctDepositedGifts_active (churchId, activeDonationId),
      KEY idx_acctDepositedGifts_deposit (depositId),
      CONSTRAINT fk_acctDepositedGifts_parent FOREIGN KEY (depositId) REFERENCES acctDeposits (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  await sql`
    CREATE TABLE acctTransfers (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      movedOn date NOT NULL,
      fromAccountId char(11) NOT NULL,
      fromFundId char(11) NOT NULL,
      toAccountId char(11) NOT NULL,
      toFundId char(11) NOT NULL,
      amountCents bigint NOT NULL,
      reason varchar(500) NOT NULL,
      entryId char(11) NOT NULL,
      createdBy varchar(100) NOT NULL,
      createdAt datetime(3) NOT NULL,
      voidEntryId char(11) NULL,
      voidReason varchar(500) NULL,
      UNIQUE KEY uq_acctTransfers_entry (entryId),
      CONSTRAINT fk_acctTransfers_entry FOREIGN KEY (entryId) REFERENCES acctJournalEntries (id),
      CONSTRAINT fk_acctTransfers_void FOREIGN KEY (voidEntryId) REFERENCES acctJournalEntries (id),
      CONSTRAINT chk_acctTransfers_amount CHECK (amountCents > 0)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  await sql`
    CREATE TABLE acctReleases (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      releasedOn date NOT NULL,
      fundId char(11) NOT NULL,
      kind enum('purpose_met','time_passed') NOT NULL,
      amountCents bigint NOT NULL,
      reason varchar(500) NOT NULL,
      entryId char(11) NOT NULL,
      createdBy varchar(100) NOT NULL,
      createdAt datetime(3) NOT NULL,
      voidEntryId char(11) NULL,
      voidReason varchar(500) NULL,
      UNIQUE KEY uq_acctReleases_entry (entryId),
      KEY idx_acctReleases_fund (churchId, fundId),
      CONSTRAINT fk_acctReleases_fund FOREIGN KEY (fundId) REFERENCES acctFunds (id),
      CONSTRAINT fk_acctReleases_entry FOREIGN KEY (entryId) REFERENCES acctJournalEntries (id),
      CONSTRAINT fk_acctReleases_void FOREIGN KEY (voidEntryId) REFERENCES acctJournalEntries (id),
      CONSTRAINT chk_acctReleases_amount CHECK (amountCents > 0)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  // Same-church guards and append-only rules. Headers may only change by being voided once
  // (voidEntryId and voidReason from NULL to a value); detail rows never change.
  for (const table of Object.keys(FROZEN)) {
    await sql.raw(`
      CREATE TRIGGER trg_${table}_void_only BEFORE UPDATE ON ${table} FOR EACH ROW
      BEGIN
        IF OLD.voidEntryId IS NOT NULL OR NEW.voidEntryId IS NULL OR NEW.voidReason IS NULL THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${table} rows change only by being voided, once';
        END IF;
        IF ${FROZEN[table].map((c) => `NOT (NEW.${c} <=> OLD.${c})`).join(" OR ")} THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${table} rows change only by being voided, once';
        END IF;
        IF NOT EXISTS (SELECT 1 FROM acctJournalEntries e WHERE e.id = NEW.voidEntryId AND e.churchId = NEW.churchId AND e.reversesEntryId = NEW.entryId) THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a void must point at the reversal of this entry';
        END IF;
      END`).execute(db);
    await sql.raw(`
      CREATE TRIGGER trg_${table}_no_delete BEFORE DELETE ON ${table} FOR EACH ROW
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${table} is append-only: void it instead'`).execute(db);
    await sql.raw(`
      CREATE TRIGGER trg_${table}_insert BEFORE INSERT ON ${table} FOR EACH ROW
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM acctJournalEntries e WHERE e.id = NEW.entryId AND e.churchId = NEW.churchId
            AND e.sourceType = '${SOURCE[table]}' AND e.sourceId = NEW.id AND e.reversesEntryId IS NULL) THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${table}: the entry must be this church''s, posted for this row';
        END IF;
        IF NOT ${IS_LATEST("NEW.entryId")} THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${table}: a row is written with its entry, not later';
        END IF;
        IF NEW.voidEntryId IS NOT NULL THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${table}: a new row cannot start voided';
        END IF;
      END`).execute(db);
  }
  for (const table of ["acctMoneyOutLines", "acctDepositItems"]) {
    for (const op of ["UPDATE", "DELETE"]) {
      await sql.raw(`
        CREATE TRIGGER trg_${table}_no_${op.toLowerCase()} BEFORE ${op} ON ${table} FOR EACH ROW
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${table} is append-only: void the parent instead'`).execute(db);
    }
  }
  // Detail rows: the parent is this church's, still standing, and was just posted.
  const children: [string, string, string, string][] = [
    ["acctMoneyOutLines", "acctMoneyOut", "moneyOutId", ""],
    ["acctDepositItems", "acctDeposits", "depositId", ""],
    ["acctDepositedGifts", "acctDeposits", "depositId", `
        IF NOT (NEW.activeDonationId <=> NEW.donationId) THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctDepositedGifts: a new row is active for its own gift';
        END IF;`],
  ];
  for (const [table, parent, key, extra] of children) {
    await sql.raw(`
      CREATE TRIGGER trg_${table}_insert BEFORE INSERT ON ${table} FOR EACH ROW
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM ${parent} p WHERE p.id = NEW.${key} AND p.churchId = NEW.churchId AND p.voidEntryId IS NULL
            AND ${IS_LATEST("p.entryId")}) THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${table}: rows are added only with their ${parent} row, in the same church';
        END IF;${extra}
      END`).execute(db);
  }
  await sql`
    CREATE TRIGGER trg_acctDepositedGifts_release_only BEFORE UPDATE ON acctDepositedGifts FOR EACH ROW
    BEGIN
      IF NEW.activeDonationId IS NOT NULL OR NEW.id <> OLD.id OR NEW.churchId <> OLD.churchId OR NEW.depositId <> OLD.depositId OR NEW.donationId <> OLD.donationId THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a deposited gift can only be freed, by voiding its deposit';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM acctDeposits d WHERE d.id = OLD.depositId AND d.voidEntryId IS NOT NULL) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a deposited gift can only be freed, by voiding its deposit';
      END IF;
    END`.execute(db);
  await sql`
    CREATE TRIGGER trg_acctDepositedGifts_no_delete BEFORE DELETE ON acctDepositedGifts FOR EACH ROW
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctDepositedGifts is append-only'`.execute(db);

  // The two accounts transfers and releases post through, for churches set up before this step
  // (same as src/setup/defaultChart.ts, copied so this migration never changes). If a church
  // already used the code, the next free one is taken.
  const roles: [string, string, string][] = [["fund_transfers", "3100", "Transfers between funds"], ["restriction_releases", "3200", "Released from restriction"]];
  const churches = (await sql<{ churchId: string }>`SELECT churchId FROM acctSettings`.execute(db)).rows;
  for (const { churchId } of churches) {
    for (const [role, code, name] of roles) {
      const has = (await sql<{ n: number }>`SELECT COUNT(*) AS n FROM acctAccounts WHERE churchId = ${churchId} AND systemRole = ${role}`.execute(db)).rows[0];
      if (Number(has.n)) continue;
      let free = Number(code);
      while (Number((await sql<{ n: number }>`SELECT COUNT(*) AS n FROM acctAccounts WHERE churchId = ${churchId} AND code = ${String(free)}`.execute(db)).rows[0].n)) free++;
      const sort = Number((await sql<{ m: number }>`SELECT COALESCE(MAX(sort), 0) AS m FROM acctAccounts WHERE churchId = ${churchId}`.execute(db)).rows[0].m) + 10;
      const id = newId();
      await sql`INSERT INTO acctAccounts (id, churchId, code, name, type, systemRole, active, sort)
        VALUES (${id}, ${churchId}, ${String(free)}, ${name}, 'net_assets', ${role}, 1, ${sort})`.execute(db);
    }
  }
}

export async function down(db: Kysely<any>): Promise<void> {
  for (const t of ["acctDepositedGifts", "acctDepositItems", "acctDeposits", "acctMoneyOutLines", "acctMoneyOut", "acctTransfers", "acctReleases", "acctPayees"]) {
    await sql.raw(`DROP TABLE IF EXISTS ${t}`).execute(db);
  }
  // The added accounts stay: once lines use them they can't be removed, and unused they do no harm.
}
