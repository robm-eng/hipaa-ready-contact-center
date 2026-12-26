import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { memoryRecordingStorage } from "../lib/recording/storage.mjs";
import { DEFAULTS, transcribeNext, deleteTranscript } from "../lib/recording/transcript.mjs";

function writeMonoHeader(buf, sampleRate, channels, dataBytes) {
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVEfmt ", 8, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

function makeWav({ rate = 8000, channels = 2, seconds, left = [], right = [] }) {
  const frames = Math.round(seconds * rate);
  const dataBytes = frames * channels * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  writeMonoHeader(buf, rate, channels, dataBytes);
  const on = (runs, t) => runs.some(([a, b]) => t >= a && t < b);
  for (let f = 0; f < frames; f++) {
    const t = f / rate;
    for (let ch = 0; ch < channels; ch++) {
      const runs = ch === 0 ? left : right;
      const value = on(runs, t) ? (f & 1 ? 4000 : -4000) : 0;
      buf.writeInt16LE(value, 44 + (f * channels + ch) * 2);
    }
  }
  return buf;
}

function wavDuration(wav) {
  const rate = wav.readUInt32LE(24);
  const channels = wav.readUInt16LE(22);
  return Math.round(((wav.length - 44) / (2 * channels) / rate) * 1000) / 1000;
}

function spyStorage(storage) {
  const writes = [];
  const deletes = [];
  return {
    writes,
    deletes,
    read: (...args) => storage.read(...args),
    save: async (...args) => {
      writes.push(args[0]);
      return storage.save(...args);
    },
    size: (...args) => storage.size(...args),
    exists: (...args) => storage.exists(...args),
    delete: async (p) => {
      deletes.push(p);
      return storage.delete(p);
    },
  };
}

function fakeTranscribe(opts = {}) {
  const calls = [];
  let active = 0;
  let maxActive = 0;
  const fn = async (req) => {
    active++;
    maxActive = Math.max(maxActive, active);
    const call = {
      ...req,
      sampleRate: req.wav.readUInt32LE(24),
      wavDuration: wavDuration(req.wav),
    };
    calls.push(call);
    try {
      if (opts.delayMs) await new Promise((resolve) => setTimeout(resolve, opts.delayMs));
      if (opts.onCall) {
        const out = await opts.onCall(call, calls.length);
        if (out !== undefined) return out;
      }
      if (opts.reply) return await opts.reply(call, calls.length);
      return { text: "word", words: [{ word: `${call.speaker}-word`, start: 0.1, end: 0.4 }] };
    } finally {
      active--;
    }
  };
  fn.calls = calls;
  fn.maxActive = () => maxActive;
  fn.engine = opts.engine ?? "omi-health/omi-med-stt-v1";
  return fn;
}

const base = { maxMs: 60000 };

test("silence only: no engine calls and a done empty transcript", async () => {
  const storage = spyStorage(memoryRecordingStorage());
  const wav = makeWav({ seconds: 3 });
  await storage.save("rec/call.wav", wav);
  const fake = fakeTranscribe();
  const result = await transcribeNext({
    ...base,
    storage,
    recordingPath: "rec/call.wav",
    transcriptPath: "rec/call.json",
    transcribe: fake,
  });
  assert.deepEqual(result, { done: true, turns: 0, seconds: 3 });
  assert.equal(fake.calls.length, 0);
  const final = JSON.parse((await storage.read("rec/call.json")).toString());
  assert.deepEqual(final, { version: 1, engine: "omi-health/omi-med-stt-v1", seconds: 3, turns: [] });
  assert.ok(storage.writes.some((p) => p.startsWith("rec/call.json.work/")));
  assert.ok(storage.deletes.some((p) => p.startsWith("rec/call.json.work/")));
  assert.equal(await storage.exists("rec/call.json"), true);
});

test("one side silent and mono: only speaking sides are sent with the right speaker", async () => {
  const storage = memoryRecordingStorage();
  await storage.save("a.wav", makeWav({ seconds: 2, left: [[0.2, 0.8]], right: [] }));
  const callerOnly = fakeTranscribe();
  let result = await transcribeNext({
    ...base,
    storage,
    recordingPath: "a.wav",
    transcriptPath: "a.json",
    transcribe: callerOnly,
  });
  assert.deepEqual(result, { done: true, turns: 1, seconds: 2 });
  assert.deepEqual(callerOnly.calls.map((c) => c.speaker), ["caller"]);
  let final = JSON.parse((await storage.read("a.json")).toString());
  assert.equal(final.turns[0].speaker, "caller");
  assert.equal(final.turns[0].start, 0.1);
  assert.equal(final.turns[0].end, 0.4);

  await storage.save("b.wav", makeWav({ seconds: 2, left: [], right: [[1, 1.5]] }));
  const staffOnly = fakeTranscribe();
  result = await transcribeNext({
    ...base,
    storage,
    recordingPath: "b.wav",
    transcriptPath: "b.json",
    transcribe: staffOnly,
  });
  assert.equal(result.turns, 1);
  assert.deepEqual(staffOnly.calls.map((c) => c.speaker), ["staff"]);
  assert.equal(staffOnly.calls[0].start, 0); // trimmed to 0 because pad reaches file start
  assert.equal(staffOnly.calls[0].wavDuration, 2);
  final = JSON.parse((await storage.read("b.json")).toString());
  assert.equal(final.turns[0].speaker, "staff");

  await storage.save("m.wav", makeWav({ seconds: 2, channels: 1, left: [[0.2, 0.8]] }));
  const mono = fakeTranscribe();
  result = await transcribeNext({
    ...base,
    storage,
    recordingPath: "m.wav",
    transcriptPath: "m.json",
    transcribe: mono,
  });
  assert.equal(result.turns, 1);
  assert.deepEqual(mono.calls.map((c) => c.speaker), ["caller"]);
});

test("8 and 16 kHz: sample rate passed through, word times offset and turn gaps merged", async () => {
  for (const rate of [8000, 16000]) {
    const storage = memoryRecordingStorage();
    const recordingPath = `rate-${rate}.wav`;
    await storage.save(
      recordingPath,
      makeWav({ rate, seconds: 4, left: [[0.5, 0.8], [1.4, 1.7]], right: [[0.5, 0.8], [1.4, 1.7]] }),
    );
    const fake = fakeTranscribe({
      reply: ({ speaker }) => ({
        text: speaker === "caller" ? "Hello, there again" : "Hi there again",
        words: [
          { word: speaker === "caller" ? "Hello," : "Hi", start: 0.1, end: 0.4 },
          { word: "there", start: 0.5, end: 0.7 },
          { word: "again", start: 1.5, end: 1.8 },
        ],
      }),
    });
    const transcriptPath = `rate-${rate}.json`;
    const result = await transcribeNext({ ...base, storage, recordingPath, transcriptPath, transcribe: fake });
    assert.deepEqual(result, { done: true, turns: 4, seconds: 4 });
    assert.equal(fake.calls.length, 2);
    for (const call of fake.calls) {
      assert.equal(call.sampleRate, rate);
      assert.equal(call.start, 0);
      assert.equal(call.wavDuration, 2.7);
    }
    const final = JSON.parse((await storage.read(transcriptPath)).toString());
    assert.equal(final.version, 1);
    assert.equal(final.engine, "omi-health/omi-med-stt-v1");
    assert.equal(final.seconds, 4);
    assert.deepEqual(final.turns.map((t) => [t.speaker, t.start, t.end, t.text]), [
      ["caller", 0.1, 0.7, "Hello, there"],
      ["staff", 0.1, 0.7, "Hi there"],
      ["caller", 1.5, 1.8, "again"],
      ["staff", 1.5, 1.8, "again"],
    ]);
    for (const turn of final.turns) assert.deepEqual(Object.keys(turn).sort(), ["end", "speaker", "start", "text"]);
  }
});

test("both talking at once: overlapping turns kept, one engine request at a time", async () => {
  const storage = memoryRecordingStorage();
  await storage.save("overlap.wav", makeWav({ rate: 16000, seconds: 3, left: [[0, 3]], right: [[0, 3]] }));
  const fake = fakeTranscribe({
    delayMs: 5,
    reply: ({ speaker }) => ({
      text: `${speaker} speaking`,
      words: [
        { word: speaker, start: 0.2, end: 0.5 },
        { word: "speaking", start: 0.6, end: 1.0 },
      ],
    }),
  });
  const result = await transcribeNext({
    ...base,
    storage,
    recordingPath: "overlap.wav",
    transcriptPath: "overlap.json",
    transcribe: fake,
  });
  assert.deepEqual(result, { done: true, turns: 2, seconds: 3 });
  assert.equal(fake.maxActive(), 1);
  const final = JSON.parse((await storage.read("overlap.json")).toString());
  assert.deepEqual(final.turns.map((t) => t.speaker), ["caller", "staff"]);
  assert.equal(final.turns[0].start, 0.2);
  assert.equal(final.turns[1].start, 0.2);
});

test("cut-off file: declared data overrun clamped, partial frame trimmed, header cut refused", async () => {
  const storage = memoryRecordingStorage();
  const full = makeWav({ rate: 8000, channels: 1, seconds: 2, left: [[0.1, 0.5]] });
  const cut = Buffer.from(full.subarray(0, 44 + Math.round(1.2 * 8000) * 2 - 5));
  cut.writeUInt32LE(99999999, 40);
  await storage.save("cut.wav", cut);
  const fake = fakeTranscribe();
  const result = await transcribeNext({
    ...base,
    storage,
    recordingPath: "cut.wav",
    transcriptPath: "cut.json",
    transcribe: fake,
  });
  assert.equal(result.done, true);
  assert.ok(Math.abs(result.seconds - 1.199) < 0.002);
  assert.equal(fake.calls.length, 1);

  await storage.save("broken.wav", Buffer.from("RIFF123"));
  await assert.rejects(
    () => transcribeNext({ ...base, storage, recordingPath: "broken.wav", transcriptPath: "broken.json", transcribe: fake }),
    /WAV|RIFF|header/i,
  );
});

test("wrong channel count and non-PCM16 WAV are refused plainly before any request", async () => {
  for (const patch of [
    { channels: 3, match: /channel/i },
    { channels: 0, match: /channel/i },
    { bits: 8, match: /bit/i },
    { format: 3, match: /format|PCM/i },
  ]) {
    const storage = memoryRecordingStorage();
    const wav = makeWav({ seconds: 1, left: [[0, 0.5]] });
    if (patch.channels !== undefined) {
      wav.writeUInt16LE(patch.channels, 22);
      wav.writeUInt16LE(Math.max(1, patch.channels) * 2, 32);
    }
    if (patch.bits !== undefined) wav.writeUInt16LE(patch.bits, 34);
    if (patch.format !== undefined) wav.writeUInt16LE(patch.format, 20);
    await storage.save("bad.wav", wav);
    const fake = fakeTranscribe();
    await assert.rejects(
      () => transcribeNext({ ...base, storage, recordingPath: "bad.wav", transcriptPath: "bad.json", transcribe: fake }),
      patch.match,
    );
    assert.equal(fake.calls.length, 0);
    assert.equal(await storage.exists("bad.json"), false);
  }
});

test("refused request and 429 leave progress, next call resumes without paying twice", async () => {
  const storage = memoryRecordingStorage();
  await storage.save("two.wav", makeWav({ seconds: 2, left: [[0.2, 0.8]], right: [[0.2, 0.8]] }));
  const refused = fakeTranscribe({
    onCall: (call) => {
      if (call.speaker === "staff") throw Object.assign(new Error("provider refused the request"), { status: 400 });
    },
  });
  await assert.rejects(
    () => transcribeNext({ ...base, storage, recordingPath: "two.wav", transcriptPath: "two.json", transcribe: refused }),
    /refused/,
  );
  assert.deepEqual(refused.calls.map((c) => c.speaker), ["caller", "staff"]);
  assert.equal(await storage.exists("two.json"), false);
  const resumed = fakeTranscribe();
  const result = await transcribeNext({ ...base, storage, recordingPath: "two.wav", transcriptPath: "two.json", transcribe: resumed });
  assert.deepEqual(result, { done: true, turns: 2, seconds: 2 });
  assert.deepEqual(resumed.calls.map((c) => c.speaker), ["staff"]);

  await storage.save("rate.wav", makeWav({ seconds: 2, channels: 1, left: [[0.2, 0.8]] }));
  const limited = fakeTranscribe({
    onCall: () => {
      throw Object.assign(new Error("HTTP 429 too many requests"), { status: 429 });
    },
  });
  assert.deepEqual(
    await transcribeNext({ ...base, storage, recordingPath: "rate.wav", transcriptPath: "rate.json", transcribe: limited }),
    { done: false },
  );
  assert.equal(await storage.exists("rate.json"), false);
  const retry = fakeTranscribe();
  const done = await transcribeNext({ ...base, storage, recordingPath: "rate.wav", transcriptPath: "rate.json", transcribe: retry });
  assert.deepEqual(done, { done: true, turns: 1, seconds: 2 });
  assert.equal(retry.calls.length, 1);
});

test("429 across many steps never gives up or loses progress", async () => {
  const storage = memoryRecordingStorage();
  await storage.save("busy.wav", makeWav({ seconds: 2, left: [[0.2, 0.8]], right: [[0.2, 0.8]] }));
  const callsByStep = [];
  for (let step = 0; step < 8; step++) {
    const busy = fakeTranscribe({
      onCall: (call) => {
        if (call.speaker === "staff") throw Object.assign(new Error("HTTP 429 too many requests"), { status: 429 });
      },
    });
    const result = await transcribeNext({
      ...base,
      storage,
      recordingPath: "busy.wav",
      transcriptPath: "busy.json",
      transcribe: busy,
    });
    assert.deepEqual(result, { done: false });
    callsByStep.push(busy.calls.map((c) => c.speaker).join(","));
    assert.equal(await storage.exists("busy.json"), false);
  }
  assert.equal(callsByStep[0], "caller,staff", "caller saved before staff is refused");
  assert.ok(callsByStep.slice(1).every((s) => s === "staff"), "finished caller chunk is not paid for again");
  const resumed = fakeTranscribe();
  const result = await transcribeNext({
    ...base,
    storage,
    recordingPath: "busy.wav",
    transcriptPath: "busy.json",
    transcribe: resumed,
  });
  assert.deepEqual(result, { done: true, turns: 2, seconds: 2 });
  assert.deepEqual(resumed.calls.map((c) => c.speaker), ["staff"]);
  const final = JSON.parse((await storage.read("busy.json")).toString());
  assert.equal(final.turns.length, 2);
});

test("new default engine and keyterms are passed on for deepgram only", async () => {
  const storage = memoryRecordingStorage();
  await storage.save("dg.wav", makeWav({ seconds: 2, channels: 1, left: [[0.2, 0.8]] }));
  const plain = async ({ wav }) => ({ text: "ok", duration: 2, segments: [{ words: [{ word: "ok", start: 0.1, end: 0.4 }] }] });
  const plainCalls = [];
  const noEngine = async (req) => {
    plainCalls.push(req);
    return plain(req);
  };
  const defaultResult = await transcribeNext({
    ...base,
    storage,
    recordingPath: "dg.wav",
    transcriptPath: "dg-default.json",
    transcribe: noEngine,
    keyterms: ["Northstar Family Clinic", "Dana"],
  });
  assert.deepEqual(defaultResult, { done: true, turns: 1, seconds: 2 });
  assert.equal(plainCalls.length, 1);
  assert.deepEqual(plainCalls[0].keyterms, ["Northstar Family Clinic", "Dana"]);
  let final = JSON.parse((await storage.read("dg-default.json")).toString());
  assert.equal(final.engine, "deepgram/nova-3-medical");
  assert.equal(final.turns[0].text, "ok");
  assert.equal(await storage.exists("dg-default.json.work/deepgram_nova-3-medical/plan.json"), false);

  const omi = fakeTranscribe({ engine: "omi-health/omi-med-stt-v1" });
  const omiResult = await transcribeNext({
    ...base,
    storage,
    recordingPath: "dg.wav",
    transcriptPath: "dg-omi.json",
    transcribe: omi,
    keyterms: ["Northstar Family Clinic"],
  });
  assert.equal(omiResult.done, true);
  assert.equal("keyterms" in omi.calls[0], false);
  final = JSON.parse((await storage.read("dg-omi.json")).toString());
  assert.equal(final.engine, "omi-health/omi-med-stt-v1");

  const bad = fakeTranscribe();
  await assert.rejects(
    () => transcribeNext({
      ...base,
      storage,
      recordingPath: "dg.wav",
      transcriptPath: "dg-bad.json",
      transcribe: bad,
      keyterms: "Northstar",
    }),
    /list/i,
  );
  assert.equal(bad.calls.length, 0);
});

test("engine without word times and a text-only reply are refused with a plain error", async () => {
  const storage = memoryRecordingStorage();
  await storage.save("words.wav", makeWav({ seconds: 2, channels: 1, left: [[0.2, 0.8]] }));
  const noWords = fakeTranscribe({ engine: "openai/whisper-large-v3-turbo" });
  await assert.rejects(
    () => transcribeNext({ ...base, storage, recordingPath: "words.wav", transcriptPath: "words.json", transcribe: noWords }),
    /word tim/i,
  );
  assert.equal(noWords.calls.length, 0);

  const textOnly = fakeTranscribe({ engine: "omi-health/omi-med-stt-v1", reply: () => ({ text: "hello there" }) });
  await assert.rejects(
    () => transcribeNext({ ...base, storage, recordingPath: "words.wav", transcriptPath: "words.json", transcribe: textOnly }),
    /word tim/i,
  );
  assert.equal(await storage.exists("words.json"), false);
  const stringReply = fakeTranscribe({ engine: "omi-health/omi-med-stt-v1", reply: () => "hello there" });
  await assert.rejects(
    () => transcribeNext({ ...base, storage, recordingPath: "words.wav", transcriptPath: "words.json", transcribe: stringReply }),
    /word tim/i,
  );
  assert.equal(await storage.exists("words.json"), false);
  const ok = fakeTranscribe();
  const result = await transcribeNext({ ...base, storage, recordingPath: "words.wav", transcriptPath: "words.json", transcribe: ok });
  assert.equal(result.done, true);
});

test("bounded ticks: progress saved in the bucket, restart carries on, finished file short-circuits", async () => {
  const storage = spyStorage(memoryRecordingStorage());
  const wav = makeWav({
    seconds: 135,
    channels: 1,
    left: [[5, 5.6], [125, 125.6]],
  });
  await storage.save("long.wav", wav);
  const first = fakeTranscribe({ delayMs: 3 });
  const partial = await transcribeNext({
    storage,
    recordingPath: "long.wav",
    transcriptPath: "long.json",
    transcribe: first,
    maxMs: 0,
  });
  assert.deepEqual(partial, { done: false });
  assert.equal(first.calls.length, 0); // plan built, budget spent before first chunk
  assert.ok(storage.writes.some((p) => p.startsWith("long.json.work/") && p.endsWith("plan.json")));

  const second = fakeTranscribe({ delayMs: 250 });
  let result = await transcribeNext({
    storage,
    recordingPath: "long.wav",
    transcriptPath: "long.json",
    transcribe: second,
    maxMs: 100,
    minRequestMs: 0,
  });
  assert.deepEqual(result, { done: false });
  assert.equal(second.calls.length, 1);
  assert.ok(second.calls[0].timeoutMs > 0);
  assert.ok(storage.writes.some((p) => p.includes("/chunks/")));

  const third = fakeTranscribe();
  result = await transcribeNext({
    storage,
    recordingPath: "long.wav",
    transcriptPath: "long.json",
    transcribe: third,
    maxMs: 60000,
  });
  assert.deepEqual(result, { done: true, turns: 2, seconds: 135 });
  assert.equal(third.calls.length, 1);
  const final = JSON.parse((await storage.read("long.json")).toString());
  assert.equal(final.turns.length, 2);
  assert.ok(storage.deletes.some((p) => p.includes(".work/")));
  assert.equal(await storage.exists("long.json.work/omi-health_omi-med-stt-v1/plan.json"), false);

  const never = fakeTranscribe({
    onCall: () => {
      throw new Error("must not be called again");
    },
  });
  const cached = await transcribeNext({
    ...base,
    storage,
    recordingPath: "long.wav",
    transcriptPath: "long.json",
    transcribe: never,
  });
  assert.deepEqual(cached, { done: true, turns: 2, seconds: 135 });
  assert.equal(never.calls.length, 0);
});

test("cuts at a wider quiet gap when the nearest half-second is noisy", async () => {
  const storage = memoryRecordingStorage();
  await storage.save("gap.wav", makeWav({ seconds: 123, channels: 1, left: [[0, 116], [119.5, 123]] }));
  const fake = fakeTranscribe();
  const result = await transcribeNext({
    ...base,
    storage,
    recordingPath: "gap.wav",
    transcriptPath: "gap.json",
    transcribe: fake,
  });
  assert.equal(result.done, true);
  assert.equal(fake.calls.length, 2);
  assert.ok(fake.calls[1].start < 119, `second chunk should cut in the wider quiet gap, started at ${fake.calls[1].start}`);
});

test("cuts only at silences of about 2 s or more, up to about 2 minutes", async () => {
  const storage = memoryRecordingStorage();
  // A 2 s silence at 114.5-116.5 s and a short 0.5 s gap closer to 120 s.
  await storage.save(
    "two.wav",
    makeWav({ seconds: 123, channels: 1, left: [[0, 114.5], [116.5, 119.5], [120, 123]] }),
  );
  const longGap = fakeTranscribe();
  const result = await transcribeNext({
    ...base,
    storage,
    recordingPath: "two.wav",
    transcriptPath: "two.json",
    transcribe: longGap,
  });
  assert.equal(result.done, true);
  assert.equal(longGap.calls.length, 2);
  assert.ok(longGap.calls[1].start < 116.5, `must ignore the short gap and cut at the 2 s silence, got ${longGap.calls[1].start}`);

  // Only short gaps: keep the piece bounded at the 2-minute target instead.
  await storage.save(
    "short.wav",
    makeWav({ seconds: 123, channels: 1, left: [[0, 119.2], [119.7, 123]] }),
  );
  const shortGap = fakeTranscribe();
  const bounded = await transcribeNext({
    ...base,
    storage,
    recordingPath: "short.wav",
    transcriptPath: "short.json",
    transcribe: shortGap,
  });
  assert.equal(bounded.done, true);
  assert.equal(shortGap.calls.length, 2);
  assert.equal(shortGap.calls[1].start, 120);
});

test("extensible PCM with an odd-sized chunk before fmt is accepted", async () => {
  const rate = 8000;
  const seconds = 2;
  const frames = rate * seconds;
  const dataBytes = frames * 2;
  const wav = Buffer.alloc(80 + dataBytes);
  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(80 + dataBytes - 8, 4);
  wav.write("WAVE", 8, "ascii");
  wav.write("JUNK", 12, "ascii");
  wav.writeUInt32LE(3, 16);
  wav.write("abc", 20, "ascii");
  wav.write("fmt ", 24, "ascii");
  wav.writeUInt32LE(40, 28);
  wav.writeUInt16LE(0xfffe, 32);
  wav.writeUInt16LE(1, 34);
  wav.writeUInt32LE(rate, 36);
  wav.writeUInt32LE(rate * 2, 40);
  wav.writeUInt16LE(2, 44);
  wav.writeUInt16LE(16, 46);
  wav.writeUInt16LE(22, 48);
  wav.writeUInt16LE(16, 50);
  wav.writeUInt32LE(4, 52);
  wav.writeUInt16LE(1, 56);
  wav.write("data", 72, "ascii");
  wav.writeUInt32LE(dataBytes, 76);
  for (let f = 0; f < frames; f++) {
    const t = f / rate;
    const on = t >= 0.2 && t < 0.8;
    wav.writeInt16LE(on ? (f & 1 ? 4000 : -4000) : 0, 80 + f * 2);
  }
  const storage = memoryRecordingStorage();
  await storage.save("ext.wav", wav);
  const fake = fakeTranscribe();
  const result = await transcribeNext({ ...base, storage, recordingPath: "ext.wav", transcriptPath: "ext.json", transcribe: fake });
  assert.deepEqual(result, { done: true, turns: 1, seconds: 2 });
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].sampleRate, rate);
});

