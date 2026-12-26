import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";

import { createRecordingStorage, memoryRecordingStorage } from "../lib/recording/storage.mjs";

const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");
const hmac = (k, d) => crypto.createHmac("sha256", k).update(d).digest();

function verifySig(req, body, creds) {
  const auth = String(req.headers.authorization || "");
  const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(auth);
  if (!m) return false;
  const [, akid, date, region, service, signedHeaders, sig] = m;
  if (akid !== creds.accessKey || region !== creds.region || service !== "s3") return false;
  const payloadHash = sha256(body);
  if ((req.headers["x-amz-content-sha256"] || "") !== payloadHash) return false;
  const amzDate = String(req.headers["x-amz-date"] || "");
  if (!amzDate.startsWith(date)) return false;
  const names = signedHeaders.split(";");
  for (const n of ["host", "x-amz-date", "x-amz-content-sha256"]) if (!names.includes(n)) return false;
  const canonicalHeaders = names.map((n) => `${n}:${String(req.headers[n] ?? "").trim()}\n`).join("");
  const raw = String(req.url || "/");
  const qi = raw.indexOf("?");
  const uri = qi < 0 ? raw : raw.slice(0, qi);
  const query = qi < 0 ? "" : raw.slice(qi + 1);
  const canonicalRequest = [req.method, uri, query, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${date}/${region}/s3/aws4_request`;
  const sts = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonicalRequest)].join("\n");
  let key = hmac("AWS4" + creds.secretKey, date);
  key = hmac(key, region);
  key = hmac(key, "s3");
  key = hmac(key, "aws4_request");
  const want = hmac(key, sts).toString("hex");
  return want.length === sig.length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig));
}

async function startFakeS3(opts = {}) {
  const creds = {
    accessKey: opts.accessKey || "AKIDTEST",
    secretKey: opts.secretKey || "test-secret-key",
    region: opts.region || "us-central-1",
  };
  const prefix = opts.pathPrefix || "";
  const store = new Map();
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    requests.push({
      method: req.method,
      url: req.url,
      range: req.headers.range || null,
      contentType: req.headers["content-type"] || null,
      authorization: req.headers.authorization || null,
    });
    if (!verifySig(req, body, creds)) {
      const echo = opts.echoAuthOnError
        ? `bad ${req.headers.authorization || ""} at http://${req.headers.host}${req.url}`
        : "signature mismatch";
      res.writeHead(403, { "content-type": "application/xml" });
      return res.end(`<Error><Code>SignatureDoesNotMatch</Code><Message>${echo}</Message></Error>`);
    }
    let raw = String(req.url || "/").split("?")[0];
    if (prefix) {
      if (!raw.startsWith(prefix + "/")) {
        res.writeHead(400);
        return res.end("bad prefix");
      }
      raw = raw.slice(prefix.length);
    }
    const parts = raw.split("/").slice(1).map(decodeURIComponent);
    if (parts.length < 2) {
      res.writeHead(400);
      return res.end("bad path");
    }
    const fullKey = parts.join("/");
    const buf = store.get(fullKey);
    if (req.method === "PUT") {
      store.set(fullKey, body);
      res.writeHead(200, { etag: `"${sha256(body)}"` });
      return res.end();
    }
    if (req.method === "DELETE") {
      if (!buf) {
        res.writeHead(404, { "content-type": "application/xml" });
        return res.end("<Error><Code>NoSuchKey</Code></Error>");
      }
      store.delete(fullKey);
      res.writeHead(204);
      return res.end();
    }
    if (req.method === "HEAD" || req.method === "GET") {
      if (!buf) {
        res.writeHead(404, { "content-type": "application/xml" });
        return res.end("<Error><Code>NoSuchKey</Code><Message>missing</Message></Error>");
      }
      if (req.method === "HEAD") {
        res.writeHead(200, { "content-length": buf.length, "content-type": "application/octet-stream" });
        return res.end();
      }
      const total = buf.length;
      let start = 0;
      let end = total - 1;
      let status = 200;
      if (req.headers.range) {
        const r = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range).trim());
        if (!r || (r[1] === "" && r[2] === "")) {
          res.writeHead(416, { "content-range": `bytes */${total}` });
          return res.end();
        }
        if (r[1] === "") {
          start = Math.max(0, total - Number(r[2]));
        } else {
          start = Number(r[1]);
          if (r[2] !== "") end = Math.min(Number(r[2]), total - 1);
        }
        if (start < 0 || start >= total || end < start) {
          res.writeHead(416, { "content-range": `bytes */${total}` });
          return res.end();
        }
        status = 206;
      }
      const slice = total === 0 ? Buffer.alloc(0) : buf.subarray(start, end + 1);
      const headers = { "content-length": slice.length };
      if (status === 206) headers["content-range"] = `bytes ${start}-${end}/${total}`;
      res.writeHead(status, headers);
      return res.end(slice);
    }
    res.writeHead(405);
    res.end();
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    ...creds,
    store,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("memoryRecordingStorage: same shape, byte ranges, copies, missing keys", async () => {
  const storage = memoryRecordingStorage();
  const bytes = Buffer.from("0123456789abcdef");
  const original = Buffer.from(bytes);
  await storage.save("folder/2026-12-24/call.wav", bytes, "audio/wav");
  bytes[0] = 0x58; // mutating caller buffer must not change stored bytes
  assert.equal(await storage.size("folder/2026-12-24/call.wav"), 16);
  assert.equal(await storage.exists("folder/2026-12-24/call.wav"), true);
  assert.equal(await storage.exists("folder/2026-12-24/none.wav"), false);
  assert.equal(await storage.size("folder/2026-12-24/none.wav"), null);
  assert.deepEqual(await storage.read("folder/2026-12-24/call.wav"), original);
  assert.deepEqual(await storage.read("folder/2026-12-24/call.wav", { start: 2, end: 6 }), Buffer.from("2345"));
  assert.deepEqual(await storage.read("folder/2026-12-24/call.wav", { start: 10 }), Buffer.from("abcdef"));
  assert.deepEqual(await storage.read("folder/2026-12-24/call.wav", { start: 20, end: 30 }), Buffer.alloc(0));
  assert.deepEqual(await storage.read("folder/2026-12-24/call.wav", { start: 5, end: 5 }), Buffer.alloc(0));
  await storage.delete("folder/2026-12-24/call.wav");
  assert.equal(await storage.exists("folder/2026-12-24/call.wav"), false);
  await storage.delete("folder/2026-12-24/call.wav");
  await assert.rejects(() => storage.read("folder/2026-12-24/call.wav"), (err) => err.status === 404);
  await assert.rejects(() => storage.save("../escape", "x"), /path/);
});

