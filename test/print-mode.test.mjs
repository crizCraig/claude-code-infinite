// Print (-p) / non-TTY runs: stdout carries only Claude's own output (agents
// parse --output-format json|stream-json from it), and ccc gives the session
// its memtree MCP tools by default, exactly as in interactive sessions.
import test from "node:test";
import { installNpmClaude } from "./fixtures/npm-claude.mjs";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { routeConsoleToStderr, stripAnsi } from "../dist/cli-output.js";
import { subcommandArgs } from "../dist/cli-args.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

function fakeStream(isTTY) {
  const chunks = [];
  return { isTTY, chunks, write: (text) => { chunks.push(text); return true; } };
}

test("ccc's own console output goes to stderr, without colour codes when stderr is not a terminal", () => {
  const target = { log: null, info: null, debug: null };
  const piped = fakeStream(false);
  routeConsoleToStderr(target, piped);
  target.log("\x1b[1;35m🚧 STAGING MODE\x1b[0m\n");
  target.info("count %d", 3);
  target.debug("[DEBUG] x");
  assert.deepEqual(piped.chunks, ["🚧 STAGING MODE\n\n", "count 3\n", "[DEBUG] x\n"]);

  const tty = fakeStream(true);
  routeConsoleToStderr(target, tty);
  target.log("\x1b[2mRequest log: /x\x1b[0m");
  assert.deepEqual(tty.chunks, ["\x1b[2mRequest log: /x\x1b[0m\n"]);
});

test("stripAnsi removes SGR colours and OSC 8 hyperlinks, keeping the text", () => {
  const banner = "\x1b[38;5;209m∞\x1b[0m \x1b[38;5;48mfrom \x1b]8;;https://MemTree.dev\x1b\\MemTree\x1b]8;;\x1b\\\x1b[0m";
  assert.equal(stripAnsi(banner), "∞ from MemTree");
});

test("subcommands are found after an environment word too (ccc staging memtree-mcp)", () => {
  assert.deepEqual(subcommandArgs(["memtree-mcp"]), { name: "memtree-mcp", args: [] });
  assert.deepEqual(subcommandArgs(["staging", "memtree-mcp"]), { name: "memtree-mcp", args: [] });
  assert.deepEqual(subcommandArgs(["local", "fetch", "u"]), { name: "fetch", args: ["u"] });
  assert.deepEqual(subcommandArgs(["fetch", "u"]), { name: "fetch", args: ["u"] });
  assert.equal(subcommandArgs(["-p", "memtree-mcp"]), undefined);
  assert.equal(subcommandArgs(["staging", "-p", "fetch"]), undefined);
  assert.equal(subcommandArgs([]), undefined);
});

/** A fake `claude` on PATH that prints one JSON line naming its argv. */
function fakeClaudeHome({
  key = "sk-00000000000000000000000000000000", claudeJson, seenAuth, authStatus, statusLine, sessionScript = "",
} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccc-print-"));
  if (claudeJson) fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify(claudeJson));
  if (statusLine) {
    const dir = path.join(home, ".claude");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ statusLine }));
  }
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  const script = path.join(bin, "claude.mjs");
  fs.writeFileSync(script, [
    "import fs from 'node:fs';",
    "const args = process.argv.slice(2);",
    "if (args[0] === '--version') { console.log('2.1.302 (Claude Code)'); process.exit(0); }",
    // `claude auth status --json` (claude-auth-status.ts): the given answer, else the argv line.
    ...(authStatus ? [`if (args[0] === 'auth') { console.log(${JSON.stringify(
      JSON.stringify(authStatus))}); process.exit(authStatus.loggedIn ? 0 : 1); }`
      .replace("authStatus.loggedIn", String(authStatus.loggedIn))] : []),
    sessionScript,
    "const cfg = args.find((a) => a.startsWith('--mcp-config='));",
    "const servers = cfg ? Object.keys(JSON.parse(fs.readFileSync(cfg.slice(13), 'utf8')).mcpServers) : [];",
    "const pd = args.indexOf('--plugin-dir');",
    "const hooks = pd < 0 ? null : Object.keys(JSON.parse(fs.readFileSync(",
    "  args[pd + 1] + '/hooks/hooks.json', 'utf8')).hooks);",
    "const bannerFile = pd < 0 ? null : args[pd + 1] + '/hooks/startup-notice.json';",
    "const banner = bannerFile && fs.existsSync(bannerFile) ? JSON.parse(fs.readFileSync(bannerFile)).systemMessage : undefined;",
    "process.stdout.write(JSON.stringify({ type: 'result', args, servers, hooks, banner }) + '\\n');",
  ].join("\n"));
  if (process.platform === "win32") {
    installNpmClaude(bin, fs.readFileSync(script));
  } else {
    fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/claude.mjs" "$@"\n`);
    fs.chmodSync(path.join(bin, "claude"), 0o755);
  }
  const configDir = path.join(home, ".claude-code-infinite");
  fs.mkdirSync(configDir, { mode: 0o700 });
  fs.writeFileSync(path.join(configDir, "config.json"),
    JSON.stringify({ localPolychatApiKey: key, diagnostics: false, updateCheck: false }),
    { mode: 0o600 });
  if (seenAuth) fs.writeFileSync(path.join(configDir, "claude-auth-seen"), `${seenAuth}\n`);
  return { home, bin };
}