test("budget spent while reading audio stops before any request", async () => {
  const inner = memoryRecordingStorage();
  await inner.save("slow.wav", makeWav({ seconds: 2, channels: 1, left: [[0.2, 0.8]] }));
  let slowdown = false;
  const storage = {
    read: async (path, range) => {
      if (slowdown && path === "slow.wav") await new Promise((resolve) => setTimeout(resolve, 80));
      return inner.read(path, range);
    },
    save: (...args) => inner.save(...args),
    size: (...args) => inner.size(...args),
    exists: (...args) => inner.exists(...args),
    delete: (...args) => inner.delete(...args),
  };
  const planning = fakeTranscribe();
  assert.deepEqual(
    await transcribeNext({
      storage,
      recordingPath: "slow.wav",
      transcriptPath: "slow.json",
      transcribe: planning,
      maxMs: 0,
    }),
    { done: false },
  );
  slowdown = true;
  const fake = fakeTranscribe();
  let result = await transcribeNext({
    storage,
    recordingPath: "slow.wav",
    transcriptPath: "slow.json",
    transcribe: fake,
    maxMs: 40,
  });
  assert.deepEqual(result, { done: false });
  assert.equal(fake.calls.length, 0);
  slowdown = false;
  result = await transcribeNext({
    ...base,
    storage,
    recordingPath: "slow.wav",
    transcriptPath: "slow.json",
    transcribe: fake,
  });
  assert.deepEqual(result, { done: true, turns: 1, seconds: 2 });
  assert.equal(fake.calls.length, 1);
});

