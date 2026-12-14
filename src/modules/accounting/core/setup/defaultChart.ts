// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { AccountType, SystemRole } from "../db/types.js";

export interface ChartAccount {
  code: string;
  name: string;
  type: AccountType;
  systemRole?: SystemRole;
}

// Default chart of accounts for a small US church, cash basis (docs/fund-accounting-data-model.md).
// Codes follow the usual 1xxx assets, 2xxx liabilities, 3xxx net assets, 4xxx income, 5xxx expenses.
export const DEFAULT_CHART: ChartAccount[] = [
  { code: "1000", name: "Checking", type: "asset" },
  { code: "1010", name: "Savings", type: "asset" },
  { code: "1050", name: "Petty cash", type: "asset" },
  { code: "1100", name: "Stripe balance", type: "asset", systemRole: "stripe_balance" },
  { code: "1150", name: "Undeposited funds", type: "asset", systemRole: "undeposited_funds" },
  { code: "1900", name: "Gifts needing attention", type: "asset", systemRole: "gifts_needing_attention" },
  { code: "1910", name: "Unassigned Stripe activity", type: "asset", systemRole: "stripe_unassigned" },
  { code: "2000", name: "Church credit card", type: "liability" },
  { code: "2100", name: "Payroll liabilities", type: "liability" },
  { code: "3000", name: "Net assets", type: "net_assets", systemRole: "net_assets" },
  { code: "3100", name: "Transfers between funds", type: "net_assets", systemRole: "fund_transfers" },
  { code: "3200", name: "Released from restriction", type: "net_assets", systemRole: "restriction_releases" },
  { code: "3900", name: "Opening balance equity", type: "net_assets", systemRole: "opening_balance_equity" },
  { code: "4000", name: "Tithes and offerings", type: "income", systemRole: "contributions_default" },
  { code: "4100", name: "Designated gifts", type: "income" },
  { code: "4200", name: "In-kind gifts", type: "income", systemRole: "inkind_contributions" },
  { code: "4300", name: "Donor-covered fees", type: "income", systemRole: "donor_covered_fees_income" },
  { code: "4900", name: "Other income", type: "income" },
  { code: "5000", name: "Salaries", type: "expense" },
  { code: "5010", name: "Housing allowance", type: "expense" },
  { code: "5100", name: "Ministry", type: "expense" },
  { code: "5200", name: "Missions", type: "expense" },
  { code: "5300", name: "Building and utilities", type: "expense" },
  { code: "5400", name: "Processing fees", type: "expense", systemRole: "processing_fees_expense" },
  { code: "5410", name: "Platform fee", type: "expense", systemRole: "platform_fees_expense" },
  { code: "5420", name: "Dispute fees", type: "expense", systemRole: "dispute_fees_expense" },
  { code: "5500", name: "Bank fees", type: "expense" },
  { code: "5900", name: "Other expense", type: "expense" },
];
