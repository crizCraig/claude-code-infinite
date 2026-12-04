import test from "node:test";
import assert from "node:assert/strict";
import { MEMTREE_MCP_INSTRUCTIONS, MEMTREE_TOOLS, memtreeInstructions } from "../dist/memtree-mcp.js";
import { CLIENT_FEATURES, storageIdentityFor } from "../dist/memtree.js";
import {
  WORK_LEDGER_INSTRUCTION,
  memoryFeatureOptIns,
  withWorkLedger,
  workLedgerOn,
} from "../dist/work-ledger.js";

test("each memory opt-in declares its own feature; all off by default", () => {
  assert.equal(workLedgerOn({}), false);
  assert.equal(workLedgerOn({ CCC_WORK_LEDGER: "0" }), false);
  for (const on of ["1", "on", "true", " YES "]) assert.equal(workLedgerOn({ CCC_WORK_LEDGER: on }), true);
  assert.equal(withWorkLedger(CLIENT_FEATURES, {}), CLIENT_FEATURES);
  assert.equal(withWorkLedger(CLIENT_FEATURES, { CCC_WORK_LEDGER: "1" }), `${CLIENT_FEATURES},work-ledger`);
  assert.equal(withWorkLedger(CLIENT_FEATURES, { CCC_RELEVANCE_RETENTION: "1" }), `${CLIENT_FEATURES},relevance-retention`);
  assert.equal(withWorkLedger(CLIENT_FEATURES, { CCC_TARGET_RATIO: "1" }), `${CLIENT_FEATURES},target-ratio`);
  assert.deepEqual(memoryFeatureOptIns({ CCC_TARGET_RATIO: "1", CCC_WORK_LEDGER: "1" }), ["work-ledger", "target-ratio"]);
});

test("a persisted prefix is never shared between opt-in arms (review r1 P2)", () => {
  const base = storageIdentityFor("https://m.example", "key", {});
  assert.equal(base, storageIdentityFor("https://m.example", "key", { CCC_WORK_LEDGER: "0" }));
  const arms = [{ CCC_WORK_LEDGER: "1" }, { CCC_RELEVANCE_RETENTION: "1" }, { CCC_TARGET_RATIO: "1" }]
    .map((env) => storageIdentityFor("https://m.example", "key", env));
  assert.equal(new Set([base, ...arms]).size, 4);
  assert.notEqual(base, storageIdentityFor("https://m.example", "other-key", {}));
});

test("the ledger guidance is added only with the ledger, short and generic", () => {
  assert.equal(memtreeInstructions({}), MEMTREE_MCP_INSTRUCTIONS);
  assert.equal(memtreeInstructions({ CCC_RELEVANCE_RETENTION: "1" }), MEMTREE_MCP_INSTRUCTIONS);
  const on = memtreeInstructions({ CCC_WORK_LEDGER: "1" });
  assert.ok(on.startsWith(MEMTREE_MCP_INSTRUCTIONS) && on.endsWith(WORK_LEDGER_INSTRUCTION), on.slice(-300));
  assert.match(WORK_LEDGER_INSTRUCTION, /read_lines/);
  assert.match(WORK_LEDGER_INSTRUCTION, /does not say what is done/);
  assert.doesNotMatch(WORK_LEDGER_INSTRUCTION, /open/);
  // Within the instructions' length budget (memtree-tools.test.mjs: 5,150 with the search
  // description) plus at most 260 characters for this opt-in sentence.
  assert.ok(WORK_LEDGER_INSTRUCTION.length <= 260, WORK_LEDGER_INSTRUCTION.length);
  const search = MEMTREE_TOOLS.find((t) => t.name === "search");
  assert.ok(on.length + search.description.length < 5_150 + 260, on.length + search.description.length);
});

test("a flag-off resume does not take the ledger's announcement as current (review r2 P3)", async () => {
  const { announcedInstructionsNeedle } = await import("../dist/resume-guidance.js");
  // Claude Code writes each server's block as its own string (addedBlocks).
  const line = (instructions) => JSON.stringify({
    attachment: { type: "mcp_instructions_delta", addedNames: ["memtree"],
      addedBlocks: [`## memtree\n${instructions}`], removedNames: [] },
    type: "attachment",
  });
  const enabled = line(memtreeInstructions({ CCC_WORK_LEDGER: "1" }));
  const disabled = line(memtreeInstructions({}));
  assert.ok(!enabled.includes(announcedInstructionsNeedle({})), "off must not match the on text");
  assert.ok(disabled.includes(announcedInstructionsNeedle({})));
  assert.ok(enabled.includes(announcedInstructionsNeedle({ CCC_WORK_LEDGER: "1" })));
  assert.ok(!disabled.includes(announcedInstructionsNeedle({ CCC_WORK_LEDGER: "1" })));
});
