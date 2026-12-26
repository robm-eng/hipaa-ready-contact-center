// Fake Telnyx API v2 + webhook simulator for QA.
//
// Runs on loopback only. Simulates calls, conferences, call actions, faxes and
// messages, and records every request. Webhooks are queued so tests can
// deliver them with delays, duplicates, reordering and failures.
//
// No live Telnyx requests are ever made by this server.

import { createServer } from "node:http";
import { API_FIXTURES } from "./fixtures.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

function defaultErrorCode(status) {
  if (status === 400) return "10015";
  if (status === 401) return "10009";
  if (status === 403) return "10010";
  if (status === 404) return "10005";
  if (status === 408) return "10008";
  if (status === 422) return "10027";
  if (status === 429) return "10011";
  if (status === 503) return "10037";
  return "10007";
}

// https://developers.telnyx.com/docs/development/api-fundamentals/api-errors
// Every fake error body carries a catalog code (and optional meta).
function errorBody(title, detail, extra = {}) {
  const { code, ...rest } = extra;
  return { errors: [{ code: code ?? "10007", title, detail, ...rest }] };
}

function statusErrorBody(status, title, detail, extra = {}) {
  return errorBody(title, detail, { code: defaultErrorCode(status), ...extra });
}

function callerEndedBody(callControlId) {
  return errorBody(
    "Call has already ended",
    `Call ${callControlId} is no longer active and can't receive commands.`,
    { code: "90018" },
  );
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) throw new Error("Fake Telnyx request body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function defaultNumbers() {
  return [
    {
      id: "num_fake_cc",
      record_type: "phone_number",
      phone_number: "+12028675300",
      status: "active",
      connection_id: "conn_fake_qa_0001",
      connection_name: "Fake QA Call Control",
    },
    {
      id: "num_fake_agent_1",
      record_type: "phone_number",
      phone_number: "+12127654321",
      status: "active",
      connection_id: "conn_fake_qa_0001",
      connection_name: "Fake QA Call Control",
    },
    {
      id: "num_fake_agent_2",
      record_type: "phone_number",
      phone_number: "+12127654322",
      status: "active",
      connection_id: "conn_fake_qa_0001",
      connection_name: "Fake QA Call Control",
    },
  ];
}

function defaultApplications() {
  return [
    {
      id: "app_fake_cc",
      record_type: "call_control_application",
      application_name: "Fake QA Call Control",
      webhook_event_url: "https://app.example.test/api/telnyx/voice/webhook",
      active: true,
    },
  ];
}

function publicCall(call) {
  return {
    call_control_id: call.call_control_id,
    call_leg_id: call.call_leg_id,
    call_session_id: call.call_session_id,
    connection_id: call.connection_id,
    direction: call.direction,
    from: call.from,
    to: call.to,
    client_state: call.client_state,
    state: call.state,
    stream_url: call.stream_url ?? null,
    bridge_id: call.bridge_id,
    conference_id: call.conference_id,
    record_type: "call",
  };
}

