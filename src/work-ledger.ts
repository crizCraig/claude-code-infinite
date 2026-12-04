/**
 * Opt-ins for three independent server memory features (polychat
 * work_ledger_settings.py), each off by default, so a benchmark arm can turn on one at a
 * time. Each variable adds its feature to x-client-features; the server honors it only
 * when its own setting is `allow` (or `on` for everyone), never by header alone.
 *
 * - CCC_WORK_LEDGER=1 → `work-ledger`: a list of the summarized session's work item ids,
 *   each with the transcript lines of its first mention and largest write-up (no titles,
 *   no statuses), at the top of the memory message; ccc adds one sentence to the memtree
 *   MCP instructions on using it.
 * - CCC_RELEVANCE_RETENTION=1 → `relevance-retention`: the items' write-ups and the
 *   session's documents stay verbatim first, and the verbatim tail is capped (the active
 *   step kept).
 * - CCC_TARGET_RATIO=1 → `target-ratio`: the soft target at this request's measured
 *   chars per token.
 *
 * A persisted compressed prefix records which of these were on (memtree.ts
 * storageIdentityFor), so a resumed session never adopts the other arm's memory.
 */
export const WORK_LEDGER_ENV = "CCC_WORK_LEDGER";
export const WORK_LEDGER_FEATURE = "work-ledger";
export const RELEVANCE_RETENTION_ENV = "CCC_RELEVANCE_RETENTION";
export const RELEVANCE_RETENTION_FEATURE = "relevance-retention";
export const TARGET_RATIO_ENV = "CCC_TARGET_RATIO";
export const TARGET_RATIO_FEATURE = "target-ratio";

const OPT_INS: ReadonlyArray<readonly [string, string]> = [
  [WORK_LEDGER_ENV, WORK_LEDGER_FEATURE],
  [RELEVANCE_RETENTION_ENV, RELEVANCE_RETENTION_FEATURE],
  [TARGET_RATIO_ENV, TARGET_RATIO_FEATURE],
];

/** Appended to the MCP instructions when CCC_WORK_LEDGER is on. */
export const WORK_LEDGER_INSTRUCTION =
  "When the memory message has a work ledger, it only says where to look: read an " +
  "item's lines (read_lines on its ranges) before acting on it or treating it as done; " +
  "before declaring the work complete, account for each ledger item.";

function envOn(env: NodeJS.ProcessEnv, name: string): boolean {
  return ["1", "on", "true", "yes"].includes(String(env[name] ?? "").trim().toLowerCase());
}

export function workLedgerOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return envOn(env, WORK_LEDGER_ENV);
}

/** The memory features this process opts into, in a fixed order. */
export function memoryFeatureOptIns(env: NodeJS.ProcessEnv = process.env): string[] {
  return OPT_INS.filter(([name]) => envOn(env, name)).map(([, feature]) => feature);
}

/** `features` plus each opted-in memory feature. */
export function withWorkLedger(features: string, env: NodeJS.ProcessEnv = process.env): string {
  return [features, ...memoryFeatureOptIns(env)].join(",");
}
