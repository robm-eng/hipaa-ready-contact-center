// Actor methods cross the Stateful Actors stub boundary: a thrown Error loses
// every property except its message (the caller gets an Error named
// ActorMethodError with no .status or .code). Known HTTP-level refusals
// (400/401/403/409/413/503) therefore travel as plain JSON values and the
// caller turns them back into errors (or an HTTP response) on its side.

export const REFUSAL_MARKER = "__centerRefusal";

export function refusalFromError(error) {
  if (!error || typeof error !== "object") return null;
  const status = Number(error.status);
  if (!Number.isInteger(status) || status < 400 || status > 599) return null;
  const code =
    typeof error.code === "string" && error.code.length > 0 ? error.code : null;
  const out = {
    [REFUSAL_MARKER]: true,
    status,
    code,
    error: String(error.message || "error"),
  };
  if (Number.isFinite(Number(error.bytes))) out.bytes = Number(error.bytes);
  if (Number.isFinite(Number(error.limit))) out.limit = Number(error.limit);
  return out;
}

export function isRefusal(value) {
  return Boolean(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      value[REFUSAL_MARKER] === true,
  );
}

export function refusalError(value) {
  const status = Number(value?.status) || 500;
  const code = typeof value?.code === "string" && value.code ? value.code : null;
  const error = new Error(String(value?.error || value?.message || "error"));
  error.status = status;
  if (code) error.code = code;
  if (Number.isFinite(Number(value?.bytes))) error.bytes = Number(value.bytes);
  if (Number.isFinite(Number(value?.limit))) error.limit = Number(value.limit);
  error.name = "CenterRefusalError";
  return error;
}

export function throwIfRefusal(value) {
  if (isRefusal(value)) throw refusalError(value);
  return value;
}

// Wrap an actor-side method so expected refusals return as values. Unexpected
// errors still throw (the platform passes their message along as
// ActorMethodError, which the front reports as 500).
export async function refusalValue(fn) {
  try {
    return await fn();
  } catch (error) {
    const refused = refusalFromError(error);
    if (refused) return refused;
    throw error;
  }
}

export function refusalResponseBody(value) {
  return {
    ok: false,
    error: String(value?.error || value?.message || "error"),
    code: typeof value?.code === "string" && value.code ? value.code : null,
  };
}

export default {
  REFUSAL_MARKER,
  refusalFromError,
  isRefusal,
  refusalError,
  throwIfRefusal,
  refusalValue,
  refusalResponseBody,
};