export async function createFakeTelnyxServer(options = {}) {
  let seq = 0;
  const nextId = (prefix) => `${prefix}-${++seq}`;
  const state = {
    numbers: structuredClone(options.numbers ?? defaultNumbers()),
    applications: structuredClone(options.applications ?? defaultApplications()),
    omitNumbersFromList: new Set(options.omitNumbersFromList ?? []),
    omitApplicationsFromList: new Set(options.omitApplicationsFromList ?? []),
    credentialConnections: structuredClone(options.credentialConnections ?? []),
    outboundProfiles: structuredClone(options.outboundProfiles ?? []),
    storageCredentials: new Map(Object.entries(options.storageCredentials ?? {})),
    recordings: new Map(Object.entries(options.recordings ?? {})),
    calls: new Map(),
    conferences: new Map(),
    recordings: new Map(Object.entries(options.recordings ?? {})),
    faxes: new Map(),
    messages: new Map(),
    webhooks: [],
    delivered: [],
    requests: [],
    commands: [],
    commandIds: new Map(),
    deliveryAttempts: new Map(),
    faults: [],
    delays: [],
    defaultTarget: options.webhookTarget ?? null,
    defaultSigner: options.webhookSigner ?? null,
    eventDelayMs: Number(options.eventDelayMs ?? 0),
  };

  function wrapEvent(eventType, payload, { id, occurredAt } = {}) {
    return {
      data: {
        record_type: "event",
        event_type: eventType,
        id: id ?? nextId("evt"),
        occurred_at: occurredAt ?? new Date().toISOString(),
        payload,
      },
      meta: {
        attempt: 1,
        delivered_to: state.defaultTarget ?? "https://app.example.test/api/telnyx/voice/webhook",
      },
    };
  }

  function streamingPayload(call, body = {}) {
    return {
      call_control_id: call.call_control_id,
      connection_id: call.connection_id,
      call_leg_id: call.call_leg_id,
      call_session_id: call.call_session_id,
      client_state: body?.client_state ?? call.client_state ?? null,
      stream_url: body?.stream_url ?? call.stream_url ?? null,
    };
  }

  function enqueue(eventType, payload, { id, occurredAt, delayMs, dedupeId } = {}) {
    if (dedupeId && state.webhooks.some((item) => item.event.data.id === dedupeId)) {
      return state.webhooks.find((item) => item.event.data.id === dedupeId).event;
    }
    const event = wrapEvent(eventType, payload, { id, occurredAt });
    state.webhooks.push({
      seq: state.webhooks.length + 1,
      event,
      delayMs: delayMs ?? state.eventDelayMs,
    });
    return event;
  }

  function requeue(item) {
    state.webhooks.push(item);
  }

  function recordCommand(type, callControlId, body, extra = {}) {
    const entry = {
      seq: state.commands.length + 1,
      type,
      call_control_id: callControlId ?? null,
      body: body ?? null,
      at: new Date().toISOString(),
      ...extra,
    };
    state.commands.push(entry);
    return entry;
  }

  const ENDED_CALL_STATES = new Set(["hangup", "ended", "completed", "failed"]);

  function startCallRecording(call, body) {
    const recording = {
      id: nextId("recording"),
      status: "recording",
      started_at: new Date().toISOString(),
      paused_at: null,
      ended_at: null,
      client_state: body?.client_state ?? null,
      format: body?.format ?? "wav",
      channels: body?.channels ?? "dual",
      call_control_id: call.call_control_id,
      call_leg_id: call.call_leg_id,
      call_session_id: call.call_session_id,
    };
    call.recording = recording;
    state.recordings.set(recording.id, recording);
    return recording;
  }

  function finishCallRecording(call) {
    const recording = call.recording;
    if (!recording || recording.status === "stopped") return recording;
    recording.status = "stopped";
    recording.paused_at = null;
    recording.ended_at = new Date().toISOString();
    recording.recording_urls = { wav: `s3://fake-recordings/${recording.id}.wav` };
    return recording;
  }

  function callOr404(res, callControlId) {
    const call = state.calls.get(callControlId);
    if (!call) {
      // https://developers.telnyx.com/docs/development/api-fundamentals/api-errors
      // 90018: "Call has already ended. This call is no longer active and can't receive commands."
      sendJson(res, 422, callerEndedBody(callControlId));
      return null;
    }
    return call;
  }

  function conferenceOr404(res, conferenceId) {
    const conference = state.conferences.get(conferenceId);
    if (!conference) {
      sendJson(res, 404, statusErrorBody(404, "Not Found", `Conference ${conferenceId} was not found`));
      return null;
    }
    return conference;
  }

  function activeCalls(connectionId) {
    const active = [];
    for (const call of state.calls.values()) {
      if (connectionId && call.connection_id !== connectionId) continue;
      if (["hangup", "ended", "completed", "failed"].includes(call.state)) continue;
      active.push(publicCall(call));
    }
    return active;
  }

  function faultTargetsCall(fault, pathname, body) {
    const targets = [];
    const match = /^\/v2\/calls\/([^/]+)/.exec(pathname);
    if (match) targets.push(decodeURIComponent(match[1]));
    if (typeof body?.call_control_id === "string") targets.push(body.call_control_id);
    if (Array.isArray(body?.call_control_ids)) targets.push(...body.call_control_ids);
    if (fault.callControlId && !targets.includes(fault.callControlId)) return false;
    if (
      Array.isArray(fault.callControlIds) &&
      fault.callControlIds.length > 0 &&
      !fault.callControlIds.some((id) => targets.includes(id))
    ) {
      return false;
    }
    if (fault.to != null && String(body?.to ?? "") !== String(fault.to)) return false;
    return true;
  }

  function findFault(method, pathname, body, search = "") {
    return state.faults.find((fault) => {
      if (fault.method && fault.method.toUpperCase() !== method) return false;
      if (fault.pathIncludes && !pathname.includes(fault.pathIncludes)) return false;
      if (fault.pathEquals && pathname !== fault.pathEquals) return false;
      if (fault.queryIncludes && !search.includes(fault.queryIncludes)) return false;
      if (!faultTargetsCall(fault, pathname, body)) return false;
      return true;
    });
  }

  function failNext(input = {}) {
    const fault = {
      id: input.id ?? null,
      callId: input.callId ?? null,
      method: input.method ?? null,
      pathIncludes: input.pathIncludes ?? null,
      pathEquals: input.pathEquals ?? null,
      queryIncludes: input.queryIncludes ?? null,
      callControlId: input.callControlId ?? null,
      callControlIds: Array.isArray(input.callControlIds)
        ? input.callControlIds.slice()
        : null,
      to: input.to ?? null,
      status: input.status ?? 500,
      title: input.title ?? "Simulated Telnyx failure",
      detail: input.detail ?? `Simulated failure (${input.status ?? 500})`,
      code: input.code ?? null,
      meta: input.meta ?? null,
      retryAfter: input.retryAfter ?? input["retry-after"] ?? null,
      rateLimit: input.rateLimit ?? null,
      times: Math.max(1, Number(input.times ?? 1)),
      delayMs: Math.max(0, Number(input.delayMs ?? 0)),
    };
    state.faults.push(fault);
    return () => {
      const index = state.faults.indexOf(fault);
      if (index >= 0) state.faults.splice(index, 1);
    };
  }

  function clearFaults() {
    state.faults.length = 0;
  }

  function findDelay(method, pathname, rawBody) {
    return state.delays.find((delay) => {
      if (delay.method && delay.method.toUpperCase() !== method) return false;
      if (delay.pathIncludes && !pathname.includes(delay.pathIncludes)) return false;
      if (delay.pathEquals && pathname !== delay.pathEquals) return false;
      if (delay.bodyIncludes && !rawBody.includes(delay.bodyIncludes)) return false;
      return true;
    });
  }

  function delayNext(input = {}) {
    const delay = {
      method: input.method ?? null,
      pathIncludes: input.pathIncludes ?? null,
      pathEquals: input.pathEquals ?? null,
      bodyIncludes: input.bodyIncludes ?? null,
      delayMs: Math.max(0, Number(input.delayMs ?? 0)),
      times: Math.max(1, Number(input.times ?? 1)),
    };
    state.delays.push(delay);
    return () => {
      const index = state.delays.indexOf(delay);
      if (index >= 0) state.delays.splice(index, 1);
    };
  }

  async function handle(req, res) {
    const url = new URL(req.url, "http://127.0.0.1");
    const method = req.method.toUpperCase();
    const pathname = url.pathname;
    const rawBody = await readBody(req);
    let body = null;
    if (rawBody) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = null;
      }
    }
    const requestEntry = {
      seq: state.requests.length + 1,
      method,
      path: pathname,
      query: Object.fromEntries(url.searchParams.entries()),
      body,
      authorization: req.headers.authorization ?? null,
    };
    state.requests.push(requestEntry);

    const delay = findDelay(method, pathname, rawBody);
    if (delay) {
      delay.times -= 1;
      if (delay.times <= 0) {
        const index = state.delays.indexOf(delay);
        if (index >= 0) state.delays.splice(index, 1);
      }
      if (delay.delayMs > 0) await sleep(delay.delayMs);
    }

    const fault = findFault(method, pathname, body, url.search);
    if (fault) {
      fault.times -= 1;
      if (fault.times <= 0) {
        const index = state.faults.indexOf(fault);
        if (index >= 0) state.faults.splice(index, 1);
      }
      if (fault.delayMs > 0) await sleep(fault.delayMs);
      if (fault.status === 0) {
        req.socket.destroy();
        return;
      }
      const extra = { code: fault.code ?? defaultErrorCode(fault.status) };
      if (fault.meta !== null && fault.meta !== undefined) extra.meta = fault.meta;
      const headers = {};
      if (fault.retryAfter !== undefined && fault.retryAfter !== null) {
        headers["retry-after"] = String(fault.retryAfter);
      }
      if (fault.rateLimit) {
        for (const [key, value] of Object.entries(fault.rateLimit)) {
          headers[key.toLowerCase()] = String(value);
        }
      }
      const text = JSON.stringify(errorBody(fault.title, fault.detail, extra));
      res.writeHead(fault.status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(text),
        ...headers,
      });
      res.end(text);
      return;
    }

    if (!pathname.startsWith("/v2/")) {
      sendJson(res, 404, statusErrorBody(404, "Not Found", `No fake Telnyx route for ${method} ${pathname}`));
      return;
    }
    const route = pathname.slice(3); // keeps the leading slash

    // Telnyx ignores commands whose command_id repeated within 60 seconds.
    if (method === "POST" && typeof body?.command_id === "string" && body.command_id) {
      const seenAt = state.commandIds.get(body.command_id);
      const now = Date.now();
      if (seenAt != null && now - seenAt < 60_000) {
        recordCommand("duplicate_ignored", null, body, { original_command_id: body.command_id });
        sendJson(res, 200, { data: { ...API_FIXTURES.actionResult, duplicate_ignored: true } });
        return;
      }
      state.commandIds.set(body.command_id, now);
    }

    // ---- Phone numbers -----------------------------------------------------
    if (method === "GET" && route === "/phone_numbers") {
      const filterNumber = url.searchParams.get("filter[phone_number]");
      const pageSize = Math.max(1, Number(url.searchParams.get("page[size]") ?? 50));
      const pageNumber = Math.max(1, Number(url.searchParams.get("page[number]") ?? 1));
      let rows = state.numbers.slice();
      if (filterNumber) rows = rows.filter((item) => item.phone_number === filterNumber);
      else rows = rows.filter((item) => !state.omitNumbersFromList.has(item.phone_number));
      const total = rows.length;
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const page = rows.slice((pageNumber - 1) * pageSize, pageNumber * pageSize);
      sendJson(res, 200, {
        data: page,
        meta: { total_pages: totalPages, total_results: total, page_number: pageNumber, page_size: pageSize },
      });
      return;
    }
    let match = route.match(/^\/phone_numbers\/([^/]+)$/);
    if (match && method === "PATCH") {
      const id = decodeURIComponent(match[1]);
      const found = state.numbers.find((item) => item.id === id);
      if (!found) {
        sendJson(res, 404, statusErrorBody(404, "Not Found", "Phone number not found"));
        return;
      }
      Object.assign(found, body ?? {});
      sendJson(res, 200, { data: found });
      return;
    }

    // ---- Connections and profiles -----------------------------------------
    if (method === "GET" && route === "/credential_connections") {
      sendJson(res, 200, { data: state.credentialConnections });
      return;
    }
    if (method === "POST" && route === "/credential_connections") {
      const created = { id: nextId("credconn"), record_type: "credential_connection", ...(body ?? {}) };
      state.credentialConnections.push(created);
      sendJson(res, 200, { data: created });
      return;
    }
    match = route.match(/^\/credential_connections\/([^/]+)$/);
    if (match && method === "PATCH") {
      const id = decodeURIComponent(match[1]);
      const found = state.credentialConnections.find((item) => item.id === id);
      if (!found) {
        sendJson(res, 404, statusErrorBody(404, "Not Found", "Credential connection not found"));
        return;
      }
      Object.assign(found, body ?? {});
      sendJson(res, 200, { data: found });
      return;
    }
    if (method === "GET" && route === "/outbound_voice_profiles") {
      sendJson(res, 200, { data: state.outboundProfiles });
      return;
    }
    if (method === "POST" && route === "/outbound_voice_profiles") {
      const created = { id: nextId("ovp"), record_type: "outbound_voice_profile", ...(body ?? {}) };
      state.outboundProfiles.push(created);
      sendJson(res, 200, { data: created });
      return;
    }
    if (method === "GET" && route === "/call_control_applications") {
      const filterId = url.searchParams.get("filter[id]");
      const pageSize = Math.max(1, Number(url.searchParams.get("page[size]") ?? 50));
      const pageNumber = Math.max(1, Number(url.searchParams.get("page[number]") ?? 1));
      let rows = state.applications.slice();
      if (filterId) rows = rows.filter((item) => item.id === filterId);
      else rows = rows.filter((item) => !state.omitApplicationsFromList.has(item.id));
      const total = rows.length;
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const page = rows.slice((pageNumber - 1) * pageSize, pageNumber * pageSize);
      sendJson(res, 200, {
        data: page,
        meta: { total_pages: totalPages, total_results: total, page_number: pageNumber, page_size: pageSize },
      });
      return;
    }
    match = route.match(/^\/call_control_applications\/([^/]+)$/);
    if (match && method === "GET") {
      const id = decodeURIComponent(match[1]);
      const found = state.applications.find((item) => item.id === id);
      if (!found) {
        sendJson(res, 404, statusErrorBody(404, "Not Found", "Call Control application not found"));
        return;
      }
      sendJson(res, 200, { data: found });
      return;
    }

    // ---- Calls -------------------------------------------------------------
    if (method === "POST" && route === "/calls") {
      const missing = ["to", "from", "connection_id"].filter((key) => !body?.[key]);
      if (missing.length > 0) {
        sendJson(
          res,
          422,
          statusErrorBody(
            422,
            "Missing required parameter",
            `Missing required fields: ${missing.join(", ")}`,
            { code: "10004" },
          ),
        );
        return;
      }
      const callControlId = nextId("v3-fake");
      const call = {
        call_control_id: callControlId,
        call_leg_id: nextId("leg"),
        call_session_id: nextId("session"),
        connection_id: body.connection_id,
        direction: "outgoing",
        from: body.from,
        to: body.to,
        client_state: body.client_state ?? null,
        state: "parked",
        command_id: body.command_id ?? null,
        answering_machine_detection: body.answering_machine_detection ?? null,
        stream_url: body.stream_url ?? null,
        stream_client_state: body.stream_client_state ?? null,
        webhook_url: body.webhook_url ?? null,
        created_at: new Date().toISOString(),
        answered_at: null,
        ended_at: null,
        hangup_cause: null,
        bridge_id: null,
        conference_id: null,
        gather: null,
        machine_detection_result: null,
        recording: null,
      };
      state.calls.set(callControlId, call);
      recordCommand("dial", callControlId, body);
      enqueue("call.initiated", {
        call_control_id: call.call_control_id,
        connection_id: call.connection_id,
        call_leg_id: call.call_leg_id,
        call_session_id: call.call_session_id,
        client_state: call.client_state,
        from: call.from,
        to: call.to,
        direction: "outgoing",
        state: "parked",
      });
      sendJson(res, 200, {
        data: {
          ...API_FIXTURES.dial.data,
          call_control_id: call.call_control_id,
          call_leg_id: call.call_leg_id,
          call_session_id: call.call_session_id,
        },
      });
      return;
    }

    match = route.match(/^\/calls\/([^/]+)$/);
    if (match && method === "GET") {
      const call = callOr404(res, decodeURIComponent(match[1]));
      if (!call) return;
      sendJson(res, 200, { data: publicCall(call) });
      return;
    }

    match = route.match(/^\/calls\/([^/]+)\/actions\/([a-z_]+)$/);
    if (match && method === "POST") {
      const callControlId = decodeURIComponent(match[1]);
      const action = match[2];
      const call = callOr404(res, callControlId);
      if (!call) return;
      recordCommand(action, callControlId, body);

      if (action === "record_start" || action === "record_pause" || action === "record_resume" || action === "record_stop") {
        if (ENDED_CALL_STATES.has(call.state)) {
          sendJson(res, 422, callerEndedBody(call.call_control_id));
          return;
        }
        if (action === "record_start") {
          if (call.state === "parked") {
            sendJson(
              res,
              422,
              statusErrorBody(422, "Unprocessable Entity", "Call must be answered before recording"),
            );
            return;
          }
          startCallRecording(call, body);
          sendJson(res, 200, API_FIXTURES.actionResult);
          return;
        }
        if (action === "record_pause") {
          if (!call.recording || call.recording.status !== "recording") {
            sendJson(
              res,
              422,
              statusErrorBody(422, "Unprocessable Entity", "Call is not being recorded"),
            );
            return;
          }
          call.recording.status = "paused";
          call.recording.paused_at = new Date().toISOString();
          sendJson(res, 200, API_FIXTURES.actionResult);
          return;
        }
        if (action === "record_resume") {
          if (!call.recording || call.recording.status !== "paused") {
            sendJson(
              res,
              422,
              statusErrorBody(422, "Unprocessable Entity", "Recording is not paused"),
            );
            return;
          }
          call.recording.status = "recording";
          call.recording.paused_at = null;
          sendJson(res, 200, API_FIXTURES.actionResult);
          return;
        }
        if (!call.recording || call.recording.status === "stopped") {
          sendJson(
            res,
            422,
            statusErrorBody(422, "Unprocessable Entity", "Call is not being recorded"),
          );
          return;
        }
        finishCallRecording(call);
        sendJson(res, 200, API_FIXTURES.actionResult);
        return;
      }

      if (action === "answer") {
        call.state = "answered";
        call.answered_at = new Date().toISOString();
        enqueue("call.answered", {
          call_control_id: call.call_control_id,
          connection_id: call.connection_id,
          call_leg_id: call.call_leg_id,
          call_session_id: call.call_session_id,
          client_state: call.client_state,
          from: call.from,
          to: call.to,
          start_time: call.answered_at,
          state: "answered",
        });
        sendJson(res, 200, API_FIXTURES.actionResult);
        return;
      }

      if (action === "hangup") {
        // The hangup command has no hangup_cause/cause field; it only takes
        // client_state, command_id, custom_headers and reason (SIP Reason).
        // A Telnyx hangup command normally produces normal_clearing.
        const cause = "normal_clearing";
        finishCallRecording(call);
        call.state = "hangup";
        call.ended_at = new Date().toISOString();
        call.hangup_cause = cause;
        enqueue("call.hangup", {
          call_control_id: call.call_control_id,
          connection_id: call.connection_id,
          call_leg_id: call.call_leg_id,
          call_session_id: call.call_session_id,
          client_state: call.client_state,
          from: call.from,
          to: call.to,
          start_time: call.answered_at ?? call.created_at,
          state: "hangup",
          hangup_cause: cause,
          hangup_source: "caller",
        });
        sendJson(res, 200, API_FIXTURES.actionResult);
        return;
      }

      if (action === "bridge") {
        const otherControlId = body?.call_control_id;
        const other = otherControlId ? state.calls.get(otherControlId) : null;
        if (!otherControlId || !other) {
          sendJson(res, 422, statusErrorBody(422, "Unprocessable Entity", "Bridge requires an existing call_control_id"));
          return;
        }
        const bridgeId = nextId("bridge");
        call.bridge_id = bridgeId;
        other.bridge_id = bridgeId;
        call.state = "bridged";
        other.state = "bridged";
        enqueue("call.bridged", {
          call_control_id: call.call_control_id,
          connection_id: call.connection_id,
          call_leg_id: call.call_leg_id,
          call_session_id: call.call_session_id,
          client_state: call.client_state,
          from: call.from,
          to: call.to,
        });
        sendJson(res, 200, API_FIXTURES.actionResult);
        return;
      }

      if (action === "transfer") {
        call.state = "transferred";
        sendJson(res, 200, API_FIXTURES.actionResult);
        return;
      }

      if (action === "send_dtmf") {
        sendJson(res, 200, API_FIXTURES.actionResult);
        return;
      }

      if (action === "speak") {
        const ended = {
          call_control_id: call.call_control_id,
          connection_id: call.connection_id,
          call_leg_id: call.call_leg_id,
          call_session_id: call.call_session_id,
          client_state: body?.client_state ?? call.client_state,
          status: "completed",
        };
        enqueue("call.speak.ended", ended);
        sendJson(res, 200, API_FIXTURES.actionResult);
        return;
      }

      if (action === "gather_using_speak") {
        call.gather = {
          client_state: body?.client_state ?? null,
          valid_digits: body?.valid_digits ?? null,
          minimum_digits: body?.minimum_digits ?? null,
          maximum_digits: body?.maximum_digits ?? null,
          timeout_millis: body?.timeout_millis ?? null,
          maximum_tries: body?.maximum_tries ?? null,
          command_id: body?.command_id ?? null,
          payload: body?.payload ?? null,
          payload_type: body?.payload_type ?? null,
        };
        sendJson(res, 200, API_FIXTURES.actionResult);
        return;
      }

      if (action === "streaming_start") {
        call.stream_id = nextId("stream");
        call.stream_url = body?.stream_url ?? call.stream_url ?? null;
        call.stream_client_state = body?.client_state ?? call.stream_client_state ?? null;
        // https://developers.telnyx.com/api-reference/callbacks/streaming-started
        enqueue("streaming.started", streamingPayload(call, body));
        sendJson(res, 200, {
          data: { ...API_FIXTURES.actionResult.data, stream_id: call.stream_id },
        });
        return;
      }

      if (action === "streaming_stop") {
        // https://developers.telnyx.com/api-reference/callbacks/streaming-stopped
        enqueue(
          "streaming.stopped",
          streamingPayload(call, {
            client_state: call.stream_client_state ?? call.client_state ?? null,
            stream_url: call.stream_url ?? null,
          }),
        );
        call.stream_url = null;
        call.stream_client_state = null;
        sendJson(res, 200, API_FIXTURES.actionResult);
        return;
      }

      if (action === "playback_stop") {
        sendJson(res, 200, API_FIXTURES.actionResult);
        return;
      }

      if (action === "gather_stop") {
        call.gather = null;
        recordCommand("gather_stop", call.call_control_id, body);
        sendJson(res, 200, API_FIXTURES.actionResult);
        return;
      }

      sendJson(res, 404, statusErrorBody(404, "Not Found", `Unsupported call action ${action}`));
      return;
    }

    // ---- Conferences -------------------------------------------------------
    if (method === "POST" && route === "/conferences") {
      const id = nextId("conf");
      const callControlIds = body?.call_control_id ? [body.call_control_id] : [];
      const conference = {
        id,
        name: body?.name || id,
        record_type: "conference",
        call_control_ids: callControlIds,
        held_call_control_ids: [],
        muted_call_control_ids: [],
      };
      state.conferences.set(id, conference);
      if (body?.call_control_id && state.calls.has(body.call_control_id)) {
        state.calls.get(body.call_control_id).conference_id = id;
      }
      recordCommand("conference_create", body?.call_control_id ?? null, body, { conference_id: id });
      sendJson(res, 200, {
        data: {
          id: conference.id,
          name: conference.name,
          record_type: "conference",
          call_control_ids: conference.call_control_ids.slice(),
        },
      });
      return;
    }

    match = route.match(/^\/conferences\/([^/]+)$/);
    if (match && method === "GET") {
      const conference = conferenceOr404(res, decodeURIComponent(match[1]));
      if (!conference) return;
      sendJson(res, 200, { data: { ...conference } });
      return;
    }

    match = route.match(/^\/conferences\/([^/]+)\/actions\/([a-z_]+)$/);
    if (match && method === "POST") {
      const conferenceId = decodeURIComponent(match[1]);
      const action = match[2];
      const conference = conferenceOr404(res, conferenceId);
      if (!conference) return;
      const ids = Array.isArray(body?.call_control_ids)
        ? body.call_control_ids
        : body?.call_control_id
          ? [body.call_control_id]
          : [];
      recordCommand(`conference_${action}`, ids[0] ?? null, body, {
        conference_id: conferenceId,
        call_control_ids: ids,
      });

      if (action === "join") {
        for (const id of ids) {
          if (!conference.call_control_ids.includes(id)) conference.call_control_ids.push(id);
          if (state.calls.has(id)) state.calls.get(id).conference_id = conferenceId;
        }
      } else if (action === "hold") {
        for (const id of ids) {
          if (!conference.held_call_control_ids.includes(id)) conference.held_call_control_ids.push(id);
        }
      } else if (action === "unhold") {
        conference.held_call_control_ids = conference.held_call_control_ids.filter((id) => !ids.includes(id));
      } else if (action === "mute") {
        for (const id of ids) {
          if (!conference.muted_call_control_ids.includes(id)) conference.muted_call_control_ids.push(id);
        }
      } else if (action === "unmute") {
        conference.muted_call_control_ids = conference.muted_call_control_ids.filter((id) => !ids.includes(id));
      } else {
        sendJson(res, 404, statusErrorBody(404, "Not Found", `Unsupported conference action ${action}`));
        return;
      }
      sendJson(res, 200, API_FIXTURES.actionResult);
      return;
    }

    // ---- Active calls ------------------------------------------------------
    match = route.match(/^\/connections\/([^/]+)\/active_calls$/);
    if (match && method === "GET") {
      const connectionId = decodeURIComponent(match[1]);
      sendJson(res, 200, { data: activeCalls(connectionId) });
      return;
    }

    // ---- Call recordings and their storage setting -------------------------
    // docs/create-a-custom-storage-credential.md / FILES-4: the storage
    // setting is per voice connection_id. A real GET answer carries no key.
    match = route.match(/^\/custom_storage_credentials\/([^/]+)$/);
    if (match && method === "GET") {
      const connectionId = decodeURIComponent(match[1]);
      const stored = state.storageCredentials.get(connectionId);
      if (!stored) {
        sendJson(res, 404, errorBody("Not Found", "Custom storage credentials not found", { code: "10005" }));
        return;
      }
      const data = structuredClone(stored);
      if (data?.configuration && typeof data.configuration === "object") {
        delete data.configuration.aws_secret_access_key;
      }
      sendJson(res, 200, { data, connection_id: connectionId, record_type: "custom_storage_credentials" });
      return;
    }
    // docs/list-all-call-recordings.md: GET /recordings?filter[call_leg_id]=
    if (method === "GET" && route === "/recordings") {
      const legId = url.searchParams.get("filter[call_leg_id]");
      const sessionId = url.searchParams.get("filter[call_session_id]");
      const data = [...state.recordings.values()].filter(
        (recording) =>
          (!legId || recording.call_leg_id === legId) &&
          (!sessionId || recording.call_session_id === sessionId),
      );
      sendJson(res, 200, { data: structuredClone(data) });
      return;
    }
    // docs/delete-a-call-recording.md: DELETE /recordings/{recording_id}
    match = route.match(/^\/recordings\/([^/]+)$/);
    if (match && method === "DELETE") {
      const id = decodeURIComponent(match[1]);
      state.recordings.delete(id);
      recordCommand("recording_delete", id, null);
      sendJson(res, 200, { data: { id } });
      return;
    }

    // ---- Faxes and messages ------------------------------------------------
    if (method === "POST" && route === "/faxes") {
      const id = nextId("fax");
      const fax = {
        id,
        fax_id: id,
        record_type: "fax",
        status: "queued",
        direction: "outbound",
        from: body?.from ?? null,
        to: body?.to ?? null,
        media_url: body?.media_url ?? null,
        original_media_url: body?.media_url ?? null,
        webhook_url: body?.webhook_url ?? null,
        page_count: body?.page_count ?? 1,
      };
      state.faxes.set(id, fax);
      recordCommand("fax", id, body);
      sendJson(res, 200, { data: fax });
      return;
    }

    match = route.match(/^\/faxes\/([^/]+)$/);
    if (match && method === "GET") {
      const fax = state.faxes.get(decodeURIComponent(match[1]));
      if (!fax) {
        sendJson(res, 404, statusErrorBody(404, "Not Found", "Fax not found"));
        return;
      }
      sendJson(res, 200, { data: fax });
      return;
    }

    if (method === "POST" && route === "/messages") {
      const id = nextId("msg");
      const message = {
        id,
        record_type: "message",
        status: "queued",
        direction: "outbound",
        from: body?.from ?? null,
        to: body?.to ?? null,
        text: body?.text ?? null,
        messaging_profile_id: body?.messaging_profile_id ?? null,
        parts: 1,
      };
      state.messages.set(id, message);
      recordCommand("message", id, body);
      sendJson(res, 200, { data: message });
      return;
    }

    sendJson(res, 404, statusErrorBody(404, "Not Found", `No fake Telnyx route for ${method} ${pathname}`));
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (!res.headersSent) {
        sendJson(res, 500, statusErrorBody(500, "Fake server error", String(error?.message || error)));
      } else {
        res.end();
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, options.host ?? "127.0.0.1", resolve);
  });
  const address = server.address();
  const origin = `http://127.0.0.1:${address.port}`;

  function simulateInboundCall({ from = "+12025550133", to = "+12028675300", connection_id = "conn_fake_qa_0001", call_control_id, client_state = null, delayMs } = {}) {
    const callControlId = call_control_id ?? nextId("v3-fake-inbound");
    const call = {
      call_control_id: callControlId,
      call_leg_id: nextId("leg"),
      call_session_id: nextId("session"),
      connection_id,
      direction: "incoming",
      from,
      to,
      client_state,
      state: "parked",
      command_id: null,
      webhook_url: null,
      created_at: new Date().toISOString(),
      answered_at: null,
      ended_at: null,
      hangup_cause: null,
      bridge_id: null,
      conference_id: null,
      gather: null,
      machine_detection_result: null,
      recording: null,
    };
    state.calls.set(callControlId, call);
    enqueue(
      "call.initiated",
      {
        call_control_id: call.call_control_id,
        connection_id: call.connection_id,
        call_leg_id: call.call_leg_id,
        call_session_id: call.call_session_id,
        client_state: call.client_state,
        from: call.from,
        to: call.to,
        direction: "incoming",
        state: "parked",
      },
      { delayMs },
    );
    return call;
  }

  function simulateAnswer(callControlId, { machineDetectionResult = "human", delayMs } = {}) {
    const call = state.calls.get(callControlId);
    if (!call) throw new Error(`Unknown fake call ${callControlId}`);
    call.state = "answered";
    call.answered_at = new Date().toISOString();
    if (machineDetectionResult) call.machine_detection_result = machineDetectionResult;
    // call.answered payload keys match the documented schema: no machine
    // detection fields. https://developers.telnyx.com/api-reference/callbacks/call-answered
    const payload = {
      call_control_id: call.call_control_id,
      connection_id: call.connection_id,
      call_leg_id: call.call_leg_id,
      call_session_id: call.call_session_id,
      client_state: call.client_state,
      from: call.from,
      to: call.to,
      start_time: call.answered_at,
      state: "answered",
    };
    const answered = enqueue("call.answered", payload, { delayMs });
    // Telnyx sends an AMD webhook only when answering_machine_detection was
    // requested on the dial/answer command.
    if (machineDetectionResult && call.answering_machine_detection) {
      // Standard enum: human, machine, not_sure. Premium enum:
      // human_residence, human_business, machine, silence, fax_detected, not_sure.
      // https://developers.telnyx.com/api-reference/callbacks/call-machine-detection-ended
      // https://developers.telnyx.com/api-reference/callbacks/call-machine-premium-detection-ended
      const premium = ["human_residence", "human_business", "silence", "fax_detected"].includes(
        machineDetectionResult,
      );
      const result = ["human", "machine", "not_sure"].includes(machineDetectionResult)
        ? machineDetectionResult
        : premium
          ? machineDetectionResult
          : "not_sure";
      enqueue(
        premium
          ? "call.machine.premium.detection.ended"
          : "call.machine.detection.ended",
        {
          call_control_id: call.call_control_id,
          connection_id: call.connection_id,
          call_leg_id: call.call_leg_id,
          call_session_id: call.call_session_id,
          client_state: call.client_state,
          from: call.from,
          to: call.to,
          result,
        },
        { delayMs },
      );
    }
    return answered;
  }

  function gatherEndedEvent(call, gather, digits, { delayMs, status } = {}) {
    // https://developers.telnyx.com/api-reference/callbacks/call-gather-ended
    const text = String(digits ?? "");
    const allowed = gather?.valid_digits == null ? "" : String(gather.valid_digits);
    const valid = text !== "" && (!allowed || allowed.includes(text));
    const computed = status ?? (!text ? "invalid" : valid ? "valid" : "invalid");
    return enqueue(
      "call.gather.ended",
      {
        call_control_id: call.call_control_id,
        connection_id: call.connection_id,
        call_leg_id: call.call_leg_id,
        call_session_id: call.call_session_id,
        client_state: gather?.client_state ?? call.client_state ?? null,
        from: call.from,
        to: call.to,
        digits: text,
        status: computed,
      },
      { delayMs },
    );
  }

  // A key pressed while the prompt is still speaking ends the armed gather
  // and emits both documented webhooks.
  function pressDigits(callControlId, digit, { delayMs } = {}) {
    const call = state.calls.get(callControlId);
    if (!call) throw new Error(`Unknown fake call ${callControlId}`);
    const gather = call.gather;
    call.gather = null;
    const text = String(digit);
    const dtmf = enqueue(
      "call.dtmf.received",
      {
        call_control_id: call.call_control_id,
        connection_id: call.connection_id,
        call_leg_id: call.call_leg_id,
        call_session_id: call.call_session_id,
        client_state: gather?.client_state ?? call.client_state ?? null,
        from: call.from,
        to: call.to,
        digit: text,
      },
      { delayMs },
    );
    if (gather) gatherEndedEvent(call, gather, text, { delayMs });
    return dtmf;
  }

  // Live Telnyx sometimes delivers a key near the end of the gather only in
  // call.gather.ended, with no call.dtmf.received at all. Docs list both events
  // separately and do not promise order or both arriving.
  function pressLateKey(callControlId, digit, { delayMs } = {}) {
    const call = state.calls.get(callControlId);
    if (!call) throw new Error(`Unknown fake call ${callControlId}`);
    const gather = call.gather;
    call.gather = null;
    return gatherEndedEvent(call, gather, String(digit), { delayMs });
  }

  // A silent gather ends the way live Telnyx ends it: status "invalid" with
  // empty digits, and no call.dtmf.received. The docs sample only shows
  // status "valid" and is silent on the empty-digits end.
  function endGatherSilently(callControlId, { delayMs } = {}) {
    const call = state.calls.get(callControlId);
    if (!call) throw new Error(`Unknown fake call ${callControlId}`);
    const gather = call.gather;
    call.gather = null;
    return gatherEndedEvent(call, gather, "", { delayMs, status: "invalid" });
  }

  function simulateHangup(callControlId, cause = "normal_clearing", { delayMs } = {}) {
    const call = state.calls.get(callControlId);
    if (!call) throw new Error(`Unknown fake call ${callControlId}`);
    finishCallRecording(call);
    call.state = "hangup";
    call.ended_at = new Date().toISOString();
    call.hangup_cause = cause;
    return enqueue(
      "call.hangup",
      {
        call_control_id: call.call_control_id,
        connection_id: call.connection_id,
        call_leg_id: call.call_leg_id,
        call_session_id: call.call_session_id,
        client_state: call.client_state,
        from: call.from,
        to: call.to,
        start_time: call.answered_at ?? call.created_at,
        state: "hangup",
        hangup_cause: cause,
        hangup_source: "caller",
      },
      { delayMs },
    );
  }

  function simulateFaxStatus(faxId, status) {
    const fax = state.faxes.get(faxId);
    if (!fax) throw new Error(`Unknown fake fax ${faxId}`);
    const eventType = `fax.${status}`;
    const payload = {
      connection_id: "conn_fake_qa_0001",
      direction: fax.direction,
      fax_id: fax.fax_id,
      from: fax.from,
      to: fax.to,
      original_media_url: fax.original_media_url,
      status,
      page_count: fax.page_count,
    };
    if (status === "failed") payload.failure_reason = "user_busy";
    fax.status = status;
    return enqueue(eventType, payload);
  }

  async function deliverPending(delivery = {}) {
    const target = delivery.target ?? state.defaultTarget;
    const signer = delivery.signer ?? state.defaultSigner;
    const duplicate = Math.max(0, Number(delivery.duplicate ?? 0));
    const order = delivery.order ?? "fifo";
    const perEventDelayMs = delivery.perEventDelayMs;
    const delayMs = Number(delivery.delayMs ?? 0);
    let items = state.webhooks.slice();
    const only = delivery.only
      ? new Set(Array.isArray(delivery.only) ? delivery.only : [delivery.only])
      : null;
    if (only) {
      items = items.filter((item) => only.has(item.event.data.event_type));
      state.webhooks = state.webhooks.filter((item) => !only.has(item.event.data.event_type));
    } else {
      state.webhooks = [];
    }
    if (order === "lifo" || order === "reversed") items = items.slice().reverse();
    const results = [];
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      const event = item.event;
      let waitMs = delayMs;
      if (typeof perEventDelayMs === "function") waitMs += Number(perEventDelayMs(event, index) ?? 0);
      else if (Array.isArray(perEventDelayMs)) waitMs += Number(perEventDelayMs[index] ?? 0);
      if (waitMs > 0) await sleep(waitMs);
      for (let copy = 0; copy <= duplicate; copy += 1) {
        // meta.attempt counts deliveries of this event id, including
        // duplicates and re-deliveries after a failure.
        const attempt = (state.deliveryAttempts.get(event.data.id) ?? 0) + 1;
        state.deliveryAttempts.set(event.data.id, attempt);
        const attemptEvent = {
          data: event.data,
          meta: {
            ...event.meta,
            attempt,
            ...(target ? { delivered_to: target } : {}),
          },
        };
        if (!target) {
          results.push({ ok: false, status: 0, eventId: event.data.id, eventType: event.data.event_type, copy, attempt, error: "no_webhook_target" });
          continue;
        }
        const rawBody = JSON.stringify(attemptEvent);
        const timestamp = String(Math.floor(Date.now() / 1000));
        const headers = {
          "content-type": "application/json",
          "user-agent": "telnyx-fake-qa",
          "telnyx-timestamp": timestamp,
        };
        if (signer) headers["telnyx-signature-ed25519"] = signer({ timestamp, rawBody, event: attemptEvent });
        let status = 0;
        let responseBody = null;
        let error = null;
        try {
          const response = await fetch(target, { method: "POST", headers, body: rawBody });
          status = response.status;
          const text = await response.text();
          try {
            responseBody = text ? JSON.parse(text) : null;
          } catch {
            responseBody = text;
          }
          if (!response.ok) error = `HTTP ${status}`;
        } catch (caught) {
          error = String(caught?.message || "delivery_failed");
        }
        const result = {
          ok: status >= 200 && status < 300,
          status,
          eventId: event.data.id,
          eventType: event.data.event_type,
          copy,
          attempt,
          body: responseBody,
          ...(error ? { error } : {}),
        };
        results.push(result);
        state.delivered.push(result);
        if (delivery.stopOnError && !result.ok) return results;
      }
    }
    return results;
  }

  function drainWebhooks() {
    const events = state.webhooks.map((item) => item.event);
    state.webhooks = [];
    return events;
  }

  function reset() {
    state.calls.clear();
    state.conferences.clear();
    state.recordings.clear();
    state.faxes.clear();
    state.messages.clear();
    state.webhooks = [];
    state.delivered = [];
    state.requests = [];
    state.commands = [];
    state.commandIds.clear();
    state.deliveryAttempts.clear();
    state.faults = [];
    state.delays = [];
  }

  async function close() {
    await new Promise((resolve) => {
      // Drop keepalive sockets (some unref'd by fetch) so close always settles.
      server.close(resolve);
      server.closeAllConnections?.();
    });
  }

  return {
    origin,
    url: `${origin}/v2`,
    port: address.port,
    get requests() {
      return state.requests;
    },
    get commands() {
      return state.commands;
    },
    get webhooks() {
      return state.webhooks.map((item) => item.event);
    },
    get delivered() {
      return state.delivered;
    },
    get calls() {
      return state.calls;
    },
    get recordings() {
      return state.recordings;
    },
    get conferences() {
      return state.conferences;
    },
    get faults() {
      return state.faults;
    },
    get numbers() {
      return state.numbers;
    },
    get storageCredentials() {
      return state.storageCredentials;
    },
    get recordings() {
      return state.recordings;
    },
    setStorageCredential(connectionId, credential) {
      if (credential) state.storageCredentials.set(String(connectionId), structuredClone(credential));
      else state.storageCredentials.delete(String(connectionId));
    },
    get delays() {
      return state.delays;
    },
    failNext,
    clearFaults,
    delayNext,
    emit: enqueue,
    wrapEvent,
    simulateInboundCall,
    simulateAnswer,
    pressDigits,
    pressLateKey,
    endGatherSilently,
    simulateHangup,
    simulateFaxStatus,
    deliverPending,
    drainWebhooks,
    reset,
    close,
  };
}
