/**
 * The work ledger (polychat MEMTREE_WORK_LEDGER, off by default): with CCC_WORK_LEDGER=1
 * ccc declares `work-ledger` in x-client-features, so the server puts a ledger of the
 * summarized session's work items (open, deferred, with the transcript lines of each
 * write-up) at the top of the memory message, and ccc adds one sentence to the memtree MCP
 * instructions on using it. For benchmark arms: nothing changes unless the variable is set.
 */
export const WORK_LEDGER_ENV = "CCC_WORK_LEDGER";
export const WORK_LEDGER_FEATURE = "work-ledger";

/** Appended to the MCP instructions when on; ~230 characters. */
export const WORK_LEDGER_INSTRUCTION =
  "When the memory message has a work ledger: before acting on an item from it, read the " +
  "item's original lines (read_lines on its range); before declaring the work complete, " +
  "account for every open ledger item.";

export function workLedgerOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return ["1", "on", "true", "yes"].includes(String(env[WORK_LEDGER_ENV] ?? "").trim().toLowerCase());
}

/** `features` plus `work-ledger` when CCC_WORK_LEDGER is on. */
export function withWorkLedger(features: string, env: NodeJS.ProcessEnv = process.env): string {
  return workLedgerOn(env) ? `${features},${WORK_LEDGER_FEATURE}` : features;
}
