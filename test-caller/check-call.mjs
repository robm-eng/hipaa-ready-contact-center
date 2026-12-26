import { createTelnyxClient } from "../lib/telnyx-client.mjs";
import { loadLocalEnv } from "./env.mjs";
import { explainCall, summarizeTelnyxCall } from "./report.mjs";

function formatEastern(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function formatCallReport(summary) {
  const lines = [
    explainCall(summary),
    `Still up: ${summary.alive ? "yes" : "no"}`,
    `Duration: ${summary.duration} seconds`,
  ];
  if (summary.state) lines.push(`State: ${summary.state}`);
  if (summary.hangupCause) lines.push(`Hangup cause: ${summary.hangupCause}`);
  if (summary.hangupSource) lines.push(`Hangup source: ${summary.hangupSource}`);
  return lines.join("\n");
}

async function main() {
  loadLocalEnv();
  const callId = String(process.argv[2] || "").trim();
  if (!callId) {
    throw new Error("Pass the call id from the test caller, for example node test-caller/check-call.mjs v3:...");
  }
  const client = createTelnyxClient();
  const payload = await client.request("GET", `/calls/${encodeURIComponent(callId)}`);
  const summary = summarizeTelnyxCall(payload);
  console.log(formatCallReport(summary));
  if (payload?.data?.start_time) console.log(`Started: ${formatEastern(payload.data.start_time)} ET`);
  if (payload?.data?.end_time) console.log(`Ended: ${formatEastern(payload.data.end_time)} ET`);
}

const isDirect = process.argv[1] && process.argv[1].endsWith("check-call.mjs");
if (isDirect) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
