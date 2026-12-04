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
export declare const WORK_LEDGER_ENV = "CCC_WORK_LEDGER";
export declare const WORK_LEDGER_FEATURE = "work-ledger";
export declare const RELEVANCE_RETENTION_ENV = "CCC_RELEVANCE_RETENTION";
export declare const RELEVANCE_RETENTION_FEATURE = "relevance-retention";
export declare const TARGET_RATIO_ENV = "CCC_TARGET_RATIO";
export declare const TARGET_RATIO_FEATURE = "target-ratio";
/** Appended to the MCP instructions when CCC_WORK_LEDGER is on. */
export declare const WORK_LEDGER_INSTRUCTION: string;
export declare function workLedgerOn(env?: NodeJS.ProcessEnv): boolean;
/** The memory features this process opts into, in a fixed order. */
export declare function memoryFeatureOptIns(env?: NodeJS.ProcessEnv): string[];
/** `features` plus each opted-in memory feature. */
export declare function withWorkLedger(features: string, env?: NodeJS.ProcessEnv): string;
//# sourceMappingURL=work-ledger.d.ts.map