/** User-facing plan help for one interactive Claude Code process. */
import { statSync, watchFile, unwatchFile } from "node:fs";
import {
  apiKeyOverride, claudePlanFromConfig, claudeSubscriptionLogin, creditNoticeText,
  fileLoginFingerprint, loginFiles,
  type ClaudeAuthOptions, type ClaudeAuthType, type ClaudePlan, type UpstreamErrorCode,
} from "./claude-auth.js";
import type { AuthProbe } from "./claude-auth-status.js";
import { creditAdviceApplies, needsPlanWarning, PAID_PLANS, type PlanWarningInput } from "./claude-plan-warning.js";
import { signInNotice, type SignInWarningKind } from "./sign-in-notice.js";

type Login = { auth: ClaudeAuthType; plan: ClaudePlan };

interface PlanHelpOptions extends ClaudeAuthOptions {
  creditRefused?: boolean;
  initialFingerprint?: string;
  onCreditRefused?: () => void;
  statusAdvice?: (line?: string) => void;
  onWarning?: (auth: ClaudeAuthType, kind: SignInWarningKind) => void;
}

export class SessionPlanHelp {
  private started = false;
  private warned = false;
  private refused?: UpstreamErrorCode;
  private delivered = false;
  private pending?: Promise<AuthProbe>;
  private refusalAuth?: ClaudeAuthType;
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

  /** Never consume a sign-in notice at the end of a turn. */
  async stopLine(consume = true): Promise<string | undefined> {
    if (!this.refused) return undefined;
    this.refresh();
    if (this.pending) await this.pending;
    return this.refused ? this.takeAdvice(consume) : undefined;
  }

  private takeAdvice(consume = true): string | undefined {
    if (this.delivered || this.pending) return undefined;
    this.delivered = consume;
    return this.advice();
  }

  private advice(): string {
    return this.refused === "no_plan"
      ? "Use Claude Pro or Max (/login), or an Anthropic API key with credit (billed per token)."
      : creditNoticeText(false, this.source());
  }

  /** SessionStart and UserPromptSubmit also cover versions without a stop hook. */
  line(): string | undefined {
    this.refresh();
    const first = !this.started;
    this.started = true;
    if (this.refused) {
      if (this.delivered) this.options.statusAdvice?.();
      return this.takeAdvice();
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
    // Before the first bearer there is no request fingerprint to compare. A
    // keychain-only switch can leave a startup paid tier looking current.
    const status = this.probe.status;
    const changed = this.requestFingerprint !== undefined
      ? fingerprint !== this.requestFingerprint
      : status && auth && auth !== "unknown" &&
        (auth !== status.auth && !(auth === "subscription" && status.console) ||
         auth === "subscription" && PAID_PLANS.includes(status.plan));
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
    this.clearAdvice();
    this.initial = { auth: "unknown", plan: claudePlanFromConfig(this.options),
      subscriptionLogin: claudeSubscriptionLogin(this.options) };
    this.requestFingerprint = undefined;
    this.probe = { result: "skipped", ms: 0 };
    this.reportStatus();
    if (this.skipped) return;
    this.pending = this.check();
    const probe = await this.pending;
    if (this.closed || revision !== this.revision) return;
    this.pending = undefined;
    this.probe = probe;
    this.reportStatus();
    if (this.refused) this.publishAdvice();
  }

  private reportStatus(): void {
    const { auth = "unknown", plan = "unknown" } = this.probe.status ?? {};
    this.report({ auth, plan: plan === "unknown" ? this.initial.plan : plan });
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
    this.clearAdvice();
  }

  private clearAdvice(): void {
    if (this.refused) this.options.statusAdvice?.();
    this.refused = undefined;
  }

  refusal(code: UpstreamErrorCode, auth?: ClaudeAuthType): void {
    this.refresh();
    if (PAID_PLANS.includes(this.initial.plan)) return;
    this.refused = code;
    this.refusalAuth = auth;
    if (!this.pending) this.publishAdvice();
  }

  private publishAdvice(): void {
    if (!creditAdviceApplies(this.refusalAuth, this.probe.status?.plan ?? "unknown")) {
      this.clearAdvice();
      return;
    }
    if (this.refused === "credit_balance_too_low") this.options.onCreditRefused?.();
    if (!this.delivered) this.options.statusAdvice?.(this.statusText());
  }

  /** Claude Code truncates each status row to the terminal width. */
  private statusText(): string {
    if (this.refused === "no_plan") return "Use Claude Pro or Max (/login), or an API key with credit.";
    const line = "Add API credit, or sign in with Claude Pro or Max (/login).";
    const source = this.source();
    if (!source) return line;
    const hint = source === "apiKeyHelper" ? "Remove apiKeyHelper from settings.json" : `Unset ${source}`;
    return line + "\n" + hint + " to use your plan.";
  }

  private source() {
    const override = apiKeyOverride({ ...this.options, interactive: true });
    return override?.asks ? undefined : override?.source ?? this.probe.status?.keySource;
  }

  exitLine(color: boolean): string | undefined {
    if (!this.refused || this.pending) return undefined;
    this.refresh(true);
    return this.refused === "credit_balance_too_low" ? creditNoticeText(color, this.source()) : undefined;
  }
}
