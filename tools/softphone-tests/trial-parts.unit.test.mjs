// Unit tests for the staff trial part c offered-first helpers.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { pickOfferedMeta, mapRowToCcid } = require("./trial-pick.cjs");

test("second placed caller offered first is accepted and pinned by call id", () => {
  const rowA = { id: "call_A" };
  const rowB = { id: "call_B" };
  const metaA = { row: rowA, caller: "caller_a", ccid: "ccidA" };
  const metaB = { row: rowB, caller: "caller_b", ccid: "ccidB" };
  const calls = [
    { id: "call_A", state: "queued", agent_id: null },
    { id: "call_B", state: "agent_ringing", offered_agent_id: "agt_maya", agent_id: "agt_maya" },
  ];
  const first = pickOfferedMeta([metaA, metaB], calls);
  assert.equal(first.caller, "caller_b");
  assert.equal(first.row.id, "call_B");
});

test("first placed caller offered first still works", () => {
  const metaA = { row: { id: "call_A" }, caller: "caller_a" };
  const metaB = { row: { id: "call_B" }, caller: "caller_b" };
  const calls = [
    { id: "call_A", state: "agent_ringing", agent_id: "agt_maya" },
    { id: "call_B", state: "queued" },
  ];
  assert.equal(pickOfferedMeta([metaA, metaB], calls).caller, "caller_a");
  const calls2 = [
    { id: "call_A", state: "agent_ringing" },
    { id: "call_B", state: "queued" },
  ];
  assert.equal(pickOfferedMeta([metaA, metaB], calls2).caller, "caller_a");
  assert.equal(pickOfferedMeta([metaA, metaB], [{ id: "call_A", state: "queued" }]), null);
});

test("rows map to our placed caller legs by telnyx_ccid, else placement order", () => {
  assert.equal(mapRowToCcid({ telnyx_ccid: "ccidB" }, 0, "ccidA", "ccidB"), "ccidB");
  assert.equal(mapRowToCcid({ telnyx_ccid: "ccidA" }, 1, "ccidA", "ccidB"), "ccidA");
  assert.equal(mapRowToCcid({ telnyx_ccid: null }, 0, "ccidA", "ccidB"), "ccidA");
  assert.equal(mapRowToCcid({}, 1, "ccidA", "ccidB"), "ccidB");
});
