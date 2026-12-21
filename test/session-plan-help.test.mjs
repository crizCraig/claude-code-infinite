import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionPlanHelp } from "../dist/session-plan-help.js";
import { upstreamErrorCode } from "../dist/claude-auth.js";
import { parseAuthStatus } from "../dist/claude-auth-status.js";

const probe = (auth, plan = "unknown") =>
  ({ result: "ok", ms: 1, status: { auth, plan, console: false } });
const refusal = "Your Anthropic account has no credit for this request. Add API credit, " +
  "or sign in with a Claude Pro or Max account (/login).";
const empty = { auth: "unknown", plan: "unknown" };
const tick = () => new Promise(setImmediate);
function session(initial, check = async () => initial, fallback = empty, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ccc plan 日本語 "));
  const updates = [];
  const help = new SessionPlanHelp(fallback, initial, check, (login) => updates.push(login),
    { env: { CLAUDE_CONFIG_DIR: dir }, cwd: dir, ...options });
  // Distinct timestamps even on Windows volumes with coarse mtime resolution.
  let time = Date.now() / 1000;
  const save = (file, value) => {
    const path = join(dir, file);
    writeFileSync(path, JSON.stringify(value) + "\r\n", "utf8");
    time += 2;
    utimesSync(path, time, time);
  };
  return { help, updates, save };
}

test("unknown OAuth, setup tokens and failed probes never inherit a stale free plan", () => {
  const token = parseAuthStatus(JSON.stringify({ loggedIn: true, authMethod: "oauth_token" }),
    { CLAUDE_CODE_OAUTH_TOKEN: "fixture" });
  for (const status of [probe("subscription"), { result: "ok", ms: 1, status: token },
    ...["failed", "timeout", "unsupported", "ok"].map(result => ({ result, ms: 1 }))]) {
    const { help } = session(status, undefined, { auth: "subscription", plan: "free" });
    assert.equal(help.line(), undefined);
    help.refusal("credit_balance_too_low", "subscription");
    help.refusal("credit_balance_too_low", "subscription");
    assert.equal(help.line(), refusal);
    assert.equal(help.line(), undefined);
  }
});

test("only confirmed free or API billing gets one sign-in notice", () => {
  for (const auth of ["bedrock", "vertex", "foundry", "none", "unknown"]) {
    assert.equal(session(probe(auth)).help.line(), undefined);
  }
  for (const plan of ["pro", "max", "max_20x", "team", "enterprise"]) {
    const { help } = session(probe("subscription", plan));
    assert.equal(help.line(), undefined);
    help.refusal("credit_balance_too_low", "subscription");
    assert.equal(help.line(), undefined);
  }
  const { help } = session(probe("api_key"));
  assert.match(help.line(), /Anthropic Console account.*per token.*Pro or Max.*\/login/);
  assert.equal(help.line(), undefined);
  const free = session(probe("subscription", "free")).help;
  assert.match(free.line(), /Pro or Max.*API key with credit/);
  assert.equal(free.line(), undefined);
  const returning = session(probe("api_key"), undefined, empty, { creditRefused: true }).help;
  assert.match(returning.line(), /Last time/);
  assert.equal(returning.line(), undefined);
});

test("an answered API request before the hook suppresses the warning", () => {
  const { help } = session(probe("api_key"));
  help.answered();
  assert.equal(help.line(), undefined);
});

test("onboarding waits for a confirmed probe, even with a partially written login", async () => {
  let finish;
  const { help, save } = session(probe("none"), () => new Promise(r => { finish = r; }));
  save(".claude.json", { oauthAccount: { organizationType: "claude_free" } });
  assert.equal(help.line(), undefined);
  finish(probe("subscription", "max"));
  await tick();
  assert.equal(help.line(), undefined);
  save(".claude.json", { primaryApiKey: "fixture" });
  assert.equal(help.line(), undefined);
  finish(probe("api_key"));
  await tick();
  assert.match(help.line(), /per token/);
});

test("same-tier switches invalidate paid evidence, pending notices and old probe results", async () => {
  let status = probe("subscription", "max");
  let calls = 0;
  const { help, save, updates } = session(status, async () => { calls++; return status; });
  const change = (accountUuid, other = 0) => {
    save(".claude.json", { oauthAccount: { accountUuid }, other });
    return help.line();
  };
  change("first");
  await tick();
  change("first", 1);
  assert.equal(calls, 1);
  status = probe("subscription", "free");
  assert.equal(change("second"), undefined);
  await tick();
  assert.match(help.line(), /Pro or Max/);
  help.refusal("credit_balance_too_low", "subscription");
  assert.equal(change("third"), undefined);
  await tick();
  assert.match(help.line(), /API key with credit/);
  assert.doesNotMatch(JSON.stringify(updates), /first|second|third/);
  status = probe("subscription", "free");
  const stale = help.recheck();
  status = probe("subscription", "pro");
  change("fourth");
  await stale;
  assert.equal(help.line(), undefined);
  assert.equal(updates.at(-1).plan, "pro");
});

test("a request credential switch rechecks even if both tokens are OAuth", async () => {
  const { help } = session(probe("subscription", "max"), async () => probe("subscription"));
  help.requestAuth("subscription", "a");
  help.requestAuth("subscription", "b");
  await tick();
  help.refusal("credit_balance_too_low", "subscription");
  assert.equal(help.line(), refusal);
});

