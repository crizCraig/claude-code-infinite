/**
 * How Claude Code is signed in, as a type only (and, for a Claude.ai login,
 * the plan tier's name), for diagnostics and for one notice: `subscription` (a Claude.ai login, Pro/Max), `api_key`
 * (ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, an apiKeyHelper or a Console key),
 * `bedrock`, `vertex`, `foundry`, or `unknown`.
 *
 * No secret or account identifier is ever kept or sent. At startup the answer
 * comes from env variable names being set, settings keys being present and
 * `~/.claude.json` naming an `oauthAccount` (compared locally to detect changes).
 * Once Claude Code sends a request through the proxy, its auth header's shape
 * decides it: an OAuth token (`sk-ant-oat…`) is a subscription, an
 * `x-api-key` or `sk-ant-api…` bearer is an API key. Only that classification
 * leaves this module.
 */

import * as fs from "node:fs";
import { createHmac, randomBytes } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import { creditAdviceText } from "./claude-plan-warning.js";

/** "none": Claude Code says nobody is signed in (claude-auth-status.ts); "unknown": can't tell. */
export const CLAUDE_AUTH_TYPES = [
  "subscription", "api_key", "bedrock", "vertex", "foundry", "none", "unknown",
] as const;
export type ClaudeAuthType = (typeof CLAUDE_AUTH_TYPES)[number];

/** A Claude.ai plan tier, by name only. */
export const CLAUDE_PLANS = [
  "free", "pro", "max", "max_5x", "max_20x", "team", "enterprise", "unknown",
] as const;
export type ClaudePlan = (typeof CLAUDE_PLANS)[number];

/** Anthropic's 400 for an API key whose organization has no credit left. */
export const CREDIT_BALANCE_TOO_LOW = "credit_balance_too_low";
export type UpstreamErrorCode = typeof CREDIT_BALANCE_TOO_LOW | "no_plan";

/** What makes Claude Code bill an API key ahead of a `/login`, by name only. */
export type ApiKeySource = "ANTHROPIC_AUTH_TOKEN" | "ANTHROPIC_API_KEY" | "apiKeyHelper";

/** An API key Claude Code uses (or, `asks`, will ask to use) ahead of a Claude.ai login. */
export interface ApiKeyOverride {
  source: ApiKeySource;
  /** An interactive session asks before using a new ANTHROPIC_API_KEY. */
  asks: boolean;
}

export interface ClaudeAuthOptions {
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  cwd?: string;
  /** The file's text, or null when it cannot be read. */
  readFile?: (file: string) => string | null;
}

/** The sign-in type from env and Claude Code's config, before any request. */
export function claudeAuthFromConfig(opts: ClaudeAuthOptions = {}): ClaudeAuthType {
  const env = opts.env ?? process.env;
  const read = opts.readFile ?? readTextOrNull;
  if (envFlag(env.CLAUDE_CODE_USE_BEDROCK)) return "bedrock";
  if (envFlag(env.CLAUDE_CODE_USE_VERTEX)) return "vertex";
  if (envFlag(env.CLAUDE_CODE_USE_FOUNDRY)) return "foundry";
  if (nonEmpty(env.ANTHROPIC_API_KEY) || nonEmpty(env.ANTHROPIC_AUTH_TOKEN)) return "api_key";
  const home = opts.homedir ?? os.homedir();
  const configDir = nonEmpty(env.CLAUDE_CONFIG_DIR) ? env.CLAUDE_CONFIG_DIR! : path.join(home, ".claude");
  if (settingsFiles(configDir, opts.cwd ?? process.cwd()).some((f) => hasApiKeyHelper(read(f)))) {
    return "api_key";
  }
  // `claude setup-token`'s long-lived subscription token; below the keys, as in Claude Code.
  if (nonEmpty(env.CLAUDE_CODE_OAUTH_TOKEN)) return "subscription";
  const globalConfig = nonEmpty(env.CLAUDE_CONFIG_DIR)
    ? path.join(env.CLAUDE_CONFIG_DIR!, ".claude.json")
    : path.join(home, ".claude.json");
  return authFromGlobalConfig(read(globalConfig));
}

