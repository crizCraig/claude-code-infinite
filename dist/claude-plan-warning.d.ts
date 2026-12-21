/**
 * Billing advice for confirmed logins and credit refusals. A bare refusal
 * marker can explain a previous failure, but cannot establish who is signed
 * in now. Only a successful status probe can trigger a sign-in warning.
 */
import type { ApiKeyOverride, ApiKeySource, ClaudeAuthType, ClaudePlan } from "./claude-auth.js";
/** The file in ccc's config directory holding the last sign-in type Claude Code sent. */
export declare const SEEN_AUTH_FILE = "claude-auth-seen";
/** Present while Anthropic's last answer to Claude Code was a credit refusal. */
export declare const CREDIT_REFUSED_FILE = "claude-credit-refused";
export declare const PAID_PLANS: readonly ClaudePlan[];
export interface PlanWarningInput {
    /** From env and Claude Code's config files (claudeAuthFromConfig). */
    auth: ClaudeAuthType;
    /** From Claude Code's config files (claudePlanFromConfig). */
    plan: ClaudePlan;
    /** What Claude Code's own requests last showed, when known. */
    seen?: ClaudeAuthType;
    /** A claude.ai login is on file (claudeSubscriptionLogin), whatever else is set. */
    subscriptionLogin?: boolean;
}
/** Only apply to a confirmed status, never to the config-file guess. */
export declare function needsPlanWarning({ auth, plan }: PlanWarningInput): boolean;
/** `claude --version`, `claude doctor` and the like: no session, so no line. */
export declare function isInfoOnlyRun(args: readonly string[]): boolean;
/**
 * Whether a credit_balance_too_low refusal gets the advice at exit: for every
 * sign-in type. An OAuth token is no proof of a plan: Claude Code's "Anthropic
 * Console account" sign-in (API usage billing) sends one too, with no plan tier
 * on record, and that is how most new users met this refusal. Only a
 * subscription token with a paid tier on record is spared the advice to
 * `/login` with a plan it already has.
 */
export declare function creditAdviceApplies(auth: ClaudeAuthType | undefined, plan: ClaudePlan): boolean;
/** The credit refusal's advice, naming the env variable or setting when one is known. */
export declare function creditAdviceText(color: boolean, source?: ApiKeySource): string;
export declare function apiKeyOverrideText(override: ApiKeyOverride, color: boolean): string;
export interface CreditReminderInput {
    /** A credit refusal is on file from an earlier session (creditRefusedOnFile). */
    refused: boolean;
    /** From Claude Code's config files (claudePlanFromConfig). */
    plan: ClaudePlan;
}
/** True when an earlier session was refused for credit and no paid tier is on record yet. */
export declare function needsCreditReminder(input: CreditReminderInput): boolean;
/**
 * Remembers a credit refusal across launches and sessions: every refusal
 * writes the marker and every answered request removes it, whatever this
 * process saw before, since other ccc sessions share the file.
 */
export declare class CreditRefusalMemory {
    private readonly configDir;
    /** A refusal was on file when this launch started. */
    readonly refusedAtStart: boolean;
    constructor(configDir: string);
    refused(): void;
    answered(): void;
}
/** The last sign-in type Claude Code's requests showed, or undefined. */
export declare function readSeenClaudeAuth(configDir: string): ClaudeAuthType | undefined;
/** Keep a subscription or API-key sign-in for the next launch; never throws. */
export declare function writeSeenClaudeAuth(configDir: string, auth: ClaudeAuthType): void;
/** Remember a credit refusal for the next launch; never throws. */
export declare function markCreditRefused(configDir: string): void;
/** Forget a remembered credit refusal; never throws. */
export declare function clearCreditRefused(configDir: string): void;
export declare function creditRefusedOnFile(configDir: string): boolean;
/** Before the first prompt: an earlier session's credit refusal and its advice (uncoloured). */
export declare function creditReminderText(source: ApiKeySource | undefined): string;
//# sourceMappingURL=claude-plan-warning.d.ts.map