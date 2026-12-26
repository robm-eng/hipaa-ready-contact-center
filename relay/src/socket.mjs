// Small WebSocket and message helpers shared by relay modules.
export function isOpen(ws) {
  if (!ws) return false;
  if (typeof ws.closed === "boolean") return !ws.closed;
  return ws.readyState === 1;
}

export function sendText(ws, text) {
  if (!isOpen(ws)) return false;
  try { ws.send(text); return true; } catch { return false; }
}

export function sendBinary(ws, buf) {
  if (!isOpen(ws)) return false;
  try { ws.send(buf, { binary: true }); return true; } catch { return false; }
}

export function closeWs(ws, code, reason) {
  if (!ws) return;
  try { ws.close(code, reason || ""); } catch { try { ws.terminate ? ws.terminate() : ws.destroy(); } catch { /* ignore */ } }
}

export function header(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === "function") return headers.get(name) ?? undefined;
  return headers[name] ?? headers[name.toLowerCase()];
}

export function rawToBuffer(raw) {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  if (ArrayBuffer.isView(raw)) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  return Buffer.from(String(raw), "utf8");
}

export function textOfMessage(data, isBinary) {
  if (isBinary) return null;
  if (typeof data === "string") return data;
  return rawToBuffer(data).toString("utf8");
}