test("createRecordingStorage: SigV4 requests, content type, ranges, size, exists, delete", async (t) => {
  const s3 = await startFakeS3();
  t.after(() => s3.close());
  let fetchCalls = 0;
  const wrappedFetch = (...args) => {
    fetchCalls++;
    return fetch(...args);
  };
  const storage = createRecordingStorage({
    bucket: "recordings-test",
    region: s3.region,
    endpoint: s3.url,
    accessKey: s3.accessKey,
    secretKey: s3.secretKey,
    fetch: wrappedFetch,
  });
  const key = "folder-1/2026-12-24/leg-123.wav";
  const audio = Buffer.from(Array.from({ length: 300 }, (_, i) => i % 256));
  const saved = await storage.save(key, audio, "audio/wav");
  assert.equal(saved, 300);
  assert.equal(await storage.size(key), 300);
  assert.equal(await storage.exists(key), true);
  assert.deepEqual(await storage.read(key), audio);
  assert.deepEqual(await storage.read(key, { start: 0, end: 4 }), audio.subarray(0, 4));
  assert.deepEqual(await storage.read(key, { start: 10, end: 20 }), audio.subarray(10, 20));
  assert.deepEqual(await storage.read(key, { start: 290 }), audio.subarray(290));
  assert.deepEqual(await storage.read(key, { start: 500, end: 600 }), Buffer.alloc(0));
  assert.deepEqual(await storage.read(key, { start: 7, end: 7 }), Buffer.alloc(0));
  assert.ok(fetchCalls >= 6);

  const put = s3.requests.find((r) => r.method === "PUT");
  assert.ok(put);
  assert.equal(put.url, `/recordings-test/${key}`);
  assert.equal(put.contentType, "audio/wav");
  const auth = /^AWS4-HMAC-SHA256 Credential=AKIDTEST\/(\d{8})\/us-central-1\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=[0-9a-f]{64}$/.exec(put.authorization);
  assert.ok(auth);
  const signed = auth[2].split(";");
  for (const name of ["host", "x-amz-date", "x-amz-content-sha256", "content-type"]) {
    assert.ok(signed.includes(name), `signed headers include ${name}`);
  }
  const ranged = s3.requests.find((r) => r.method === "GET" && r.range === "bytes=10-19");
  assert.ok(ranged);
  assert.ok(s3.requests.find((r) => r.method === "GET" && r.range === "bytes=290-"));
  assert.ok(s3.requests.find((r) => r.method === "HEAD"));
  assert.equal(s3.store.get(`recordings-test/${key}`).toString(), audio.toString());

  await storage.delete(key);
  assert.equal(await storage.exists(key), false);
  assert.equal(await storage.size(key), null);
  await storage.delete(key); // missing delete is fine (404)
});

