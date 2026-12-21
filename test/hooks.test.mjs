import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { execSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import {
  NoticeDeliveryQueue,
  createSessionNoticePlugin,
  creditStatusLine,
  parseNoticeHookInput,
  supportsMessageDisplay,
  terminalSupportsColor,
  withSessionNoticePluginArgs,
} from "../dist/hooks.js";

const display = (overrides = {}) => ({
  hook_event_name: "MessageDisplay",
  session_id: "session-1",
  turn_id: "turn-1",
  message_id: "message-1",
  index: 0,
  final: false,
  delta: "answer",
  ...overrides,
});

const stop = (overrides = {}) => ({
  hook_event_name: "Stop",
  session_id: "session-1",
  stop_hook_active: false,
  ...overrides,
});

/** Claude Code hook output with OSC 8 hyperlinks removed, so expectations stay readable. */
const OSC8 = /\x1b\]8;;[^\x07]*\x07/g;
const unlink = (v) =>
  typeof v === "string" ? v.replace(OSC8, "")
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unlink(x)]))
  : v;
const claimed = (q, input) => unlink(q.claim(input));

test("trailer delivery is isolated by session, including identical link keys", () => {
  const queue = new NoticeDeliveryQueue(undefined, undefined, false);
  queue.setTrailer((id) => ({ key: "same-key", url: `https://x/${id}` }), "message");
  queue.claim(display({ final: true, session_id: "A" }));
  assert.match(queue.claim(stop({ session_id: "B" })).systemMessage, /https:\/\/x\/B/);
  assert.equal(queue.claim(stop({ session_id: "A" })), null);
  queue.setTrailer((id) => ({ key: "same-key", url: `https://x/${id}` }), "turn");
  assert.match(queue.claim(stop({ session_id: "C" })).systemMessage, /https:\/\/x\/C/);
});

test("legacy queue links render on Stop, success and resume", () => {
  const url = "https://example.org/m/tree";
  const old = { key: "a", link: url, note: "original note" };
  const pair = { key: "a", url, note: old.note };
  function render(input) {
    const queue = new NoticeDeliveryQueue(undefined, undefined, false);
    queue.setTrailer(() => input, "stop");
    const trailer = queue.claim(stop());
    queue.setLink(() => input);
    queue.queuePrefix("optimized");
    return [trailer, queue.claim(stop()), queue.resumeLine(input)];
  }
  const expected = render(pair);
  for (const value of expected) assert.ok(JSON.stringify(value).includes(url));
  assert.deepEqual(render(old), expected);
});

test("turn Stop fallback includes the success link exactly once in both color modes", () => {
  for (const color of [true, false]) {
    const queue = new NoticeDeliveryQueue(undefined, undefined, color);
    const resolve = () => ({ key: "k", url: "https://x/page" });
    queue.setLink(resolve);
    queue.setTrailer(resolve, "turn");
    queue.queuePrefix("optimized");
    const output = claimed(queue, stop()).systemMessage;
    assert.equal(output.split("https://x/page").length - 1, 1);
    assert.match(output, /optimized[^\n]*\n  https:\/\/x\/page/);
  }
});

test("MessageDisplay prefixes success once without changing stored content", () => {
  const queue = new NoticeDeliveryQueue(undefined, undefined, true);
  queue.queuePrefix("✓ MemTree · conversation optimized");
  assert.deepEqual(queue.claim(display()), {
    hookSpecificOutput: {
      hookEventName: "MessageDisplay",
      displayContent:
        "\x1b[32m✓ MemTree · conversation optimized\x1b[39m\nanswer",
    },
  });
  assert.equal(queue.claim(display()), null);
  assert.equal(queue.claim(stop()), null);
});

test("MessageDisplay resolves late success metrics when the notice is claimed", () => {
  let latencyMs = 12;
  const queue = new NoticeDeliveryQueue(undefined, undefined, true);
  queue.queuePrefix(() => `✓ MemTree · conversation optimized in ${latencyMs}ms`);
  latencyMs = 34;
  assert.equal(
    queue.claim(display()).hookSpecificOutput.displayContent,
    "\x1b[32m✓ MemTree · conversation optimized in 34ms\x1b[39m\nanswer"
  );
});

test("MessageDisplay appends warnings only on final; Stop is no-duplicate fallback", () => {
  const queue = new NoticeDeliveryQueue(undefined, undefined, true);
  queue.queueSuffix("⚠ MemTree degraded — this turn ran uncompressed");
  assert.equal(queue.claim(display({ final: false })), null);
  assert.deepEqual(queue.claim(display({ index: 1, final: true, delta: "done" })), {
    hookSpecificOutput: {
      hookEventName: "MessageDisplay",
      displayContent:
        "done\n\x1b[33m⚠ MemTree degraded — this turn ran uncompressed\x1b[39m",
    },
  });
  assert.equal(queue.claim(stop()), null);

  queue.queueSuffix("⚠ fallback");
  assert.deepEqual(queue.claim(stop()), {
    systemMessage: "\x1b[33m⚠ fallback\x1b[39m",
  });
  assert.equal(queue.claim(stop()), null);
});