test("storage failure reading saved progress is not treated as a reason to pay again", async () => {
  const inner = memoryRecordingStorage();
  await inner.save("crash.wav", makeWav({ seconds: 2, left: [[0.2, 0.8]], right: [[0.2, 0.8]] }));
  let failChunk = false;
  const storage = {
    read: async (path, range) => {
      if (failChunk && path.endsWith("/chunks/0000.json")) throw Object.assign(new Error("storage down"), { status: 503 });
      return inner.read(path, range);
    },
    save: (...args) => inner.save(...args),
    size: (...args) => inner.size(...args),
    exists: (...args) => inner.exists(...args),
    delete: (...args) => inner.delete(...args),
  };
  await transcribeNext({
    storage,
    recordingPath: "crash.wav",
    transcriptPath: "crash.json",
    transcribe: fakeTranscribe(),
    maxMs: 0,
  });
  const refused = fakeTranscribe({
    onCall: (call) => {
      if (call.speaker === "staff") throw new Error("provider refused");
    },
  });
  await assert.rejects(
    () => transcribeNext({ ...base, storage, recordingPath: "crash.wav", transcriptPath: "crash.json", transcribe: refused }),
    /refused/,
  );
  assert.equal(await inner.exists("crash.json.work/omi-health_omi-med-stt-v1/chunks/0000.json"), true);
  failChunk = true;
  const again = fakeTranscribe();
  await assert.rejects(
    () => transcribeNext({ ...base, storage, recordingPath: "crash.wav", transcriptPath: "crash.json", transcribe: again }),
    /storage down/,
  );
  assert.equal(again.calls.length, 0);
});

