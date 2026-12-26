import test from "node:test";
import assert from "node:assert/strict";

import {
  TELNYX_TRANSCRIBE_URL,
  DEFAULT_ENGINE,
  TRANSCRIPTION_ENGINES,
  WORD_TIMED_ENGINES,
  assertWordTimedEngine,
  normalizeKeyterms,
  modelConfigFor,
  createTelnyxTranscribe,
} from "../lib/recording/transcribe-telnyx.mjs";

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const call = { url, method: init.method, headers: init.headers || {}, body: init.body, signal: init.signal };
    calls.push(call);
    return handler(call, calls.length);
  };
  fn.calls = calls;
  return fn;
}

const okReply = () => new Response(JSON.stringify({ text: "hello", words: [{ word: "hello", start: 0.1, end: 0.4 }] }), {
  status: 200,
  headers: { "content-type": "application/json" },
});

test("engine list: word-timed engines allowed, text-only/unknown engines refused plainly", () => {
  assert.equal(DEFAULT_ENGINE, "deepgram/nova-3-medical");
  assert.deepEqual(
    TRANSCRIPTION_ENGINES.map((e) => [e.id, e.name]),
    [
      ["deepgram/nova-3-medical", "Deepgram Nova-3 Medical"],
      ["omi-health/omi-med-stt-v1", "Omi Health Medical STT"],
    ],
  );
  for (const { id, name } of TRANSCRIPTION_ENGINES) {
    assert.ok(WORD_TIMED_ENGINES.has(id));
    assert.equal(typeof name, "string");
    assert.ok(name.length > 0);
  }
  assert.ok(WORD_TIMED_ENGINES.has("omi-health/omi-med-stt-v1"));
  assert.ok(WORD_TIMED_ENGINES.has("nvidia/parakeet-v3"));
  assert.ok(WORD_TIMED_ENGINES.has("deepgram/nova-3"));
  assert.ok(WORD_TIMED_ENGINES.has("reson8/prerecorded"));
  assert.ok(WORD_TIMED_ENGINES.has("fish/transcribe-2-pro"));
  assert.equal(assertWordTimedEngine("omi-health/omi-med-stt-v1"), "omi-health/omi-med-stt-v1");
  assert.equal(assertWordTimedEngine("deepgram/nova-3"), "deepgram/nova-3");
  for (const engine of ["openai/whisper-large-v3-turbo", "distil-whisper/distil-large-v2"]) {
    assert.throws(() => assertWordTimedEngine(engine), (err) => {
      assert.match(err.message, /word tim/);
      assert.ok(err.message.includes(engine));
      return true;
    });
    let fetched = 0;
    assert.throws(
      () => createTelnyxTranscribe({ apiKey: "KEY0test", engine, fetch: async () => { fetched++; return okReply(); } }),
      /word tim/,
    );
    assert.equal(fetched, 0);
  }
  assert.throws(() => assertWordTimedEngine("made-up/engine"), /word tim/);
  assert.throws(() => createTelnyxTranscribe({ engine: DEFAULT_ENGINE }), (err) => /API key/.test(err.message));
});