test("a pending link rides the success line once per key, in display or Stop, never alone", () => {
  const queue = new NoticeDeliveryQueue(undefined, undefined, true);
  let link = { key: "index-a", url: "https://app.polychat.co/m/aaaaaaaaaaaa" };
  queue.setLink((sessionId) => (sessionId === "session-1" ? link : undefined));
  assert.equal(queue.linkPending("session-1"), true);
  assert.equal(queue.linkPending("session-2"), false);

  // No success line queued: the link never appears by itself.
  assert.equal(queue.claim(display({ final: true })), null);
  assert.equal(queue.claim(stop()), null);
  assert.equal(queue.linkPending("session-1"), true, "peeking does not mark it shown");

  // Green text incl. separator, then the bare link (no SGR glued to the URL).
  queue.queuePrefix("✓ MemTree · conversation optimized");
  assert.deepEqual(queue.claim(display()), {
    hookSpecificOutput: {
      hookEventName: "MessageDisplay",
      displayContent:
        "\x1b[32m✓ MemTree · conversation optimized\x1b[39m\n" +
        "  https://app.polychat.co/m/aaaaaaaaaaaa ↗\n\nanswer",
    },
  });
  assert.equal(queue.linkPending("session-1"), false);
  // Every success line carries the current page below it, same index or not.
  link = { key: "index-a", url: "https://app.polychat.co/m/aaaaaaaaaaab" };
  queue.queuePrefix("✓ MemTree · conversation optimized");
  assert.deepEqual(queue.claim(stop()), {
    systemMessage:
      "\x1b[32m✓ MemTree · conversation optimized\x1b[39m\n" +
      "  https://app.polychat.co/m/aaaaaaaaaaab ↗",
  });

  // A new index: Stop fallback carries its page on the success line, once.
  link = { key: "index-b", url: "https://app.polychat.co/m/bbbbbbbbbbbb" };
  queue.queuePrefix("✓ MemTree · conversation optimized");
  assert.deepEqual(queue.claim(stop()), {
    systemMessage:
      "\x1b[32m✓ MemTree · conversation optimized\x1b[39m\n" +
      "  https://app.polychat.co/m/bbbbbbbbbbbb ↗",
  });
  assert.equal(queue.claim(stop()), null);

  // Another session's display, subagents, and a throwing resolver: plain line.
  link = { key: "index-c", url: "https://app.polychat.co/m/cccccccccccc" };
  queue.queuePrefix("✓ ok");
  assert.equal(
    queue.claim(display({ session_id: "session-2" })).hookSpecificOutput.displayContent,
    "\x1b[32m✓ ok\x1b[39m\nanswer"
  );
  assert.equal(queue.linkPending("session-1"), true, "unshown for its own session");
  queue.setLink(() => {
    throw new Error("boom");
  });
  queue.queuePrefix("✓ ok");
  assert.deepEqual(queue.claim(stop()), { systemMessage: "\x1b[32m✓ ok\x1b[39m" });
  queue.setLink(null);
  assert.equal(queue.linkPending("session-1"), false);
});

test("trailer follows every finished message, is green once per key, falls back to Stop", () => {
  const queue = new NoticeDeliveryQueue(undefined, undefined, true);
  let link = { key: "index-a", url: "https://app.polychat.co/m/aaaaaaaaaaaa" };
  queue.setTrailer((sessionId) => (sessionId === "session-1" ? link : undefined));

  // Mid-message flushes carry nothing; the finished message gets the trailer,
  // green "new index" the first time a key is seen, blank line above.
  assert.equal(queue.claim(display({ final: false })), null);
  assert.deepEqual(queue.claim(display({ final: true, delta: "done" })), {
    hookSpecificOutput: {
      hookEventName: "MessageDisplay",
      displayContent:
        "done\n\n\x1b[32m• MemTree\x1b[39m · \x1b[2mthis session's memory map\x1b[22m\n  https://app.polychat.co/m/aaaaaaaaaaaa ↗",
    },
  });
  // Stop after a message carried it: nothing more this turn.
  assert.equal(queue.claim(stop()), null);

  // Same key on the next message: dim label, still shown.
  assert.equal(
    queue.claim(display({ final: true, delta: "again" })).hookSpecificOutput.displayContent,
    "again\n\n\x1b[2m• MemTree\x1b[22m\n  https://app.polychat.co/m/aaaaaaaaaaaa ↗"
  );
  assert.equal(queue.claim(stop()), null);

  // A turn that renders no message: Stop carries the trailer, once.
  link = { key: "index-b", url: "https://app.polychat.co/m/bbbbbbbbbbbb" };
  assert.deepEqual(queue.claim(stop()), {
    systemMessage: "\x1b[32m• MemTree\x1b[39m · \x1b[2mthis session's memory map\x1b[22m\n  https://app.polychat.co/m/bbbbbbbbbbbb ↗",
  });
  assert.deepEqual(queue.claim(stop()), {
    systemMessage: "\x1b[2m• MemTree\x1b[22m\n  https://app.polychat.co/m/bbbbbbbbbbbb ↗",
  });

  // With a success line on the same (single-flush) message: line, answer, trailer.
  queue.queuePrefix("✓ ok");
  assert.equal(
    queue.claim(display({ final: true, delta: "answer" })).hookSpecificOutput.displayContent,
    "\x1b[32m✓ ok\x1b[39m\nanswer\n\n\x1b[2m• MemTree\x1b[22m\n  https://app.polychat.co/m/bbbbbbbbbbbb ↗"
  );
  // Delta ending in a newline gets no extra separator before the blank line.
  assert.equal(
    queue.claim(display({ final: true, delta: "text\n" })).hookSpecificOutput.displayContent,
    "text\n\n\x1b[2m• MemTree\x1b[22m\n  https://app.polychat.co/m/bbbbbbbbbbbb ↗"
  );

  // Other sessions, subagents, a throwing resolver, no resolver: nothing.
  assert.equal(queue.claim(display({ final: true, session_id: "session-2" })), null);
  assert.equal(queue.claim(display({ final: true, agent_id: "agent-1" })), null);
  queue.setTrailer(() => {
    throw new Error("boom");
  });
  assert.equal(queue.claim(display({ final: true })), null);
  queue.setTrailer(null);
  assert.equal(queue.claim(stop()), null);
});

