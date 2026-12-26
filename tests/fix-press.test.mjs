// Start-up and read latency against Center/lines.
// Center has no post-start seeding writes and reads come from memory, so a
// slow write round-trip never delays a state read.
import test from "node:test";
import assert from "node:assert/strict";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { createClient } from "../lib/center/client.mjs";
import { MemoryStore } from "../lib/center/store.mjs";

const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class SlowCommitStore extends MemoryStore {
  constructor(options) {
    super(options);
    this.loads = 0;
    this.commits = 0;
    this.commitDelayMs = 300;
    this.commitStarted = null;
  }

  async load() {
    this.loads += 1;
    return super.load();
  }

  async commit(changed, options) {
    this.commits += 1;
    if (this.commitStarted) this.commitStarted();
    if (this.commitDelayMs > 0) await sleep(this.commitDelayMs);
    return super.commit(changed, options);
  }
}

test("state reads answer immediately while a slow store write is pending and opening does no seeding writes", async () => {
  const records = seedCallRecords({
    settings: { autoRing: true, softphone: true, mode: "live" },
  });
  const store = new SlowCommitStore({ records });
  const center = await openCenter({ store, plans: callPlans(), clock: () => NOW });
  assert.equal(store.loads, 1);
  assert.equal(store.commits, 0, "opening Center does not save any seeding writes");
  const client = createClient({ center });

  let commitHit;
  const commitStarted = new Promise((resolve) => {
    commitHit = resolve;
  });
  store.commitStarted = commitHit;
  const pending = center.submit({
    type: "call.setBrowserPresence",
    agentId: "agt_maya",
    patch: { tab: "tab-1", ready: true, mic: "granted", epoch: "epoch-1", seq: 1 },
    now: NOW,
  });
  await commitStarted;
  assert.equal(store.commits, 1, "the slow write is in flight");

  const startedAt = performance.now();
  const state = client.read({ kind: "person", role: "admin", permissions: ["state:full"] });
  const ms = performance.now() - startedAt;
  assert.ok(ms < 100, `state read answered in ${Math.round(ms)} ms while the write is pending`);
  assert.ok(state.snapshot.agents.length > 0, "the state snapshot is complete");
  assert.equal(state.snapshot.agents.find((agent) => agent.id === "agt_maya").id, "agt_maya");

  const result = await pending;
  assert.equal(result.version, 1);
  const after = client.read({ kind: "person", role: "admin", permissions: ["state:full"] });
  assert.equal(after.version, 1);
  assert.equal(store.commits, 1);
});
