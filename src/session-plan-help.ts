/** User-facing plan help for one interactive Claude Code process. */
import { statSync, watchFile, unwatchFile } from "node:fs";
import {
  loginFromFiles, loginFiles,
  type ClaudeAuthOptions, type ClaudeAuthType, type ClaudePlan, type UpstreamErrorCode,
} from "./claude-auth.js";
import type { AuthProbe } from "./claude-auth-status.js";
import { creditAdviceApplies, PAID_PLANS, type PlanWarningInput } from "./claude-plan-warning.js";
import { PLAN_URL } from "./sign-in-notice.js";

const ADVICE = "Sign in with a Claude Pro or Max account (/login).";
type Login = { auth: ClaudeAuthType; plan: ClaudePlan };

interface PlanHelpOptions extends ClaudeAuthOptions {
  warned?: boolean;
  onWarning?: (auth: ClaudeAuthType) => void;
}

function login(config: PlanWarningInput): Login {
  return { auth: config.auth === "unknown" && config.subscriptionLogin
    ? "subscription" : config.auth, plan: config.plan };
}

function fromStatus(probe: AuthProbe, fallback: Login): Login {
  const status = probe.status;
  if (!status || status.auth === "unknown") return fallback;
  return { auth: status.auth, plan: status.plan === "unknown" ? fallback.plan : status.plan };
}

export class SessionPlanHelp {
  private started = false;
  private readonly skipped: boolean;
  private warned: boolean;
  private refused = false;
  private local: Login;
  private current: Login;
  private closed = false;
  private revision = 0;
  private stamps?: (number | undefined)[];

  constructor(
    initial: PlanWarningInput, probe: AuthProbe,
    private readonly check: () => Promise<AuthProbe>,
    private readonly report: (login: Login) => void,
    private readonly show: (line: string) => void,
    private readonly options: PlanHelpOptions = {},
  ) {
    this.skipped = probe.result === "skipped";
    this.warned = options.warned ?? false;
    this.local = loginFromFiles(options);
    this.current = fromStatus(probe, login(initial));
    this.report(this.current);
  }

  // Watch both paths by name: Claude Code creates/replaces these files on login.
  // The global config also changes on ordinary turns. Only a sign-in change merits
  // another status process, never a poll of the keychain or a wait on the prompt.
  watch(): () => void {
    if (this.skipped) return () => {};
    const paths = loginFiles(this.options);
    const changed = () => this.refresh(true);
    for (const file of paths) watchFile(file, { persistent: false, interval: 350 }, changed);
    return () => {
      this.closed = true;
      for (const file of paths) unwatchFile(file, changed);
    };
  }

  /** SessionStart after onboarding, or UserPromptSubmit if /login raced the watcher. */
  line(): string | undefined {
    if (this.skipped) return undefined;
    const first = !this.started;
    this.started = true;
    this.refresh();
    // A keychain login need not change either file.
    if (first && (this.current.auth === "none" || this.current.auth === "unknown")) {
      void this.recheck();
    }
    return this.claim();
  }

  /** Also called when a request reveals a login that the config files missed. */
  async recheck(): Promise<void> {
    if (this.skipped || this.closed) return;
    const revision = ++this.revision;
    const probe = await this.check();
    if (this.closed || revision !== this.revision) return;
    this.current = fromStatus(probe, this.current);
    this.report(this.current);
    if (!this.started) return; // onboarding: let SessionStart render it inside the TUI
    const line = this.claim();
    if (line) this.show(line);
  }

  private refresh(force = false): void {
    // A prompt can beat the watcher. Avoid reading a large .claude.json on
    // every prompt when neither file has changed.
    const stamps = loginFiles(this.options).map(file => {
      try { return statSync(file).mtimeMs; } catch { return undefined; }
    });
    if (!force && this.stamps?.every((stamp, i) => stamp === stamps[i])) return;
    this.stamps = stamps;
    const next = loginFromFiles(this.options);
    if (next.auth === this.local.auth && next.plan === this.local.plan) return;
    this.current = this.local = next;
    void this.recheck();
  }

  private claim(): string | undefined {
    const { auth, plan } = this.current;
    if (this.warned || this.refused || PAID_PLANS.includes(plan)) return;
    if (auth !== "api_key" && auth !== "subscription") return;
    this.warned = true;
    this.options.onWarning?.(auth);
    return ADVICE + " " + PLAN_URL;
  }

  refusal(code: UpstreamErrorCode, auth?: ClaudeAuthType): void {
    if (this.refused || !creditAdviceApplies(auth, this.current.plan)) return;
    this.refused = true;
    const reason = code === "no_plan" ? "No Claude plan found." : "Claude credit too low.";
    this.show(reason + " " + ADVICE);
  }

  get refusalShown(): boolean { return this.refused; }
}