/**
 * The API key Claude Code uses ahead of a `/login`, in its documented auth
 * precedence: ANTHROPIC_AUTH_TOKEN, ANTHROPIC_API_KEY, then an apiKeyHelper
 * setting, all above a `claude setup-token` token and the Claude.ai login.
 * An interactive session uses ANTHROPIC_API_KEY only once the user approved it
 * (Claude Code keeps the key's last 20 characters in `~/.claude.json`
 * customApiKeyResponses), asks when it is new, and skips a rejected one; print
 * mode always uses it. Only the source's name leaves this function.
 */
export function apiKeyOverride(
  opts: ClaudeAuthOptions & { interactive: boolean }
): ApiKeyOverride | undefined {
  const env = opts.env ?? process.env;
  const read = opts.readFile ?? readTextOrNull;
  if (cloudProvider(env)) return undefined;
  if (nonEmpty(env.ANTHROPIC_AUTH_TOKEN)) return { source: "ANTHROPIC_AUTH_TOKEN", asks: false };
  if (nonEmpty(env.ANTHROPIC_API_KEY)) {
    const answer = opts.interactive
      ? envKeyAnswer(read(globalConfigPath(env, opts.homedir)), env.ANTHROPIC_API_KEY!)
      : "approved";
    if (answer !== "rejected") return { source: "ANTHROPIC_API_KEY", asks: answer === "new" };
  }
  const configDir = claudeConfigDir(env, opts.homedir);
  if (settingsFiles(configDir, opts.cwd ?? process.cwd()).some((f) => hasApiKeyHelper(read(f)))) {
    return { source: "apiKeyHelper", asks: false };
  }
  return undefined;
}

/** ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN is set (names only, for diagnostics). */
export function envApiKeySet(env: NodeJS.ProcessEnv = process.env): boolean {
  return nonEmpty(env.ANTHROPIC_API_KEY) || nonEmpty(env.ANTHROPIC_AUTH_TOKEN);
}

/**
 * Whether a claude.ai login is on file, by key names only: `oauthAccount` in
 * `~/.claude.json` without a Console key, or `claudeAiOauth` in
 * `.credentials.json` (Linux and Windows), or a `claude setup-token` token in
 * the environment. Unlike claudeAuthFromConfig it ignores env API keys, which
 * Claude Code asks about before using.
 */
