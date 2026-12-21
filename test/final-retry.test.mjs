import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { MemtreeClient } from "../dist/memtree.js";

const session = "test-session";
const messages = [{ role: "user", content: "private question" },
  { role: "assistant", content: [{ type: "text", text: "private answer" }] }];
const deferred = { index_accepted: false, index_reason: "paused", index_retry_after_seconds: 300 };
function fixture(t, outcome) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccc-retry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const projects = path.join(dir, "projects");
  fs.mkdirSync(path.join(projects, "project"), { recursive: true });
  const file = path.join(projects, "project", session + ".jsonl");
  fs.writeFileSync(file, messages.map((message, i) => JSON.stringify({
    type: message.role, sessionId: session, uuid: String(i), parentUuid: i ? "0" : null,
    message: { ...message, usage: { output_tokens: 42 } },
  })).join("\n") + "\n");
  const queue = path.join(dir, "retries");
  const calls = [];
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async (_, opts) => {
    calls.push(JSON.parse(opts.body));
    if (outcome === "network") throw new TypeError("offline");
    if (typeof outcome === "number") return new Response("", { status: outcome });
    return Response.json({ messages: [], index_only: true, ...outcome });
  });
  const client = (overrides = {}) => new MemtreeClient({
    baseUrl: "https://example.invalid", apiKey: "private-key",
    finalRetry: { queue, projects }, ...overrides,
  });
  return { calls, file, queue, projects, client, advance(ms) { now += ms; }, answer(value) { outcome = value; },
    records: () => fs.existsSync(queue) ? fs.readdirSync(queue).map(name =>
      fs.readFileSync(path.join(queue, name), "utf8")) : [],
    async send() {
      const c = client();
      c.noteMainConversation(session, { messages, modelContextLimit: 200000 });
      c.flushFinalIndexes();
      await c.drainBackground();
      return c;
    },
    async launch(opts) { await client(opts).drainBackground(); },
  };
}

for (const failure of [deferred, "network", 503, 429, 408]) {
  test("final failure survives restart without content " + JSON.stringify(failure), async t => {
    const f = fixture(t, failure);
    const first = await f.send();
    assert.equal(first.finalIndexed.has(session), false);
    assert.equal(f.records().length, 1);
    assert.doesNotMatch(f.records()[0], /private|messages|content/);
    await f.launch();
    f.advance(299000);
    if (failure === deferred) await f.launch();
    f.advance(2000);
    await f.launch({ apiKey: "other" });
    await f.launch({ baseUrl: "https://other.invalid" });
    assert.equal(f.calls.length, 1);
    f.answer({ index_accepted: true });
    await f.launch();
    assert.equal(f.calls.length, 2);
    assert.deepEqual(f.calls[1].messages, messages);
    assert.equal(f.calls[1].final_index, true);
    assert.equal(f.records().length, 0);
  });
}

for (const outcome of [{}, { index_accepted: true }, 403, { index_accepted: false, index_reason: "blocked" }]) {
  test("no retry after definitive answer " + JSON.stringify(outcome), async t => {
    const f = fixture(t, outcome);
    const c = await f.send();
    const ok = outcome !== 403 && outcome.index_accepted !== false;
    assert.equal(c.finalIndexed.has(session), ok);
    if (ok) assert.equal(f.records().length, 0);
    else {
      assert.equal(JSON.parse(f.records()[0]).stopped, "terminal");
      assert.doesNotMatch(f.records()[0], /private|messages|content/);
      f.advance(61000);
      await f.launch();
      assert.equal(f.calls.length, 1);
    }
  });
}

for (const why of ["changed", "expired", "exhausted"]) {
  test("drop " + why + " final retry", async t => {
    const f = fixture(t, 500);
    await f.send();
    if (why === "changed") fs.appendFileSync(f.file, '{"type":"user"}\n');
    f.advance(why === "expired" ? 8 * 86400000 : 3600000);
    await f.launch();
    if (why === "exhausted") {
      for (let i = 0; i < 12; i++) { f.advance(3600000); await f.launch(); }
      assert.equal(f.calls.length, 9);
      assert.equal(JSON.parse(f.records()[0]).stopped, "exhausted");
      return;
    } else assert.equal(f.calls.length, 1);
    assert.equal(f.records().length, 0);
  });
}