test("trailer note follows the bare link, dim", () => {
  const queue = new NoticeDeliveryQueue(undefined, undefined, true);
  let link = { key: "k1", url: "https://x/m/1", note: "/memtree-compact to compact session" };
  queue.setTrailer(() => link, "message");
  assert.equal(
    queue.claim(display({ final: true, delta: "a" })).hookSpecificOutput.displayContent,
    "a\n\n\x1b[32m• MemTree\x1b[39m · \x1b[2mthis session's memory map\x1b[22m · \x1b[2m/memtree-compact to compact session\x1b[22m\n  https://x/m/1 ↗"
  );
  assert.equal(
    queue.claim(display({ final: true, delta: "b" })).hookSpecificOutput.displayContent,
    "b\n\n\x1b[2m• MemTree\x1b[22m · \x1b[2m/memtree-compact to compact session\x1b[22m\n  https://x/m/1 ↗"
  );
  link = { key: "k1", url: "https://x/m/2" };
  assert.equal(
    queue.claim(display({ final: true, delta: "c" })).hookSpecificOutput.displayContent,
    "c\n\n\x1b[2m• MemTree\x1b[22m\n  https://x/m/2 ↗",
    "no note once the turn compressed"
  );
});

test("trailer placement 'stop' shows it once per turn on Stop only", () => {
  const queue = new NoticeDeliveryQueue(undefined, undefined, false);
  queue.setTrailer(() => ({ key: "k", url: "https://x/m/1" }), "stop");
  assert.equal(queue.claim(display({ final: true })), null);
  assert.deepEqual(queue.claim(stop()), {
    systemMessage: "• MemTree · this session's memory map\n  https://x/m/1 ↗",
  });
  assert.deepEqual(queue.claim(stop()), { systemMessage: "• MemTree\n  https://x/m/1 ↗" });
  queue.queueSuffix("⚠ warn");
  assert.deepEqual(queue.claim(stop()), { systemMessage: "⚠ warn\n• MemTree\n  https://x/m/1 ↗" });
});

test("a status line link suppresses only the routine Stop trailer in every placement", () => {
  const link = { key: "k", url: "https://x/m/1" };
  for (const placement of ["message", "stop", "turn"]) {
    const queue = new NoticeDeliveryQueue(undefined, undefined, false);
    queue.setTrailer(() => link, placement);
    if (placement === "turn") queue.setLink(() => link);
    assert.equal(queue.claim(stop(), () => true), null, placement);
    queue.queueSuffix("⚠ warn");
    assert.deepEqual(queue.claim(stop(), () => true), { systemMessage: "⚠ warn" });
    queue.queuePrefix("optimized");
    assert.deepEqual(queue.claim(stop(), () => true), {
      systemMessage: placement === "turn" ? "optimized\n  https://x/m/1 ↗" : "optimized",
    });
    const output = queue.claim(display({ final: true }));
    if (placement === "message") {
      assert.match(output.hookSpecificOutput.displayContent, /answer\n\n• MemTree .*\n  https:\/\/x\/m\/1 ↗$/);
    } else {
      assert.equal(output, null);
    }
  }
});

test("subagent hooks cannot claim and expired notices are dropped", () => {
  let now = 100;
  const queue = new NoticeDeliveryQueue(10, () => now, true);
  queue.queuePrefix("main");
  assert.equal(queue.claim(display({ agent_id: "agent-1" })), null);
  assert.ok(queue.claim(display()), "main hook still claims after ignored agent hook");

  queue.queuePrefix("old");
  now = 111;
  assert.equal(queue.claim(display()), null);
});

