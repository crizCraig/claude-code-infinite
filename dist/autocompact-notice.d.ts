import type { ClaudeAuthType } from "./claude-auth.js";
/**
 * In Claude Code 2.1.335 the local launch dialog and notice line check fNe()
 * (accountUUID ?? deviceID) in separate global config arrays. Record just those
 * acknowledgements. A settings choice or a first_try would mean something else.
 */
export declare function suppressAutocompactNotice(auth: ClaudeAuthType, env?: NodeJS.ProcessEnv, home?: string): Promise<void>;
//# sourceMappingURL=autocompact-notice.d.ts.map