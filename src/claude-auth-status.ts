/**
 * Claude Code's own answer to "am I signed in?": `claude auth status --json`
 * (Claude Code 2.x). Unlike the config-file guess in claude-auth.ts, it knows
 * where each OS keeps the credentials (macOS keychain, `.credentials.json` on
 * Linux and Windows), which env key or setting wins, and that nobody is signed
 * in at all, which the files cannot tell apart from "can't tell".
 *
 * For ambiguous OAuth, --text can also identify a Console profile.
 * JSON fields read: loggedIn, authMethod, apiProvider and
 * subscriptionType (plus apiKeySource's name). The email, organization and
 * every other field are never parsed out or kept.
 */

import { spawn as spawnPlain } from "node:child_process";
import * as os from "node:os";
import { system32Path } from "./claude-locate.js";
import { spawnClaude } from "./claude-process.js";
import type { ApiKeySource, ClaudeAuthType, ClaudePlan } from "./claude-auth.js";
import { planFrom } from "./claude-auth.js";

/**
 * How the probe went: answered, ran but said nothing usable, too slow, no such
 * command, or not asked (the session's options change its sign-in).
 */
export const AUTH_PROBE_RESULTS = ["ok", "failed", "timeout", "unsupported", "skipped"] as const;
export type AuthProbeResult = (typeof AUTH_PROBE_RESULTS)[number];

/** A slow Windows npm shim starts node twice; Claude Code itself answers in ~0.1 s. */
export const AUTH_PROBE_TIMEOUT_MS = 5000;
const MAX_OUTPUT = 64 * 1024;
/**
 * Session options that change which credentials Claude Code uses (an
 * apiKeyHelper in --settings, --bare's key-only sign-in). `claude auth status`
 * takes none of them, so its answer would not be this session's.
 */
const SESSION_AUTH_OPTIONS = ["--settings", "--setting-sources", "--bare"] as const;

export interface ClaudeAuthStatus {
  /** "none": Claude Code says nobody is signed in. */
  auth: ClaudeAuthType;
  plan: ClaudePlan;
  /** The API key's source by name, for an env key or apiKeyHelper. */
  keySource?: ApiKeySource;
  /** Claude Code's "Anthropic Console account" sign-in (API usage billing). */
  console: boolean;
}

export interface AuthProbe {
  result: AuthProbeResult;
  ms: number;
  status?: ClaudeAuthStatus;
}

export interface ProbeOptions {
  /** Arguments before `auth status --json` (tests run a script through node). */
  leadingArgs?: string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  now?: () => number;
}

/** False when the session's own options may sign it in differently than the probe sees. */
export function probeAnswersForSession(args: readonly string[]): boolean {
  return !args.some((arg) =>
    SESSION_AUTH_OPTIONS.some((option) => arg === option || arg.startsWith(`${option}=`)));
}

/** The probe for a session it can't answer for: no sign-in guess (sign-in-notice.ts). */
export function skippedProbe(): AuthProbe {
  return { result: "skipped", ms: 0 };
}

/** Run `claude auth status --json`; never throws or rejects, and is bounded by timeoutMs. */
export async function probeClaudeAuthStatus(
  command: string, opts: ProbeOptions = {}
): Promise<AuthProbe> {
  const now = opts.now ?? Date.now;
  const started = now();
  const budget = opts.timeoutMs ?? AUTH_PROBE_TIMEOUT_MS;
  const elapsed = () => Math.max(0, now() - started);
  const { out, code, failure } = await runStatus(command, opts, "--json", budget);
  if (failure) return { result: failure, ms: elapsed() };
  const env = opts.env ?? process.env;
  const status = parseAuthStatus(out, env);
  if (!status) return { result: probeFailure(out), ms: elapsed() };
  // Signed out has a documented exit of 1. Never trust a failed sign-in probe.
  if (code !== 0 && !(code === 1 && status.auth === "none")) {
    return { result: "failed", ms: elapsed() };
  }
  // JSON calls both setup tokens and keyless Console profiles oauth_token.
  // Match the method column only, never a profile name or other free text.
  if (status.auth === "subscription" && jsonObject(out)?.authMethod === "oauth_token" &&
      !nonEmpty(env.CLAUDE_CODE_OAUTH_TOKEN) && elapsed() < budget) {
    const text = await runStatus(command, opts, "--text", budget - elapsed());
    if (text.code === 0 && /^Profile:[^·\r\n]+·[ \t]*user_oauth[ \t]*(?:·|$)/m.test(text.out)) {
      return { result: "ok", ms: elapsed(), status: { auth: "api_key", plan: "unknown", console: true } };
    }
  }
  return { result: "ok", ms: elapsed(), status };
}

function runStatus(command: string, opts: ProbeOptions, format: "--json" | "--text", timeout: number):
  Promise<{ out: string; code?: number | null; failure?: "timeout" | "failed" }> {
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    const finish = (failure?: "timeout" | "failed", code?: number | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.removeListener("exit", onExit);
      stopSignals();
      resolve({ out, code, failure });
    };
    const child = startProbe(command, opts, format);
    // Detached on POSIX, so the terminal's signals no longer reach it: ccc exiting early
    // (process.exit, or SIGINT/SIGTERM/SIGHUP outside a raw-mode prompt) takes it along.
    // Windows: not detached, so the console's events reach it anyway; no signal hooks.
    const onExit = (): void => { if (child) killTree(child); };
    process.once("exit", onExit);
    const stopSignals = process.platform === "win32" ? () => {} : killOnSignals(onExit);
    const timer = setTimeout(() => {
      finish("timeout");
      if (child) killTree(child);
    }, timeout);
    if (!child) return finish("failed");
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (out.length < MAX_OUTPUT) out += chunk;
    });
    child.on("error", () => finish("failed"));
    child.on("close", (code) => finish(undefined, code));
  });
}