export function claudeSubscriptionLogin(opts: ClaudeAuthOptions = {}): boolean {
  const env = opts.env ?? process.env;
  const read = opts.readFile ?? readTextOrNull;
  const home = opts.homedir ?? os.homedir();
  if (nonEmpty(env.CLAUDE_CODE_OAUTH_TOKEN)) return true;
  const dir = nonEmpty(env.CLAUDE_CONFIG_DIR) ? env.CLAUDE_CONFIG_DIR! : null;
  const global = read(dir ? path.join(dir, ".claude.json") : path.join(home, ".claude.json"));
  if (authFromGlobalConfig(global) === "subscription") return true;
  const credentials = read(path.join(dir ?? path.join(home, ".claude"), ".credentials.json"));
  return credentials !== null && /"claudeAiOauth"\s*:\s*\{/.test(credentials);
}

/**
 * The Claude.ai plan tier Claude Code recorded locally: `organizationType` and
 * `organizationRateLimitTier` in `~/.claude.json`, else `subscriptionType` in
 * `.credentials.json` (Linux and Windows). Only those values are matched, and
 * only a known tier name comes out; "unknown" otherwise.
 */
export function claudePlanFromConfig(opts: ClaudeAuthOptions = {}): ClaudePlan {
  const env = opts.env ?? process.env;
  const read = opts.readFile ?? readTextOrNull;
  const home = opts.homedir ?? os.homedir();
  const dir = nonEmpty(env.CLAUDE_CONFIG_DIR) ? env.CLAUDE_CONFIG_DIR! : null;
  const global = read(dir ? path.join(dir, ".claude.json") : path.join(home, ".claude.json"));
  const fromGlobal = planFrom(
    stringField(global, "organizationType"), stringField(global, "organizationRateLimitTier"));
  if (fromGlobal !== "unknown" && fromGlobal !== "free") return fromGlobal;
  const credentials = read(path.join(dir ?? path.join(home, ".claude"), ".credentials.json"));
  const type = loginJson(credentials)?.claudeAiOauth?.subscriptionType;
  const fromCredentials = typeof type === "string" ? planFrom(type, undefined) : "unknown";
  return fromCredentials === "unknown" ? fromGlobal : fromCredentials;
}

/** The sign-in type a request's auth headers show, or undefined when they show none. */
export function claudeAuthFromHeaders(
  headers: Record<string, string | string[] | undefined>
): ClaudeAuthType | undefined {
  if (nonEmpty(first(headers["x-api-key"]))) return "api_key";
  const auth = first(headers["authorization"]);
  if (!auth) return undefined;
  const token = /^Bearer\s+(\S+)/i.exec(auth.trim())?.[1] ?? "";
  if (token.startsWith("sk-ant-oat")) return "subscription";
  if (token.startsWith("sk-ant-api")) return "api_key";
  return "unknown";
}

/** A known Anthropic error in a JSON error body, by code; undefined otherwise. */
export function upstreamErrorCode(body: Buffer | string): UpstreamErrorCode | undefined {
  const text = typeof body === "string" ? body : body.subarray(0, 16 * 1024).toString("utf8");
  let error;
  try {
    error = JSON.parse(text)?.error;
  } catch {
    return undefined;
  }
  const message = typeof error?.message === "string" ? error.message : "";
  if (error?.code === CREDIT_BALANCE_TOO_LOW || error?.type === CREDIT_BALANCE_TOO_LOW ||
      /credit balance (?:is )?too low/i.test(message)) return CREDIT_BALANCE_TOO_LOW;
  if (error?.code === "no_plan" || error?.type === "no_plan" ||
      /^(?:you (?:do not|don't) have (?:an? )?(?:active )?|no (?:active )?)Claude (?:plan|subscription)\b/i.test(message)) {
    return "no_plan";
  }
  return undefined;
}

/**
 * Printed once when Anthropic answered credit_balance_too_low, whatever the
 * sign-in: an Anthropic Console login sends an OAuth token just like a plan.
 */
export function creditNoticeText(color: boolean, source?: ApiKeySource): string {
  return creditAdviceText(color, source);
}

// ---------------------------------------------------------------------------
// Config files
// ---------------------------------------------------------------------------

/** Only compare within this process. Never write fingerprints to logs or diagnostics. */
const comparisonKey = randomBytes(32);
export function loginFingerprint(value: string): string {
  return createHmac("sha256", comparisonKey).update(value).digest("hex");
}

export function loginFiles(opts: ClaudeAuthOptions): string[] {
  const env = opts.env ?? process.env;
  const dir = claudeConfigDir(env, opts.homedir);
  return [globalConfigPath(env, opts.homedir), path.join(dir, ".credentials.json"),
    ...settingsFiles(dir, opts.cwd ?? process.cwd())];
}

function loginJson(text: string | null) {
  try { return text && JSON.parse(text.replace(/^\uFEFF/, "")); }
  catch { return undefined; }
}

/** Ignore unrelated writes to Claude Code's global config and settings. */
export function fileLoginFingerprint(opts: ClaudeAuthOptions): string {
  const read = opts.readFile ?? readTextOrNull;
  const [global, credentials, ...settings] = loginFiles(opts);
  const json = (file: string) => loginJson(read(file));
  const config = json(global);
  return loginFingerprint(JSON.stringify([
    config?.oauthAccount, config?.organizationType, config?.organizationRateLimitTier,
    config?.primaryApiKey, config?.customApiKeyResponses, json(credentials)?.claudeAiOauth,
    ...settings.map(file => json(file)?.apiKeyHelper),
  ]));
}

function settingsFiles(configDir: string, cwd: string): string[] {
  return [
    path.join(configDir, "settings.json"),
    path.join(cwd, ".claude", "settings.json"),
    path.join(cwd, ".claude", "settings.local.json"),
  ];
}

function claudeConfigDir(env: NodeJS.ProcessEnv, homedir: string | undefined): string {
  return nonEmpty(env.CLAUDE_CONFIG_DIR)
    ? env.CLAUDE_CONFIG_DIR!
    : path.join(homedir ?? os.homedir(), ".claude");
}

function globalConfigPath(env: NodeJS.ProcessEnv, homedir: string | undefined): string {
  return nonEmpty(env.CLAUDE_CONFIG_DIR)
    ? path.join(env.CLAUDE_CONFIG_DIR!, ".claude.json")
    : path.join(homedir ?? os.homedir(), ".claude.json");
}

/**
 * Claude Code's recorded answer for this env key, compared in memory by the
 * last 20 characters as Claude Code does; nothing about the key is kept.
 */
function envKeyAnswer(text: string | null, key: string): "approved" | "rejected" | "new" {
  const block = text === null ? null : /"customApiKeyResponses"\s*:\s*(\{[^{}]*\})/.exec(text);
  if (!block) return "new";
  let responses: { approved?: unknown; rejected?: unknown };
  try {
    responses = JSON.parse(block[1]);
  } catch {
    return "new";
  }
  const tail = key.trim().slice(-20);
  if (Array.isArray(responses.approved) && responses.approved.includes(tail)) return "approved";
  if (Array.isArray(responses.rejected) && responses.rejected.includes(tail)) return "rejected";
  return "new";
}

function cloudProvider(env: NodeJS.ProcessEnv): boolean {
  return envFlag(env.CLAUDE_CODE_USE_BEDROCK) || envFlag(env.CLAUDE_CODE_USE_VERTEX)
    || envFlag(env.CLAUDE_CODE_USE_FOUNDRY);
}

function hasApiKeyHelper(text: string | null): boolean {
  if (text === null) return false;
  try {
    const helper = JSON.parse(text)?.apiKeyHelper;
    return typeof helper === "string" && helper.trim() !== "";
  } catch {
    return false;
  }
}

/**
 * Key names only: the file holds account details (and, for a Console login on
 * some systems, the key), none of which is parsed out or kept.
 */
function authFromGlobalConfig(text: string | null): ClaudeAuthType {
  if (text === null) return "unknown";
  // A Console (API billing) login stores a key and may also record oauthAccount.
  if (/"primaryApiKey"\s*:\s*"[^"]/.test(text)) return "api_key";
  if (/"oauthAccount"\s*:\s*\{/.test(text)) return "subscription";
  return "unknown";
}

/** "claude_max" + "default_claude_max_20x" → "max_20x"; "pro" → "pro". */
export function planFrom(type: string | undefined, rateTier: string | undefined): ClaudePlan {
  const t = (type ?? "").toLowerCase();
  const tier = (rateTier ?? "").toLowerCase();
  if (/max/.test(t)) return /20x/.test(tier) ? "max_20x" : /5x/.test(tier) ? "max_5x" : "max";
  for (const plan of ["pro", "team", "enterprise", "free"] as const) {
    if (new RegExp(`(^|_)${plan}($|_)`).test(t)) return plan;
  }
  return "unknown";
}

/** One short `"key": "value"` string (letters, digits, `_`), without parsing the rest. */
function stringField(text: string | null, key: string): string | undefined {
  if (text === null) return undefined;
  return new RegExp(`"${key}"\\s*:\\s*"([A-Za-z0-9_]{1,40})"`).exec(text)?.[1];
}

function readTextOrNull(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function nonEmpty(value: string | undefined): boolean {
  return typeof value === "string" && value.trim() !== "";
}

function envFlag(value: string | undefined): boolean {
  return value !== undefined && /^(1|true|yes|on)$/i.test(value.trim());
}