test("request: multipart fields, endpoint, auth header, model_config per engine", async () => {
  const apiKey = "KEY0testsecret";
  const fetch = fakeFetch(() => okReply());
  const transcribe = createTelnyxTranscribe({ apiKey, fetch, sleep: async () => {} });
  assert.equal(transcribe.engine, "deepgram/nova-3-medical");
  const wav = Buffer.from("RIFFfake-wav-bytes");
  const reply = await transcribe({ wav, engine: transcribe.engine });
  assert.equal(reply.words[0].word, "hello");
  assert.equal(fetch.calls.length, 1);
  const call = fetch.calls[0];
  assert.equal(call.url, TELNYX_TRANSCRIBE_URL);
  assert.equal(TELNYX_TRANSCRIBE_URL, "https://api.telnyx.com/v2/ai/audio/transcriptions");
  assert.equal(call.method, "POST");
  assert.equal(call.headers.Authorization, `Bearer ${apiKey}`);
  assert.equal(call.headers.Accept, "application/json");
  assert.ok(call.body instanceof FormData);
  assert.equal(call.body.get("model"), "deepgram/nova-3-medical");
  assert.equal(call.body.get("response_format"), "verbose_json");
  const dgConfig = JSON.parse(call.body.get("model_config"));
  assert.deepEqual(dgConfig, { smart_format: true, punctuate: true });
  assert.equal("multichannel" in dgConfig, false, "never bill every channel for the full file");
  const file = call.body.get("file");
  assert.equal(file.name, "chunk.wav");
  assert.equal(file.type, "audio/wav");
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), wav);

  const omiFetch = fakeFetch(() => okReply());
  const omi = createTelnyxTranscribe({ apiKey, engine: "omi-health/omi-med-stt-v1", fetch: omiFetch, sleep: async () => {} });
  await omi({ wav, keyterms: ["Northstar Family Clinic"] });
  assert.equal(omiFetch.calls[0].body.get("model"), "omi-health/omi-med-stt-v1");
  const omiConfig = JSON.parse(omiFetch.calls[0].body.get("model_config"));
  assert.deepEqual(omiConfig, { diarize: true, max_speakers: 2 });
  assert.equal("keyterm" in omiConfig, false);
  assert.equal("multichannel" in omiConfig, false);

  const keyedFetch = fakeFetch(() => okReply());
  const keyed = createTelnyxTranscribe({
    apiKey,
    engine: "deepgram/nova-3",
    fetch: keyedFetch,
    sleep: async () => {},
  });
  await keyed({ wav, keyterms: [" Northstar Family Clinic ", "Dana", "Dana", "  "] });
  const keyedConfig = JSON.parse(keyedFetch.calls[0].body.get("model_config"));
  assert.deepEqual(keyedConfig, {
    smart_format: true,
    punctuate: true,
    keyterm: ["Northstar Family Clinic", "Dana"],
  });
  assert.equal("multichannel" in keyedConfig, false);
  assert.deepEqual(modelConfigFor("nvidia/parakeet-v3"), { diarize: true, max_speakers: 2 });
  assert.deepEqual(normalizeKeyterms([" a ", "a", "b"]), ["a", "b"]);
  assert.deepEqual(normalizeKeyterms([null, undefined, "  "]), []);
  assert.throws(() => normalizeKeyterms("not-a-list"), /list/i);
  assert.throws(() => normalizeKeyterms([42]), /list/i);
  let badFetched = 0;
  const bad = createTelnyxTranscribe({ apiKey, fetch: async () => { badFetched++; return okReply(); } });
  await assert.rejects(() => bad({ wav, keyterms: "nope" }), /list/i);
  assert.equal(badFetched, 0);
});

test("429 honours Retry-After, 5xx retries with backoff, then succeeds", async () => {
  const sleeps = [];
  const fetch = fakeFetch((call, n) => {
    if (n === 1) return new Response("slow down", { status: 429, headers: { "retry-after": "2" } });
    if (n === 2) return new Response("busy", { status: 503 });
    return okReply();
  });
  const transcribe = createTelnyxTranscribe({
    apiKey: "KEY0test",
    fetch,
    sleep: async (ms) => { sleeps.push(ms); },
    baseDelayMs: 100,
    maxDelayMs: 5000,
    maxAttempts: 4,
  });
  const reply = await transcribe({ wav: Buffer.from("x") });
  assert.equal(reply.text, "hello");
  assert.equal(fetch.calls.length, 3);
  assert.deepEqual(sleeps, [2000, 200]);
});