test("mid-session /login triggers a fresh probe without a prompt", { timeout: 7000 }, async t => {
  let resolve;
  const checked = new Promise(r => { resolve = r; });
  const { help, save } = session(probe("subscription"), async () => {
    resolve(true);
    return probe("subscription", "free");
  });
  t.after(help.watch());
  const timeout = setTimeout(() => resolve(false), 5000);
  t.after(() => clearTimeout(timeout));
  await new Promise(r => setTimeout(r, 50));
  save(".credentials.json", { claudeAiOauth: { subscriptionType: null } });
  assert.equal(await checked, true);
  await tick();
  assert.match(help.line(), /Pro or Max/);
});

test("explicit no-plan refusals get help, unrelated errors don't", () => {
  const { help } = session(probe("none"));
  help.refusal(upstreamErrorCode('{"error":{"code":"no_plan"}}'));
  assert.match(help.line(), /Pro or Max.*API key with credit/);
  assert.equal(upstreamErrorCode('{"error":{"message":"usage limit reached"}}'), undefined);
});

test("switching Console keys discards late responses and exit advice for the old key", async () => {
  const { help, save } = session(probe("api_key"));
  save(".claude.json", { primaryApiKey: "key-a" });
  const old = {};
  help.requestAuth("api_key", "key-a", old);
  await tick();
  help.refusal("credit_balance_too_low", "api_key");
  assert.equal(help.exitLine(false), refusal);
  save(".claude.json", { primaryApiKey: "key-b" });
  assert.equal(help.currentRequest(old), false);
  assert.equal(help.exitLine(false), undefined);
  await tick();
  assert.match(help.line(), /per token/);
});

test("a failed recheck cannot use a transient free plan or retain paid evidence", async () => {
  const { help, save } = session(probe("subscription", "max"), async () => ({ result: "timeout", ms: 5000 }));
  save(".credentials.json", { claudeAiOauth: { subscriptionType: "free" } });
  assert.equal(help.line(), undefined);
  await tick();
  assert.equal(help.line(), undefined);
  help.refusal("credit_balance_too_low", "subscription");
  assert.equal(help.line(), refusal);
});

test("paid config protects a subscription refusal through failed and setup-token probes", async () => {
  for (const status of [{ result: "failed", ms: 1 }, probe("subscription")]) {
    const { help, save, updates } = session(status, undefined, { auth: "subscription", plan: "max" });
    help.refusal("credit_balance_too_low", "subscription");
    assert.equal(help.line(), undefined);
    assert.equal(help.exitLine(false), undefined);
    save(".claude.json", { oauthAccount: { organizationType: "claude_max" } });
    help.refusal("credit_balance_too_low", "subscription");
    assert.equal(help.line(), undefined);
    await tick();
    assert.equal(updates.at(-1).plan, "max");
    assert.equal(help.exitLine(false), undefined);
  }
});

test("a first bearer after a keychain-only Max to free switch rechecks before advice", async () => {
  let calls = 0;
  const { help } = session(probe("subscription", "max"), async () => {
    calls++;
    return probe("subscription", "free");
  });
  help.requestAuth("subscription", "first");
  help.refusal("credit_balance_too_low", "subscription");
  await tick();
  assert.equal(calls, 1);
  assert.equal(help.line(), refusal);
  assert.equal(help.exitLine(false), refusal);
});

test("MCP expiry changes neither repeat billing notices nor lose pending advice", async () => {
  const { help, save } = session(probe("api_key"));
  const expire = expiresAt => save(".credentials.json", { mcpOAuth: { example: { expiresAt } } });
  assert.match(help.line(), /per token/);
  expire(1);
  help.line();
  await tick();
  assert.equal(help.line(), undefined);
  help.refusal("credit_balance_too_low", "api_key");
  expire(2);
  assert.equal(help.line(), refusal);
  assert.equal(help.exitLine(false), refusal);
});

test("the first stop preserves exit help and keeps the override hint readable at 80 columns", async () => {
  const lines = [];
  const { help } = session(probe("api_key"), undefined, empty, {
    statusAdvice: line => lines.push(line), env: { ANTHROPIC_AUTH_TOKEN: "fixture" },
    readFile: () => null,
  });
  help.refusal("credit_balance_too_low", "api_key");
  assert.match(lines[0], /ANTHROPIC_AUTH_TOKEN/);
  assert.ok(lines[0].split("\n").every(line => line.length <= 74));
  assert.match(await help.stopLine(), /ANTHROPIC_AUTH_TOKEN/);
  assert.equal(await help.stopLine(), undefined);
  assert.match(help.exitLine(false), /Add API credit/);
  help.answered();
  assert.equal(lines.at(-1), undefined);
  assert.equal(help.exitLine(false), undefined);
});

test("a fast refusal cannot outrun a paid first-request recheck", async () => {
  let finish;
  const lines = [];
  const { help } = session(probe("subscription", "max"), () => new Promise(r => { finish = r; }),
    empty, { statusAdvice: line => lines.push(line), onCreditRefused: () => lines.push("marker") });
  help.requestAuth("subscription", "first");
  help.refusal("credit_balance_too_low", "subscription");
  const stop = help.stopLine();
  assert.deepEqual(lines, []);
  finish(probe("subscription", "max"));
  assert.equal(await stop, undefined);
  assert.equal(help.exitLine(false), undefined);
  assert.ok(lines.every(line => line === undefined));
});