test("prompt_id prevents an unrelated display or Stop from claiming", () => {
  const queue = new NoticeDeliveryQueue(undefined, undefined, true);
  queue.queuePrefix("main", undefined, "prompt-main");
  assert.equal(queue.claim(display({ prompt_id: "prompt-other" })), null);
  assert.equal(queue.claim(stop({ prompt_id: "prompt-other" })), null);
  assert.ok(queue.claim(display({ prompt_id: "prompt-main" })));

  // Older Claude versions omit prompt_id; keep the safe compatibility path.
  queue.queuePrefix("legacy", undefined, "prompt-main");
  assert.ok(queue.claim(display()));
});

test("payment callback runs only when a hook claims the notice", () => {
  let delivered = 0;
  const queue = new NoticeDeliveryQueue(undefined, undefined, false);
  queue.queueSuffix("payment", () => delivered++);
  queue.clearForUserRequest();
  assert.equal(delivered, 0);
  queue.queueSuffix("payment", () => delivered++);
  assert.deepEqual(queue.claim(stop()), { systemMessage: "payment" });
  assert.equal(delivered, 1);
});

test("success color follows terminal capability and monochrome conventions", () => {
  assert.equal(
    terminalSupportsColor({ NO_COLOR: "" }, { hasColors: () => true }),
    false
  );
  assert.equal(
    terminalSupportsColor({ TERM: "dumb" }, { hasColors: () => true }),
    false
  );
  assert.equal(
    terminalSupportsColor({ TERM: "xterm-256color" }, { hasColors: () => false }),
    false
  );
  assert.equal(
    terminalSupportsColor({ TERM: "xterm-256color" }, {
      hasColors: (count) => count === 8,
    }),
    true
  );

  const plain = new NoticeDeliveryQueue(undefined, undefined, false);
  plain.queuePrefix("✓ success");
  assert.equal(
    plain.claim(display()).hookSpecificOutput.displayContent,
    "✓ success\nanswer"
  );
  plain.queueSuffix("⚠ warning");
  assert.equal(
    plain.claim(display({ final: true })).hookSpecificOutput.displayContent,
    "answer\n⚠ warning"
  );

  const greenFallback = new NoticeDeliveryQueue(undefined, undefined, true);
  greenFallback.queuePrefix("✓ success");
  assert.deepEqual(greenFallback.claim(stop()), {
    systemMessage: "\x1b[32m✓ success\x1b[39m",
  });
});

test("hook input validation rejects malformed fields", () => {
  assert.deepEqual(parseNoticeHookInput(display()), display());
  assert.deepEqual(parseNoticeHookInput(stop()), stop());
  assert.equal(parseNoticeHookInput(display({ index: -1 })), null);
  assert.equal(parseNoticeHookInput(display({ delta: 42 })), null);
  assert.equal(parseNoticeHookInput({ hook_event_name: "Stop" }), null);
  assert.equal(parseNoticeHookInput({ ...stop(), hook_event_name: "PreToolUse" }), null);

});

test("version gate is conservative around MessageDisplay introduction", () => {
  assert.equal(supportsMessageDisplay("2.1.165 (Claude Code)"), false);
  assert.equal(supportsMessageDisplay("2.1.166 (Claude Code)"), true);
  assert.equal(supportsMessageDisplay("Claude Code 2.2.0"), true);
  assert.equal(supportsMessageDisplay("unknown"), false);
});

test("session plugin contains HTTP hooks and argv prepending preserves user options", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "ccc-hooks-test-"));
  const plugin = createSessionNoticePlugin(
    "http://127.0.0.1:12345/_ccc/hooks/unpredictable",
    { tempRoot }
  );
  try {
    const manifest = JSON.parse(
      await fsp.readFile(path.join(plugin.dir, ".claude-plugin", "plugin.json"), "utf-8")
    );
    const config = JSON.parse(
      await fsp.readFile(path.join(plugin.dir, "hooks", "hooks.json"), "utf-8")
    );
    assert.equal(manifest.name, "ccc");
    for (const event of [
      "MessageDisplay",
      "Stop",
      "StopFailure",
      "UserPromptSubmit",
      "SubagentStart",
      "SubagentStop",
    ]) {
      const hook = config.hooks[event][0].hooks[0];
      assert.equal(hook.type, "http");
      assert.equal(hook.url, "http://127.0.0.1:12345/_ccc/hooks/unpredictable");
    }
    assert.equal(
      config.hooks.SessionStart,
      undefined,
      "no banner requested, so no SessionStart hook is registered"
    );
    assert.deepEqual(
      withSessionNoticePluginArgs(
        ["--plugin-dir", "/user/plugin", "--", "-literal prompt"],
        plugin.dir
      ),
      [
        "--plugin-dir",
        plugin.dir,
        "--plugin-dir",
        "/user/plugin",
        "--",
        "-literal prompt",
      ]
    );
  } finally {
    const dir = plugin.dir;
    plugin.close();
    plugin.close();
    await assert.rejects(fsp.stat(dir));
    await fsp.rm(tempRoot, { recursive: true, force: true });
  }
});

