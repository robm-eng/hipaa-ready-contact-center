// Minimal RFC 6455 WebSocket server-connection helper + client, no dependencies.
// Used only by tools/softphone-proof (proof relay and fake Telnyx sender).
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME = 1024 * 1024;

function encodeFrame(opcode, payload, mask) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = data.length;
  let headerLen = 2;
  if (len >= 126 && len < 65536) headerLen += 2;
  else if (len >= 65536) headerLen += 8;
  if (mask) headerLen += 4;
  const out = Buffer.alloc(headerLen + len);
  out[0] = 0x80 | (opcode & 0x0f);
  let off = 2;
  if (len < 126) out[1] = len;
  else if (len < 65536) { out[1] = 126; out.writeUInt16BE(len, 2); off = 4; }
  else { out[1] = 127; out.writeBigUInt64BE(BigInt(len), 2); off = 10; }
  if (mask) {
    out[1] |= 0x80;
    const key = crypto.randomBytes(4);
    key.copy(out, off);
    off += 4;
    for (let i = 0; i < len; i++) out[off + i] = data[i] ^ key[i & 3];
  } else {
    data.copy(out, off);
  }
  return out;
}

export class WsConn {
  constructor(socket, { mask = false, initial = Buffer.alloc(0) } = {}) {
    this.socket = socket;
    this.mask = mask;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    this.closeSent = false;
    this.closeEmitted = false;
    this.fragOpcode = 0;
    this.fragChunks = [];
    this.listeners = { message: [], close: [], pong: [] };
    socket.on("data", (d) => this._onData(d));
    socket.on("close", () => this._finish(1006, "socket_closed"));
    socket.on("error", () => this._finish(1006, "socket_error"));
    if (initial && initial.length) queueMicrotask(() => { if (!this.closed) this._onData(initial); });
  }

  on(ev, fn) {
    (this.listeners[ev] || (this.listeners[ev] = [])).push(fn);
    return this;
  }

  _emit(ev, ...args) {
    for (const fn of this.listeners[ev] || []) {
      try { fn(...args); } catch { /* listener errors do not break transport */ }
    }
  }

  get bufferedAmount() {
    return this.socket.writableLength || 0;
  }

  _onData(chunk) {
    if (this.closed) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    try {
      while (this._parseOne()) { /* keep parsing */ }
    } catch {
      this.destroy();
    }
  }

  _parseOne() {
    const b = this.buffer;
    if (b.length < 2) return false;
    const b0 = b[0];
    const b1 = b[1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let off = 2;
    if (len === 126) {
      if (b.length < 4) return false;
      len = b.readUInt16BE(2);
      off = 4;
    } else if (len === 127) {
      if (b.length < 10) return false;
      len = Number(b.readBigUInt64BE(2));
      off = 10;
    }
    if (len > MAX_FRAME) {
      this.close(1009, "frame too large");
      return false;
    }
    let maskKey = null;
    if (masked) {
      if (b.length < off + 4) return false;
      maskKey = b.subarray(off, off + 4);
      off += 4;
    }
    if (b.length < off + len) return false;
    let payload = b.subarray(off, off + len);
    if (masked && maskKey) {
      const unmasked = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ maskKey[i & 3];
      payload = unmasked;
    }
    this.buffer = b.subarray(off + len);

    if (opcode === 0x8) { // close
      if (payload.length >= 2) {
        const code = payload.readUInt16BE(0);
        const reason = payload.subarray(2).toString("utf8");
        this._handleClose(code, reason);
      } else {
        this._handleClose(1005, "");
      }
      return false;
    }
    if (opcode === 0x9) { // ping -> pong
      this._writeFrame(0x0a, payload);
      return true;
    }
    if (opcode === 0x0a) { // pong
      this._emit("pong", payload);
      return true;
    }
    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) {
        this._emitMessage(opcode, payload);
      } else {
        this.fragOpcode = opcode;
        this.fragChunks = [payload];
      }
      return true;
    }
    if (opcode === 0x0) {
      if (!this.fragOpcode) return true;
      this.fragChunks.push(payload);
      if (fin) {
        const full = Buffer.concat(this.fragChunks);
        const op = this.fragOpcode;
        this.fragOpcode = 0;
        this.fragChunks = [];
        this._emitMessage(op, full);
      }
      return true;
    }
    return true;
  }

  _emitMessage(opcode, payload) {
    if (opcode === 0x1) this._emit("message", payload.toString("utf8"), false);
    else this._emit("message", payload, true);
  }

  _handleClose(code, reason) {
    this._closeCode = code;
    if (!this.closeSent) {
      this.closeSent = true;
      const payload = Buffer.alloc(2 + Buffer.byteLength(reason || ""));
      payload.writeUInt16BE(code >= 3000 || code === 1000 ? code : 1000, 0);
      try { this.socket.write(encodeFrame(0x8, payload, this.mask)); } catch { /* ignore */ }
    }
    this.closed = true;
    try { this.socket.end(); } catch { /* ignore */ }
    this._finish(code, reason || "");
  }

  _finish(code, reason) {
    if (!this.closed) this.closed = true;
    if (this.closeEmitted) return;
    this.closeEmitted = true;
    this._emit("close", code, reason);
    try { this.socket.destroy(); } catch { /* ignore */ }
  }

  _writeFrame(opcode, payload) {
    if (this.socket.destroyed) return false;
    try {
      this.socket.write(encodeFrame(opcode, payload, this.mask));
      return true;
    } catch {
      return false;
    }
  }

  send(data, isBinary = false) {
    if (this.closed || this.socket.destroyed) return false;
    if (isBinary) {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      return this._writeFrame(0x2, buf);
    }
    return this._writeFrame(0x1, Buffer.from(String(data), "utf8"));
  }

  sendBinary(data) { return this.send(data, true); }
  sendText(text) { return this.send(text, false); }

  ping(payload = Buffer.alloc(0)) { return this._writeFrame(0x9, payload); }

  close(code = 1000, reason = "") {
    if (this.closeSent) return;
    this.closeSent = true;
    const reasonBuf = Buffer.from(reason || "", "utf8").subarray(0, 120);
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    try { this.socket.write(encodeFrame(0x8, payload, this.mask)); } catch { /* ignore */ }
    this.closed = true;
    try { this.socket.end(); } catch { /* ignore */ }
    this._finish(code, reason || "");
  }

  destroy() {
    this._finish(1006, "destroyed");
  }
}

