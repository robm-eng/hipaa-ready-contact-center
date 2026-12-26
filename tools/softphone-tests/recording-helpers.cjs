// Shared call-recording helpers (used by t-delay and t-staff-trial).
// Small Telnyx API wrapper, echo-free caller-leg record_start, and
// fetch + download + delete of our own recording (never touches others).
"use strict";
const config = require("./config.cjs");
const { selectOurRecording } = require("./delay-lib.cjs");

async function api(ctx, method, pathName, body = null) {
  if (ctx.local) {
    const res = await fetch(ctx.fakeTelnyxUrl + "/v2" + pathName, {
      method,
      headers: { Accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000),
      cache: "no-store",
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}
    if (!res.ok) {
      let code = null;
      try {
        const j = text ? JSON.parse(text) : null;
        code = j?.errors?.[0]?.code || j?.errors?.[0]?.title || null;
      } catch {}
      const err = new Error(`local Telnyx ${method} ${pathName.split("?")[0]} failed status ${res.status}${code ? " code " + code : ""}`);
      err.status = res.status;
      err.code = code ? String(code).slice(0, 80) : null;
      throw err;
    }
    return json || {};
  }
  const liveOps = require("./live/live-ops.cjs");
  return liveOps.telnyx(method, pathName, body, { timeoutMs: 45000 });
}

function errInfo(e) {
  const status = Number.isInteger(e?.status) ? e.status : null;
  const raw = e?.code || e?.detail || null;
  return { status, code: raw ? String(raw).slice(0, 80) : null };
}

function statusDetail(info) {
  if (!info) return "no result";
  if (info.ok) return "status=200";
  return `status=${info.status ?? "network"}${info.code ? " code=" + info.code : ""}`;
}

// Starts recording on ONE leg we placed ourselves (dual-channel WAV, no beep).
async function startCallerRecording(ctx, ccid, { timeoutMs = 8000 } = {}) {
  if (process.env.TRIAL_SKIP_CALLER_RECORDING === "1") return { ok: false, status: null, code: "skipped" };
  const deadline = Date.now() + timeoutMs;
  let info = { ok: false, status: null, code: null };
  while (Date.now() < deadline) {
    try {
      const sentAt = Date.now();
      await api(ctx, "POST", `/calls/${encodeURIComponent(ccid)}/actions/record_start`, {
        format: "wav",
        channels: "dual",
        play_beep: false,
      });
      return { ok: true, status: 200, code: null, sentAt, at: Date.now() };
    } catch (e) {
      const ei = errInfo(e);
      info = { ok: false, status: ei.status, code: ei.code };
      await config.sleep(250);
    }
  }
  return info;
}

// Polls our own recording for this call, downloads the WAV, deletes it at
// Telnyx, and verifies other recordings on the call were left alone.
async function fetchAndDeleteRecording(ctx, ccid, startedAtMs) {
  const deadline = Date.now() + 20000;
  let recMeta = null;
  let otherIds = [];
  while (Date.now() < deadline) {
    try {
      const out = await api(ctx, "GET", `/recordings?filter[call_control_id]=${encodeURIComponent(ccid)}&page[size]=10`);
      const rows = Array.isArray(out?.data) ? out.data : [];
      const row = selectOurRecording(rows, { ccid, startedAtMs });
      if (row && row.id) {
        recMeta = row;
        otherIds = rows.filter((r) => r && r.id && r.id !== row.id).map((r) => r.id);
        if (row.status === "completed" || row.download_urls?.wav) break;
      }
    } catch {}
    await config.sleep(ctx.local ? 150 : 1000);
  }
  if (!recMeta) return { ok: false, error: "no recording found for this call", deleted: false, verifiedGone: false, othersKept: false };
  const url = recMeta.download_urls?.wav || null;
  if (!url) return { ok: false, error: "our recording has no wav download url", deleted: false, verifiedGone: false, meta: recMeta };
  let buf = null;
  // The live voice app now keeps its recordings in our own bucket, so our test
  // recording lands there too: read it there and remove the file afterwards.
  const own = /^s3:\/\/cc-recordings-example\/([^?]+)/.exec(url);
  let s3 = null;
  if (own) {
    const { makeS3 } = await import("./recording-s3.mjs");
    s3 = makeS3({ endpoint: "https://us-central-1.telnyxcloudstorage.com", region: "us-central-1", key: process.env.TELNYX_API_KEY });
  }
  try {
    if (own) {
      buf = Buffer.from((await s3.getObject("cc-recordings-example", own[1])).body);
      await s3.deleteObject("cc-recordings-example", own[1]);
      if ((await s3.headObject("cc-recordings-example", own[1])).exists) throw new Error("file still in our bucket");
    }
    const res = own ? null : await fetch(url, { signal: AbortSignal.timeout(45000), cache: "no-store" });
    if (res && !res.ok) throw new Error("download status " + res.status);
    if (res) buf = Buffer.from(await res.arrayBuffer());
  } catch (error) {
    try {
      await api(ctx, "DELETE", `/recordings/${encodeURIComponent(recMeta.id)}`);
    } catch {}
    return { ok: false, error: "download failed: " + String(error.message || error).slice(0, 120), deleted: false, verifiedGone: false, meta: recMeta };
  }
  let deleted = false;
  try {
    await api(ctx, "DELETE", `/recordings/${encodeURIComponent(recMeta.id)}`);
    deleted = true;
  } catch {}
  let verifiedGone = false;
  let othersKept = false;
  if (deleted) {
    const verifyDeadline = Date.now() + 10000;
    while (Date.now() < verifyDeadline) {
      try {
        const out = await api(ctx, "GET", `/recordings?filter[call_control_id]=${encodeURIComponent(ccid)}&page[size]=10`);
        const rows = Array.isArray(out?.data) ? out.data : [];
        if (!rows.some((r) => r && r.id === recMeta.id)) {
          verifiedGone = true;
          othersKept = otherIds.every((id) => rows.some((r) => r && r.id === id));
          break;
        }
      } catch (e) {
        if (e.status === 404) {
          verifiedGone = true;
          othersKept = true;
          break;
        }
      }
      await config.sleep(ctx.local ? 100 : 500);
    }
  }
  return { ok: true, buffer: buf, deleted, verifiedGone, othersKept, otherIds, meta: recMeta };
}

module.exports = { api, errInfo, statusDetail, startCallerRecording, fetchAndDeleteRecording };
