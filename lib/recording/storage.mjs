// Recording object storage: plain fetch + AWS Signature V4 from node:crypto, no SDK.
// Surfaces:
// - Telnyx Cloud Storage: SigV4 header, Telnyx API key in Access Key ID, secret and
//   signature value ignored by Telnyx (docs/authentication.md; docs/cloud-storage/).
// - PutObject supports Content-Type (docs/put-object.md).
// - Path style /bucket/key against <region>.telnyxcloudstorage.com worked live
//   (../live/s3.mjs; RECORDING/REPORT.md section 10).
// - Any S3-style store works by settings alone (endpoint, region, bucket, keys).
// Errors never include the access key, secret key or the full endpoint address.
import crypto from "node:crypto";

const DEFAULT_SECRET = "unused-placeholder";

const sha256hex = (data) => crypto.createHash("sha256").update(data ?? Buffer.alloc(0)).digest("hex");
const hmac = (key, data) => crypto.createHmac("sha256", key).update(data).digest();

function amzDate(date) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function rfc3986(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function cleanObjectPath(objectPath) {
  const raw = String(objectPath ?? "").replace(/^\/+/, "");
  if (!raw) throw new Error("recording storage path is required");
  const parts = raw.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) {
    throw new Error("recording storage path has an invalid segment");
  }
  return parts;
}

function cleanRange({ start = 0, end } = {}) {
  const s = Math.trunc(Number(start) || 0);
  if (s < 0) throw new Error("recording storage range start must be >= 0");
  if (end === undefined || end === null) return { start: s, end: undefined };
  const e = Math.trunc(Number(end));
  if (!Number.isFinite(e) || e < 0) throw new Error("recording storage range end must be >= 0");
  return { start: s, end: Math.max(0, e) };
}

function storageError(op, objectPath, detail) {
  const err = new Error(`recording storage ${op} ${objectPath}: ${detail.message}`);
  if (detail.status !== undefined) err.status = detail.status;
  if (detail.code) err.code = detail.code;
  if (detail.status !== undefined) {
    err.transient = detail.status === 408 || detail.status === 429 || detail.status >= 500;
  } else {
    err.transient = true;
  }
  return err;
}