export function acceptUpgrade(req, socket, head, protocol = null) {
  const key = req.headers["sec-websocket-key"];
  if (!key) { socket.destroy(); return null; }
  const accept = crypto.createHash("sha1").update(key + GUID).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
    "Upgrade: websocket\r\n" +
    "Connection: Upgrade\r\n" +
    `Sec-WebSocket-Accept: ${accept}\r\n` +
    (protocol ? `Sec-WebSocket-Protocol: ${protocol}\r\n` : "") +
    "\r\n"
  );
  return new WsConn(socket, { mask: false, initial: head });
}

export function rejectUpgrade(socket, status = 401, text = "") {
  const body = Buffer.from(text || "");
  const reason = status === 401 ? "Unauthorized" : status === 404 ? "Not Found" : status === 403 ? "Forbidden" : status === 400 ? "Bad Request" : "Error";
  try {
    socket.write(
      `HTTP/1.1 ${status} ${reason}\r\n` +
      "Connection: close\r\n" +
      "Content-Type: text/plain\r\n" +
      `Content-Length: ${body.length}\r\n\r\n`
    );
    if (body.length) socket.write(body);
  } catch { /* ignore */ }
  try { socket.destroy(); } catch { /* ignore */ }
}

export function connectWs(urlStr, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const lib = u.protocol === "wss:" ? https : http;
    const key = crypto.randomBytes(16).toString("base64");
    const req = lib.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === "wss:" ? 443 : 80),
      path: u.pathname + u.search,
      method: "GET",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": key,
        "Sec-WebSocket-Version": "13",
        ...headers,
      },
    });
    let settled = false;
    req.on("upgrade", (res, socket, head) => {
      const expected = crypto.createHash("sha1").update(key + GUID).digest("base64");
      if (res.headers["sec-websocket-accept"] !== expected) {
        socket.destroy();
        if (!settled) { settled = true; reject(Object.assign(new Error("bad_ws_accept"), { statusCode: 502 })); }
        return;
      }
      if (!settled) { settled = true; const conn = new WsConn(socket, { mask: true, initial: head }); conn.protocol = res.headers["sec-websocket-protocol"] || null; resolve(conn); }
    });
    req.on("response", (res) => {
      let text = "";
      res.on("data", (d) => { if (text.length < 300) text += d.toString("utf8"); });
      res.on("end", () => {
        if (!settled) {
          settled = true;
          reject(Object.assign(new Error(`ws_rejected_${res.statusCode}`), { statusCode: res.statusCode, body: text }));
        }
      });
    });
    req.on("error", (err) => {
      if (!settled) { settled = true; reject(err); }
    });
    req.end();
  });
}

export function signEd25519(privateKey, message) {
  return crypto.sign(null, Buffer.from(message), privateKey).toString("base64");
}

export function rawPublicKeyToObject(rawB64) {
  const raw = Buffer.from(rawB64, "base64");
  if (raw.length !== 32) throw new Error("ed25519 public key must be 32 bytes");
  const der = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]);
  return crypto.createPublicKey({ key: der, format: "der", type: "spki" });
}

export function rawPublicKeyB64(keyObject) {
  const der = keyObject.export({ format: "der", type: "spki" });
  return der.subarray(der.length - 32).toString("base64");
}
