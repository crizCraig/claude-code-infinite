/** User-facing plan help for one interactive Claude Code process. */
import { statSync, watchFile, unwatchFile } from "node:fs";
import { apiKeyOverride, claudeSubscriptionLogin, creditNoticeText, fileLoginFingerprint, loginFiles, } from "./claude-auth.js";
import { creditAdviceApplies, needsPlanWarning } from "./claude-plan-warning.js";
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
    /** Only SessionStart and UserPromptSubmit consume notices. Ink owns the terminal. */
    line() {
        this.refresh();
        const first = !this.started;
        this.started = true;
        if (this.refused) {
            if (this.delivered)
                return undefined;
            this.delivered = true;
            return this.refused === "no_plan"
                ? "Use Claude Pro or Max (/login), or an Anthropic API key with credit (billed per token)."
                : creditNoticeText(false, this.source());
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
        const changed = this.requestFingerprint !== undefined
            ? fingerprint !== this.requestFingerprint
            : this.probe.status && auth && auth !== "unknown" && auth !== this.probe.status.auth;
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
        this.refused = undefined;
        this.requestFingerprint = undefined;
        this.probe = { result: "skipped", ms: 0 };
        this.reportStatus();
        if (this.skipped)
            return;
        const probe = await this.check();
        if (this.closed || revision !== this.revision)
            return;
        this.probe = probe;
        this.initial = { auth: "unknown", plan: "unknown",
            subscriptionLogin: claudeSubscriptionLogin(this.options) };
        if (!creditAdviceApplies(probe.status?.auth, probe.status?.plan ?? "unknown")) {
            this.refused = undefined;
        }
        this.reportStatus();
    }
    reportStatus() {
        const { auth = "unknown", plan = "unknown" } = this.probe.status ?? {};
        this.report({ auth, plan });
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
        this.refused = undefined;
    }
    refusal(code, auth) {
        this.refresh();
        if (!creditAdviceApplies(auth, this.probe.status?.plan ?? "unknown"))
            return;
        this.refused = code;
    }
    source() {
        const override = apiKeyOverride({ ...this.options, interactive: true });
        return override?.asks ? undefined : override?.source ?? this.probe.status?.keySource;
    }
    exitLine(color) {
        if (!this.refused)
            return undefined;
        this.refresh(true);
        return this.refused === "credit_balance_too_low" ? creditNoticeText(color, this.source()) : undefined;
    }
}
//# sourceMappingURL=session-plan-help.js.map