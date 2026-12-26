import { loadLocalEnv } from "./env.mjs";
import { DEFAULT_SCENARIO, SCENARIOS } from "./caller.mjs";
import { placeTestCall, prepareTestCaller } from "./place.mjs";

function scenarioFromArgs() {
  const arg = process.argv.find((value) => value.startsWith("--scenario="));
  if (!arg) return DEFAULT_SCENARIO;
  return arg.slice("--scenario=".length).trim() || DEFAULT_SCENARIO;
}

function toFromArgs() {
  const arg = process.argv.find((value) => value.startsWith("--to="));
  return arg ? arg.slice("--to=".length).trim() : "";
}

async function main() {
  loadLocalEnv();
  const setupOnly = process.argv.includes("--setup");
  const scenario = scenarioFromArgs();
  if (setupOnly) {
    const prepared = await prepareTestCaller();
    console.log(`Assistant: ${prepared.assistantName}`);
    console.log(`Assistant id: ${prepared.assistantId}`);
    console.log(`Recording enabled: ${prepared.recordingEnabled ? "yes" : "no"}`);
    console.log(`Data retention enabled: ${prepared.dataRetention ? "yes" : "no"}`);
    console.log("Setup only. No call was placed.");
    return;
  }

  const target = toFromArgs();
  const placed = await placeTestCall(undefined, { scenario, ...(target ? { to: target } : {}) });
  console.log(`Assistant: ${placed.assistantName}`);
  console.log(`Assistant id: ${placed.assistantId}`);
  console.log(`Scenario: ${placed.scenario} (${Object.keys(SCENARIOS).join(", ")})`);
  console.log(`Caller number: ${placed.from}`);
  console.log(`Destination number: ${placed.to}`);
  console.log(`Call accepted by Telnyx: ${placed.callControlId || "requested"}`);
  console.log("This does not yet mean the staff phone is ringing. Answer on the configured external phone if it rings.");
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