test("later activity rebuilds the matching branch, drops thinking, and respects backoff", async t => {
  const f = fixture(t, deferred);
  const rows = [
    { type: "user", uuid: "a", parentUuid: null, message: messages[0] },
    { type: "assistant", uuid: "b", parentUuid: "a", message: { content: "replaced" } },
    { type: "assistant", uuid: "c", parentUuid: "a",
      message: { content: [{ type: "thinking", thinking: "not sent" }] } },
    { type: "assistant", uuid: "d", parentUuid: "c", message: messages[1] },
  ];
  fs.writeFileSync(f.file, rows.map(row => JSON.stringify(row)).join("\n"));
  const c = f.client();
  c.noteMainConversation(session, { messages: [{ role: "system", content: "secret" },
    { role: "user", content: [{ type: "text", text: "private question", cache_control: { type: "ephemeral" } }] },
    messages[1]], modelContextLimit: 200000 });
  c.scheduleFinalIndex(session, () => undefined, 0);
  for (let i = 0; i < 100 && !f.calls.length; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(f.calls.length, 1);
  assert.doesNotMatch(f.records()[0], /secret|private/);
  f.advance(301000);
  f.answer({ index_accepted: true });
  c.noteMainActivity("other");
  await Promise.all([...c.backgroundIndexes.keys()]);
  c.flushFinalIndexes();
  await c.drainBackground();
  assert.equal(f.calls.length, 2, "activity succeeds, exit does not upload again");
  assert.deepEqual(f.calls[1].messages, messages);
  assert.equal(f.records().length, 0);
});

test("subagent final retries only its own transcript", async t => {
  const f = fixture(t, "network");
  const agents = path.join(path.dirname(f.file), session, "subagents");
  fs.mkdirSync(agents, { recursive: true });
  fs.renameSync(f.file, path.join(agents, "agent-abc.jsonl"));
  const c = f.client();
  c.indexInBackground("hash", messages, 200000, session, undefined, undefined,
    { finalIndex: true, agentId: "abc" });
  await c.drainBackground();
  assert.equal(f.records().length, 1);
  f.advance(61000);
  f.answer({});
  await f.launch();
  assert.deepEqual(f.calls[1].messages, messages);
  assert.equal(f.records().length, 0);
});

test("matching file metadata alone cannot authorize a different history", async t => {
  const f = fixture(t, 500);
  fs.writeFileSync(f.file, JSON.stringify({ type: "user", message: { content: "other" } }));
  await f.send();
  f.advance(61000);
  await f.launch();
  assert.equal(f.calls.length, 1);
  assert.equal(f.records().length, 0);
});

test("a below-threshold tool turn still throttles small updates until the final", async t => {
  const f = fixture(t, { index_accepted: false, index_reason: "below_threshold" });
  const c = f.client();
  c.indexInBackground("one", messages, 200000, session);
  await Promise.all([...c.backgroundIndexes.keys()]);
  c.indexInBackground("two", [...messages, { role: "user", content: "ok" }], 200000, session);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.length, 1);
  assert.equal(f.records().length, 0);
});