/** The sign-in from `claude auth status --json` output, or undefined when it is not that. */
export function parseAuthStatus(
  stdout: string, env: NodeJS.ProcessEnv = process.env
): ClaudeAuthStatus | undefined {
  const json = jsonObject(stdout);
  if (!json || typeof json.loggedIn !== "boolean" || typeof json.authMethod !== "string") {
    return undefined;
  }
  const keySource = apiKeySource(json.apiKeySource);
  const consoleLogin = json.apiKeySource === "/login managed key";
  const base = { console: consoleLogin, ...(keySource ? { keySource } : {}) };
  // A signed-out cloud gateway is not "no Claude plan": ccc can't tell, so it doesn't say.
  if (!json.loggedIn) {
    return json.apiProvider === "firstParty" || json.apiProvider === undefined
      ? { auth: "none", plan: "unknown", ...base } : { auth: "unknown", plan: "unknown", ...base };
  }
  const cloud = cloudProvider(json.apiProvider);
  if (cloud) return { auth: cloud, plan: "unknown", ...base };
  if (json.authMethod === "oauth_token" && nonEmpty(env.ANTHROPIC_AUTH_TOKEN)) {
    // ANTHROPIC_AUTH_TOKEN wins over every other token in Claude Code: a bearer key.
    return { auth: "api_key", plan: "unknown", ...base, keySource: "ANTHROPIC_AUTH_TOKEN" };
  }
  return { ...authFromMethod(json.authMethod, json.subscriptionType), ...base };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function startProbe(command: string, opts: ProbeOptions, format: string): ReturnType<typeof spawnClaude> | undefined {
  try {
    return spawnClaude(command, [...(opts.leadingArgs ?? []), "auth", "status", format], {
      env: opts.env ?? process.env,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      // Its own process group on POSIX, so a timeout can kill it and its children.
      detached: process.platform !== "win32",
    });
  } catch {
    return undefined;
  }
}

const FATAL_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * While the probe runs: on a fatal signal, kill it, then let the signal act as it
 * would have (re-raised when no other handler of ccc's takes it). Returns the undo.
 */
function killOnSignals(kill: () => void): () => void {
  const handlers = FATAL_SIGNALS.map((signal) => {
    const handler = (): void => {
      kill();
      stop();
      // Exit as the signal would (128 + its number), but through process.exit, which
      // restores a raw-mode terminal (a readline prompt); re-raising it would not.
      if (process.listenerCount(signal) === 0) process.exit(128 + os.constants.signals[signal]);
    };
    process.once(signal, handler);
    return [signal, handler] as const;
  });
  const stop = (): void => {
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
  };
  return stop;
}

/**
 * Kill a timed-out probe and everything it started, never throwing. Windows:
 * taskkill /T /F. POSIX: SIGKILL to its
 * process group, then to the process itself in case the group is gone.
 */
function killTree(child: ReturnType<typeof spawnClaude>): void {
  const pid = child.pid;
  if (pid === undefined) return;
  try {
    if (process.platform === "win32") {
      spawnPlain(system32Path(process.env, "taskkill.exe"), ["/pid", String(pid), "/T", "/F"],
        { stdio: "ignore", windowsHide: true }).on("error", () => child.kill());
      return;
    }
    process.kill(-pid, "SIGKILL");
  } catch {
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
  }
}

/** Older Claude Code has no `auth` command: it prints help or an error, never JSON. */
function probeFailure(stdout: string): AuthProbeResult {
  return stdout.trim().startsWith("{") ? "failed" : "unsupported";
}

function authFromMethod(
  method: string, subscriptionType: unknown
): { auth: ClaudeAuthType; plan: ClaudePlan } {
  const type = typeof subscriptionType === "string" ? subscriptionType : undefined;
  if (method === "claude.ai") {
    if (type === "none" || type === "no_subscription") return { auth: "subscription", plan: "free" };
    const plan = planFrom(type, undefined);
    // A future tier containing "free" is not confirmation of a free login.
    return { auth: "subscription", plan: plan === "free" && !/^(claude_)?free$/i.test(type ?? "")
      ? "unknown" : plan };
  }
  // setup-token, a host-provided token, a token file or a profile login: a Claude login.
  if (method === "oauth_token") return { auth: "subscription", plan: "unknown" };
  if (method === "api_key" || method === "api_key_helper") {
    return { auth: "api_key", plan: "unknown" };
  }
  return { auth: "unknown", plan: "unknown" };
}

function cloudProvider(provider: unknown): ClaudeAuthType | undefined {
  if (provider === "bedrock" || provider === "vertex" || provider === "foundry") return provider;
  return undefined;
}

function apiKeySource(source: unknown): ApiKeySource | undefined {
  if (source === "ANTHROPIC_API_KEY" || source === "ANTHROPIC_AUTH_TOKEN") return source;
  if (source === "apiKeyHelper") return "apiKeyHelper";
  return undefined;
}

function nonEmpty(value: string | undefined): boolean {
  return typeof value === "string" && value.trim() !== "";
}

function jsonObject(text: string): Record<string, unknown> | undefined {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end < start) return undefined;
  try {
    const value: unknown = JSON.parse(text.slice(start, end + 1));
    return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}