function runCcc(args, extraEnv = {}, home_ = {}, nodeArgs = []) {
  const { home, bin } = home_.home ? home_ : fakeClaudeHome(home_);
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, CCC_NO_DIAGNOSTICS: "1",
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
  };
  delete env.ANTHROPIC_BASE_URL;
  delete env.CCC_MEMTREE_MCP;
  // Claude Code's sign-in comes from this fake home only.
  for (const name of ["CLAUDE_CONFIG_DIR", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY"]) delete env[name];
  Object.assign(env, extraEnv);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...nodeArgs, CLI, "local", ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.stdin.end();
    child.on("error", reject);
    child.on("close", (code) => {
      if (!home_.home) fs.rmSync(home, { recursive: true, force: true });
      resolve({ code, stdout, stderr });
    });
  });
}

test("ccc -p: stdout is exactly Claude's output, and the memtree tools are registered", { timeout: 30_000 }, async () => {
  const { code, stdout, stderr } = await runCcc(["-p", "--output-format", "json", "--", "hi"]);
  assert.equal(code, 0, stderr);
  const lines = stdout.split("\n").filter(Boolean);
  assert.equal(lines.length, 1, `stdout must be Claude's only: ${JSON.stringify(stdout)}`);
  const result = JSON.parse(lines[0]);
  assert.match(result.args[0], /^--mcp-config=/);
  assert.equal(result.args[1],
    "--allowedTools=mcp__memtree__search,mcp__memtree__read_node,mcp__memtree__read_lines,mcp__memtree__list," +
    "mcp__memtree__user_messages,mcp__memtree__handover");
  assert.equal(result.args[2], "--plugin-dir");
  assert.deepEqual(result.args.slice(4), ["-p", "--output-format", "json", "--", "hi"]);
  assert.deepEqual(result.servers, ["memtree"]);
  // The subagent hooks (a subagent is told whose memory to search), the parent's pointer
  // to a finished subagent's tree, and, in a repo with an origin remote (as this
  // checkout), the earlier-sessions block with the first prompt: none prints to stdout.
  assert.deepEqual(result.hooks.filter((name) => name !== "UserPromptSubmit"),
    ["SubagentStart", "SubagentStop", "PostToolUse"]);
  assert.ok(!result.hooks.includes("SessionStart"),
    "Claude Code prints SessionStart hook events on stream-json stdout");
  // The banner and notices still reach a human, on stderr and uncoloured.
  assert.match(stderr, /Claude Code Infinite/);
  assert.match(stderr, /LOCAL MODE/);
  assert.doesNotMatch(stderr, /\x1b\[/);
});

test("status-link files and refreshes work with manual snippets and --bare", async t => {
  let modelCalls = 0;
  let treeLookups = 0;
  const sessionUrl = "https://example.org/m/sessions/session-1";
  const session = { session_id: "session-1", links: { url: sessionUrl } };
  const server = http.createServer((req, res) => {
    req.resume();
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/messages") {
      modelCalls++;
      res.end(JSON.stringify({ type: "message", content: [{ type: "text", text: "ok" }] }));
    } else if (req.url.startsWith("/v1/memtree/sessions?")) {
      treeLookups++;
      res.end(JSON.stringify({ sessions: [session] }));
    } else {
      res.end(JSON.stringify({ paid: true }));
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const env = { CCC_LOCAL_BASE_URL: origin, CCC_ANTHROPIC_UPSTREAM: origin, CCC_HTTPS_PROXY_MODE: "0",
    CCC_MEMTREE_MCP: "0", CCC_MEMTREE_LINK: "off" };
  const messagesScript = `
    for (let i = 0; i < 3; i++) {
      const reply = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "x-claude-code-session-id": "session-1" },
        body: JSON.stringify({ model: "claude-x", max_tokens: 64, messages: [{ role: "user", content: "hi" }] }),
      });
      if ((await reply.json()).content[0].text !== "ok") throw Error("unexpected model reply");
    }
  `;
  const resumeAndMessagesScript = `
    {
      const hookDir = args[args.indexOf("--plugin-dir") + 1];
      const hookCfg = JSON.parse(fs.readFileSync(hookDir + "/hooks/hooks.json", "utf8")).hooks;
      await fetch(hookCfg.UserPromptSubmit[0].hooks[0].url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hook_event_name: "SessionStart", source: "resume", session_id: "session-1" }),
      });
    }
    ${messagesScript}
  `;
  const readLinkScript = (wait) => `
    const linkFile = process.env.CCC_STATUSLINE_DIR + "/session-1.url";
    ${wait ? `for (let i = 0; i < 100 && !fs.existsSync(linkFile); i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }` : ""}
    if (fs.existsSync(linkFile)) {
      console.error("status-link-file", fs.readFileSync(linkFile, "utf8").trim());
    }
  `;
  const configured = { type: "command", command: "ccc statusline" };
  const readmeInline = {
    type: "command",
    command: 'link=$(cat "$CCC_STATUSLINE_DIR"/"$(echo "$input" | jq -r .session_id)".url 2>/dev/null); [ -n "$link" ] && printf "%s" "$link"',
  };
  const manualScript = { type: "command", command: "bash ~/.claude/statusline.sh" };
  for (const {
    name, args = [], auto = "0", refresh = "", statusLine = configured,
    script = messagesScript, lookups = 1, expectLink = true,
  } of [
    { name: "ccc statusline configured normally", auto: "1" },
    { name: "ccc statusline with CCC_STATUSLINE_AUTO=0" },
    { name: "ccc statusline under --bare", args: ["--bare"], auto: "1" },
    { name: "manual README inline snippet", statusLine: readmeInline },
    { name: "manual script writes link file on resume hook", statusLine: manualScript, script: resumeAndMessagesScript },
    { name: "manual script with CCC_STATUSLINE_REFRESH=1 refreshes on model calls", statusLine: manualScript, refresh: "1" },
    { name: "manual script without CCC_STATUSLINE_REFRESH=1 skips per-request refresh", statusLine: manualScript, lookups: 0, expectLink: false },
  ]) {
    await t.test(name, async () => {
      const preload = "process.stdin.isTTY = process.stdout.isTTY = true;";
      const before = modelCalls;
      const lookupsBefore = treeLookups;
      const { code, stderr } = await runCcc(args,
        { ...env, CCC_STATUSLINE_AUTO: auto, CCC_STATUSLINE_REFRESH: refresh },
        { sessionScript: script + readLinkScript(expectLink), statusLine, authStatus: { loggedIn: false } },
        ["--import", "data:text/javascript," + encodeURIComponent(preload)]);
      assert.equal(code, 0, stderr);
      assert.equal(modelCalls - before, 3);
      assert.equal(treeLookups - lookupsBefore, lookups);
      if (expectLink) assert.match(stderr, /status-link-file https:\/\/example\.org\/m\/sessions\/session-1/);
      else assert.doesNotMatch(stderr, /status-link-file/);
    });
  }
});

async function seedSessionLink(t) {
  const lookup = { status: 503, sessions: [] };
  const url = "https://example.org/m/ea18af90658b";
  const server = http.createServer((req, res) => {
    req.resume();
    res.setHeader("content-type", "application/json");
    if (req.url.endsWith("/v1/context_memory")) {
      res.setHeader("x-polychat-memtree-url", url);
      res.setHeader("x-polychat-memtree-index", "index-a");
      res.setHeader("x-polychat-memtree-source-tokens", "9200000");
      res.end(JSON.stringify({ compressed: true, messages: [{ role: "user", content: "memory" }],
        usage: { prompt_tokens: 200000, completion_tokens: 100000 } }));
    } else if (req.url.includes("/v1/memtree/sessions?")) {
      res.statusCode = lookup.status;
      res.end(JSON.stringify({ sessions: lookup.sessions }));
    } else if (req.url === "/v1/messages") res.end('{"type":"message","content":[{"type":"text","text":"ok"}]}');
    else res.end('{"paid":true}');
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const fixture = fakeClaudeHome({ authStatus: { loggedIn: false }, sessionScript: `
    const { execFileSync } = await import("node:child_process");
    const hookDir = args[args.indexOf("--plugin-dir") + 1];
    const hook = JSON.parse(fs.readFileSync(hookDir + "/hooks/hooks.json")).hooks.UserPromptSubmit[0].hooks[0].url;
    async function post(url, body) {
      return fetch(url, { method: "POST", headers: { "content-type": "application/json",
        "x-claude-code-session-id": "session-1" }, body: JSON.stringify(body) });
    }
    const resume = await post(hook, { hook_event_name: "SessionStart", session_id: "session-1", source: "resume" });
    console.log("resume", await resume.text());
    if (process.env.SEED_TREE === "1") {
      await post(hook, { hook_event_name: "UserPromptSubmit", session_id: "session-1", prompt: "again", prompt_id: "p" });
      await post(process.env.ANTHROPIC_BASE_URL + "/v1/messages", { model: "claude-x", max_tokens: 64,
        messages: [{ role: "user", content: "first" }, { role: "assistant", content: "answer" },
          { role: "user", content: "again" }] });
    }
    console.log("rendered", execFileSync(process.execPath, [${JSON.stringify(CLI)}, "statusline"],
      { input: '{"session_id":"session-1"}', encoding: "utf8" }));
  ` });
  t.after(() => fs.rmSync(fixture.home, { recursive: true, force: true }));
  const run = async (key, baseUrl = origin, seed = false) => {
    const configFile = path.join(fixture.home, ".claude-code-infinite", "config.json");
    const config = JSON.parse(fs.readFileSync(configFile));
    config.localPolychatApiKey = "sk-" + key.repeat(32);
    fs.writeFileSync(configFile, JSON.stringify(config));
    const { code, stdout, stderr } = await runCcc([], { CCC_LOCAL_BASE_URL: baseUrl,
      CCC_ANTHROPIC_UPSTREAM: origin, CCC_HTTPS_PROXY_MODE: "0", CCC_MEMTREE_MCP: "0",
      CCC_STATUSLINE_AUTO: "0", CCC_STATUSLINE_LINK: "url", SEED_TREE: seed ? "1" : "0" },
      fixture, ["--import", "data:text/javascript,process.stdin.isTTY=process.stdout.isTTY=true"]);
    assert.equal(code, 0, stderr);
    return stripAnsi(stdout + stderr);
  };
  assert.ok((await run("a", origin, true)).includes(`rendered 9.2M · ${url}`));
  const configDir = path.join(fixture.home, ".claude-code-infinite");
  const shared = path.join(configDir, "statusline", "session-1");
  return { configDir, shared, url, lookup, origin, run };
}

test("resuming the same session: confirmed deleted tree", async t => {
  const { configDir, shared, url, lookup, run } = await seedSessionLink(t);
  const offline = await run("a");
  assert.match(offline, /resume .*9\.2M/);
  assert.ok(offline.includes(`rendered 9.2M · ${url}`));
  assert.ok(offline.includes(`🌿 MemTree · 9.2M · ${url}`));
  lookup.status = 200;
  const deleted = await run("a");
  assert.doesNotMatch(deleted, /9\.2M/);
  assert.ok(deleted.includes(`rendered ${url}`), "main's URL fallback");
  assert.equal(JSON.parse(fs.readFileSync(shared + ".json")).sourceTokens, undefined);
  assert.equal(JSON.parse(fs.readFileSync(path.join(configDir, "memtree-links.json")))["session-1"].sourceTokens, undefined);
  lookup.status = 503;
  assert.doesNotMatch(await run("a"), /9\.2M/, "stays cleared after an offline restart");
});

for (const status of [401, 403]) {
  test(`a resumed session drops its cached link after HTTP ${status}`, async t => {
    const { configDir, shared, url, lookup, run } = await seedSessionLink(t);
    lookup.status = status;
    const denied = await run("a");
    assert.ok(!denied.includes(url), denied);
    assert.doesNotMatch(denied, /9\.2M/);
    for (const suffix of [".url", ".json"]) assert.equal(fs.existsSync(shared + suffix), false);
    const stored = JSON.parse(fs.readFileSync(path.join(configDir, "memtree-links.json")));
    assert.equal(stored["session-1"], undefined);
    lookup.status = 503;
    assert.ok(!(await run("a")).includes(url), "an offline restart cannot revive the link");
  });
}

test("a denied ccc link lookup clears the session's persisted link", async t => {
  const { configDir, shared, url, run } = await seedSessionLink(t);
  const home = path.dirname(configDir);
  const refused = "data:text/javascript,globalThis.fetch=async()=>new Response(null,{status:403})";
  await assert.rejects(promisify(execFile)(process.execPath, ["--import", refused, CLI, "local", "link", "session-1"], {
    env: { ...process.env, HOME: home, USERPROFILE: home },
  }), err => err.code === 1 && /HTTP 403/.test(err.stderr));
  assert.equal(fs.existsSync(shared + ".url"), false);
  assert.ok(!(await run("a")).includes(url));
});

test("resuming the same session: shared files across accounts", async t => {
  const { shared, url, lookup, origin, run } = await seedSessionLink(t);
  assert.equal(fs.readFileSync(shared + ".url", "utf8"), url + "\n", "the original snippet's path");
  const record = JSON.parse(fs.readFileSync(shared + ".json"));
  assert.match(record.fingerprint, /^[a-f0-9]{64}$/);
  for (const [key, backend] of [["b", origin], ["a", origin + "/other"]]) {
    const output = await run(key, backend);
    assert.doesNotMatch(output, /9\.2M/);
    assert.ok(output.includes(`rendered ${url}`), "main's shared URL with no matching count");
  }

  const nextUrl = "https://example.org/m/b123";
  lookup.status = 200;
  lookup.sessions = [{ session_id: "session-1", latest_tree: {
    request_id: "b123", source_tokens: 12000, links: { url: nextUrl },
  } }];
  const next = await run("b", origin);
  assert.ok(next.includes(`rendered 12k · ${nextUrl}`));
  assert.equal(fs.readFileSync(shared + ".url", "utf8"), nextUrl + "\n", "old snippets see account B");
  assert.notEqual(JSON.parse(fs.readFileSync(shared + ".json")).fingerprint, record.fingerprint);
});

test("Windows reports a skipped wrapper once on interactive stderr and stays quiet about it in print mode", {
  skip: process.platform !== "win32",
}, async t => {
  const { home, bin } = fakeClaudeHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const wrappers = path.join(home, "wrappers");
  fs.mkdirSync(wrappers);
  const wrapper = path.join(wrappers, "claude.bat");
  fs.writeFileSync(wrapper, "@exit /b 42");
  const env = {
    USERPROFILE: home, Path: [wrappers, bin].join(";"), PATHEXT: ".EXE;.BAT;.CMD",
    SystemRoot: process.env.SystemRoot, TEMP: home, TMP: home, CCC_NO_DIAGNOSTICS: "1",
  };
  const tty = "data:text/javascript,process.stdin.isTTY = process.stdout.isTTY = true";
  for (const [nodeArgs, args, expectedNotes] of [
    [["--import", tty], ["--help"], 1],
    [["--import", tty], ["-p", "hi"], 0],
    [["--import", tty], ["--print", "hi"], 0],
    [[], ["--help"], 0],
  ]) {
    const { stdout, stderr } = await promisify(execFile)(process.execPath,
      [...nodeArgs, CLI, "local", ...args], { cwd: home, env, timeout: 15000 });
    assert.ok(!stdout.includes(wrapper), stdout);
    const notes = stderr.split(/\r?\n/).filter(line => line.includes(wrapper));
    assert.equal(notes.length, expectedNotes, stderr);
    if (expectedNotes) assert.match(notes[0], /skipped.*wrapper/i);
  }
});

test("ccc -p with CCC_MEMTREE_MCP=0: Claude's argv is untouched", { timeout: 30_000 }, async () => {
  const { code, stdout, stderr } = await runCcc(["-p", "hi"], { CCC_MEMTREE_MCP: "0" });
  assert.equal(code, 0, stderr);
  assert.deepEqual(JSON.parse(stdout.trim()).args, ["-p", "hi"]);
});

test("ccc -p with no saved key and no terminal: fails on stderr, never prompts on stdout", { timeout: 30_000 }, async () => {
  const { code, stdout, stderr } = await runCcc(["-p", "hi"], {}, { key: null });
  assert.equal(code, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /MemTree API key is required/);
  assert.match(stderr, /run `ccc` in a terminal/);
  assert.doesNotMatch(stderr, /Press Enter|paste it here/);
});

test("ccc -p checks a legacy saved key and warns once without printing the key", async () => {
  const key = "old-saved-value";
  const mock = `globalThis.fetch = async (url, init) => {
    if (url.endsWith("/status") && new Headers(init.headers).get("authorization") === "Bearer ${key}") {
      console.error("checked legacy credential");
    }
    return Response.json({ paid: false });
  };`;
  const { code, stdout, stderr } = await runCcc(["-p", "hi"], {}, { key },
    ["--import", "data:text/javascript," + encodeURIComponent(mock)]);
  assert.equal(code, 0, stderr);
  assert.deepEqual(JSON.parse(stdout).args, ["-p", "hi"]);
  assert.match(stderr, /checked legacy credential/);
  assert.equal(stderr.match(/legacy format/gi)?.length, 1);
  assert.doesNotMatch(stderr, /old-saved-value|paste it here/);
});

const NO_PLAN = /^Claude Code is signed in for API billing \(an Anthropic Console account\), so Claude bills that account per token, not a Claude plan\. Your MemTree credit covers MemTree, not Claude itself\. To use Claude Pro or Max instead, run \/login in Claude Code and choose "Claude account with subscription"\.$/m;

test("ccc -p not signed in to a plan: the no-plan line on stderr, stdout still Claude's alone", { timeout: 30_000 }, async () => {
  const { code, stdout, stderr } = await runCcc(["-p", "hi"], {}, {
    claudeJson: { primaryApiKey: "sk-ant-api03-x" },
  });
  assert.equal(code, 0, stderr);
  assert.match(stderr, NO_PLAN);
  assert.equal(stdout.split("\n").filter(Boolean).length, 1);
  assert.doesNotMatch(stdout, /Pro or Max/);
});

test("ccc -p, Claude Code says nobody is signed in: the sign-in message, no wait", { timeout: 30_000 }, async () => {
  const { code, stdout, stderr } = await runCcc(["-p", "hi"], {}, {
    authStatus: { loggedIn: false, authMethod: "none", apiProvider: "firstParty" },
  });
  assert.equal(code, 0, stderr);
  assert.match(stderr, /^Claude Code isn't signed in to a Claude plan yet\. ccc needs Claude Pro or Max\.$/m);
  assert.match(stderr, /^ {2}- Don't have one\? Get Pro at https:\/\/claude\.ai\/upgrade, then run \/login\.$/m);
  assert.match(stderr, /^Your MemTree credit covers MemTree, not Claude itself\.$/m);
  assert.doesNotMatch(stderr, /Press Enter/, "a print run never waits");
  assert.deepEqual(JSON.parse(stdout.trim()).args.slice(-2), ["-p", "hi"]);
});

test("ccc -p, Claude Code says Max even though the config files are silent: nothing said", { timeout: 30_000 }, async () => {
  const { code, stderr } = await runCcc(["-p", "hi"], {}, {
    authStatus: { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty",
      email: "a@b.c", subscriptionType: "max" },
  });
  assert.equal(code, 0, stderr);
  assert.doesNotMatch(stderr, /Pro or Max|signed in/);
});

test("ccc -p on a Claude subscription: no no-plan line", { timeout: 30_000 }, async () => {
  const { code, stderr } = await runCcc(["-p", "hi"], {}, {
    claudeJson: { oauthAccount: { emailAddress: "a@b.c" }, organizationType: "claude_max" },
  });
  assert.equal(code, 0, stderr);
  assert.doesNotMatch(stderr, /Pro or Max/);
});

test("ccc -p: the sign-in Claude Code last sent through ccc decides when the config is silent", { timeout: 30_000 }, async () => {
  const quiet = await runCcc(["-p", "hi"], {}, { seenAuth: "subscription" });
  assert.equal(quiet.code, 0, quiet.stderr);
  assert.doesNotMatch(quiet.stderr, /Pro or Max/);
  const max = await runCcc(["-p", "hi"], {}, {
    seenAuth: "api_key", claudeJson: { oauthAccount: { x: 1 }, organizationType: "claude_max" },
  });
  assert.doesNotMatch(max.stderr, /Pro or Max/, "a /login to Max since then wins");
  const key = await runCcc(["-p", "hi"], {}, { seenAuth: "api_key" });
  assert.match(key.stderr, NO_PLAN);
});

/** A fake MemTree server that says the key is unpaid, on a free port. */
function fakeUnpaidServer(requests, message = "Please subscribe.") {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      req.resume();
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/context_memory/status") {
        res.end(JSON.stringify({ paid: false, payment_message: message }));
      } else {
        res.statusCode = 402;
        res.end(JSON.stringify({ detail: "Payment required" }));
      }
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

const localBase = (server) => ({ CCC_LOCAL_BASE_URL: `http://127.0.0.1:${server.address().port}` });

test("ccc -p with an unpaid key: one stderr line, then plain Claude Code with no MemTree calls", { timeout: 30_000 }, async () => {
  const requests = [];
  const server = await fakeUnpaidServer(requests);
  try {
    const { code, stdout, stderr } = await runCcc(["-p", "hi"], localBase(server));
    assert.equal(code, 0, stderr);
    // No memtree MCP server or plugin: Claude Code's own argv, exactly.
    assert.deepEqual(JSON.parse(stdout.trim()).args, ["-p", "hi"]);
    assert.equal(stderr.split("\n").filter((l) => /MemTree is paused/.test(l)).length, 1, stderr);
    assert.match(stderr, /plain Claude Code/);
    assert.doesNotMatch(stderr, /Request log:/, "no proxy was started");
    assert.deepEqual(requests, ["GET /v1/context_memory/status"]);
  } finally {
    server.close();
  }
});

test("highest-tier Enter continues with support instructions in the gate and session banner", async t => {
  const message = "Your usage has exceeded our highest tier limits. " +
    "Please contact support@memtree.dev to discuss custom pricing options.";
  const requests = [];
  const server = await fakeUnpaidServer(requests, message);
  t.after(() => server.close());
  const terminal = `
    import readline from "node:readline";
    process.stdin.isTTY = process.stdout.isTTY = true;
    readline.Interface.prototype.question = function (prompt, answer) {
      console.log(prompt);
      answer(prompt.includes("subscribe") ? "q" : "");
    };
  `;
  const { code, stdout, stderr } = await runCcc([], localBase(server), {},
    ["--import", "data:text/javascript," + encodeURIComponent(terminal)]);
  assert.equal(code, 0, stderr);
  assert.ok(stderr.includes(message), stderr);
  assert.doesNotMatch(stdout, /subscribe|waiting for payment/i);
  const result = JSON.parse(stdout.split(/\r?\n/).find(line => line.startsWith("{")));
  assert.ok(result.banner.includes(message), result.banner);
  assert.deepEqual(requests, ["GET /v1/context_memory/status"]);
});

test("ccc -p --resume with an unpaid key keeps ccc's handling (a resumed session may be past the window)", { timeout: 30_000 }, async () => {
  const requests = [];
  const server = await fakeUnpaidServer(requests);
  try {
    const id = "6472823f-ca4f-4027-9b89-64a81c367dc3";
    const { code, stdout, stderr } = await runCcc(["-p", "--resume", id, "hi"], localBase(server));
    assert.equal(code, 0, stderr);
    const { args } = JSON.parse(stdout.trim());
    assert.match(args[0], /^--mcp-config=/, "still through ccc");
    assert.deepEqual(args.slice(-4), ["-p", "--resume", id, "hi"]);
    assert.match(stderr, /Request log:/);
    assert.match(stderr, /resumed session runs uncompressed/);
  } finally {
    server.close();
  }
});

test("ccc --resume <id> forwards the existing session and uses absolute Windows executables", async t => {
  const { home, bin } = fakeClaudeHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const projects = path.join(home, ".claude", "projects", "test-project");
  fs.mkdirSync(projects, { recursive: true });
  const id = "e32c1f3e-f811-468a-8d31-e4967cbf1219";
  const transcript = path.join(projects, id + ".jsonl");
  fs.writeFileSync(transcript, '{"type":"user"}\n');
  fs.writeFileSync(path.join(home, ".claude-code-infinite", "config.json"),
    JSON.stringify({ polychatApiKey: "sk-" + "1".repeat(32), diagnostics: false, updateCheck: false }));

  const preload = path.join(home, "capture.mjs");
  fs.writeFileSync(preload, `
    import cp from "node:child_process";
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { Server } from "node:net";
    Server.prototype.listen = function(port, host, ready) { queueMicrotask(ready); return this; };
    Server.prototype.address = () => ({ port: 12345 });
    globalThis.fetch = async () => Response.json({ paid: true });
    for (const method of ["spawn", "spawnSync", "execFile", "execFileSync"]) {
      const original = cp[method];
      cp[method] = function(file, ...args) {
        fs.appendFileSync(process.env.CCC_TEST_SPAWNS, JSON.stringify(file) + "\\n");
        return original.call(this, file, ...args);
      };
    }
    syncBuiltinESMExports();
  `);
  const log = path.join(home, "spawns");
  const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    PATH: bin + path.delimiter + process.env.PATH, CCC_TEST_SPAWNS: log };
  // Child env keys are case-insensitive on Windows. Keep one spelling of PATH.
  for (const key of Object.keys(env)) if (key !== "PATH" && key.toUpperCase() === "PATH") delete env[key];
  const { stdout } = await promisify(execFile)(process.execPath,
    ["--import", pathToFileURL(preload).href, CLI, "--resume", id], { env, cwd: home, timeout: 10000 });
  const args = JSON.parse(stdout).args;
  assert.deepEqual(args.slice(args.indexOf("--resume")), ["--resume", id]);
  const calls = fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.ok(calls.length > 0);
  if (process.platform === "win32") {
    for (const file of calls) {
      assert.ok(path.isAbsolute(file) && path.parse(file).root.length > 1, file);
      assert.doesNotMatch(path.basename(file), /^(ps|lsof)(\.exe)?$/i);
    }
  }
  assert.equal(fs.readFileSync(transcript, "utf8"), '{"type":"user"}\n');
});
