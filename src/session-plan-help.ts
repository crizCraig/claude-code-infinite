/** User-facing plan help for one interactive Claude Code process. */
import { statSync, watchFile, unwatchFile } from "node:fs";
import {
  apiKeyOverride, claudeSubscriptionLogin, creditNoticeText, fileLoginFingerprint, loginFiles,
  type ClaudeAuthOptions, type ClaudeAuthType, type ClaudePlan, type UpstreamErrorCode,
} from "./claude-auth.js";
import type { AuthProbe } from "./claude-auth-status.js";
import { creditAdviceApplies, needsPlanWarning, type PlanWarningInput } from "./claude-plan-warning.js";
import { signInNotice, type SignInWarningKind } from "./sign-in-notice.js";

type Login = { auth: ClaudeAuthType; plan: ClaudePlan };

interface PlanHelpOptions extends ClaudeAuthOptions {
  creditRefused?: boolean;
  initialFingerprint?: string;
  onWarning?: (auth: ClaudeAuthType, kind: SignInWarningKind) => void;
}

export class SessionPlanHelp {
  private started = false;
  private warned = false;
  private refused?: UpstreamErrorCode;
  private delivered = false;
  private closed = false;
  private revision = 0;
  private fingerprint: string;
  private requestFingerprint?: string;
  private readonly requests = new WeakMap<object, number>();
  private stamps?: (number | undefined)[];
  private readonly skipped: boolean;

  constructor(
    private initial: PlanWarningInput, private probe: AuthProbe,
    private readonly check: () => Promise<AuthProbe>,
    private readonly report: (login: Login) => void,
    private readonly options: PlanHelpOptions = {},
  ) {
    this.skipped = probe.result === "skipped";
    this.fingerprint = options.initialFingerprint ?? fileLoginFingerprint(options);
    this.reportStatus();
  }

  // Files can be created or atomically replaced during /login, including on Windows.
  watch(): () => void {
    const paths = loginFiles(this.options);
    const changed = () => this.refresh(true);
    for (const file of paths) watchFile(file, { persistent: false, interval: 350 }, changed);
    return () => {
      this.closed = true;
      for (const file of paths) unwatchFile(file, changed);
    };
  }

  /** Only SessionStart and UserPromptSubmit consume notices. Ink owns the terminal. */
  line(): string | undefined {
    this.refresh();
    const first = !this.started;
    this.started = true;
    if (this.refused) {
      if (this.delivered) return undefined;
      this.delivered = true;
      return this.refused === "no_plan"
        ? "Use Claude Pro or Max (/login), or an Anthropic API key with credit (billed per token)."
        : creditNoticeText(false, this.source());
    }
    if (this.warned || this.skipped) return undefined;
    const status = this.probe.status;
    if (status?.auth === "none") {
      // A keychain login during onboarding may not have touched a file.
      if (first) void this.recheck();
      return undefined;
    }
    if (!status || !needsPlanWarning(status)) return undefined;
    const notice = signInNotice({
      probe: this.probe, fallback: this.initial, color: false,
      creditRefused: this.revision === 0 && !!this.options.creditRefused,
      override: apiKeyOverride({ ...this.options, interactive: true }),
    });
    if (!notice) return undefined;
    this.warned = true;
    this.options.onWarning?.(status.auth, notice.kind);
    return notice.lines.join("\n");
  }

  /** A new keychain credential can have exactly the same auth type and tier. */
  requestAuth(auth: ClaudeAuthType | undefined, fingerprint: string, record?: object): void {
    this.refresh();
    const changed = this.requestFingerprint !== undefined
      ? fingerprint !== this.requestFingerprint
      : this.probe.status && auth && auth !== "unknown" && auth !== this.probe.status.auth;
    if (changed) void this.recheck();
    this.requestFingerprint = fingerprint;
    if (record) this.requests.set(record, this.revision);
  }

  /** Ignore an old account's response if a switch raced the request. */
  currentRequest(record: object): boolean {
    const revision = this.requests.get(record);
    if (revision !== undefined) this.refresh();
    return revision === undefined || revision === this.revision;
  }

  async recheck(): Promise<void> {
    if (this.closed) return;
    const revision = ++this.revision;
    this.warned = this.delivered = false;
    this.refused = undefined;
    this.requestFingerprint = undefined;
    this.probe = { result: "skipped", ms: 0 };
    this.reportStatus();
    if (this.skipped) return;
    const probe = await this.check();
    if (this.closed || revision !== this.revision) return;
    this.probe = probe;
    this.initial = { auth: "unknown", plan: "unknown",
      subscriptionLogin: claudeSubscriptionLogin(this.options) };
    if (!creditAdviceApplies(probe.status?.auth, probe.status?.plan ?? "unknown")) {
      this.refused = undefined;
    }
    this.reportStatus();
  }

  private reportStatus(): void {
    const { auth = "unknown", plan = "unknown" } = this.probe.status ?? {};
    this.report({ auth, plan });
  }

  private refresh(force = false): void {
    const stamps = loginFiles(this.options).map(file => {
      try { return statSync(file).mtimeMs; } catch { return undefined; }
    });
    if (!force && this.stamps?.every((stamp, i) => stamp === stamps[i])) return;
    this.stamps = stamps;
    const next = fileLoginFingerprint(this.options);
    if (next === this.fingerprint) return;
    this.fingerprint = next;
    void this.recheck();
  }

  answered(): void {
    this.warned = true;
    this.refused = undefined;
  }

  refusal(code: UpstreamErrorCode, auth?: ClaudeAuthType): void {
    this.refresh();
    if (!creditAdviceApplies(auth, this.probe.status?.plan ?? "unknown")) return;
    this.refused = code;
  }

  private source() {
    const override = apiKeyOverride({ ...this.options, interactive: true });
    return override?.asks ? undefined : override?.source ?? this.probe.status?.keySource;
  }

  exitLine(color: boolean): string | undefined {
    if (!this.refused) return undefined;
    this.refresh(true);
    return this.refused === "credit_balance_too_low" ? creditNoticeText(color, this.source()) : undefined;
  }
}