test("progress cleanup failure does not undo a finished transcript", async () => {
  const inner = memoryRecordingStorage();
  await inner.save("clean.wav", makeWav({ seconds: 2, channels: 1, left: [[0.2, 0.8]] }));
  const storage = {
    read: (...args) => inner.read(...args),
    save: (...args) => inner.save(...args),
    size: (...args) => inner.size(...args),
    exists: (...args) => inner.exists(...args),
    delete: (path) => {
      if (path.endsWith("/plan.json")) throw new Error("delete failed");
      return inner.delete(path);
    },
  };
  const fake = fakeTranscribe();
  const result = await transcribeNext({
    ...base,
    storage,
    recordingPath: "clean.wav",
    transcriptPath: "clean.json",
    transcribe: fake,
  });
  assert.deepEqual(result, { done: true, turns: 1, seconds: 2 });
  const final = JSON.parse((await inner.read("clean.json")).toString());
  assert.equal(final.turns.length, 1);
});

test("long silences skipped, speech edges trimmed with 1 s lead-in", async () => {
  const storage = memoryRecordingStorage();
  await storage.save("sparse.wav", makeWav({ seconds: 300, channels: 1, left: [[0.5, 1.5]] }));
  const fake = fakeTranscribe({
    reply: ({ wav }) => ({
      text: "hello",
      words: [{ word: "hello", start: 0.1, end: 0.4 }],
    }),
  });
  const result = await transcribeNext({ ...base, storage, recordingPath: "sparse.wav", transcriptPath: "sparse.json", transcribe: fake });
  assert.deepEqual(result, { done: true, turns: 1, seconds: 300 });
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].start, 0);
  assert.equal(fake.calls[0].wavDuration, 2.5);
  const sentRate = fake.calls[0].sampleRate;
  assert.equal(sentRate, 8000);
});

