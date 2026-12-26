import test from "node:test";
import assert from "node:assert/strict";
import { runStormSeed } from "./storm/scenario.mjs";

const seedsArg = process.argv.find((arg) => arg.startsWith("--seeds="));
const count = Math.max(
  1,
  Number.parseInt(
    seedsArg ? seedsArg.slice("--seeds=".length) : process.env.STORM_SEEDS ?? "5",
    10,
  ) || 5,
);
const start = Math.max(1, Number.parseInt(process.env.STORM_SEED_START ?? "1", 10) || 1);
const middaySwitch = process.env.STORM_MODE === "midday";

for (const recording of ["on", "off"]) {
  for (let seed = start; seed < start + count; seed += 1) {
    test(`storm seeds: seed ${seed} recording ${recording} mixed journey drains clean`, async () => {
      const result = await runStormSeed(seed, { recording, middaySwitch });
      assert.ok(Array.isArray(result.history), "seed returns drained history");
      assert.ok(result.history.length > 0, "seed placed at least one call");
    });
  }
}
