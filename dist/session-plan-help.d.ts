import { type ClaudeAuthOptions, type ClaudeAuthType, type ClaudePlan, type UpstreamErrorCode } from "./claude-auth.js";
import type { AuthProbe } from "./claude-auth-status.js";
import { type PlanWarningInput } from "./claude-plan-warning.js";
type Login = {
    auth: ClaudeAuthType;
    plan: ClaudePlan;
};
interface PlanHelpOptions extends ClaudeAuthOptions {
    warned?: boolean;
    onWarning?: (auth: ClaudeAuthType) => void;
}
export declare class SessionPlanHelp {
    private readonly check;
    private readonly report;
    private readonly show;
    private readonly options;
    private started;
    private readonly skipped;
    private warned;
    private refused;
    private local;
    private current;
    private closed;
    private revision;
    private stamps?;
    constructor(initial: PlanWarningInput, probe: AuthProbe, check: () => Promise<AuthProbe>, report: (login: Login) => void, show: (line: string) => void, options?: PlanHelpOptions);
    watch(): () => void;
    /** SessionStart after onboarding, or UserPromptSubmit if /login raced the watcher. */
    line(): string | undefined;
    /** Also called when a request reveals a login that the config files missed. */
    recheck(): Promise<void>;
    private refresh;
    private claim;
    refusal(code: UpstreamErrorCode, auth?: ClaudeAuthType): void;
    get refusalShown(): boolean;
}
export {};
//# sourceMappingURL=session-plan-help.d.ts.map