test("session plugin lists /memtree-view and /memtree-compact in the command menu", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "ccc-cmd-"));
  const plugin = createSessionNoticePlugin("http://127.0.0.1:1/_ccc/hooks/x", { tempRoot });
  try {
    const md = await fsp.readFile(path.join(plugin.dir, "commands", "memtree-view.md"), "utf-8");
    assert.match(md, /^---\ndescription: Open this session's MemTree page in your browser and show its link\n---\n/);
    const help = await fsp.readFile(path.join(plugin.dir, "commands", "memtree.md"), "utf-8");
    assert.match(help, /description: List the MemTree commands .*and the usage dashboard link/);
    const compact = await fsp.readFile(path.join(plugin.dir, "commands", "memtree-compact.md"), "utf-8");
    assert.match(compact, /argument-hint: \[tokens \| off\]/);
  } finally {
    plugin.close();
  }
});

test("startup banner rides a SessionStart command hook emitting systemMessage JSON", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "ccc-hooks-test-"));
  // Leading newline and an apostrophe: the newline must survive as a JSON
  // escape (sh/zsh `echo` would expand it and corrupt the payload), and the
  // quote exercises shell quoting.
  const message = "\n·─╼ ∞ Claude Code Infinite · MemTree memory on ╾─· it's on";
  const plugin = createSessionNoticePlugin(
    "http://127.0.0.1:12345/_ccc/hooks/unpredictable",
    { tempRoot, startupMessage: message }
  );
  try {
    const config = JSON.parse(
      await fsp.readFile(path.join(plugin.dir, "hooks", "hooks.json"), "utf-8")
    );
    const entry = config.hooks.SessionStart[0];
    assert.equal(
      entry.matcher,
      "startup|resume|clear",
      "compaction continues the same conversation and must not re-show it"
    );
    const hook = entry.hooks[0];
    assert.equal(
      hook.type,
      "command",
      "SessionStart accepts only command/mcp_tool hooks, never http"
    );
    // Every shell Claude Code might use must yield byte-identical valid JSON.
    // /bin/sh always exists; bash and zsh are checked where installed (Linux
    // CI images ship without zsh). Windows runs hook commands in Git Bash.
    const shells = process.platform === "win32"
      ? ["bash"]
      : ["/bin/sh", "/bin/bash", "/bin/zsh"].filter(
        (shell) => shell === "/bin/sh" || fs.existsSync(shell)
      );
    for (const shell of shells) {
      const stdout = execSync(`PATH=""; ${hook.command}`, { shell, encoding: "utf-8" });
      assert.deepEqual(
        JSON.parse(stdout),
        { systemMessage: message },
        `${shell} must not mangle the escaped newline`
      );
    }
  } finally {
    const dir = plugin.dir;
    plugin.close();
    await assert.rejects(fsp.stat(dir), "banner file leaves nothing behind");
    await fsp.rm(tempRoot, { recursive: true, force: true });
  }
});

test("Stop-only compatibility plugin keeps arming/lifecycle hooks", async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "ccc-hooks-test-"));
  const plugin = createSessionNoticePlugin(
    "http://127.0.0.1:12345/_ccc/hooks/unpredictable",
    { messageDisplay: false, tempRoot }
  );
  try {
    const config = JSON.parse(
      await fsp.readFile(path.join(plugin.dir, "hooks", "hooks.json"), "utf-8")
    );
    assert.ok(config.hooks.Stop);
    assert.deepEqual(Object.keys(config.hooks), [
      "Stop",
      "StopFailure",
      "UserPromptSubmit",
      "SubagentStart",
      "SubagentStop",
      "PreCompact",
    ]);
    assert.equal(config.hooks.MessageDisplay, undefined);
  } finally {
    plugin.close();
    await fsp.rm(tempRoot, { recursive: true, force: true });
  }
});

test("a finder key replacing a source hash must not repeat the same success URL at Stop", () => {
  const queue = new NoticeDeliveryQueue(undefined, undefined, false);
  let link = { key: "source-hash", url: "https://x/page" };
  queue.setLink(() => link);
  queue.setTrailer(() => link, "turn");
  queue.queuePrefix("optimized");
  assert.match(queue.claim(display()).hookSpecificOutput.displayContent, /https:\/\/x\/page ↗\n\nanswer/);
  link = { ...link, key: "request-v3-own" };
  assert.equal(queue.claim(stop()), null);
  link = { key: "different-tree", url: "https://x/new-page" };
  assert.match(queue.claim(stop()).systemMessage, /new-page/);
});

