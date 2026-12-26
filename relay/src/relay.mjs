// Plain testable half of the Edge relay: the per-room actor logic and the
// fetch() front door. index.ts wraps RelayRoom in StatefulActor and keeps the
// config cache used only by fetch(). A room never reads a secret: fetch()
// authenticates every request before it reaches the room.
import crypto from "node:crypto";
import { RelayCore } from "./core.mjs";
import { RELAY_BUILD_VERSION } from "./build-version.mjs";
import { actorClient, waitActor } from "../../lib/center/edge/actor-calls.mjs";
import { isAddressableActorId } from "../../lib/center/edge/actor-name.mjs";
import { checkWebSocketHandshake } from "../../lib/center/edge/websocket-rules.mjs";
import {
  PROTOCOL_VERSION, verifyBrowserToken, verifyControlHeaders, verifyTelnyxAddress,
} from "./contract.mjs";

export function rawPublicKeyToObject(rawB64) {
  const raw = Buffer.from(rawB64, "base64");
  if (raw.length !== 32) throw new Error("ed25519 public key must be 32 bytes");
  const der = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]);
  return crypto.createPublicKey({ key: der, format: "der", type: "spki" });
}

export function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function roomNameFromSegment(segment) {
  let room;
  try {
    room = decodeURIComponent(segment);
  } catch {
    return null;
  }
  return isAddressableActorId(room) ? room : null;
}

function malformedRoomName() {
  return json({ ok: false, error: "malformed_name" }, 400);
}

// One room's core, built synchronously with no secret read. getConfig is used
// only by background app-event delivery; control/sound/stats never wait on it.
export class RelayRoom {
  constructor(ctx, options = {}) {
    if (typeof options === "function") options = { getConfig: options };
    if (!options || typeof options !== "object") options = {};
    this.ctx = ctx;
    this.roomId = String(ctx && typeof ctx === "object" ? ctx.id : ctx);
    const log = typeof options.log === "function"
      ? options.log
      : (m) => console.log("[cc-audio-relay] " + m);
    this.getConfig = typeof options.getConfig === "function" ? options.getConfig : null;
    this.prewarmConfig = null;
    if (this.getConfig) {
      // Start the config read now, swallow errors, and let the first event use it.
      this.prewarmConfig = this._readConfig();
    }
    const coreOptions = { log };
    if (this.getConfig) coreOptions.getConfig = () => this._nextEventConfig();
    if (options.eventConfig) coreOptions.eventConfig = options.eventConfig;
    if (typeof options.fetchImpl === "function") coreOptions.fetchImpl = options.fetchImpl;
    if (typeof options.now === "function") coreOptions.now = options.now;
    if (typeof options.loadState === "function") coreOptions.loadState = options.loadState;
    if (typeof options.saveState === "function") coreOptions.saveState = options.saveState;
    this.core = new RelayCore(coreOptions);
  }

  _readConfig() {
    try {
      return Promise.resolve(this.getConfig()).then(
        (cfg) => (cfg && typeof cfg === "object" ? cfg : null),
        () => null,
      );
    } catch {
      return Promise.resolve(null);
    }
  }

  _nextEventConfig() {
    if (this.prewarmConfig) {
      const p = this.prewarmConfig;
      this.prewarmConfig = null;
      return p;
    }
    return this._readConfig();
  }

  async reserveJti(jti, exp) {
    return this.core.reserveJti(this.roomId, jti, exp);
  }

  async applyControl(body) {
    return this.core.applyControl(this.roomId, body);
  }

  async stats() {
    return this.core.roomStats(this.core.getRoom(this.roomId));
  }

  async notifyChanged() {
    return this.core.notifyChanged(this.roomId);
  }

  async webSocket(ws, req) {
    const core = this.core;
    const room = this.roomId;
    const role = req.headers.get("x-cc-role") || "";
    if (role === "telnyx") {
      const u = new URL(req.url);
      core.attachTelnyx(room, ws, { streamUrl: u.href });
      return;
    }
    if (role === "browser") {
      const raw = req.headers.get("x-cc-payload") || "";
      let payload = null;
      try {
        payload = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
      } catch {
        payload = null;
      }
      if (!payload || typeof payload.user !== "string" || typeof payload.jti !== "string") {
        try { ws.close(4003, "not_allowed"); } catch { /* ignore */ }
        return;
      }
      core.attachBrowser(room, ws, payload);
      return;
    }
    try { ws.close(4003, "not_allowed"); } catch { /* ignore */ }
  }
}

