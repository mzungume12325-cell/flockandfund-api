// Fund accounting (Flock & Fund). The ledger itself lives in core/, generated from the accounting
// package where it is written and tested; this folder is the thin layer that lets a logged-in
// treasurer reach it.
export { createAccountingRouter } from "./AccountingRouter.js";
export { startAccountingJobs } from "./AccountingJobs.js";
export const accountingModuleName = "accounting";