test("hyperlinks require a known supporting terminal and a TTY, independently of hook relay pipes", async () => {
  const { terminalSupportsHyperlinks } = await import("../dist/hooks.js");
  assert.equal(typeof terminalSupportsHyperlinks, "function");
  const tty = { isTTY: true };
  const iterm = { TERM: "xterm-256color", TERM_PROGRAM: "iTerm.app", TERM_PROGRAM_VERSION: "3.5.0" };
  assert.equal(terminalSupportsHyperlinks(iterm, tty), true);
  assert.equal(terminalSupportsHyperlinks({ TERM: "xterm-256color", TERMINAL_EMULATOR: "JetBrains-JediTerm" }, tty), true);
  for (const env of [
    { TERM: "xterm-ghostty", TERM_PROGRAM: "ghostty" },
    { TERM: "xterm-256color", TERM_PROGRAM: "WezTerm" },
    { TERM: "xterm-kitty" },
    { TERM: "xterm-256color", TERM_PROGRAM: "vscode" },
    { TERM: "xterm-256color", WT_SESSION: "abc" },
  ]) {
    assert.equal(terminalSupportsHyperlinks(env, tty), true, JSON.stringify(env));
  }
  assert.equal(terminalSupportsHyperlinks({ TERM: "screen-256color", TERM_PROGRAM: "ghostty" }, tty), false);
  for (const env of [{}, { TERM: "xterm-256color" }, { TERM_PROGRAM: "Apple_Terminal" },
    { ...iterm, NO_COLOR: "" }, { ...iterm, TERM: "dumb" }, { ...iterm, TERM: "screen-256color" },
    { ...iterm, TERM_PROGRAM_VERSION: "2.9" }]) {
    assert.equal(terminalSupportsHyperlinks(env, tty), false, JSON.stringify(env));
  }
  assert.equal(terminalSupportsHyperlinks(iterm, { isTTY: false }), false);
  assert.equal(terminalSupportsHyperlinks(iterm, {}), false);
});

test("a pinned spelling of the same MemTree page does not repeat at Stop", () => {
  const queue = new NoticeDeliveryQueue(undefined, undefined, false);
  let link = {key:'source-hash', url:'https://app.polychat.co/m/229f05e7d2e5'};
  queue.setLink(() => link);
  queue.setTrailer(() => link, 'turn');
  queue.queuePrefix('optimized');
  queue.claim(display());
  link = {key:'request-v3-own',url:'https://app.polychat.co/usage/memtree/229f05e7-d2e5-4494-a631-25dd42d5759e-v3-own'};
  assert.equal(queue.claim(stop()), null);
  // It may still be announced on a later turn; only this turn's duplicate is suppressed.
  assert.match(queue.claim(stop()).systemMessage, /v3-own/);
});

/**
 * Whether a hook's rendered text leaves a URL open at its end or glued to the
 * next character: as the terminal sees it after Claude Code trims trailing
 * whitespace, with styling and OSC 8 wrappers removed. A bare URL ending the
 * output once ran into Claude Code's prompt border (`…/m/<id>────❯`).
 */
function urlLeftOpen(text) {
  const plain = text
    .replace(/\x1b\]8;;[^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;]*m/g, "")
    .trimEnd();
  if (/https?:\/\/\S+$/.test(plain)) return true;
  return [...plain.matchAll(/https?:\/\/[^\s]+/g)].some((m) => !/\/[A-Za-z0-9-]+$/.test(m[0]));
}

for (const color of [false, true]) {
  test(`no link notice ends with a URL or glues one to what follows (${color ? "color" : "NO_COLOR"})`, async () => {
    const { recapLinkText, compressedNoticeText, memtreeTrailerText } = await import("../dist/notices.js");
    const { linkLines, URL_END } = await import("../dist/hooks.js");
    const url = "https://app.polychat.co/m/QcKOo5mtvgAp-s";
    const rendered = [];
    const queue = new NoticeDeliveryQueue(undefined, undefined, color);
    let link = { key: "a", url, size: 950000, note: "/memtree-compact to compact session" };
    queue.setLink(() => link);
    queue.setTrailer(() => link, "message");
    // Success line (display, then Stop), newest-tree trailer under a message, Stop trailer.
    queue.queuePrefix("✓ MemTree · conversation optimized");
    rendered.push(queue.claim(display({ delta: "" })).hookSpecificOutput.displayContent);
    assert.ok(rendered.at(-1).includes(`950k · ${url}`));
    link = { key: "b", url: "https://app.polychat.co/m/3nekuyfuvKX8" };
    queue.queuePrefix("✓ MemTree · conversation optimized");
    rendered.push(queue.claim(stop()).systemMessage);
    assert.doesNotMatch(rendered.at(-1), /950k/);
    link = { key: "c", url };
    rendered.push(queue.claim(display({ final: true, delta: "" })).hookSpecificOutput.displayContent);
    link = { key: "d", url: "https://app.polychat.co/m/3nekuyfuvKX8" };
    queue.setTrailer(() => link, "stop");
    rendered.push(queue.claim(stop()).systemMessage);
    rendered.push(queue.resumeLine({ key: "e", url }, "session-1"));
    rendered.push(recapLinkText({ url }, 0), compressedNoticeText({ url }), memtreeTrailerText({ url }));
    rendered.push(linkLines("• MemTree", `\x1b]8;;${url}\x1b\\${url}\x1b]8;;\x1b\\`));
    for (const text of rendered) {
      assert.ok(text.includes("https://"), text);
      assert.equal(urlLeftOpen(text), false, JSON.stringify(text));
      assert.ok(!text.trimEnd().endsWith(url), JSON.stringify(text));
    }
    assert.equal(URL_END, " ↗");
    assert.equal(urlLeftOpen(`• MemTree\n  ${url}\n`), true, "the bug: a bare URL ends the output");
  });
}

