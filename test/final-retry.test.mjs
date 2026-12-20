import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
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
  return { calls, file, client, advance(ms) { now += ms; }, answer(value) { outcome = value; },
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

for (const failure of [deferred, "network", 503]) {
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
    assert.equal(c.finalIndexed.has(session), outcome !== 403 && outcome.index_accepted !== false);
    assert.equal(f.records().length, 0);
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
      assert.ok(f.calls.length > 1 && f.calls.length <= 9);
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
