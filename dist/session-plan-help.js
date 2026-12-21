/** User-facing plan help for one interactive Claude Code process. */
import { statSync, watchFile, unwatchFile } from "node:fs";
import { apiKeyOverride, claudePlanFromConfig, claudeSubscriptionLogin, creditNoticeText, fileLoginFingerprint, loginFiles, } from "./claude-auth.js";
import { creditAdviceApplies, needsPlanWarning, PAID_PLANS } from "./claude-plan-warning.js";
import { signInNotice } from "./sign-in-notice.js";
export class SessionPlanHelp {
    initial;
    probe;
    check;
    report;
    options;
    started = false;
    warned = false;
    refused;
    delivered = false;
    pending;
    refusalAuth;
    closed = false;
    revision = 0;
    fingerprint;
    requestFingerprint;
    requests = new WeakMap();
    stamps;
    skipped;
    constructor(initial, probe, check, report, options = {}) {
        this.initial = initial;
        this.probe = probe;
        this.check = check;
        this.report = report;
        this.options = options;
        this.skipped = probe.result === "skipped";
        this.fingerprint = options.initialFingerprint ?? fileLoginFingerprint(options);
        this.reportStatus();
    }
    // Files can be created or atomically replaced during /login, including on Windows.
    watch() {
        const paths = loginFiles(this.options);
        const changed = () => this.refresh(true);
        for (const file of paths)
            watchFile(file, { persistent: false, interval: 350 }, changed);
        return () => {
            this.closed = true;
            for (const file of paths)
                unwatchFile(file, changed);
        };
    }
    /** Never consume a sign-in notice at the end of a turn. */
    async stopLine(consume = true) {
        if (!this.refused)
            return undefined;
        this.refresh();
        if (this.pending)
            await this.pending;
        return this.refused ? this.takeAdvice(consume) : undefined;
    }
    takeAdvice(consume = true) {
        if (this.delivered || this.pending)
            return undefined;
        this.delivered = consume;
        return this.advice();
    }
    advice() {
        return this.refused === "no_plan"
            ? "Use Claude Pro or Max (/login), or an Anthropic API key with credit (billed per token)."
            : creditNoticeText(false, this.source());
    }
    /** SessionStart and UserPromptSubmit also cover versions without a stop hook. */
    line() {
        this.refresh();
        const first = !this.started;
        this.started = true;
        if (this.refused) {
            if (this.delivered)
                this.options.statusAdvice?.();
            return this.takeAdvice();
        }
        if (this.warned || this.skipped)
            return undefined;
        const status = this.probe.status;
        if (status?.auth === "none") {
            // A keychain login during onboarding may not have touched a file.
            if (first)
                void this.recheck();
            return undefined;
        }
        if (!status || !needsPlanWarning(status))
            return undefined;
        const notice = signInNotice({
            probe: this.probe, fallback: this.initial, color: false,
            creditRefused: this.revision === 0 && !!this.options.creditRefused,
            override: apiKeyOverride({ ...this.options, interactive: true }),
        });
        if (!notice)
            return undefined;
        this.warned = true;
        this.options.onWarning?.(status.auth, notice.kind);
        return notice.lines.join("\n");
    }
    /** A new keychain credential can have exactly the same auth type and tier. */
    requestAuth(auth, fingerprint, record) {
        this.refresh();
        // Before the first bearer there is no request fingerprint to compare. A
        // keychain-only switch can leave a startup paid tier looking current.
        const status = this.probe.status;
        const changed = this.requestFingerprint !== undefined
            ? fingerprint !== this.requestFingerprint
            : status && auth && auth !== "unknown" &&
                (auth !== status.auth && !(auth === "subscription" && status.console) ||
                    auth === "subscription" && PAID_PLANS.includes(status.plan));
        if (changed)
            void this.recheck();
        this.requestFingerprint = fingerprint;
        if (record)
            this.requests.set(record, this.revision);
    }
    /** Ignore an old account's response if a switch raced the request. */
    currentRequest(record) {
        const revision = this.requests.get(record);
        if (revision !== undefined)
            this.refresh();
        return revision === undefined || revision === this.revision;
    }
    async recheck() {
        if (this.closed)
            return;
        const revision = ++this.revision;
        this.warned = this.delivered = false;
        this.clearAdvice();
        this.initial = { auth: "unknown", plan: claudePlanFromConfig(this.options),
            subscriptionLogin: claudeSubscriptionLogin(this.options) };
        this.requestFingerprint = undefined;
        this.probe = { result: "skipped", ms: 0 };
        this.reportStatus();
        if (this.skipped)
            return;
        this.pending = this.check();
        const probe = await this.pending;
        if (this.closed || revision !== this.revision)
            return;
        this.pending = undefined;
        this.probe = probe;
        this.reportStatus();
        if (this.refused)
            this.publishAdvice();
    }
    reportStatus() {
        const { auth = "unknown", plan = "unknown" } = this.probe.status ?? {};
        this.report({ auth, plan: plan === "unknown" ? this.initial.plan : plan });
    }
    refresh(force = false) {
        const stamps = loginFiles(this.options).map(file => {
            try {
                return statSync(file).mtimeMs;
            }
            catch {
                return undefined;
            }
        });
        if (!force && this.stamps?.every((stamp, i) => stamp === stamps[i]))
            return;
        this.stamps = stamps;
        const next = fileLoginFingerprint(this.options);
        if (next === this.fingerprint)
            return;
        this.fingerprint = next;
        void this.recheck();
    }
    answered() {
        this.warned = true;
        this.clearAdvice();
    }
    clearAdvice() {
        if (this.refused)
            this.options.statusAdvice?.();
        this.refused = undefined;
    }
    refusal(code, auth) {
        this.refresh();
        if (PAID_PLANS.includes(this.initial.plan))
            return;
        this.refused = code;
        this.refusalAuth = auth;
        if (!this.pending)
            this.publishAdvice();
    }
    publishAdvice() {
        if (!creditAdviceApplies(this.refusalAuth, this.probe.status?.plan ?? "unknown")) {
            this.clearAdvice();
            return;
        }
        if (this.refused === "credit_balance_too_low")
            this.options.onCreditRefused?.();
        if (!this.delivered)
            this.options.statusAdvice?.(this.statusText());
    }
    /** Claude Code truncates each status row to the terminal width. */
    statusText() {
        if (this.refused === "no_plan")
            return "Use Claude Pro or Max (/login), or an API key with credit.";
        const line = "Add API credit, or sign in with Claude Pro or Max (/login).";
        const source = this.source();
        if (!source)
            return line;
        const hint = source === "apiKeyHelper" ? "Remove apiKeyHelper from settings.json" : `Unset ${source}`;
        return line + "\n" + hint + " to use your plan.";
    }
    source() {
        const override = apiKeyOverride({ ...this.options, interactive: true });
        return override?.asks ? undefined : override?.source ?? this.probe.status?.keySource;
    }
    exitLine(color) {
        if (!this.refused || this.pending)
            return undefined;
        this.refresh(true);
        return this.refused === "credit_balance_too_low" ? creditNoticeText(color, this.source()) : undefined;
    }
}
//# sourceMappingURL=session-plan-help.js.map