/** A first-tree intro double: `firstEver` for the next answer, `shown` counts. */
const introDouble = (firstEver = false) => {
  const intro = { firstEver, shown: [], asked: 0 };
  intro.isFirstEver = () => (intro.asked++, intro.firstEver);
  intro.markShown = (id) => intro.shown.push(id);
  return intro;
};

for (const color of [true, false]) {
  const mode = color ? "color" : "NO_COLOR";
  const bold = (s) => (color ? `\x1b[1m\x1b[32m${s}\x1b[39m\x1b[22m` : s);
  const green = (s) => (color ? `\x1b[32m${s}\x1b[39m` : s);
  const dim = (s) => (color ? `\x1b[2m${s}\x1b[22m` : s);
  const firstTree = (url) =>
    `${bold("🌿 First MemTree ready")} · a searchable map of this session so far\n  ${url} ↗`;
  const routine = (url) => `${green("• MemTree")} · ${dim("this session's memory map")}\n  ${url} ↗`;

  test(`a session's first tree gets a one-time notice on Stop, then the routine link (${mode})`, () => {
    const queue = new NoticeDeliveryQueue(undefined, undefined, color);
    const intro = introDouble(false);
    queue.setFirstTreeIntro(intro);
    let link = { key: "tree-1", url: "https://x/m/1", note: "/memtree-compact to compact session" };
    queue.setTrailer(() => link, "turn");

    assert.deepEqual(queue.claim(stop()), { systemMessage: firstTree("https://x/m/1") });
    assert.deepEqual(intro.shown, ["session-1"]);
    // Unchanged tree: nothing on later turns.
    assert.equal(queue.claim(stop()), null);
    // A newer tree: the routine link, labelled, with its note.
    link = { key: "tree-2", url: "https://x/m/2", note: "/memtree-compact to compact session" };
    assert.equal(
      queue.claim(stop()).systemMessage,
      `${green("• MemTree")} · ${dim("this session's memory map")} · ` +
        `${dim("/memtree-compact to compact session")}\n  https://x/m/2 ↗`
    );
    link = { key: "tree-3", url: "https://x/m/3" };
    assert.equal(queue.claim(stop()).systemMessage, routine("https://x/m/3"));
    assert.deepEqual(intro.shown, ["session-1"], "the intro is once per session");

    // Another session gets its own first-tree notice.
    assert.equal(queue.claim(stop({ session_id: "session-2" })).systemMessage, firstTree("https://x/m/3"));
  });

  test(`the user's first tree ever adds one line on what to do with it (${mode})`, () => {
    const queue = new NoticeDeliveryQueue(undefined, undefined, color);
    const intro = introDouble(true);
    queue.setFirstTreeIntro(intro);
    queue.setTrailer(() => ({ key: "tree-1", url: "https://x/m/1" }), "turn");
    const hint = dim("Open it, or paste the link to any agent to give it this session's context");
    const output = queue.claim(stop()).systemMessage;
    assert.equal(output, `${firstTree("https://x/m/1")}\n  ${hint}`);
    assert.ok(output.split("\n").length <= 3, "title, URL, hint");
    assert.ok(!color || output === unlink(output));
    if (!color) assert.ok(!output.includes("\x1b"), "NO_COLOR has no ANSI");
  });

  test(`a first tree that arrives with a compression is introduced under the success line (${mode})`, () => {
    // "success" placement has no trailer: the success line is its only link.
    for (const placement of ["turn", "success"]) {
      const queue = new NoticeDeliveryQueue(undefined, undefined, color);
      const intro = introDouble(true);
      queue.setFirstTreeIntro(intro);
      const resolve = () => ({ key: "tree-1", url: "https://x/m/1" });
      queue.setLink(resolve);
      if (placement === "turn") queue.setTrailer(resolve, placement);
      queue.queuePrefix("✓ MemTree · conversation optimized");
      const hint = dim("Open it, or paste the link to any agent to give it this session's context");
      assert.equal(
        queue.claim(stop()).systemMessage,
        `${green("✓ MemTree · conversation optimized")}\n${firstTree("https://x/m/1")}\n  ${hint}`,
        placement
      );
      assert.deepEqual(intro.shown, ["session-1"], placement);
      // Later success lines carry the plain link; the intro is once per session.
      queue.queuePrefix("✓ MemTree · conversation optimized");
      assert.equal(
        queue.claim(stop()).systemMessage,
        `${green("✓ MemTree · conversation optimized")}\n  https://x/m/1 ↗`,
        placement
      );
      assert.deepEqual(intro.shown, ["session-1"], placement);
    }
  });

  test(`a resumed session that already showed its link gets no first-tree notice (${mode})`, () => {
    const queue = new NoticeDeliveryQueue(undefined, undefined, color);
    const intro = introDouble(true);
    queue.setFirstTreeIntro(intro);
    const resumed = queue.resumeLine({ key: "tree-1", url: "https://x/m/1" }, "session-1");
    assert.equal(resumed, routine("https://x/m/1"));
    let link = { key: "tree-1", url: "https://x/m/1" };
    queue.setTrailer(() => link, "turn");
    assert.equal(queue.claim(stop()), null);
    link = { key: "tree-2", url: "https://x/m/2" };
    assert.equal(queue.claim(stop()).systemMessage, routine("https://x/m/2"));
    assert.deepEqual(intro.shown, []);
    assert.equal(intro.asked, 0);
  });

  test(`the first-tree notice also rides a finished message, never stderr (${mode})`, () => {
    const queue = new NoticeDeliveryQueue(undefined, undefined, color);
    queue.setFirstTreeIntro(introDouble(false));
    queue.setTrailer(() => ({ key: "tree-1", url: "https://x/m/1" }), "message");
    assert.equal(
      queue.claim(display({ final: true, delta: "done" })).hookSpecificOutput.displayContent,
      `done\n\n${firstTree("https://x/m/1")}`
    );
    assert.equal(
      queue.claim(display({ final: true, delta: "again" })).hookSpecificOutput.displayContent,
      `again\n\n${dim("• MemTree")}\n  https://x/m/1 ↗`,
      "an unchanged link under later messages stays short and dim"
    );
  });
}