test("an exit abort leaves a retry even when the server never replies", async t => {
  const f = fixture(t, {});
  const mock = globalThis.fetch.mock;
  mock.mockImplementationOnce((_, opts) => new Promise((_, reject) => {
    opts.signal.addEventListener("abort", () => reject(opts.signal.reason), { once: true });
  }));
  const c = f.client();
  c.noteMainConversation(session, { messages, modelContextLimit: 200000 });
  c.scheduleFinalIndex(session, () => undefined, 0);
  for (let i = 0; i < 100 && !mock.callCount(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(mock.callCount(), 1);
  assert.equal(c.finalIndexed.has(session), false);
  assert.equal(f.records().length, 1);
  await c.drainBackground(1);
  f.advance(61000);
  await f.launch();
  assert.equal(f.calls.length, 1);
  assert.equal(f.records().length, 0);
});

test("a receipt captured after the transcript advanced never replays a prefix", async t => {
  const f = fixture(t, 500);
  fs.appendFileSync(f.file, JSON.stringify({ type: "user", uuid: "2", parentUuid: "1",
    message: { content: "next turn" } }) + "\n");
  await f.send();
  f.advance(61000);
  await f.launch();
  assert.equal(f.calls.length, 1);
  assert.equal(f.records().length, 0);
});

test("resuming a session cancels its launch retry before the transcript catches up", async t => {
  const f = fixture(t, 500);
  await f.send();
  f.advance(61000);
  const resumed = f.client();
  resumed.noteMainConversation(session, { messages: [...messages, { role: "user", content: "new" }],
    modelContextLimit: 200000 });
  await resumed.drainBackground();
  await f.launch();
  assert.equal(f.calls.length, 1);
});

test("another Claude config directory cannot discard the original receipt", async t => {
  const f = fixture(t, 500);
  await f.send();
  f.advance(61000);
  await f.launch({ finalRetry: { queue: f.queue, projects: f.projects + "-other" } });
  await f.launch();
  assert.equal(f.calls.length, 2);
});

test("split final text is joined before trimming like the transcript reply reader", async t => {
  const f = fixture(t, 500);
  const entries = [messages[0], ...["private ", "answer"].map(text => ({
    id: "reply", role: "assistant", content: [{ type: "text", text }],
  }))];
  fs.writeFileSync(f.file, entries.map((message, i) => JSON.stringify({
    type: message.role, uuid: String(i), parentUuid: i ? String(i - 1) : null, message,
  })).join("\n"));
  await f.send();
  f.advance(61000);
  await f.launch();
  assert.deepEqual(f.calls[1]?.messages, messages);
});

for (const outcome of [403, { index_accepted: false, index_reason: "blocked" }, 500]) {
  test("exit respects a terminal or exhausted final " + JSON.stringify(outcome), async t => {
    const f = fixture(t, outcome);
    const c = f.client();
    c.noteMainConversation(session, { messages, modelContextLimit: 200000 });
    c.scheduleFinalIndex(session, () => undefined, 0);
    for (let i = 0; i < 100 && !f.calls.length; i++) await new Promise(r => setTimeout(r, 5));
    await Promise.all([...c.backgroundIndexes.keys()]);
    for (let i = 0; i < 8; i++) {
      f.advance(2 * 3600000);
      await f.launch();
    }
    const expected = outcome === 500 ? 9 : 1;
    assert.equal(f.calls.length, expected);
    c.flushFinalIndexes();
    await c.drainBackground();
    await f.send();
    assert.equal(f.calls.length, expected);
    assert.equal(c.finalIndexed.has(session), false);
  });
}

test("another process cannot retry an upload still awaiting its first answer", async t => {
  const f = fixture(t, {});
  let release;
  globalThis.fetch.mock.mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve(Response.json({ messages: [], index_only: true }));
  }));
  const first = f.send();
  for (let i = 0; i < 100 && !release; i++) await new Promise(r => setTimeout(r, 5));
  assert.ok(release);
  try {
    const { execFileSync } = await import("node:child_process");
    const code = `import { MemtreeClient } from "./dist/memtree.js";
      Date.now = () => ${Date.now() + 90000};
      globalThis.fetch = async () => { process.stdout.write("duplicate"); return Response.json({}); };
      await new MemtreeClient({ baseUrl: "https://example.invalid", apiKey: "private-key",
        finalRetry: ${JSON.stringify({ queue: f.queue, projects: f.projects })} }).drainBackground();`;
    assert.equal(execFileSync(process.execPath, ["--input-type=module", "-e", code],
      { encoding: "utf8" }), "");
  } finally {
    release();
    await first;
  }
});

test("retry reproduces the original image omission even without the system prompt", async t => {
  const f = fixture(t, 500);
  const question = { role: "user", content: [{ type: "image",
    source: { type: "base64", media_type: "image/jpeg", data: "A".repeat(30 * 1024 * 1024 - 1024) } },
    { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } }] };
  fs.writeFileSync(f.file, JSON.stringify({ type: "user", message: question }));
  const c = f.client();
  c.noteMainConversation(session, { messages: [{ role: "system", content: "s".repeat(2048) }, question],
    modelContextLimit: 200000 });
  c.flushFinalIndexes();
  await c.drainBackground();
  assert.equal(f.calls[0].messages[1].content[0].type, "text");
  f.advance(61000);
  await f.launch();
  assert.equal(f.calls[1]?.messages[0].content[0].type, "text");
  assert.deepEqual(f.calls[1].messages, f.calls[0].messages.slice(1));
  f.advance(121000);
  await f.launch();
  assert.deepEqual(f.calls[2]?.messages, f.calls[1].messages);
});