export function createEdgeHandler({ getConfig } = {}) {
  if (typeof getConfig !== "function") throw new TypeError("getConfig must be a function");
  return async function fetch(req, env) {
    const upgradeRequested = String(req.headers.get("upgrade") || "").toLowerCase() === "websocket";
    if (upgradeRequested) {
      // Platform handshake rules: only GET upgrades start a connection and
      // every forwarded header value must be printable ASCII. Refuse before
      // auth or addressing so no room is touched.
      const handshake = checkWebSocketHandshake(req);
      if (!handshake.ok) return json({ ok: false, error: handshake.error }, handshake.status);
    }
    const url = new URL(req.url);
    const path = url.pathname;
    if (req.method === "GET" && path === "/health") {
      return json({
        ok: true,
        version: PROTOCOL_VERSION,
        name: "cc-audio-relay",
        host: "edge",
        relayVersion: RELAY_BUILD_VERSION,
      });
    }
    const cfg = await getConfig(env);
    if (!cfg.secret) return json({ ok: false, error: "not_configured" }, 500);
    let pubObj = null;
    if (cfg.pub) {
      try { pubObj = rawPublicKeyToObject(cfg.pub); } catch { pubObj = null; }
    }

    const mc = path.match(/^\/v1\/rooms\/([^/]+)\/control$/);
    if (mc && req.method === "POST") {
      const room = roomNameFromSegment(mc[1]);
      if (room === null) return malformedRoomName();
      const raw = await req.text();
      const chk = verifyControlHeaders(cfg.secret, req.headers.get("x-cc-ts"), req.headers.get("x-cc-sig"), raw);
      if (!chk.ok) return json({ ok: false, error: chk.reason }, 401);
      let body;
      try { body = JSON.parse(raw || "{}"); } catch { return json({ ok: false, error: "bad_json" }, 400); }
      const out = await waitActor({
        from: "front",
        to: "room",
        binding: env?.ROOMS,
        name: room,
        method: "applyControl",
        args: [body],
      });
      return json(out.body, out.status);
    }
    const ms = path.match(/^\/v1\/rooms\/([^/]+)\/stats$/);
    if (ms && (req.method === "GET" || req.method === "POST")) {
      const room = roomNameFromSegment(ms[1]);
      if (room === null) return malformedRoomName();
      const raw = req.method === "POST" ? await req.text() : "";
      const chk = verifyControlHeaders(cfg.secret, req.headers.get("x-cc-ts"), req.headers.get("x-cc-sig"), raw);
      if (!chk.ok) return json({ ok: false, error: chk.reason }, 401);
      const stats = await waitActor({
        from: "front",
        to: "room",
        binding: env?.ROOMS,
        name: room,
        method: "stats",
        args: [],
      });
      return json(stats);
    }

    const upgrade = upgradeRequested;
    if (upgrade) {
      const mb = path.match(/^\/v1\/browser\/([^/]+)$/);
      if (mb) {
        const room = roomNameFromSegment(mb[1]);
        if (room === null) return malformedRoomName();
        const protos = String(req.headers.get("sec-websocket-protocol") || "").split(",").map((s) => s.trim()).filter(Boolean);
        const token = protos.find((x) => x !== PROTOCOL_VERSION) || "";
        if (!protos.includes(PROTOCOL_VERSION) || !token) return json({ ok: false, error: "missing_token" }, 401);
        const v = verifyBrowserToken(cfg.secret, token);
        if (!v.ok) return json({ ok: false, error: v.reason }, 401);
        if (v.payload.room !== room) return json({ ok: false, error: "room_mismatch" }, 401);
        const stub = actorClient({
          from: "front",
          to: "room",
          binding: env?.ROOMS,
          name: room,
        });
        const rj = await stub.reserveJti(v.payload.jti, v.payload.exp);
        if (!rj || !rj.ok) return json({ ok: false, error: "reused_token" }, 401);
        const headers = new Headers(req.headers);
        headers.set("x-cc-role", "browser");
        headers.set("x-cc-room", room);
        headers.set("x-cc-payload", Buffer.from(JSON.stringify(v.payload), "utf8").toString("base64url"));
        return await stub.fetch(new Request(req, { headers }));
      }
      const mt = path.match(/^\/v1\/telnyx\/([^/]+)$/);
      if (mt) {
        const room = roomNameFromSegment(mt[1]);
        if (room === null) return malformedRoomName();
        const exp = url.searchParams.get("exp");
        const k = url.searchParams.get("k");
        const addr = verifyTelnyxAddress(cfg.secret, room, exp, k);
        if (!addr.ok) return json({ ok: false, error: addr.reason }, 401);
        const ts = req.headers.get("telnyx-timestamp");
        const sig = req.headers.get("telnyx-signature-ed25519");
        if (!ts || !sig) return json({ ok: false, error: "missing_sig" }, 401);
        const tsNum = Number(ts);
        if (!Number.isFinite(tsNum) || Math.abs(Math.floor(Date.now() / 1000) - tsNum) > 300) {
          return json({ ok: false, error: "stale_ts" }, 401);
        }
        if (!pubObj) return json({ ok: false, error: "no_public_key" }, 401);
        const candidates = new Set();
        candidates.add(url.href);
        candidates.add(url.href.replace(/^https:/, "wss:").replace(/^http:/, "ws:"));
        const host = req.headers.get("host");
        if (host) candidates.add(`wss://${host}${url.pathname}${url.search}`);
        const fwdHost = req.headers.get("x-forwarded-host");
        if (fwdHost) candidates.add(`wss://${fwdHost}${url.pathname}${url.search}`);
        let ok = false;
        let sigBuf = null;
        try { sigBuf = Buffer.from(sig, "base64"); } catch { sigBuf = null; }
        if (sigBuf && sigBuf.length === 64) {
          for (const cand of candidates) {
            try {
              if (crypto.verify(null, Buffer.from(`${ts}|${cand}`), pubObj, sigBuf)) { ok = true; break; }
            } catch { /* try next */ }
          }
        }
        if (!ok) return json({ ok: false, error: "bad_sig" }, 401);
        const stub = actorClient({
          from: "front",
          to: "room",
          binding: env?.ROOMS,
          name: room,
        });
        const headers = new Headers(req.headers);
        headers.set("x-cc-role", "telnyx");
        headers.set("x-cc-room", room);
        return await stub.fetch(new Request(req, { headers }));
      }
    }
    return json({ ok: false, error: "not_found" }, 404);
  };
}