test("a throwing first-tree intro still shows the notice, without the first-ever line", () => {
  const queue = new NoticeDeliveryQueue(undefined, undefined, false);
  queue.setFirstTreeIntro({
    isFirstEver() { throw new Error("boom"); },
    markShown() { throw new Error("boom"); },
  });
  queue.setTrailer(() => ({ key: "tree-1", url: "https://x/m/1" }), "turn");
  assert.equal(
    queue.claim(stop()).systemMessage,
    "🌿 First MemTree ready · a searchable map of this session so far\n  https://x/m/1 ↗"
  );
});

// The server's /report page is behind its MEMTREE_REPORT_PAGE flag (default off),
// so no ccc release may link it until the server advertises it.
test("a first-ever MemTree page notice never links the report page", () => {
  for (const link of ["https://memtree.dev/m/abc123-s", "https://x/usage/memtree/0b7c-v1-own"]) {
    const queue = new NoticeDeliveryQueue(undefined, undefined, false);
    queue.setFirstTreeIntro({ isFirstEver: () => true, markShown() {} });
    queue.setTrailer(() => ({ key: "tree-1", url: link }), "turn");
    const output = queue.claim(stop()).systemMessage;
    assert.ok(output.includes(link), output);
    assert.ok(!output.includes("/report") && !output.includes("What your agent did"), output);
  }
});

test("without an intro installed the first link is the routine one", () => {
  const queue = new NoticeDeliveryQueue(undefined, undefined, false);
  queue.setTrailer(() => ({ key: "tree-1", url: "https://x/m/1" }), "turn");
  assert.equal(queue.claim(stop()).systemMessage, "• MemTree · this session's memory map\n  https://x/m/1 ↗");
});

test("session status advice preserves a custom command's input, output and settings",
  { skip: process.platform === "win32" }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccc's status 日本語 "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settings = path.join(dir, "settings.json");
  const original = JSON.stringify({ statusLine: { type: "command", command: "cat", padding: 2 } });
  fs.writeFileSync(settings, original);
  const status = creditStatusLine(dir, settings);
  const { statusLine } = JSON.parse(fs.readFileSync(status.file, "utf8"));
  const render = () => execSync(statusLine.command, { input: "custom", encoding: "utf8",
    shell: "/bin/sh" });
  assert.equal(render(), "custom");
  status.show("Add credit");
  assert.equal(render(), "Add credit\ncustom");
  assert.equal(status.clear(), true);
  assert.equal(render(), "custom");
  assert.equal(statusLine.padding, 2);
  assert.equal(fs.readFileSync(settings, "utf8"), original);
});

test("Windows skips the POSIX credit status command", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccc-windows-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(creditStatusLine(dir, path.join(dir, "settings.json"), "win32"), undefined);
  assert.deepEqual(fs.readdirSync(dir), []);
});
