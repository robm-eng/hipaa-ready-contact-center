// The one file that knows Telnyx's pre-recorded transcription address and headers.
// Docs: POST /v2/ai/audio/transcriptions
// (https://developers.telnyx.com/api-reference/audio/transcribe-speech-to-text,
// ../docs/transcribe-speech-to-text.md): multipart `file` (100 MB cap), `model`,
// `response_format=verbose_json`, `model_config` JSON string.
// Model config (https://developers.telnyx.com/docs/voice/stt/rest-api/parameters/model-config,
// ../docs/p-model-config.md): deepgram/* takes smart_format + punctuate and optional
// keyterm pass-through; Parakeet/omi/reson8/fish take diarize+max_speakers=2 so
// segments[].words come back. `multichannel` is never sent: it bills every channel
// for the full file, while transcript.mjs cuts each side and skips silences.
// Engines & models (https://developers.telnyx.com/docs/voice/stt/models,
// ../docs/p-models.md): whisper/distil have no word times and are refused plainly.

import { defaultEnv } from "../env-default.mjs";
export const TELNYX_TRANSCRIBE_URL = "https://api.telnyx.com/v2/ai/audio/transcriptions";
export const DEFAULT_ENGINE = "deepgram/nova-3-medical";

// One source for the settings screen: display name + model id.
export const TRANSCRIPTION_ENGINES = Object.freeze([
  Object.freeze({ id: "deepgram/nova-3-medical", name: "Deepgram Nova-3 Medical" }),
  Object.freeze({ id: "omi-health/omi-med-stt-v1", name: "Omi Health Medical STT" }),
]);

export const WORD_TIMED_ENGINES = new Set([
  "deepgram/nova-2",
  "deepgram/nova-2-medical",
  "deepgram/nova-3",
  "deepgram/nova-3-medical",
  "nvidia/parakeet-v3",
  "omi-health/omi-med-stt-v1",
  "reson8/prerecorded",
  "fish/transcribe-2-pro",
]);

export function assertWordTimedEngine(engine) {
  const name = String(engine ?? "").trim();
  if (!name) throw new Error("a transcription engine with word times is required");
  if (!WORD_TIMED_ENGINES.has(name)) {
    throw new Error(`transcription engine "${name}" has no word times; choose one of: ${[...WORD_TIMED_ENGINES].join(", ")}`);
  }
  return name;
}

export function normalizeKeyterms(list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new Error("keyterms must be a list of words");
  const out = [];
  for (const item of list) {
    if (item === null || item === undefined) continue;
    if (typeof item !== "string") throw new Error("keyterms must be a list of words");
    const term = item.trim();
    if (term && !out.includes(term)) out.push(term);
  }
  return out.slice(0, 100);
}

export function modelConfigFor(engine, keyterms) {
  const name = String(engine ?? "");
  if (name.startsWith("deepgram/")) {
    const cfg = { smart_format: true, punctuate: true };
    const terms = normalizeKeyterms(keyterms);
    if (terms.length) cfg.keyterm = terms;
    return cfg;
  }
  if (
    name === "omi-health/omi-med-stt-v1" ||
    name === "nvidia/parakeet-v3" ||
    name === "reson8/prerecorded" ||
    name === "fish/transcribe-2-pro"
  ) {
    return { diarize: true, max_speakers: 2 };
  }
  return null;
}

const RETRYABLE = new Set([408, 425, 500, 502, 503, 504]);
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const RATE_LIMIT_ATTEMPTS = 20;