test("429 is retried for minutes of waiting, not four quick tries", async () => {
  const sleeps = [];
  const fetch = fakeFetch((call, n) => {
    if (n <= 12) return new Response("too many requests", { status: 429 });
    return okReply();
  });
  const transcribe = createTelnyxTranscribe({
    apiKey: "KEY0test",
    fetch,
    sleep: async (ms) => { sleeps.push(ms); },
  });
  const reply = await transcribe({ wav: Buffer.from("x") });
  assert.equal(reply.text, "hello");
  assert.equal(fetch.calls.length, 13);
  assert.equal(sleeps.length, 12);
  assert.ok(sleeps.reduce((a, b) => a + b, 0) >= 3 * 60 * 1000, "twelve refusals should span several minutes of waits");

  const alwaysFetch = fakeFetch(() => new Response("too many requests", { status: 429, headers: { "retry-after": "10" } }));
  const alwaysSleeps = [];
  const always = createTelnyxTranscribe({
    apiKey: "KEY0test",
    fetch: alwaysFetch,
    sleep: async (ms) => { alwaysSleeps.push(ms); },
  });
  await assert.rejects(() => always({ wav: Buffer.from("x") }), (err) => {
    assert.equal(err.status, 429);
    assert.equal(err.retryAfterMs, 10000);
    return true;
  });
  assert.equal(alwaysFetch.calls.length, 20);
  assert.ok(alwaysSleeps.every((ms) => ms === 10000));
  assert.ok(alwaysSleeps.reduce((a, b) => a + b, 0) >= 3 * 60 * 1000);
});

test("refused 400 is not retried and errors never include key or address", async () => {
  const apiKey = "KEY0supersecret";
  let count = 0;
  const fetch = fakeFetch(() => {
    count++;
    return new Response(`<Error>bad key ${apiKey} at ${TELNYX_TRANSCRIBE_URL}</Error>`, { status: 400 });
  });
  const transcribe = createTelnyxTranscribe({ apiKey, fetch, sleep: async () => { throw new Error("must not sleep"); } });
  await assert.rejects(() => transcribe({ wav: Buffer.from("x") }), (err) => {
    assert.equal(err.status, 400);
    assert.match(err.message, /400/);
    assert.doesNotMatch(err.message, /KEY0supersecret/);
    assert.doesNotMatch(err.message, /https?:\/\//);
    return true;
  });
  assert.equal(count, 1);
});

test("network failure retries politely; exhausted retries throw plain error", async () => {
  const sleeps = [];
  const fetch = fakeFetch((call, n) => {
    if (n === 1) throw new Error("socket closed");
    return okReply();
  });
  const transcribe = createTelnyxTranscribe({
    apiKey: "KEY0test",
    fetch,
    sleep: async (ms) => { sleeps.push(ms); },
    baseDelayMs: 50,
    maxAttempts: 3,
  });
  const reply = await transcribe({ wav: Buffer.from("x") });
  assert.equal(reply.text, "hello");
  assert.deepEqual(sleeps, [50]);

  const alwaysFail = fakeFetch(() => { throw new Error("offline"); });
  const failing = createTelnyxTranscribe({
    apiKey: "KEY0test",
    fetch: alwaysFail,
    sleep: async () => {},
    baseDelayMs: 1,
    maxAttempts: 2,
  });
  await assert.rejects(() => failing({ wav: Buffer.from("x") }), (err) => {
    assert.match(err.message, /transcription/);
    assert.doesNotMatch(err.message, /https?:\/\//);
    return true;
  });
  assert.equal(alwaysFail.calls.length, 2);
});

test("request timeout aborts and reports a plain error", async () => {
  const fetch = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
  });
  const transcribe = createTelnyxTranscribe({
    apiKey: "KEY0test",
    fetch,
    sleep: async () => {},
    maxAttempts: 1,
    timeoutMs: 20,
  });
  await assert.rejects(() => transcribe({ wav: Buffer.from("x") }), (err) => {
    assert.match(err.message, /timed out|abort/i);
    return true;
  });
});

test("timeoutMs bounds the whole call including retries", async () => {
  let calls = 0;
  let sleeps = 0;
  const fetch = (url, init) => new Promise((resolve, reject) => {
    calls++;
    init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
  });
  const transcribe = createTelnyxTranscribe({
    apiKey: "KEY0test",
    fetch,
    sleep: async () => { sleeps++; },
    maxAttempts: 5,
    timeoutMs: 30,
  });
  const started = Date.now();
  await assert.rejects(() => transcribe({ wav: Buffer.from("x") }), /timed out|abort/i);
  assert.equal(calls, 1);
  assert.equal(sleeps, 0);
  assert.ok(Date.now() - started < 500, "must not repeat the full timeout for every attempt");
});