test("45-minute file: many ticks, no double pay, progress cleaned up", async () => {
  const REC = "big/call.wav";
  const rate = 8000;
  const channels = 2;
  const seconds = 2700;
  const frames = rate * seconds;
  const dataBytes = frames * channels * 2;
  const total = 44 + dataBytes;
  const header = writeMonoHeader(Buffer.alloc(44), rate, channels, dataBytes);
  const files = new Map();
  const storage = {
    async read(path, { start = 0, end } = {}) {
      if (path !== REC) {
        const buf = files.get(path);
        if (!buf) throw Object.assign(new Error("missing"), { status: 404 });
        const stop = end === undefined ? buf.length : Math.min(end, buf.length);
        return stop <= start ? Buffer.alloc(0) : Buffer.from(buf.subarray(start, stop));
      }
      const s = Math.max(0, Math.min(start, total));
      const e = Math.max(s, Math.min(end === undefined ? total : end, total));
      if (e <= s) return Buffer.alloc(0);
      const out = Buffer.alloc(e - s);
      if (s < 44) header.copy(out, 0, s, Math.min(44, e));
      if (e > 44) {
        const dataStart = Math.max(s, 44);
        const firstSample = Math.floor((dataStart - 44) / 2);
        const sampleCount = Math.floor((e - dataStart) / 2);
        for (let i = 0; i < sampleCount; i++) {
          const sample = firstSample + i;
          const frame = Math.floor(sample / channels);
          const t = frame / rate;
          const on = t % 30 < 0.4;
          const value = on ? (frame & 1 ? 3000 : -3000) : 0;
          out.writeInt16LE(value, dataStart - s + i * 2);
        }
      }
      return out;
    },
    async save(path, body) {
      const buf = Buffer.isBuffer(body) ? Buffer.from(body) : Buffer.from(body ?? "");
      files.set(path, buf);
      return buf.length;
    },
    async size(path) {
      if (path === REC) return total;
      return files.get(path)?.length ?? null;
    },
    async exists(path) {
      return path === REC || files.has(path);
    },
    async delete(path) {
      files.delete(path);
    },
  };
  const fake = fakeTranscribe();
  let ticks = 0;
  let result;
  for (;;) {
    result = await transcribeNext({
      storage,
      recordingPath: REC,
      transcriptPath: "big/call.json",
      transcribe: fake,
      maxMs: 100,
      minRequestMs: 0,
    });
    ticks++;
    if (result.done) break;
    assert.deepEqual(result, { done: false });
    assert.ok(ticks < 300, "should finish in bounded ticks");
  }
  assert.equal(ticks > 3, true, `expected several bounded ticks, got ${ticks}`);
  assert.equal(result.seconds, 2700);
  assert.equal(fake.calls.length, 180);
  assert.ok(fake.calls.every((c) => c.timeoutMs > 0));
  assert.equal(result.turns, fake.calls.length);
  assert.ok(fake.calls.every((c) => c.wavDuration <= 3), "each short speech burst sent on its own, not with 30 s of silence");
  assert.equal(fake.maxActive(), 1);
  const seen = new Set(fake.calls.map((c) => `${c.speaker}:${c.start}:${c.end}`));
  assert.equal(seen.size, fake.calls.length);
  const final = JSON.parse(files.get("big/call.json").toString());
  assert.equal(final.version, 1);
  assert.equal(final.seconds, 2700);
  assert.equal(final.turns.length, fake.calls.length);
  assert.ok([...files.keys()].every((k) => !k.includes(".work/")));
});

