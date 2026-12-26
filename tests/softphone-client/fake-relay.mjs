// Small fake softphone relay for the browser suite. It implements the
// contract subset the browser needs: static modules + harness page, token
// issue (HMAC token with jti used once), presence with one active tab,
// RFC6455 WebSocket with the ["ccv1", token] subprotocol, PCMU media frames
// in/out, application ping/pong, mute records, close codes 4000/4001/4003,
// one socket per room+user (closing the first with 4001), a paced tone
// sender for playback checks, and test controls (drop, bye, state).

import http from "node:http";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { encodePcmu } from "../../lib/softphone-client/pcmu.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const USER = { id: "maya", name: "Maya Chen" };
const MAX_STORED_FRAMES = 6000;

function hmac(secret, text) {
  return crypto.createHmac("sha256", secret).update(text).digest();
}

function keyOf(room, user = USER.id) {
  return `${room}|${user}`;
}

function encodeWsFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | (opcode & 0x0f);
  return Buffer.concat([header, payload]);
}

function mimeFor(file) {
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".js") || file.endsWith(".mjs")) return "text/javascript; charset=utf-8";
  if (file.endsWith(".css")) return "text/css; charset=utf-8";
  if (file.endsWith(".wav")) return "audio/wav";
  return "application/octet-stream";
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2_000_000) throw new Error("body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

export async function startFakeRelay(options = {}) {
  const secret = options.secret || crypto.randomBytes(24).toString("hex");
  const state = {
    connections: [],
    tokens: new Map(),
    tokenRequests: [],
    presence: { activeTab: null, log: [] },
    tones: new Map(),
    rejected: [],
    tokenFailures: 0,
    connSeq: 0,
  };
  const live = new Map();
  const upgradedSockets = new Set();

  // ---- WebSocket plumbing -------------------------------------------------

  function rawSend(conn, opcode, payload) {
    const socket = conn.socket;
    if (!socket || socket.destroyed || !socket.writable) return false;
    try {
      socket.write(encodeWsFrame(opcode, payload));
      return true;
    } catch {
      return false;
    }
  }

  function sendText(conn, value) {
    return rawSend(conn, 0x1, Buffer.from(JSON.stringify(value), "utf8"));
  }

  function sendCloseFrame(conn, code, reason = "") {
    const r = Buffer.from(reason, "utf8");
    const payload = Buffer.alloc(2 + r.length);
    payload.writeUInt16BE(code & 0xffff, 0);
    r.copy(payload, 2);
    rawSend(conn, 0x8, payload);
  }

  function finalize(conn, closeCode) {
    if (conn.closedAt) return;
    conn.closedAt = Date.now();
    conn.closeCode = conn.closeSentCode != null ? conn.closeSentCode : closeCode;
    if (live.get(keyOf(conn.room, conn.user)) === conn) {
      live.delete(keyOf(conn.room, conn.user));
    }
    conn.socket = null;
  }

  function closeConn(conn, code, reason = "") {
    if (!conn || conn.closedAt) return;
    if (conn.closeSentCode == null) {
      conn.closeSentCode = code;
      sendCloseFrame(conn, code, reason);
      const timer = setTimeout(() => {
        try {
          conn.socket?.destroy();
        } catch {}
      }, 500);
      timer.unref?.();
    }
  }

  function dropConn(conn) {
    if (!conn || conn.closedAt) return;
    try {
      conn.socket?.destroy();
    } catch {}
  }

  function handleText(conn, text) {
    const at = Date.now();
    let msg = null;
    try {
      msg = JSON.parse(text);
    } catch {
      conn.badText = (conn.badText || 0) + 1;
      return;
    }
    conn.texts.push({ at, msg });
    if (msg && msg.t === "ping") {
      conn.pings += 1;
      sendText(conn, { t: "pong", at: msg.at });
    }
  }

  function handleBinary(conn, payload) {
    const at = Date.now();
    if (payload.length !== 168) {
      conn.badFrames += 1;
      return;
    }
    conn.frameCount += 1;
    const type = payload[0];
    const flags = payload[1];
    const seq = payload.readUInt16BE(2);
    const clockMs = payload.readUInt32BE(4);
    if (type !== 1 || flags !== 0) conn.badHeaders += 1;
    if (conn.frames.length < MAX_STORED_FRAMES) {
      conn.frames.push({
        at,
        type,
        flags,
        seq,
        clockMs,
        payload: payload.subarray(8).toString("base64"),
      });
    }
  }

  function handleFrame(conn, opcode, payload) {
    if (opcode === 0x8) {
      let code = 1005;
      if (payload.length >= 2) code = payload.readUInt16BE(0);
      if (conn.closeSentCode == null) sendCloseFrame(conn, code);
      const socket = conn.socket;
      finalize(conn, code);
      try {
        socket?.end();
      } catch {}
      const timer = setTimeout(() => {
        try {
          socket?.destroy();
        } catch {}
      }, 100);
      timer.unref?.();
      return;
    }
    if (opcode === 0x9) {
      rawSend(conn, 0xa, payload);
      return;
    }
    if (opcode === 0xa) return;
    if (opcode === 0x1) {
      handleText(conn, payload.toString("utf8"));
      return;
    }
    if (opcode === 0x2) {
      handleBinary(conn, payload);
    }
  }

  function onData(conn, chunk) {
    conn.buf = conn.buf.length ? Buffer.concat([conn.buf, chunk]) : chunk;
    for (;;) {
      if (conn.buf.length < 2) return;
      const b0 = conn.buf[0];
      const b1 = conn.buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (conn.buf.length < 4) return;
        len = conn.buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (conn.buf.length < 10) return;
        len = Number(conn.buf.readBigUInt64BE(2));
        offset = 10;
      }
      let mask = null;
      if (masked) {
        if (conn.buf.length < offset + 4) return;
        mask = conn.buf.subarray(offset, offset + 4);
        offset += 4;
      }
      if (conn.buf.length < offset + len) return;
      const payload = Buffer.from(conn.buf.subarray(offset, offset + len));
      conn.buf = conn.buf.subarray(offset + len);
      if (masked) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      handleFrame(conn, opcode, payload);
    }
  }

  function verifyToken(token, room) {
    if (typeof token !== "string" || token.length === 0) {
      return { ok: false, reason: "missing_token" };
    }
    const dot = token.indexOf(".");
    if (dot <= 0 || dot !== token.lastIndexOf(".")) {
      return { ok: false, reason: "bad_token" };
    }
    const first = token.slice(0, dot);
    const sigPart = token.slice(dot + 1);
    const expected = hmac(secret, "browser|" + first);
    let got;
    try {
      got = Buffer.from(sigPart, "base64url");
    } catch {
      return { ok: false, reason: "bad_signature" };
    }
    if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) {
      return { ok: false, reason: "bad_signature" };
    }
    let payload;
    try {
      payload = JSON.parse(Buffer.from(first, "base64url").toString("utf8"));
    } catch {
      return { ok: false, reason: "bad_payload" };
    }
    if (!payload || payload.room !== room) return { ok: false, reason: "room_mismatch" };
    if (!(payload.exp > Date.now() / 1000)) return { ok: false, reason: "expired" };
    const record = state.tokens.get(payload.jti);
    if (!record) return { ok: false, reason: "unknown_jti" };
    if (record.usedAt) return { ok: false, reason: "jti_reused" };
    return { ok: true, payload, record };
  }

  function onUpgrade(req, socket, head) {
    let url;
    try {
      url = new URL(req.url, "http://127.0.0.1");
    } catch {
      socket.destroy();
      return;
    }
    const match = /^\/v1\/browser\/([^/]+)$/.exec(url.pathname);
    if (!match) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const room = decodeURIComponent(match[1]);
    const protocols = String(req.headers["sec-websocket-protocol"] || "")
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    const key = req.headers["sec-websocket-key"];
    if (!key || protocols[0] !== "ccv1" || protocols.length < 2) {
      state.rejected.push({ at: Date.now(), room, reason: "bad_protocol", protocols: protocols.length });
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const token = protocols[1];
    const verified = verifyToken(token, room);
    if (!verified.ok) {
      state.rejected.push({ at: Date.now(), room, reason: verified.reason });
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    verified.record.usedAt = Date.now();
    upgradedSockets.add(socket);
    socket.on("close", () => upgradedSockets.delete(socket));

    const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n` +
        "Sec-WebSocket-Protocol: ccv1\r\n\r\n",
    );

    const conn = {
      id: ++state.connSeq,
      room,
      user: verified.payload.user || USER.id,
      userName: verified.payload.name || USER.name,
      tab: verified.payload.tab || "",
      jti: verified.payload.jti,
      tokenProtocols: protocols,
      openedAt: Date.now(),
      closedAt: null,
      closeCode: null,
      closeSentCode: null,
      texts: [],
      frames: [],
      frameCount: 0,
      badFrames: 0,
      badHeaders: 0,
      badText: 0,
      pings: 0,
      toneSeq: 0,
      buf: Buffer.alloc(0),
      socket,
    };
    state.connections.push(conn);

    const existing = live.get(keyOf(conn.room, conn.user));
    if (existing && existing !== conn) {
      // Second socket for the same user in the room: take over the first.
      closeConn(existing, 4001, "taken_over");
    }
    live.set(keyOf(conn.room, conn.user), conn);

    socket.on("data", (chunk) => {
      if (conn.closedAt) return;
      try {
        onData(conn, chunk);
      } catch {
        dropConn(conn);
      }
    });
    socket.on("close", () => finalize(conn, 1006));
    socket.on("error", () => finalize(conn, 1006));
    if (head && head.length) onData(conn, head);
  }

  // ---- Tone sender (relay -> browser playback check) -----------------------

  function stopTone(room) {
    const rec = state.tones.get(room);
    if (!rec) return;
    if (rec.timer) clearInterval(rec.timer);
    if (rec.stopTimer) clearTimeout(rec.stopTimer);
    rec.endedAt = Date.now();
    state.tones.delete(room);
    state.toneHistory = state.toneHistory || [];
    state.toneHistory.push({
      room: rec.room,
      freq: rec.freq,
      sent: rec.sent,
      startedAt: rec.startedAt,
      endedAt: rec.endedAt,
    });
  }

  function startTone({ room, freq = 440, durationMs = 1500, amplitude = 0.45 }) {
    stopTone(room);
    const rec = {
      room,
      freq,
      amplitude,
      startedAt: Date.now(),
      endedAt: null,
      sent: 0,
      timer: null,
      stopTimer: null,
    };
    rec.timer = setInterval(() => {
      const conn = live.get(keyOf(room, USER.id));
      if (!conn || !conn.socket) return;
      const n = 160;
      const samples = new Float32Array(n);
      const step = (2 * Math.PI * freq) / 8000;
      const base = rec.sent * n;
      for (let i = 0; i < n; i++) samples[i] = Math.sin((base + i) * step) * amplitude;
      const payload = Buffer.from(encodePcmu(samples));
      const frame = Buffer.alloc(168);
      frame[0] = 1;
      frame[1] = 0;
      frame.writeUInt16BE(rec.sent & 0xffff, 2);
      frame.writeUInt32BE(Date.now() >>> 0, 4);
      payload.copy(frame, 8);
      rawSend(conn, 0x2, frame);
      rec.sent += 1;
    }, 20);
    if (durationMs > 0) {
      rec.stopTimer = setTimeout(() => stopTone(room), durationMs);
    }
    state.tones.set(room, rec);
    return rec;
  }

  // ---- HTTP -----------------------------------------------------------------

  const server = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, "http://127.0.0.1");
    } catch {
      sendJson(res, 400, { error: "bad_url" });
      return;
    }
    const pathname = url.pathname;
    const method = req.method || "GET";

    try {
      if (method === "POST" && pathname === "/api/softphone/token") {
        const body = JSON.parse((await readBody(req)) || "{}");
        if (!body.callId || !body.tab || !body.agentId) {
          state.tokenRequests.push({ at: Date.now(), callId: body.callId, tab: body.tab, agentId: body.agentId, status: 400 });
          sendJson(res, 400, { error: "bad_request" });
          return;
        }
        if (state.tokenFailures > 0) {
          state.tokenFailures -= 1;
          state.tokenRequests.push({ at: Date.now(), callId: body.callId, tab: body.tab, agentId: body.agentId, status: 503 });
          sendJson(res, 503, { error: "token_unavailable" });
          return;
        }
        const jti = crypto.randomUUID();
        const exp = Math.floor(Date.now() / 1000) + 60;
        const payload = {
          room: body.callId,
          user: USER.id,
          name: USER.name,
          tab: body.tab,
          exp,
          jti,
        };
        const first = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
        const token = `${first}.${hmac(secret, "browser|" + first).toString("base64url")}`;
        const record = {
          jti,
          room: body.callId,
          user: USER.id,
          name: USER.name,
          tab: body.tab,
          exp,
          issuedAt: Date.now(),
          usedAt: null,
        };
        state.tokens.set(jti, record);
        state.tokenRequests.push({ at: Date.now(), callId: body.callId, tab: body.tab, agentId: body.agentId, jti, status: 200 });
        const port = server.address().port;
        sendJson(res, 200, {
          url: `ws://127.0.0.1:${port}/v1/browser/${encodeURIComponent(body.callId)}`,
          token,
          room: body.callId,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/softphone/presence") {
        const body = JSON.parse((await readBody(req)) || "{}");
        if (
          !body ||
          typeof body.tab !== "string" ||
          !body.tab ||
          typeof body.agentId !== "string" ||
          !body.agentId
        ) {
          sendJson(res, 400, { error: "bad_request" });
          return;
        }
        const now = Date.now();
        let active = true;
        let reason = null;
        if (state.presence.activeTab && state.presence.activeTab !== body.tab && !body.takeover) {
          active = false;
          reason = "other_tab";
        } else {
          state.presence.activeTab = body.tab;
        }
        state.presence.log.push({
          at: now,
          tab: body.tab,
          agentId: body.agentId,
          ready: Boolean(body.ready),
          mic: body.mic || "prompt",
          takeover: Boolean(body.takeover),
          active,
        });
        sendJson(res, 200, active ? { active: true } : { active: false, reason });
        return;
      }

      if (pathname === "/__test/state" && method === "GET") {
        sendJson(res, 200, {
          port: server.address().port,
          now: Date.now(),
          tokens: [...state.tokens.values()],
          tokenRequests: state.tokenRequests,
          connections: state.connections.map((c) => ({
            id: c.id,
            room: c.room,
            user: c.user,
            tab: c.tab,
            jti: c.jti,
            tokenProtocols: c.tokenProtocols,
            openedAt: c.openedAt,
            closedAt: c.closedAt,
            closeCode: c.closeCode,
            texts: c.texts,
            frames: c.frames,
            frameCount: c.frameCount,
            badFrames: c.badFrames,
            badHeaders: c.badHeaders,
            pings: c.pings,
          })),
          presence: state.presence,
          tones: state.toneHistory || [],
          activeTones: [...state.tones.values()].map((t) => ({
            room: t.room,
            freq: t.freq,
            sent: t.sent,
            startedAt: t.startedAt,
          })),
          rejected: state.rejected,
        });
        return;
      }

      if (method === "POST" && pathname.startsWith("/__test/")) {
        const body = JSON.parse((await readBody(req)) || "{}");
        const action = pathname.slice("/__test/".length);
        if (action === "reset") {
          for (const conn of live.values()) dropConn(conn);
          for (const room of [...state.tones.keys()]) stopTone(room);
          live.clear();
          state.connections = [];
          state.tokens.clear();
          state.tokenRequests = [];
          state.presence = { activeTab: null, log: [] };
          state.tones.clear();
          state.toneHistory = [];
          state.rejected = [];
          state.tokenFailures = 0;
          sendJson(res, 200, { ok: true });
          return;
        }
        if (action === "drop") {
          const conn = live.get(keyOf(body.room, body.user || USER.id));
          if (conn) dropConn(conn);
          sendJson(res, 200, { dropped: conn ? 1 : 0 });
          return;
        }
        if (action === "close") {
          const conn = live.get(keyOf(body.room, body.user || USER.id));
          if (conn) closeConn(conn, body.code || 4000, body.reason || "");
          sendJson(res, 200, { closed: conn ? 1 : 0 });
          return;
        }
        if (action === "tone") {
          const rec = startTone(body);
          sendJson(res, 200, { ok: true, room: rec.room, freq: rec.freq });
          return;
        }
        if (action === "stop-tone") {
          stopTone(body.room);
          sendJson(res, 200, { ok: true });
          return;
        }
        if (action === "bye") {
          const conn = live.get(keyOf(body.room, body.user || USER.id));
          const sent = conn ? sendText(conn, { t: "bye", reason: body.reason || "ended" }) : false;
          sendJson(res, 200, { sent: Boolean(sent) });
          return;
        }
        if (action === "relay-state") {
          const conn = live.get(keyOf(body.room, body.user || USER.id));
          const sent = conn
            ? sendText(conn, {
                t: "state",
                caller: body.caller || "connected",
                mode: body.mode || "talk",
                peers: body.peers || [],
              })
            : false;
          sendJson(res, 200, { sent: Boolean(sent) });
          return;
        }
        if (action === "fail-token") {
          state.tokenFailures = Number(body.count) || 0;
          sendJson(res, 200, { ok: true });
          return;
        }
        sendJson(res, 404, { error: "unknown_action" });
        return;
      }

      if (method === "GET" && pathname === "/harness.html") {
        const data = await readFile(path.join(HERE, "harness.html"));
        res.writeHead(200, { "content-type": mimeFor("harness.html"), "cache-control": "no-store" });
        res.end(data);
        return;
      }
      if (method === "GET" && pathname.startsWith("/softphone/")) {
        const file = path.resolve(ROOT, "public", "." + pathname);
        if (!file.startsWith(path.join(ROOT, "public", "softphone") + path.sep)) {
          sendJson(res, 404, { error: "not_found" });
          return;
        }
        const data = await readFile(file);
        res.writeHead(200, { "content-type": mimeFor(file), "cache-control": "no-store" });
        res.end(data);
        return;
      }
      if (method === "GET" && pathname.startsWith("/lib/softphone-client/")) {
        const file = path.resolve(ROOT, "." + pathname);
        if (!file.startsWith(path.join(ROOT, "lib", "softphone-client") + path.sep)) {
          sendJson(res, 404, { error: "not_found" });
          return;
        }
        const data = await readFile(file);
        res.writeHead(200, { "content-type": mimeFor(file), "cache-control": "no-store" });
        res.end(data);
        return;
      }
      if (pathname === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }
      sendJson(res, 404, { error: "not_found" });
    } catch (error) {
      sendJson(res, 500, { error: "fake_relay_error", detail: String(error?.message || error) });
    }
  });

  server.on("upgrade", onUpgrade);

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  async function close() {
    for (const room of [...state.tones.keys()]) stopTone(room);
    for (const conn of live.values()) dropConn(conn);
    live.clear();
    for (const socket of upgradedSockets) {
      try {
        socket.destroy();
      } catch {}
    }
    upgradedSockets.clear();
    await new Promise((resolve) => {
      server.close(resolve);
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
    });
  }

  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    wsOrigin: `ws://127.0.0.1:${port}`,
    close,
  };
}