test("createRecordingStorage: errors name the failure without login or full address", async (t) => {
  const s3 = await startFakeS3({ echoAuthOnError: true });
  t.after(() => s3.close());
  const accessKey = "AKIDSECRETLOGIN";
  const secretKey = "super-secret-value";
  const base = {
    bucket: "recordings-test",
    region: s3.region,
    endpoint: s3.url,
    accessKey,
  };
  const wrongSecret = createRecordingStorage({ ...base, secretKey: "wrong-secret" });
  for (const run of [
    () => wrongSecret.save("a/b.wav", Buffer.from("x"), "audio/wav"),
    () => wrongSecret.read("a/b.wav"),
    () => wrongSecret.size("a/b.wav"),
    () => wrongSecret.delete("a/b.wav"),
  ]) {
    await assert.rejects(run, (err) => {
      assert.equal(err.status, 403);
      if (err.code !== undefined) assert.equal(err.code, "SignatureDoesNotMatch");
      assert.match(err.message, /storage/);
      assert.match(err.message, /403/);
      assert.doesNotMatch(err.message, /AKIDSECRETLOGIN|super-secret-value|wrong-secret/);
      assert.doesNotMatch(err.message, /https?:\/\/|127\.0\.0\.1|AWS4-HMAC/);
      return true;
    });
  }
  const missing = createRecordingStorage({
    ...base,
    endpoint: s3.url,
  });
  // fake server expects its own accessKey, so this request is refused before 404
  await assert.rejects(() => missing.exists ? missing.read("none.wav") : Promise.reject(), (err) => {
    assert.equal(err.status, 403);
    assert.doesNotMatch(err.message, /AKIDSECRETLOGIN|127\.0\.0\.1|https?:\/\//);
    return true;
  });

  const good = createRecordingStorage({
    bucket: "recordings-test",
    region: s3.region,
    endpoint: s3.url,
    accessKey: s3.accessKey,
    secretKey: s3.secretKey,
  });
  await assert.rejects(() => good.read("missing/file.wav"), (err) => {
    assert.equal(err.status, 404);
    assert.equal(err.code, "NoSuchKey");
    assert.doesNotMatch(err.message, new RegExp(s3.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.doesNotMatch(err.message, new RegExp(s3.accessKey));
    return true;
  });
  assert.equal(await good.exists("missing/file.wav"), false);
  assert.equal(await good.size("missing/file.wav"), null);
});

test("createRecordingStorage: any S3-style store by settings, endpoint prefix, Telnyx API-key login", async (t) => {
  const telnyxKey = "KEY0telnyxapikey";
  const s3 = await startFakeS3({
    accessKey: telnyxKey,
    secretKey: "unused-placeholder",
    region: "us-central-1",
    pathPrefix: "/s3",
  });
  t.after(() => s3.close());
  // Telnyx Cloud Storage ignores the secret/signature and checks the API key in Access Key ID
  // (docs/authentication.md); the placeholder keeps the header S3-shaped.
  const storage = createRecordingStorage({
    bucket: "my-bucket",
    region: "us-central-1",
    endpoint: `${s3.url}/s3`,
    accessKey: telnyxKey,
  });
  const key = "folder one/2026-12-24/leg+123 (1).wav";
  await storage.save(key, Buffer.from("hello"), "text/plain");
  assert.equal((await storage.read(key, { start: 1, end: 4 })).toString(), "ell");
  assert.equal(await storage.size(key), 5);
  const put = s3.requests.find((r) => r.method === "PUT");
  assert.equal(put.contentType, "text/plain");
  assert.match(put.url, /^\/s3\/my-bucket\/folder%20one\/2026-12-24\/leg%2B123%20%281%29\.wav$/);
  assert.ok(s3.store.has(`my-bucket/${key}`));
  const signed = /SignedHeaders=([^,]+),/.exec(put.authorization)[1].split(";");
  assert.ok(signed.includes("content-type"));
  await storage.delete(key);
});

test("createRecordingStorage: validates settings without echoing endpoint", () => {
  assert.throws(() => createRecordingStorage({ endpoint: "http://127.0.0.1:1", accessKey: "k" }), /not set up correctly/);
  assert.throws(() => createRecordingStorage({ bucket: "b", endpoint: "http://127.0.0.1:1" }), /access key/);
  assert.throws(
    () => createRecordingStorage({ bucket: "b", endpoint: "http://127.0.0.1:1", accessKey: "k" }),
    /region/,
  );
  assert.throws(
    () => createRecordingStorage({ bucket: "b", endpoint: "not a url 10.0.0.1", accessKey: "k" }),
    (err) => {
      assert.equal(err.message, "Recording storage is not set up correctly.");
      assert.doesNotMatch(err.message, /10\.0\.0\.1|not a url/);
      return true;
    },
  );
});
