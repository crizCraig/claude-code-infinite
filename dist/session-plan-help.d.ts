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
    private closed;
    private revision;
    private fingerprint;
    private requestFingerprint?;
    private readonly requests;
    private stamps?;
    private readonly skipped;
    constructor(initial: PlanWarningInput, probe: AuthProbe, check: () => Promise<AuthProbe>, report: (login: Login) => void, options?: PlanHelpOptions);
    watch(): () => void;
    /** Only SessionStart and UserPromptSubmit consume notices. Ink owns the terminal. */
    line(): string | undefined;
    /** A new keychain credential can have exactly the same auth type and tier. */
    requestAuth(auth: ClaudeAuthType | undefined, fingerprint: string, record?: object): void;
    /** Ignore an old account's response if a switch raced the request. */
    currentRequest(record: object): boolean;
    recheck(): Promise<void>;
    private reportStatus;
    private refresh;
    answered(): void;
    refusal(code: UpstreamErrorCode, auth?: ClaudeAuthType): void;
    private source;
    exitLine(color: boolean): string | undefined;
}
export {};
//# sourceMappingURL=session-plan-help.d.ts.map