test("minRequestMs: never starts a request with less than 12 s left", async () => {
  assert.equal(DEFAULTS.minRequestMs, 12000);
  const storage = memoryRecordingStorage();
  await storage.save("left.wav", makeWav({ seconds: 2, channels: 1, left: [[0.2, 0.8]] }));
  const fake = fakeTranscribe();
  const first = await transcribeNext({
    storage,
    recordingPath: "left.wav",
    transcriptPath: "left.json",
    transcribe: fake,
    maxMs: 11999,
  });
  assert.deepEqual(first, { done: false });
  assert.equal(fake.calls.length, 0, "no request when less than minRequestMs is left");
  assert.equal(await storage.exists("left.json"), false);
  const resume = fakeTranscribe();
  const done = await transcribeNext({ ...base, storage, recordingPath: "left.wav", transcriptPath: "left.json", transcribe: resume });
  assert.deepEqual(done, { done: true, turns: 1, seconds: 2 });
  assert.equal(resume.calls.length, 1);
  assert.ok(resume.calls[0].timeoutMs >= 12000);
});

test("minRequestMs check happens right before sending, after audio extraction", async () => {
  const inner = memoryRecordingStorage();
  await inner.save("slow2.wav", makeWav({ seconds: 2, channels: 1, left: [[0.2, 0.8]] }));
  await transcribeNext({
    storage: inner,
    recordingPath: "slow2.wav",
    transcriptPath: "slow2.json",
    transcribe: fakeTranscribe(),
    maxMs: 0,
  });
  let slow = false;
  const storage = {
    read: async (path, range) => {
      if (slow && path === "slow2.wav") await new Promise((resolve) => setTimeout(resolve, 80));
      return inner.read(path, range);
    },
    save: (...args) => inner.save(...args),
    size: (...args) => inner.size(...args),
    exists: (...args) => inner.exists(...args),
    delete: (...args) => inner.delete(...args),
  };
  slow = true;
  const fake = fakeTranscribe();
  const res = await transcribeNext({
    storage,
    recordingPath: "slow2.wav",
    transcriptPath: "slow2.json",
    transcribe: fake,
    maxMs: 100,
    minRequestMs: 50,
  });
  assert.deepEqual(res, { done: false });
  assert.equal(fake.calls.length, 0, "extraction ate the budget; must not send");
  slow = false;
  const ok = await transcribeNext({
    storage,
    recordingPath: "slow2.wav",
    transcriptPath: "slow2.json",
    transcribe: fake,
    maxMs: 1000,
    minRequestMs: 50,
  });
  assert.equal(ok.done, true);
  assert.equal(fake.calls.length, 1);
});