function sanitizer(secrets) {
  const list = secrets.filter(Boolean).map(String);
  return (text) => {
    let out = String(text ?? "");
    for (const secret of list) out = out.split(secret).join("[redacted]");
    out = out
      .replace(/https?:\/\/[^\s"'<>]+/g, "[url]")
      .replace(/AWS4-HMAC-SHA256/g, "[auth]")
      .replace(/Credential=[^,\s<]+/g, "Credential=[redacted]")
      .replace(/Signature=[0-9a-fA-F]+/g, "Signature=[redacted]")
      .replace(/\s+/g, " ")
      .trim();
    return out.slice(0, 160);
  };
}

function xmlFields(text) {
  const code = /<Code>([^<]*)<\/Code>/.exec(text);
  const message = /<Message>([^<]*)<\/Message>/.exec(text);
  return { code: code ? code[1].trim() : "", message: message ? message[1].trim() : "" };
}

export function createRecordingStorage(options = {}) {
  const { bucket, endpoint, fetch: fetchOption, now = () => new Date() } = options;
  const region = String(options.region ?? "").trim();
  const accessKey = String(options.accessKey ?? "");
  if (!bucket || !String(bucket).trim()) throw new Error("Recording storage is not set up correctly.");
  if (!accessKey) throw new Error("createRecordingStorage needs an access key");
  if (typeof endpoint !== "string" || !endpoint.trim()) throw new Error("Recording storage is not set up correctly.");
  let base;
  try {
    base = new URL(endpoint.trim());
  } catch {
    throw new Error("Recording storage is not set up correctly.");
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    throw new Error("Recording storage is not set up correctly.");
  }
  if (!region) throw new Error("createRecordingStorage needs a region");
  const secretKey = String(options.secretKey || DEFAULT_SECRET);
  const fetchImpl = fetchOption || globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new Error("createRecordingStorage needs a fetch function");
  const basePath = base.pathname.replace(/\/+$/, "");
  const scrub = sanitizer([accessKey, secretKey, endpoint]);
  const bucketSegment = rfc3986(bucket);

  function objectUrl(objectPath) {
    const parts = cleanObjectPath(objectPath);
    const path = `${basePath}/${bucketSegment}/${parts.map(rfc3986).join("/")}`;
    return { url: `${base.origin}${path}`, path };
  }

  function signedHeaders(method, urlInfo, payload, extra = {}) {
    const date = now();
    const amz = amzDate(date);
    const day = amz.slice(0, 8);
    const payloadHash = sha256hex(payload);
    const lower = {
      host: base.host,
      "x-amz-date": amz,
      "x-amz-content-sha256": payloadHash,
    };
    for (const [name, value] of Object.entries(extra)) {
      if (value !== undefined && value !== null) lower[name.toLowerCase()] = String(value).trim().replace(/\s+/g, " ");
    }
    const names = Object.keys(lower).sort();
    const canonicalHeaders = names.map((name) => `${name}:${lower[name]}\n`).join("");
    const signedNames = names.join(";");
    const canonicalRequest = [method, urlInfo.path, "", canonicalHeaders, signedNames, payloadHash].join("\n");
    const scope = `${day}/${region}/s3/aws4_request`;
    const stringToSign = ["AWS4-HMAC-SHA256", amz, scope, sha256hex(canonicalRequest)].join("\n");
    let key = hmac(`AWS4${secretKey}`, day);
    key = hmac(key, region);
    key = hmac(key, "s3");
    key = hmac(key, "aws4_request");
    const signature = hmac(key, stringToSign).toString("hex");
    return {
      ...lower,
      authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedNames}, Signature=${signature}`,
    };
  }

  async function send(method, op, objectPath, { body, contentType, range, allow = [] } = {}) {
    const urlInfo = objectUrl(objectPath);
    const payload = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(body);
    const extra = {};
    if (contentType) extra["content-type"] = contentType;
    if (range) extra.range = range;
    const headers = signedHeaders(method, urlInfo, payload, extra);
    let res;
    try {
      res = await fetchImpl(urlInfo.url, {
        method,
        headers,
        body: method === "PUT" || method === "POST" ? payload : undefined,
      });
    } catch (err) {
      throw storageError(op, objectPath, { message: `network error: ${scrub(err?.message || err)}` });
    }
    if (res.ok || allow.includes(res.status)) return res;
    let text = "";
    if (method !== "HEAD") {
      try {
        text = Buffer.from(await res.arrayBuffer()).toString("utf8");
      } catch {
        text = "";
      }
    }
    const fields = xmlFields(text);
    const pieces = [`HTTP ${res.status}`];
    if (fields.code) pieces.push(fields.code);
    const message = scrub(fields.message || (fields.code ? "" : text.slice(0, 160)));
    if (message) pieces.push(message);
    throw storageError(op, objectPath, {
      status: res.status,
      code: fields.code || undefined,
      message: pieces.join(" "),
    });
  }

  async function read(objectPath, range) {
    const { start, end } = cleanRange(range);
    if (end !== undefined && end <= start) return Buffer.alloc(0);
    const rangeHeader = start === 0 && end === undefined ? undefined : `bytes=${start}-${end === undefined ? "" : end - 1}`;
    const res = await send("GET", "read", objectPath, { range: rangeHeader, allow: [416] });
    if (res.status === 416) {
      try {
        await res.arrayBuffer();
      } catch {}
      return Buffer.alloc(0);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (rangeHeader && res.status === 200) {
      // A plain S3-style store ignored Range and sent the whole object.
      return buf.subarray(start, end === undefined ? undefined : end);
    }
    return buf;
  }

  async function save(objectPath, body, contentType) {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body ?? "");
    await send("PUT", "save", objectPath, {
      body: buf,
      contentType: contentType || "application/octet-stream",
    });
    return buf.length;
  }

  async function size(objectPath) {
    try {
      const res = await send("HEAD", "head", objectPath);
      const length = Number(res.headers.get("content-length") || 0);
      return Number.isFinite(length) ? length : 0;
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
  }

  async function exists(objectPath) {
    return (await size(objectPath)) !== null;
  }

  async function remove(objectPath) {
    try {
      await send("DELETE", "delete", objectPath);
    } catch (err) {
      if (err.status === 404) return;
      throw err;
    }
  }

  return { read, save, size, exists, delete: remove };
}

// Test/dev stand-in with the same async shape. Bodies are copied on save.
export function memoryRecordingStorage() {
  const files = new Map();
  const missing = (objectPath) => {
    const err = new Error(`recording storage read ${objectPath}: HTTP 404 NoSuchKey`);
    err.status = 404;
    err.code = "NoSuchKey";
    return err;
  };
  async function read(objectPath, range) {
    const key = cleanObjectPath(objectPath).join("/");
    const stored = files.get(key);
    if (!stored) throw missing(objectPath);
    const { start, end } = cleanRange(range);
    const stop = end === undefined ? stored.length : Math.min(end, stored.length);
    if (stop <= start) return Buffer.alloc(0);
    return Buffer.from(stored.subarray(start, stop));
  }

  async function save(objectPath, body) {
    const key = cleanObjectPath(objectPath).join("/");
    const buf = Buffer.isBuffer(body) ? Buffer.from(body) : Buffer.from(body ?? "");
    files.set(key, buf);
    return buf.length;
  }

  async function size(objectPath) {
    const key = cleanObjectPath(objectPath).join("/");
    const stored = files.get(key);
    return stored ? stored.length : null;
  }

  async function exists(objectPath) {
    return (await size(objectPath)) !== null;
  }

  async function remove(objectPath) {
    const key = cleanObjectPath(objectPath).join("/");
    files.delete(key);
  }

  return { read, save, size, exists, delete: remove };
}
