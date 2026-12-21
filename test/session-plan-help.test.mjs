import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionPlanHelp } from "../dist/session-plan-help.js";
import { upstreamErrorCode } from "../dist/claude-auth.js";

const probe = (auth, plan = "unknown") =>
  ({ result: "ok", ms: 1, status: { auth, plan, console: false } });
const advice = /Sign in with a Claude Pro or Max account \(\/login\)/;
const empty = { auth: "unknown", plan: "unknown" };
function session(initial, check = async () => initial, show = assert.fail) {
  const dir = mkdtempSync(join(tmpdir(), "ccc-plan-"));
  const updates = [];
  const help = new SessionPlanHelp(empty, initial, check, (login) => updates.push(login), show,
    { env: { CLAUDE_CONFIG_DIR: dir }, cwd: dir });
  const save = (file, value) => writeFileSync(join(dir, file), JSON.stringify(value));
  return { help, updates, save };
}

test("the initial probe covers Console, free and unconfirmed OAuth once, even after install", () => {
  for (const status of [probe("api_key"), probe("subscription", "free"), probe("subscription")]) {
    const shown = [];
    const { help } = session(status, undefined, line => shown.push(line));
    const warning = help.line();
    assert.match(warning, advice);
    assert.match(warning, /https:\/\/claude\.ai\/upgrade/);
    assert.ok(warning.length <= 77);
    assert.equal(help.line(), undefined);
    help.refusal("credit_balance_too_low", "subscription");
    help.refusal("credit_balance_too_low", "subscription");
    assert.equal(shown.length, 1);
    assert.match(shown[0], advice);
  }
  for (const auth of ["bedrock", "vertex", "foundry", "none", "unknown"]) {
    assert.equal(session(probe(auth)).help.line(), undefined);
  }
  for (const plan of ["pro", "max", "max_20x", "team", "enterprise"]) {
    const { help } = session(probe("subscription", plan));
    assert.equal(help.line(), undefined);
    help.refusal("credit_balance_too_low", "subscription");
    assert.equal(help.refusalShown, false);
  }
});

test("a sign-in during onboarding is visible to SessionStart before a request or slow status", async () => {
  const { help, save } = session(probe("none"), async () => probe("api_key"));
  save(".claude.json", { primaryApiKey: "fixture" });
  assert.match(help.line(), advice);
  await new Promise(setImmediate);
  assert.equal(help.line(), undefined);
});

test("mid-session /login triggers a fresh status check without any prompt or request",
  { timeout: 7000 }, async t => {
    let resolve;
    const shown = new Promise(r => { resolve = r; });
    let status = probe("none");
    const { help, save, updates } = session(status, async () => status, resolve);
    t.after(help.watch());
    assert.equal(help.line(), undefined);
    await new Promise(r => setTimeout(r, 50));
    assert.deepEqual(updates.at(-1), { auth: "none", plan: "unknown" });
    status = probe("subscription");
    const timeout = setTimeout(() => resolve("no warning"), 5000);
    t.after(() => clearTimeout(timeout));
    save(".credentials.json", { claudeAiOauth: { subscriptionType: null } });
    assert.match(await shown, advice);
    assert.deepEqual(updates.at(-1), { auth: "subscription", plan: "unknown" });
    assert.equal(help.line(), undefined);
  });

test("a paid login wins over an older slow probe, including for later credit errors", async () => {
  let finish;
  const stale = new Promise(r => { finish = r; });
  const { help, save } = session(probe("none"), () => stale);
  const checking = help.recheck();
  save(".claude.json", { oauthAccount: { organizationType: "claude_max" } });
  assert.equal(help.line(), undefined);
  finish(probe("subscription"));
  await checking;
  help.refusal("credit_balance_too_low", "subscription");
  assert.equal(help.refusalShown, false);
});

test("explicit no-plan refusals get help, unrelated errors don't", () => {
  for (const error of [{ code: "no_plan" }, { message: "No active Claude subscription." }]) {
    const code = upstreamErrorCode(JSON.stringify({ error }));
    assert.equal(code, "no_plan");
    const shown = [];
    session(probe("none"), undefined, line => shown.push(line)).help.refusal(code);
    assert.match(shown[0], advice);
  }
  assert.equal(upstreamErrorCode('{"error":{"message":"usage limit reached"}}'), undefined);
  assert.equal(upstreamErrorCode('{"error":{"code":"credit_balance_too_low"}}'),
    "credit_balance_too_low");
});