test("timeout and 5xx try again next step; only real refusals throw", async () => {
  const storage = memoryRecordingStorage();
  await storage.save("try.wav", makeWav({ seconds: 2, left: [[0.2, 0.8]], right: [[0.2, 0.8]] }));
  const timedOut = fakeTranscribe({
    onCall: () => {
      throw new Error("transcription request timed out");
    },
  });
  assert.deepEqual(
    await transcribeNext({ ...base, storage, recordingPath: "try.wav", transcriptPath: "try.json", transcribe: timedOut }),
    { done: false },
  );
  assert.equal(await storage.exists("try.json"), false);
  const busy = fakeTranscribe({
    onCall: (call) => {
      if (call.speaker === "staff") throw Object.assign(new Error("busy"), { status: 503 });
    },
  });
  assert.deepEqual(
    await transcribeNext({ ...base, storage, recordingPath: "try.wav", transcriptPath: "try.json", transcribe: busy }),
    { done: false },
  );
  const good = fakeTranscribe();
  const done = await transcribeNext({ ...base, storage, recordingPath: "try.wav", transcriptPath: "try.json", transcribe: good });
  assert.deepEqual(done, { done: true, turns: 2, seconds: 2 });
  assert.equal(good.calls.length, 1, "saved caller piece is not sent again");

  for (const status of [400, 401, 403, 413]) {
    const s = memoryRecordingStorage();
    await s.save("refuse.wav", makeWav({ seconds: 2, channels: 1, left: [[0.2, 0.8]] }));
    const refusing = fakeTranscribe({
      onCall: () => {
        throw Object.assign(new Error(`transcription refused with HTTP ${status}`), { status });
      },
    });
    await assert.rejects(
      () => transcribeNext({ ...base, storage: s, recordingPath: "refuse.wav", transcriptPath: "refuse.json", transcribe: refusing }),
      new RegExp(`HTTP ${status}`),
    );
    assert.equal(await s.exists("refuse.json"), false);
  }
});

test("long silences inside a piece split into separate saved requests, times stay on the call clock", async () => {
  const storage = spyStorage(memoryRecordingStorage());
  // 4 minutes with 90 s silent in the middle (20-110 s).
  await storage.save("hold.wav", makeWav({ seconds: 240, channels: 1, left: [[0, 20], [110, 240]] }));
  const first = fakeTranscribe({
    onCall: (call, n) => {
      if (n === 3) throw Object.assign(new Error("HTTP 429"), { status: 429 });
    },
  });
  const partial = await transcribeNext({ ...base, storage, recordingPath: "hold.wav", transcriptPath: "hold.json", transcribe: first });
  assert.deepEqual(partial, { done: false });
  assert.equal(first.calls.length, 3);
  assert.equal(await storage.exists("hold.json"), false);
  const second = fakeTranscribe();
  const done = await transcribeNext({ ...base, storage, recordingPath: "hold.wav", transcriptPath: "hold.json", transcribe: second });
  assert.equal(done.done, true);
  assert.equal(second.calls.length, 1, "the two saved pieces are not paid for again");
  const all = [...first.calls.slice(0, 2), ...second.calls];
  const sentSeconds = all.reduce((sum, call) => sum + call.wavDuration, 0);
  assert.ok(sentSeconds < 160, `sent ${sentSeconds} s for one side, expected under 160 s`);
  assert.ok(all.every((call) => call.wavDuration <= 122), "no piece spans the 90 s silence");
  assert.ok(second.calls[0].start >= 105 && second.calls[0].end <= 240);
  const final = JSON.parse((await storage.read("hold.json")).toString());
  assert.equal(final.seconds, 240);
  assert.ok(final.turns.every((turn) => turn.end <= 240 && turn.start >= 0));

  const shortStorage = memoryRecordingStorage();
  await shortStorage.save("shortgap.wav", makeWav({ seconds: 60, channels: 1, left: [[0, 20], [25, 60]] }));
  const keep = fakeTranscribe();
  const kept = await transcribeNext({ ...base, storage: shortStorage, recordingPath: "shortgap.wav", transcriptPath: "shortgap.json", transcribe: keep });
  assert.equal(kept.done, true);
  assert.equal(keep.calls.length, 1, "a 5 s silence stays inside the piece");
  assert.ok(keep.calls[0].wavDuration >= 59);
});

