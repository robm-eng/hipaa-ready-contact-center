export function encodeClientState(value) {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64");
}

export function decodeClientState(value) {
  if (!value || typeof value !== "string") return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64").toString("utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}
