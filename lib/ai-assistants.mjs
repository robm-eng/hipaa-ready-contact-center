// Telnyx-hosted AI assistants and AI-to-human handoff with context.
// Off by default behind the `ai_assistants` server-side flag.
// Only Telnyx-hosted engines are allowed; data retention defaults off; names,
// tags and prompts reject obvious PHI patterns.
import { sql } from "./db.mjs";
import { newId } from "./ids.mjs";
import { assertFeature } from "./features.mjs";
import { assertNoLikelyPhi } from "./phi-guard.mjs";
import { writeAudit } from "./auth.mjs";

export const AI_ENGINES = ["telnyx"];

function httpError(message, status, code) {
  return Object.assign(new Error(message), { status, code });
}

function parseTags(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function parseContext(value) {
  if (value && typeof value === "object") return value;
  try {
    const parsed = JSON.parse(String(value ?? "{}"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function shapeAssistant(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    engine: row.engine,
    telnyx_assistant_id: row.telnyx_assistant_id ?? null,
    greeting: row.greeting ?? null,
    instructions: row.instructions ?? null,
    tags: parseTags(row.tags),
    data_retention: Boolean(row.data_retention),
    status: row.status,
    created_by: row.created_by ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function shapeSession(row) {
  if (!row) return null;
  return {
    id: row.id,
    call_id: row.call_id ?? null,
    assistant_id: row.assistant_id,
    engine: row.engine,
    data_retention: Boolean(row.data_retention),
    status: row.status,
    context: parseContext(row.context),
    handoff_queue_id: row.handoff_queue_id ?? null,
    handoff_agent_id: row.handoff_agent_id ?? null,
    handoff_summary: row.handoff_summary ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    handed_off_at: row.handed_off_at ?? null,
  };
}

export function validateAssistant(input = {}) {
  const name = String(input.name ?? "").trim();
  if (!name) throw httpError("Assistant name is required", 400, "ASSISTANT_NAME_REQUIRED");
  if (name.length > 80) throw httpError("Assistant name is too long", 400, "ASSISTANT_NAME_TOO_LONG");
  const engine = String(input.engine ?? "telnyx").trim().toLowerCase();
  if (!AI_ENGINES.includes(engine)) {
    throw httpError(
      "Only Telnyx-hosted AI engines are allowed. Third-party AI engines and media streaming are not eligible.",
      400,
      "AI_ENGINE_NOT_ELIGIBLE",
    );
  }
  const tags = (Array.isArray(input.tags) ? input.tags : parseTags(input.tags))
    .map((tag) => String(tag).trim())
    .filter(Boolean);
  if (tags.length > 10) throw httpError("At most 10 tags are allowed", 400, "TOO_MANY_TAGS");
  for (const tag of tags) {
    if (tag.length > 40) throw httpError("Each tag must be 40 characters or fewer", 400, "TAG_TOO_LONG");
    assertNoLikelyPhi(tag, "Assistant tag");
  }
  const greeting = input.greeting == null ? null : String(input.greeting).trim();
  const instructions = input.instructions == null ? null : String(input.instructions).trim();
  if (greeting && greeting.length > 600) throw httpError("Greeting is too long", 400, "GREETING_TOO_LONG");
  if (instructions && instructions.length > 4000) {
    throw httpError("Instructions are too long", 400, "INSTRUCTIONS_TOO_LONG");
  }
  assertNoLikelyPhi(name, "Assistant name");
  if (greeting) assertNoLikelyPhi(greeting, "Assistant greeting");
  if (instructions) assertNoLikelyPhi(instructions, "Assistant instructions");
  return {
    name,
    engine,
    telnyxAssistantId: input.telnyxAssistantId ? String(input.telnyxAssistantId).trim().slice(0, 120) : null,
    greeting,
    instructions,
    tags,
    dataRetention: input.dataRetention === true,
  };
}

export async function listAssistants({ includeArchived = false } = {}) {
  assertFeature("ai_assistants");
  const rows = includeArchived
    ? await sql("select * from ai_assistants order by created_at desc")
    : await sql("select * from ai_assistants where status <> 'archived' order by created_at desc");
  return rows.map(shapeAssistant);
}

export async function getAssistant(id) {
  assertFeature("ai_assistants");
  const rows = await sql("select * from ai_assistants where id = $1", [id]);
  return shapeAssistant(rows[0]) ?? null;
}

export async function createAssistant(input, { actor = null } = {}) {
  assertFeature("ai_assistants");
  const value = validateAssistant(input);
  const id = newId("ai");
  const rows = await sql(
    `insert into ai_assistants (
       id, name, engine, telnyx_assistant_id, greeting, instructions, tags, data_retention, status, created_by
     ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning *`,
    [
      id,
      value.name,
      value.engine,
      value.telnyxAssistantId,
      value.greeting,
      value.instructions,
      JSON.stringify(value.tags),
      value.dataRetention ? 1 : 0,
      input.status === "active" ? "active" : "draft",
      actor?.id ?? null,
    ],
  );
  await writeAudit({
    userId: actor?.id ?? null,
    role: actor?.role ?? null,
    action: "ai.assistant_created",
    resource: id,
    detail: `Assistant ${value.name} (${value.engine}); data_retention=${value.dataRetention}`,
  });
  return shapeAssistant(rows[0]);
}

export async function updateAssistant(id, patch = {}, { actor = null } = {}) {
  assertFeature("ai_assistants");
  const existing = await getAssistant(id);
  if (!existing) throw httpError("Assistant not found", 404, "ASSISTANT_NOT_FOUND");
  const merged = validateAssistant({
    name: patch.name ?? existing.name,
    engine: patch.engine ?? existing.engine,
    telnyxAssistantId: patch.telnyxAssistantId ?? existing.telnyx_assistant_id,
    greeting: patch.greeting ?? existing.greeting,
    instructions: patch.instructions ?? existing.instructions,
    tags: patch.tags ?? existing.tags,
    dataRetention: patch.dataRetention ?? existing.data_retention,
  });
  const status = ["draft", "active", "archived"].includes(patch.status) ? patch.status : existing.status;
  const rows = await sql(
    `update ai_assistants set
       name = $2, engine = $3, telnyx_assistant_id = $4, greeting = $5, instructions = $6,
       tags = $7, data_retention = $8, status = $9, updated_at = $10
     where id = $1 returning *`,
    [
      id,
      merged.name,
      merged.engine,
      merged.telnyxAssistantId,
      merged.greeting,
      merged.instructions,
      JSON.stringify(merged.tags),
      merged.dataRetention ? 1 : 0,
      status,
      new Date().toISOString(),
    ],
  );
  await writeAudit({
    userId: actor?.id ?? null,
    role: actor?.role ?? null,
    action: "ai.assistant_updated",
    resource: id,
    detail: `Assistant updated; status=${status}; data_retention=${merged.dataRetention}`,
  });
  return shapeAssistant(rows[0]);
}

export async function startAiSession({ callId = null, assistantId, context = {}, actor = null } = {}) {
  assertFeature("ai_assistants");
  if (!assistantId) throw httpError("assistantId is required", 400, "ASSISTANT_REQUIRED");
  const assistant = await getAssistant(assistantId);
  if (!assistant) throw httpError("Assistant not found", 404, "ASSISTANT_NOT_FOUND");
  if (assistant.status !== "active") {
    throw httpError("Assistant must be active before it can join a call", 409, "ASSISTANT_NOT_ACTIVE");
  }
  assertNoLikelyPhi(context, "Session context");
  const id = newId("ais");
  const rows = await sql(
    `insert into ai_sessions (id, call_id, assistant_id, engine, data_retention, status, context)
     values ($1,$2,$3,$4,$5,'active',$6) returning *`,
    [id, callId, assistantId, assistant.engine, assistant.data_retention ? 1 : 0, JSON.stringify(context ?? {})],
  );
  await writeAudit({
    userId: actor?.id ?? null,
    role: actor?.role ?? null,
    action: "ai.session_started",
    resource: id,
    detail: `Assistant ${assistantId} started on call ${callId ?? "none"}`,
  });
  return shapeSession(rows[0]);
}

export async function getAiSession(sessionId) {
  assertFeature("ai_assistants");
  const rows = await sql("select * from ai_sessions where id = $1", [sessionId]);
  return shapeSession(rows[0]) ?? null;
}

export async function updateAiSessionContext(sessionId, patch = {}, { actor = null } = {}) {
  assertFeature("ai_assistants");
  const session = await getAiSession(sessionId);
  if (!session) throw httpError("AI session not found", 404, "AI_SESSION_NOT_FOUND");
  if (session.status === "ended") throw httpError("AI session has ended", 409, "AI_SESSION_ENDED");
  assertNoLikelyPhi(patch, "Session context");
  const context = { ...session.context, ...patch };
  const rows = await sql(
    "update ai_sessions set context = $2, updated_at = $3 where id = $1 returning *",
    [sessionId, JSON.stringify(context), new Date().toISOString()],
  );
  await writeAudit({
    userId: actor?.id ?? null,
    role: actor?.role ?? null,
    action: "ai.context_updated",
    resource: sessionId,
    detail: `AI session context keys: ${Object.keys(patch).slice(0, 10).join(",") || "none"}`,
  });
  return shapeSession(rows[0]);
}

export async function requestAiHandoff(
  { sessionId, queueId, summary = "", context = {}, queues = null, transfer = null } = {},
  { actor = null } = {},
) {
  assertFeature("ai_assistants");
  if (!sessionId) throw httpError("sessionId is required", 400, "SESSION_REQUIRED");
  const session = await getAiSession(sessionId);
  if (!session) throw httpError("AI session not found", 404, "AI_SESSION_NOT_FOUND");
  if (session.status === "ended") throw httpError("AI session has ended", 409, "AI_SESSION_ENDED");
  if (session.status === "handed_off") {
    throw httpError("AI session was already handed off", 409, "AI_SESSION_ALREADY_HANDED_OFF");
  }
  const summaryText = String(summary ?? "").trim().slice(0, 800);
  if (summaryText) assertNoLikelyPhi(summaryText, "Handoff summary");
  assertNoLikelyPhi(context, "Handoff context");
  if (queueId && Array.isArray(queues)) {
    const queue = queues.find((item) => item && (item === queueId || item.id === queueId));
    if (!queue) throw httpError("Unknown handoff queue", 404, "QUEUE_NOT_FOUND");
  }
  const mergedContext = { ...session.context, ...context };
  if (summaryText) mergedContext.handoff_summary = summaryText;

  const commands = [];
  if (typeof transfer === "function" && session.call_id && queueId) {
    const result = await transfer({ callId: session.call_id, queueId });
    commands.push(...(result?.commands ?? []));
  }

  const rows = await sql(
    `update ai_sessions set
       status = 'handoff_requested', context = $2, handoff_queue_id = $3,
       handoff_summary = $4, updated_at = $5
     where id = $1 returning *`,
    [sessionId, JSON.stringify(mergedContext), queueId ?? null, summaryText || null, new Date().toISOString()],
  );
  await writeAudit({
    userId: actor?.id ?? null,
    role: actor?.role ?? null,
    action: "ai.handoff_requested",
    resource: sessionId,
    detail: `Handoff requested to queue ${queueId ?? "none"}`,
  });
  return { session: shapeSession(rows[0]), commands };
}

export async function completeAiHandoff(sessionId, { agentId = null, actor = null } = {}) {
  assertFeature("ai_assistants");
  const session = await getAiSession(sessionId);
  if (!session) throw httpError("AI session not found", 404, "AI_SESSION_NOT_FOUND");
  if (!["handoff_requested", "active"].includes(session.status)) {
    throw httpError("AI session is not awaiting handoff", 409, "AI_SESSION_STATE_INVALID");
  }
  const rows = await sql(
    `update ai_sessions set
       status = 'handed_off', handoff_agent_id = $2, handed_off_at = $3, updated_at = $4
     where id = $1 returning *`,
    [sessionId, agentId, new Date().toISOString(), new Date().toISOString()],
  );
  await writeAudit({
    userId: actor?.id ?? null,
    role: actor?.role ?? null,
    action: "ai.handed_off",
    resource: sessionId,
    detail: `Handed off to agent ${agentId ?? "queue"}`,
  });
  return shapeSession(rows[0]);
}

export async function endAiSession(sessionId, { actor = null } = {}) {
  assertFeature("ai_assistants");
  const session = await getAiSession(sessionId);
  if (!session) throw httpError("AI session not found", 404, "AI_SESSION_NOT_FOUND");
  if (session.status === "ended") return session;
  const rows = await sql(
    "update ai_sessions set status = 'ended', updated_at = $2 where id = $1 returning *",
    [sessionId, new Date().toISOString()],
  );
  await writeAudit({
    userId: actor?.id ?? null,
    role: actor?.role ?? null,
    action: "ai.session_ended",
    resource: sessionId,
    detail: "AI session ended",
  });
  return shapeSession(rows[0]);
}

export async function listAiSessions({ callId = null } = {}) {
  assertFeature("ai_assistants");
  const rows = callId
    ? await sql("select * from ai_sessions where call_id = $1 order by created_at desc", [callId])
    : await sql("select * from ai_sessions order by created_at desc limit 100");
  return rows.map(shapeSession);
}