test("deleteTranscript removes finished and half-made work of every engine and proves it", async () => {
  const finishedStorage = spyStorage(memoryRecordingStorage());
  await finishedStorage.save("fin.wav", makeWav({ seconds: 2, channels: 1, left: [[0.2, 0.8]] }));
  await transcribeNext({ ...base, storage: finishedStorage, recordingPath: "fin.wav", transcriptPath: "fin.json", transcribe: fakeTranscribe() });
  await deleteTranscript({ storage: finishedStorage, transcriptPath: "fin.json" });
  assert.equal(await finishedStorage.exists("fin.json"), false);

  const storage = spyStorage(memoryRecordingStorage());
  await storage.save("half.wav", makeWav({ seconds: 240, channels: 1, left: [[0, 20], [110, 240]] }));
  await transcribeNext({
    storage,
    recordingPath: "half.wav",
    transcriptPath: "half.json",
    transcribe: fakeTranscribe(),
    maxMs: 0,
  });
  const planAt = storage.writes.findIndex((p) => p.endsWith("/plan.json"));
  const indexAt = storage.writes.indexOf("half.json.work/index.json");
  assert.ok(indexAt >= 0 && indexAt < planAt, "index is written before the first work file");
  const deep = fakeTranscribe({
    engine: "deepgram/nova-3-medical",
    onCall: (call, n) => {
      if (n === 3) throw Object.assign(new Error("HTTP 429"), { status: 429 });
    },
  });
  assert.deepEqual(
    await transcribeNext({ ...base, storage, recordingPath: "half.wav", transcriptPath: "half.json", transcribe: deep }),
    { done: false },
  );
  const workPaths = [...new Set(storage.writes.filter((p) => p.startsWith("half.json.work/")))];
  assert.ok(workPaths.some((p) => p.endsWith("/plan.json")));
  assert.ok(workPaths.some((p) => p.includes("/chunks/")));
  assert.ok(workPaths.some((p) => p.includes("omi-health")));
  assert.ok(workPaths.some((p) => p.includes("deepgram")));
  await deleteTranscript({ storage, transcriptPath: "half.json" });
  for (const path of ["half.json", ...workPaths]) {
    assert.equal(await storage.exists(path), false, `${path} is gone`);
  }

  const lying = {
    exists: async () => true,
    read: async () => Buffer.from(JSON.stringify({ version: 1, files: [] })),
    save: async () => 0,
    delete: async () => {},
    size: async () => 0,
  };
  await assert.rejects(() => deleteTranscript({ storage: lying, transcriptPath: "still.json" }), /still exists/);
});

test("deleted recording: final transcript is never written", async () => {
  const storage = spyStorage(memoryRecordingStorage());
  await storage.save("gone.wav", makeWav({ seconds: 2, channels: 1, left: [[0.2, 0.8]] }));
  const fake = fakeTranscribe({
    onCall: async () => {
      await storage.delete("gone.wav");
    },
  });
  const res = await transcribeNext({ ...base, storage, recordingPath: "gone.wav", transcriptPath: "gone.json", transcribe: fake });
  assert.deepEqual(res, { done: false });
  assert.equal(await storage.exists("gone.json"), false);
  const again = fakeTranscribe();
  const res2 = await transcribeNext({ ...base, storage, recordingPath: "gone.wav", transcriptPath: "gone.json", transcribe: again });
  assert.deepEqual(res2, { done: false });
  assert.equal(again.calls.length, 0);
  assert.equal(await storage.exists("gone.json"), false);
});

test("overlapping engine segments: each spoken word appears once, on both sides", async () => {
  // A real Nova-3 Medical answer to our own test audio.
  const answer = JSON.parse(readFileSync(new URL("./fixtures/nova3-overlapping-segments.json", import.meta.url), "utf8"));
  assert.equal(answer.segments.flatMap((s) => s.words).length, 29, "the fixture really overlaps");
  const storage = memoryRecordingStorage();
  await storage.save("o.wav", makeWav({ seconds: 27, left: [[1, 25]], right: [[1, 25]] }));
  const transcribe = fakeTranscribe({ engine: "deepgram/nova-3-medical", reply: () => answer });
  const out = await transcribeNext({ ...base, storage, recordingPath: "o.wav", transcriptPath: "o.json", transcribe });
  assert.equal(out.done, true);
  const { turns } = JSON.parse((await storage.read("o.json")).toString("utf8"));
  for (const speaker of ["caller", "staff"]) {
    assert.equal(turns.filter((t) => t.speaker === speaker).map((t) => t.text).join(" "), answer.text);
  }
});

test("a word really said twice stays twice", async () => {
  const storage = memoryRecordingStorage();
  await storage.save("t.wav", makeWav({ channels: 1, seconds: 4, left: [[1, 3]] }));
  const no1 = { word: "no", punctuated_word: "No,", start: 1, end: 1.2 };
  const no2 = { word: "no", punctuated_word: "no,", start: 1.2, end: 1.4 };
  const no3 = { word: "no", punctuated_word: "no,", start: 1.4, end: 1.6 };
  const transcribe = fakeTranscribe({ reply: () => ({ segments: [{ words: [no1, no2] }, { words: [no1, no2, no3] }] }) });
  await transcribeNext({ ...base, storage, recordingPath: "t.wav", transcriptPath: "t.json", transcribe });
  const { turns } = JSON.parse((await storage.read("t.json")).toString("utf8"));
  assert.deepEqual(turns.map((t) => t.text), ["No, no, no,"]);
});
