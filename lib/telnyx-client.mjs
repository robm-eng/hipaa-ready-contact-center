import { telnyxConfig } from "./mode.mjs";
import { defaultEnv } from "./env-default.mjs";
import { logger } from "./logger.mjs";
import { redactText } from "./redact.mjs";
import { parseRetryAfterMs, readRateLimitHeaders } from "./telnyx-errors.mjs";
import { copyRequestRefusal, throwCopyRefusal } from "./copy-guard.mjs";
import { timeoutSignal } from "./idle-timer.mjs";

const TELNYX_API = "https://api.telnyx.com/v2";

// QA-only override: a fake Telnyx server may run on loopback. Never allow the
// API key to be sent to any non-loopback host through this seam.
function resolveApiBase(baseUrl) {
  if (!baseUrl) return TELNYX_API;
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error("TELNYX_API_BASE_URL is not a valid URL");
  }
  if (parsed.origin === "https://api.telnyx.com") return TELNYX_API;
  const loopback =
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "localhost" ||
    parsed.hostname === "[::1]" ||
    parsed.hostname === "::1";
  if (!loopback) {
    throw new Error("TELNYX_API_BASE_URL override is only allowed for a loopback QA server");
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/$/, "")}`;
}

export function createTelnyxClient({
  fetchImpl = fetch,
  env = defaultEnv(),
  baseUrl,
  streamingStartTimeoutMs = 10000,
  copyUsage = undefined,
} = {}) {
  const apiBase = resolveApiBase(baseUrl ?? env.TELNYX_API_BASE_URL);

  async function request(method, path, body, { timeoutMs } = {}) {
    const copyDecision = copyRequestRefusal({
      method,
      path,
      body,
      env,
      usage: copyUsage,
    });
    if (copyDecision) throwCopyRefusal(copyDecision);
    const { apiKey } = telnyxConfig(env);
    if (!apiKey) {
      const error = new Error("TELNYX_API_KEY is not configured");
      error.status = 503;
      throw error;
    }
    const init = {
      method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    };
    if (Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0) {
      init.signal = timeoutSignal(Number(timeoutMs));
    }
    let response;
    try {
      response = await fetchImpl(`${apiBase}${path}`, init);
    } catch (error) {
      if (error?.name === "TimeoutError" || error?.name === "AbortError") {
        logger.warn("telnyx_api_timeout", { path, timeoutMs: Number(timeoutMs) });
        const timeoutError = new Error(`Telnyx API ${method} ${path} timed out`);
        timeoutError.status = 504;
        timeoutError.code = "TELNYX_TIMEOUT";
        throw timeoutError;
      }
      throw error;
    }
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: "unparsed" };
    }
    if (!response.ok) {
      const first = json?.errors?.[0] ?? null;
      const detail = redactText(String(first?.detail || first?.title || "request_failed"));
      const headers = readRateLimitHeaders(response.headers);
      logger.warn("telnyx_api_error", {
        path,
        status: response.status,
        code: first?.code ?? null,
      });
      const error = new Error(`Telnyx API ${method} ${path} failed: ${detail}`);
      error.status = response.status;
      error.details = detail;
      if (first?.code !== undefined && first?.code !== null) error.code = String(first.code);
      if (first?.meta !== undefined && first?.meta !== null) error.meta = first.meta;
      error.headers = headers;
      const retryAfterMs = parseRetryAfterMs(headers);
      if (retryAfterMs !== null) error.retryAfterMs = retryAfterMs;
      throw error;
    }
    return json;
  }

  const client = {
    request,
    testKey() {
      return request("GET", "/phone_numbers?page[size]=1");
    },
    async listPhoneNumbers({ pageSize = 50, maxPages = 200 } = {}) {
      // D12: page through every Telnyx number listing instead of stopping at 50.
      const data = [];
      let page = 1;
      let totalPages = 1;
      let total = null;
      for (; page <= totalPages && page <= maxPages; page += 1) {
        const result = await request(
          "GET",
          `/phone_numbers?page[size]=${pageSize}&page[number]=${page}&filter[status]=active`,
        );
        const batch = Array.isArray(result?.data) ? result.data : [];
        data.push(...batch);
        const meta = result?.meta ?? {};
        if (typeof meta.total_pages === "number") totalPages = meta.total_pages;
        else if (typeof meta.page_number === "number" && typeof meta.total_pages !== "number") totalPages = meta.page_number;
        if (typeof meta.total_results === "number") total = meta.total_results;
        if (batch.length < pageSize && typeof meta.total_pages !== "number") break;
      }
      return { data, meta: { total_pages: totalPages, total_results: total ?? data.length, pages_fetched: Math.min(page - 1, maxPages) } };
    },
    findPhoneNumber(phoneNumber) {
      return request(
        "GET",
        `/phone_numbers?page[size]=10&filter[phone_number]=${encodeURIComponent(phoneNumber)}`,
      );
    },
    updatePhoneNumber(id, body) {
      return request("PATCH", `/phone_numbers/${encodeURIComponent(id)}`, body);
    },
    listCredentialConnections() {
      return request("GET", "/credential_connections?page[size]=250");
    },
    createCredentialConnection(body) {
      return request("POST", "/credential_connections", body);
    },
    updateCredentialConnection(id, body) {
      return request("PATCH", `/credential_connections/${encodeURIComponent(id)}`, body);
    },
    listOutboundVoiceProfiles() {
      return request("GET", "/outbound_voice_profiles?page[size]=50");
    },
    createOutboundVoiceProfile(body) {
      return request("POST", "/outbound_voice_profiles", body);
    },
    async listCallControlApplications({ pageSize = 50, maxPages = 200 } = {}) {
      const data = [];
      let page = 1;
      let totalPages = 1;
      let total = null;
      for (; page <= totalPages && page <= maxPages; page += 1) {
        const result = await request(
          "GET",
          `/call_control_applications?page[size]=${pageSize}&page[number]=${page}`,
        );
        const batch = Array.isArray(result?.data) ? result.data : [];
        data.push(...batch);
        const meta = result?.meta ?? {};
        if (typeof meta.total_pages === "number") totalPages = meta.total_pages;
        if (typeof meta.total_results === "number") total = meta.total_results;
        if (batch.length < pageSize && typeof meta.total_pages !== "number") break;
      }
      return {
        data,
        meta: {
          total_pages: totalPages,
          total_results: total ?? data.length,
          pages_fetched: Math.min(page - 1, maxPages),
        },
      };
    },
    getCallControlApplication(id) {
      return request(
        "GET",
        `/call_control_applications/${encodeURIComponent(id)}`,
      );
    },
    dial(body) {
      return request("POST", "/calls", body);
    },
    answer(callControlId, body = {}) {
      return request("POST", `/calls/${encodeURIComponent(callControlId)}/actions/answer`, body);
    },
    hangup(callControlId, body = {}) {
      return request("POST", `/calls/${encodeURIComponent(callControlId)}/actions/hangup`, body);
    },
    bridge(agentCallControlId, customerCallControlId, body = {}) {
      return request("POST", `/calls/${encodeURIComponent(agentCallControlId)}/actions/bridge`, {
        call_control_id: customerCallControlId,
        ...body,
      });
    },
    transfer(callControlId, body) {
      return request("POST", `/calls/${encodeURIComponent(callControlId)}/actions/transfer`, body);
    },
    startStreaming(callControlId, body = {}) {
      return request(
        "POST",
        `/calls/${encodeURIComponent(callControlId)}/actions/streaming_start`,
        body,
        { timeoutMs: streamingStartTimeoutMs },
      );
    },
    stopStreaming(callControlId, body = {}) {
      return request("POST", `/calls/${encodeURIComponent(callControlId)}/actions/streaming_stop`, body);
    },
    playbackStop(callControlId, body = {}) {
      return request("POST", `/calls/${encodeURIComponent(callControlId)}/actions/playback_stop`, body);
    },
    stopGather(callControlId, body = {}) {
      // https://developers.telnyx.com/api-reference/call-commands/gather-stop
      return request("POST", `/calls/${encodeURIComponent(callControlId)}/actions/gather_stop`, body);
    },
    sendDtmf(callControlId, digits, body = {}) {
      return request("POST", `/calls/${encodeURIComponent(callControlId)}/actions/send_dtmf`, {
        digits,
        ...body,
      });
    },
    speak(callControlId, payload, options = {}) {
      const body = {
        payload,
        voice: "female",
        language: "en-US",
      };
      if (options.client_state) body.client_state = options.client_state;
      if (options.command_id) body.command_id = options.command_id;
      return request("POST", `/calls/${encodeURIComponent(callControlId)}/actions/speak`, body);
    },
    gatherUsingSpeak(callControlId, body = {}) {
      const {
        payload,
        payload_type,
        voice = "female",
        language = "en-US",
        valid_digits,
        invalid_payload,
        timeout_millis,
        maximum_tries,
        minimum_digits,
        maximum_digits,
        inter_digit_timeout_millis,
        client_state,
        command_id,
      } = body;
      const requestBody = {
        payload,
        ...(payload_type ? { payload_type } : {}),
        voice,
        language,
        ...(valid_digits ? { valid_digits } : {}),
        ...(invalid_payload ? { invalid_payload } : {}),
        ...(timeout_millis ? { timeout_millis } : {}),
        ...(maximum_tries ? { maximum_tries } : {}),
        ...(minimum_digits ? { minimum_digits } : {}),
        ...(maximum_digits ? { maximum_digits } : {}),
        ...(inter_digit_timeout_millis ? { inter_digit_timeout_millis } : {}),
        ...(client_state ? { client_state } : {}),
        ...(command_id ? { command_id } : {}),
      };
      return request(
        "POST",
        `/calls/${encodeURIComponent(callControlId)}/actions/gather_using_speak`,
        requestBody,
      );
    },
    createConference(body) {
      return request("POST", "/conferences", body);
    },
    joinConference(conferenceId, body) {
      return request("POST", `/conferences/${encodeURIComponent(conferenceId)}/actions/join`, body);
    },
    holdConference(conferenceId, callControlIds) {
      return request("POST", `/conferences/${encodeURIComponent(conferenceId)}/actions/hold`, {
        call_control_ids: callControlIds,
      });
    },
    unholdConference(conferenceId, callControlIds) {
      return request("POST", `/conferences/${encodeURIComponent(conferenceId)}/actions/unhold`, {
        call_control_ids: callControlIds,
      });
    },
    muteConference(conferenceId, callControlIds) {
      return request("POST", `/conferences/${encodeURIComponent(conferenceId)}/actions/mute`, {
        call_control_ids: callControlIds,
      });
    },
    unmuteConference(conferenceId, callControlIds) {
      return request("POST", `/conferences/${encodeURIComponent(conferenceId)}/actions/unmute`, {
        call_control_ids: callControlIds,
      });
    },
    leaveConference(conferenceId, callControlIds) {
      return request("POST", `/conferences/${encodeURIComponent(conferenceId)}/actions/leave`, {
        call_control_ids: callControlIds,
      });
    },
    // docs/recording-start.md: format wav|mp3, channels dual (first leg on
    // channel A), play_beep false, client_state base64 and command_id.
    startRecording(callControlId, body = {}) {
      return request("POST", `/calls/${encodeURIComponent(callControlId)}/actions/record_start`, {
        format: "wav",
        channels: "dual",
        play_beep: false,
        ...body,
      });
    },
    // docs/recording-stop.md / record-pause.md / record-resume.md accept an
    // optional client_state and command_id body.
    stopRecording(callControlId, body = {}) {
      return request("POST", `/calls/${encodeURIComponent(callControlId)}/actions/record_stop`, body);
    },
    pauseRecording(callControlId, body = {}) {
      return request("POST", `/calls/${encodeURIComponent(callControlId)}/actions/record_pause`, body);
    },
    resumeRecording(callControlId, body = {}) {
      return request("POST", `/calls/${encodeURIComponent(callControlId)}/actions/record_resume`, body);
    },
    // docs/create-a-custom-storage-credential.md: a storage setting belongs to
    // the voice app connection_id and is read with
    // GET /custom_storage_credentials/{connection_id}. Only the fields needed
    // for the recording gate are returned (backend and bucket); any key or
    // credential field in the answer is dropped here so it can never reach
    // logs, errors or a response.
    async getCustomStorageCredentials(connectionId, { timeoutMs = 10000 } = {}) {
      const response = await request(
        "GET",
        `/custom_storage_credentials/${encodeURIComponent(connectionId)}`,
        undefined,
        { timeoutMs },
      );
      const data = response?.data && typeof response.data === "object" ? response.data : null;
      const configuration =
        data?.configuration && typeof data.configuration === "object" ? data.configuration : null;
      return {
        connection_id: response?.connection_id ?? String(connectionId),
        record_type: response?.record_type ?? "custom_storage_credentials",
        data: data
          ? {
              backend: data.backend ?? configuration?.backend ?? null,
              configuration: configuration
                ? {
                    backend: configuration.backend ?? null,
                    bucket: configuration.bucket ?? null,
                  }
                : null,
            }
          : null,
      };
    },
    // docs/list-all-call-recordings.md: GET /recordings?filter[call_leg_id]=
    listCallRecordings(filter = {}) {
      const params = new URLSearchParams();
      if (filter.callLegId) params.set("filter[call_leg_id]", filter.callLegId);
      if (filter.callSessionId) params.set("filter[call_session_id]", filter.callSessionId);
      const query = params.toString();
      return request("GET", `/recordings${query ? `?${query}` : ""}`);
    },
    // docs/delete-a-call-recording.md: DELETE /recordings/{id}
    deleteCallRecording(id) {
      return request("DELETE", `/recordings/${encodeURIComponent(id)}`);
    },
    getCall(callControlId) {
      return request("GET", `/calls/${encodeURIComponent(callControlId)}`);
    },
    listActiveCalls(connectionId) {
      return request("GET", `/connections/${encodeURIComponent(connectionId)}/active_calls`);
    },
    getFax(faxId) {
      return request("GET", `/faxes/${encodeURIComponent(faxId)}`);
    },
    sendFax(body) {
      return request("POST", "/faxes", body);
    },
    sendMessage(body) {
      return request("POST", "/messages", body);
    },
    async downloadMedia(url) {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:" || !parsed.hostname.endsWith("telnyx.com")) {
        throw new Error("Fax media host is not an allowlisted Telnyx host");
      }
      const { apiKey } = telnyxConfig(env);
      const response = await fetchImpl(url, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      if (!response.ok) {
        throw new Error("Fax media retrieval failed");
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      return {
        bytes,
        contentType: response.headers.get("content-type") || "application/pdf",
      };
    },
  };
  // One process-wide leg-status cache: a real client is created per tick and
  // per sender, so watch and hangup checks must share its last Telnyx answer.
  Object.defineProperty(client, "sharedLegAskCache", { value: true });
  return client;
}