test("a cold retry reproduces the exact mix of referenced and inline images", async t => {
  const f = fixture(t, 500);
  const content = Array.from({ length: 40 }, (_, i) => ({
    type: "image", source: { type: "base64", media_type: "image/jpeg",
      data: Buffer.from("private image " + i).toString("base64") },
  }));
  const question = { role: "user", content };
  fs.writeFileSync(f.file, JSON.stringify({ type: "user", message: question }));
  const c = f.client();
  c.imageRefs.noteAnswer({ memtree_image_sha256s: content.filter((_, i) => i % 2).map(block =>
    createHash("sha256").update(Buffer.from(block.source.data, "base64")).digest("hex")) });
  c.noteMainConversation(session, { messages: [question], modelContextLimit: 200000 });
  c.flushFinalIndexes();
  await c.drainBackground();
  assert.match(f.calls[0].messages[0].content[1].source.data, /^memtree-image:/);
  assert.ok(f.records()[0].length < 2048);
  f.advance(61000);
  await f.launch();
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls[1].messages, f.calls[0].messages);
});

test("only one client can claim a due receipt", async t => {
  const f = fixture(t, 500);
  await f.send();
  f.advance(61000);
  await Promise.all(Array.from({ length: 6 }, () => f.launch()));
  assert.equal(f.calls.length, 2);
  assert.equal(JSON.parse(f.records()[0]).attempts, 1);
});

test("a newer thinking-only response also supersedes the tail before normalization", async t => {
  const f = fixture(t, 500);
  fs.appendFileSync(f.file, JSON.stringify({ type: "assistant", uuid: "2", parentUuid: "1",
    message: { id: "new", content: [{ type: "thinking", thinking: "unsent" }] } }) + "\n");
  await f.send();
  f.advance(61000);
  await f.launch();
  assert.equal(f.calls.length, 1);
});

test("a refused image reference rebinds the receipt to the actual fallback", async t => {
  const f = fixture(t, 500);
  const question = { role: "user", content: [{ type: "image", source: {
    type: "base64", media_type: "image/jpeg", data: "AAAA" } }] };
  fs.writeFileSync(f.file, JSON.stringify({ type: "user", message: question }));
  const sha = createHash("sha256").update(Buffer.from("AAAA", "base64")).digest("hex");
  const c = f.client();
  c.imageRefs.noteAnswer({ memtree_image_sha256s: [sha] });
  globalThis.fetch.mock.mockImplementationOnce(async (_, opts) => {
    f.calls.push(JSON.parse(opts.body));
    return Response.json({ detail: { missing_image_sha256s: [sha] } }, { status: 409 });
  });
  c.noteMainConversation(session, { messages: [question], modelContextLimit: 200000 });
  c.flushFinalIndexes();
  await c.drainBackground();
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls[1].messages, [question]);
  f.advance(61000);
  await f.launch();
  assert.deepEqual(f.calls[2]?.messages, [question]);
});

test("brief lock contention cannot lose a terminal answer", async t => {
  const f = fixture(t, 500);
  const { acquireUpdateLock, releaseUpdateLock } = await import("../dist/update-lock.js");
  globalThis.fetch.mock.mockImplementationOnce(async (_, opts) => {
    f.calls.push(JSON.parse(opts.body));
    const key = fs.readdirSync(f.queue).find(name => name.endsWith(".json"));
    const dir = path.join(f.queue, key + ".lock");
    const token = acquireUpdateLock(dir, Date.now());
    setTimeout(() => releaseUpdateLock(dir, token), 10);
    return new Response("", { status: 403 });
  });
  await f.send();
  await new Promise(r => setTimeout(r, 20));
  f.advance(181000);
  await f.launch();
  assert.equal(f.calls.length, 1);
});

test("exit cannot restart a refused idle upload with no transcript", async t => {
  const f = fixture(t, 403);
  fs.unlinkSync(f.file);
  const c = f.client();
  c.noteMainConversation(session, { messages, modelContextLimit: 200000 });
  c.scheduleFinalIndex(session, () => undefined, 0);
  for (let i = 0; i < 100 && !f.calls.length; i++) await new Promise(r => setTimeout(r, 5));
  await Promise.all([...c.backgroundIndexes.keys()]);
  assert.equal(f.calls.length, 1);
  c.flushFinalIndexes();
  await c.drainBackground();
  assert.equal(f.calls.length, 1);
});
