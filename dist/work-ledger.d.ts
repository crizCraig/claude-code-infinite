/**
 * The work ledger (polychat MEMTREE_WORK_LEDGER, off by default): with CCC_WORK_LEDGER=1
 * ccc declares `work-ledger` in x-client-features, so the server puts a ledger of the
 * summarized session's work items (open, deferred, with the transcript lines of each
 * write-up) at the top of the memory message, and ccc adds one sentence to the memtree MCP
 * instructions on using it. For benchmark arms: nothing changes unless the variable is set.
 */
export declare const WORK_LEDGER_ENV = "CCC_WORK_LEDGER";
export declare const WORK_LEDGER_FEATURE = "work-ledger";
/** Appended to the MCP instructions when on; ~230 characters. */
export declare const WORK_LEDGER_INSTRUCTION: string;
export declare function workLedgerOn(env?: NodeJS.ProcessEnv): boolean;
/** `features` plus `work-ledger` when CCC_WORK_LEDGER is on. */
export declare function withWorkLedger(features: string, env?: NodeJS.ProcessEnv): string;
//# sourceMappingURL=work-ledger.d.ts.map