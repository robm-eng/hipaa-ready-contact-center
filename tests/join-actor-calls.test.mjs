import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ActorWaitOrderError, setActorCallsStrict } from "../lib/center/edge/actor-calls.mjs";
import { relaySocketProbe } from "../lib/center/supervision.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));

test("join actor calls: supervision relay probe uses the ROOMS binding through actor-calls, not HTTP", async () => {
  const controls = [];
  const rooms = {
    get(name) {
      return {
        applyControl(body) {
          controls.push({ name, body });
          return {
            status: 200,
            body: { ok: true, sockets: [{ user: "sv_priya", socket: 7 }] },
          };
        },
      };
    },
  };
  let sent = 0;
  const probe = relaySocketProbe({
    env: {},
    rooms,
    send: async () => {
      sent += 1;
      return { sockets: [{ user: "stale", socket: 1 }] };
    },
  });
  const sockets = await probe("call_jordan");
  assert.deepEqual(sockets, [{ user: "sv_priya", socket: 7 }]);
  assert.deepEqual(controls, [{ name: "call_jordan", body: { v: 0 } }]);
  assert.equal(sent, 0, "HTTP relay control is not used when the ROOMS binding exists");

  // Without the binding the legacy signed HTTP fallback still works.
  const viaHttp = relaySocketProbe({
    env: {},
    send: async ({ room, body }) => {
      assert.equal(room, "call_http");
      assert.deepEqual(body, { v: 0 });
      return { ok: true, status: 200, sockets: [{ user: "sv_http", socket: 2 }] };
    },
  });
  assert.deepEqual(await viaHttp("call_http"), [{ user: "sv_http", socket: 2 }]);
});

test("join actor calls: the supervision probe is a downward Sender -> Room wait only", async () => {
  const rooms = {
    get() {
      return { applyControl: () => ({ status: 200, body: { ok: true, sockets: [] } }) };
    },
  };
  const previous = setActorCallsStrict(true);
  try {
    const fromCenter = relaySocketProbe({ env: {}, rooms, from: "center" });
    await assert.rejects(
      () => fromCenter("call_jordan"),
      (error) => error instanceof ActorWaitOrderError && error.code === "ACTOR_WAIT_UPWARD",
    );
  } finally {
    setActorCallsStrict(previous);
  }
});

test("join actor calls: hosted and local Sender wiring pass ROOMS to the supervision probe", () => {
  const hosted = readFileSync(
    path.join(REPO, "lib/center/edge/center-actor.ts"),
    "utf8",
  );
  assert.match(
    hosted,
    /relaySocketProbe\(\{\s*env:\s*settings,\s*rooms:\s*this\.env\?\.ROOMS\s*\?\?\s*null\s*\}\)/,
    "hosted Sender sweeper probes rooms through the ROOMS binding",
  );
  const local = readFileSync(
    path.join(REPO, "lib/center/edge/local.mjs"),
    "utf8",
  );
  assert.match(
    local,
    /relaySocketProbe\(\{\s*env:\s*bundleFor\("sender"\)\.settings,\s*rooms:\s*soundRooms\s*\}\)/,
    "local Sender sweeper probes rooms through the local ROOMS binding",
  );
});
