import { type ClaudeAuthOptions, type ClaudeAuthType, type ClaudePlan, type UpstreamErrorCode } from "./claude-auth.js";
import type { AuthProbe } from "./claude-auth-status.js";
import { type PlanWarningInput } from "./claude-plan-warning.js";
import { type SignInWarningKind } from "./sign-in-notice.js";
type Login = {
    auth: ClaudeAuthType;
    plan: ClaudePlan;
};
interface PlanHelpOptions extends ClaudeAuthOptions {
    creditRefused?: boolean;
    initialFingerprint?: string;
    onCreditRefused?: () => void;
    statusAdvice?: (line?: string) => void;
    onWarning?: (auth: ClaudeAuthType, kind: SignInWarningKind) => void;
}
export declare class SessionPlanHelp {
    private initial;
    private probe;
    private readonly check;
    private readonly report;
    private readonly options;
    private started;
    private warned;
    private refused?;
    private delivered;
    private pending?;
    private refusalAuth?;
    private closed;
    private revision;
    private fingerprint;
    private requestFingerprint?;
    private readonly requests;
    private stamps?;
    private readonly skipped;
    constructor(initial: PlanWarningInput, probe: AuthProbe, check: () => Promise<AuthProbe>, report: (login: Login) => void, options?: PlanHelpOptions);
    watch(): () => void;
    /** Never consume a sign-in notice at the end of a turn. */
    stopLine(consume?: boolean): Promise<string | undefined>;
    private takeAdvice;
    private advice;
    /** SessionStart and UserPromptSubmit also cover versions without a stop hook. */
    line(): string | undefined;
    /** A new keychain credential can have exactly the same auth type and tier. */
    requestAuth(auth: ClaudeAuthType | undefined, fingerprint: string, record?: object): void;
    /** Ignore an old account's response if a switch raced the request. */
    currentRequest(record: object): boolean;
    recheck(): Promise<void>;
    private reportStatus;
    private refresh;
    answered(): void;
    private clearAdvice;
    refusal(code: UpstreamErrorCode, auth?: ClaudeAuthType): void;
    private publishAdvice;
    /** Claude Code truncates each status row to the terminal width. */
    private statusText;
    private source;
    exitLine(color: boolean): string | undefined;
}
export {};
//# sourceMappingURL=session-plan-help.d.ts.map