function makeScrubber(apiKey, endpoint) {
  const secrets = [apiKey];
  try {
    const url = new URL(endpoint);
    secrets.push(url.host, url.hostname);
  } catch {}
  return (text) => {
    let out = String(text ?? "");
    for (const secret of secrets) if (secret) out = out.split(secret).join("[redacted]");
    return out
      .replace(/https?:\/\/[^\s"'<>]+/g, "[url]")
      .replace(/Bearer\s+[^\s"']+/gi, "Bearer [redacted]")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 200);
  };
}

function retryAfterMs(value) {
  if (!value) return null;
  const text = String(value).trim();
  if (/^\d+(?:\.\d+)?$/.test(text)) return Math.max(0, Math.round(Number(text) * 1000));
  const when = Date.parse(text);
  if (Number.isFinite(when)) return Math.max(0, when - Date.now());
  return null;
}

export function createTelnyxTranscribe(options = {}) {
  const apiKey = String(options.apiKey ?? defaultEnv().TELNYX_API_KEY ?? "");
  if (!apiKey) throw new Error("Telnyx transcription API key is not set");
  const engine = assertWordTimedEngine(options.engine ?? options.model ?? DEFAULT_ENGINE);
  const endpoint = options.endpoint || TELNYX_TRANSCRIBE_URL;
  const fetchImpl = options.fetch || globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new Error("Telnyx transcription needs a fetch function");
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const baseKeyterms = options.keyterms;
  const maxAttempts = Math.max(1, Number(options.maxAttempts || 4));
  const maxRateLimitAttempts = Math.max(1, Number(options.maxRateLimitAttempts ?? RATE_LIMIT_ATTEMPTS));
  const rateLimitWindowMs = Math.max(0, Number(options.rateLimitWindowMs ?? RATE_LIMIT_WINDOW_MS));
  const baseDelayMs = Math.max(0, Number(options.baseDelayMs ?? 500));
  const maxDelayMs = Math.max(0, Number(options.maxDelayMs ?? 30000));
  const defaultTimeoutMs = Math.max(1, Number(options.timeoutMs ?? 28000));
  const scrub = makeScrubber(apiKey, endpoint);

  async function transcribe({ wav, engine: callEngine, keyterms, timeoutMs } = {}) {
    if (!wav || !wav.length) throw new Error("transcription needs WAV audio");
    const chosen = assertWordTimedEngine(callEngine ?? engine);
    const terms = chosen.startsWith("deepgram/") ? (keyterms !== undefined ? keyterms : baseKeyterms) : undefined;
    const cfg = modelConfigFor(chosen, terms);
    const requested = Number(timeoutMs);
    const explicitTimeoutMs = Number.isFinite(requested) && requested > 0 ? requested : null;
    const started = Date.now();
    // 429s are common under load and get at least several minutes; a tick that
    // passes timeoutMs bounds its own wait and transcript.mjs resumes next step.
    const normalDeadline = started + (explicitTimeoutMs ?? defaultTimeoutMs);
    const rateLimitDeadline = started + (explicitTimeoutMs ?? Math.max(defaultTimeoutMs, rateLimitWindowMs));
    let lastError;
    let attempts = 0;
    let normalFailures = 0;
    let rateLimitAttempts = 0;

    for (;;) {
      const canRetryRateLimit = lastError?.status === 429 && rateLimitAttempts > 0;
      const deadline = canRetryRateLimit ? rateLimitDeadline : normalDeadline;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        if (!lastError) {
          lastError = new Error("transcription request timed out");
          lastError.retryable = true;
        }
        throw lastError;
      }
      attempts++;
      const form = new FormData();
      form.append("file", new Blob([wav], { type: "audio/wav" }), "chunk.wav");
      form.append("model", chosen);
      form.append("response_format", "verbose_json");
      if (cfg) form.append("model_config", JSON.stringify(cfg));

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.min(remaining, defaultTimeoutMs));
      let res;
      let raw = "";
      try {
        res = await fetchImpl(endpoint, {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
          body: form,
          signal: controller.signal,
        });
        raw = await res.text();
      } catch (err) {
        const aborted = controller.signal.aborted || err?.name === "AbortError";
        lastError = new Error(aborted ? "transcription request timed out" : `transcription request failed: ${scrub(err?.message || err)}`);
        lastError.retryable = true;
        normalFailures++;
        const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempts - 1));
        if (normalFailures < maxAttempts && deadline - Date.now() > delay) {
          await sleep(delay);
          continue;
        }
        throw lastError;
      } finally {
        clearTimeout(timer);
      }

      if (res.ok) {
        try {
          return JSON.parse(raw);
        } catch {
          throw new Error(`transcription returned bad JSON: ${scrub(raw.slice(0, 160))}`);
        }
      }
      const excerpt = scrub(raw.slice(0, 180));
      lastError = new Error(`transcription refused with HTTP ${res.status}${excerpt ? `: ${excerpt}` : ""}`);
      lastError.status = res.status;
      lastError.retryable = res.status === 429 || RETRYABLE.has(res.status) || res.status >= 500;

      if (res.status === 429) {
        rateLimitAttempts++;
        const header = res.headers?.get ? res.headers.get("retry-after") : null;
        const waited = retryAfterMs(header);
        if (waited !== null) lastError.retryAfterMs = waited;
        if (rateLimitAttempts >= maxRateLimitAttempts) throw lastError;
        const delay = waited !== null
          ? Math.min(rateLimitWindowMs, waited)
          : Math.min(maxDelayMs, baseDelayMs * 2 ** (attempts - 1));
        if (rateLimitDeadline - Date.now() >= delay) {
          await sleep(delay);
          continue;
        }
        throw lastError;
      }

      if (lastError.retryable) {
        normalFailures++;
        if (normalFailures < maxAttempts) {
          const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempts - 1));
          if (normalDeadline - Date.now() > delay) {
            await sleep(delay);
            continue;
          }
        }
      }
      throw lastError;
    }
  }

  transcribe.engine = engine;
  return transcribe;
}
