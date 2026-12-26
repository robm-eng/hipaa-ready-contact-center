import test from "node:test";
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";

function stripJsonc(text) {
  // Remove block and line comments (outside strings) and trailing commas.
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
    } else {
      out += ch;
    }
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

test("Phase 0: stale instructions are removed and current AGENTS.md matches workspace rules", async () => {
  const stale = [
    "START_HERE.md",
    "COOK.md",
    "OPENCODE_PASTE.md",
    "docs/prompts/test-desk.md",
    ".opencode/commands/test-desk.md",
    "docs/opencode-build-plan.md",
  ];
  for (const path of stale) {
    assert.equal(await exists(path), false, `${path} must not remain active`);
  }

  const agents = await readFile("AGENTS.md", "utf8");
  assert.match(agents, /Voice API media streaming/);
  assert.match(agents, /getUserMedia/);
  assert.match(agents, /AudioWorklet/);
  assert.match(agents, /Never add WebRTC/);
  assert.match(agents, /incoming-call ringer/);
  assert.match(agents, /Never call the app HIPAA-compliant/);
  assert.doesNotMatch(agents, /browser is a control screen only/);
  assert.doesNotMatch(agents, /Never add[^\n]*getUserMedia/);
  assert.doesNotMatch(agents, /register SIP\.js to Telnyx SIP with TLS and SRTP/);
});

test("Phase 0: opencode.jsonc uses a valid litellm model and disables Telnyx/OpenClaw MCP", async () => {
  const config = JSON.parse(stripJsonc(await readFile("opencode.jsonc", "utf8")));
  assert.equal(config.$schema, "https://opencode.ai/config.json");
  assert.match(config.model, /^litellm\//);
  assert.notEqual(config.model, "opencode/deepseek-v4.1-flash");
  for (const stale of ["START_HERE.md", "docs/opencode-build-plan.md", "docs/prompts/test-desk.md"]) {
    assert.equal((config.instructions ?? []).includes(stale), false);
  }
  assert.equal(config.mcp?.servers?.telnyx?.disabled, true);
  assert.equal(config.mcp?.servers?.openclaw?.disabled, true);
  const rules = config.permissions ?? [];
  const denies = (action, resource) =>
    rules.some((r) => r.effect === "deny" && r.action === action && r.resource === resource);
  assert.equal(denies("telnyx_*", "*"), true);
  assert.equal(denies("openclaw_*", "*"), true);
  assert.equal(denies("read", ".env"), true);
  assert.equal(denies("shell", "git push*"), true);
  assert.equal(denies("shell", "*telnyx-edge ship*"), true);
});
