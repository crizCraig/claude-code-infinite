import test from "node:test";
import assert from "node:assert/strict";
import { MEMTREE_MCP_INSTRUCTIONS, MEMTREE_TOOLS, memtreeInstructions } from "../dist/memtree-mcp.js";
import { CLIENT_FEATURES } from "../dist/memtree.js";
import {
  WORK_LEDGER_FEATURE,
  WORK_LEDGER_INSTRUCTION,
  withWorkLedger,
  workLedgerOn,
} from "../dist/work-ledger.js";

test("CCC_WORK_LEDGER declares the work-ledger feature; off by default", () => {
  assert.equal(workLedgerOn({}), false);
  assert.equal(workLedgerOn({ CCC_WORK_LEDGER: "0" }), false);
  for (const on of ["1", "on", "true", " YES "]) assert.equal(workLedgerOn({ CCC_WORK_LEDGER: on }), true);
  assert.equal(withWorkLedger(CLIENT_FEATURES, {}), CLIENT_FEATURES);
  assert.equal(withWorkLedger(CLIENT_FEATURES, { CCC_WORK_LEDGER: "1" }), `${CLIENT_FEATURES},${WORK_LEDGER_FEATURE}`);
  assert.equal(WORK_LEDGER_FEATURE, "work-ledger");
});

test("the ledger guidance is added only when on, short and generic", () => {
  assert.equal(memtreeInstructions({}), MEMTREE_MCP_INSTRUCTIONS);
  const on = memtreeInstructions({ CCC_WORK_LEDGER: "1" });
  assert.ok(on.startsWith(MEMTREE_MCP_INSTRUCTIONS) && on.endsWith(WORK_LEDGER_INSTRUCTION), on.slice(-300));
  assert.match(WORK_LEDGER_INSTRUCTION, /read_lines/);
  assert.match(WORK_LEDGER_INSTRUCTION, /complete/);
  // Within the instructions' length budget (memtree-tools.test.mjs: 5,150 with the search
  // description) plus at most 260 characters for this opt-in sentence.
  assert.ok(WORK_LEDGER_INSTRUCTION.length <= 260, WORK_LEDGER_INSTRUCTION.length);
  const search = MEMTREE_TOOLS.find((t) => t.name === "search");
  assert.ok(on.length + search.description.length < 5_150 + 260, on.length + search.description.length);
});
