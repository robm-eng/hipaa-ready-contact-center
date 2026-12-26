// Stateful Actors stub boundary rules (actor-namespace.js, stateful-actor.js).
//
// A stub is a Proxy over an actor instance. Methods whose names start with `_`
// are private and rejected; missing methods are unknown; methods defined on
// the base class (other than fetch) are not RPC; and a customer error crosses
// the boundary as an Error named `ActorMethodError` with only its message
// (no .status, .code, .cause or custom fields). Known runtime errors keep
// their names (ActorMethodTimeoutError, ActorFetchTimeoutError, CodecError,
// BlockConcurrencyTimeoutError, ActorOutputGateError).

const UNDER_NODE_TEST = Boolean(process.env.NODE_TEST_CONTEXT);

export const METHOD_WALL_CLOCK_DEFAULT_MS = 30_000;
export const METHOD_WALL_CLOCK_MAX_MS = 300_000;
export const ALARM_WALL_CLOCK_MS = 900_000;
export const FETCH_TIMEOUT_MS = 30_000;
export const FETCH_MAX_BODY_BYTES = 32 * 1024 * 1024;

const PRESERVED_ERROR_NAMES = new Set([
  "ActorMethodTimeoutError",
  "ActorFetchTimeoutError",
  "ActorFetchTooLargeError",
  "ActorPrivateMethodError",
  "ActorUnknownMethodError",
  "ActorNoDestroyHandlerError",
  "ActorUnknownTypeError",
  "BlockConcurrencyTimeoutError",
  "ActorOutputGateError",
  "CodecError",
]);

// Base StatefulActor methods/specials that are not auto-RPC.
const SPECIAL_METHODS = new Set(["fetch", "alarm", "webSocket", "constructor"]);

function namedError(name, message) {
  const error = new Error(message);
  error.name = name;
  return error;
}

export function actorMethodError(message) {
  return namedError("ActorMethodError", String(message ?? "actor method failed"));
}

export function actorPrivateMethodError(method) {
  return namedError(
    "ActorPrivateMethodError",
    `actor method ${method} is private (starts with _) and is not RPC-callable`,
  );
}

export function actorUnknownMethodError(method) {
  return namedError("ActorUnknownMethodError", `actor has no method ${method}`);
}

export function actorMethodTimeoutError(method, ms) {
  return namedError(
    "ActorMethodTimeoutError",
    `RPC method ${method} exceeded its ${ms}ms wall-clock budget.`,
  );
}

export function actorFetchTimeoutError(name, id, ms) {
  return namedError(
    "ActorFetchTimeoutError",
    `fetch() on actor/${name ?? id} exceeded its ${ms}ms wall-clock budget.`,
  );
}

export function actorFetchTooLargeError(bytes, limit = FETCH_MAX_BODY_BYTES) {
  return namedError(
    "ActorFetchTooLargeError",
    `fetch() answer exceeded the ${limit}-byte limit (${bytes} bytes)`,
  );
}

export function actorNoFetchHandlerResponse() {
  return new Response(JSON.stringify({ error: "no_fetch_handler" }), {
    status: 404,
    headers: { "content-type": "application/json" },
  });
}

// Rebuild an error as the caller sees it across the stub boundary: name and
// message only, every other property dropped.
export function flattenActorError(error) {
  if (error && typeof error === "object" && PRESERVED_ERROR_NAMES.has(error.name)) {
    return namedError(error.name, error.message);
  }
  if (error && typeof error === "object" && typeof error.message === "string") {
    return actorMethodError(error.message);
  }
  return actorMethodError(String(error ?? "actor method failed"));
}

async function rebuildRequest(request) {
  const headers = new Headers(request.headers);
  let body = null;
  if (request.body !== null && request.body !== undefined) {
    const buffer = await request.arrayBuffer();
    if (buffer.byteLength > 0) body = buffer;
  }
  return new Request(request.url, {
    method: request.method,
    headers,
    ...(body !== null ? { body } : {}),
  });
}

// Build a stub with the platform dispatch rules over a target actor object.
// fetch(req) runs under a 30 s wall-clock budget (handler plus response body),
// unless unencoded text/event-stream, and its answer is capped at 32 MiB.
export function createActorStub(
  target,
  {
    methods = null,
    fetch = null,
    fetchTimeoutMs = FETCH_TIMEOUT_MS,
    maxFetchBodyBytes = FETCH_MAX_BODY_BYTES,
  } = {},
) {
  const known = Array.isArray(methods) || methods instanceof Set ? new Set(methods) : null;
  return new Proxy(
    {},
    {
      get(_obj, prop) {
        if (typeof prop !== "string") return undefined;
        if (prop === "then") return undefined;
        if (prop === "fetch") {
          const explicit = typeof fetch === "function" ? fetch : null;
          const member = typeof target?.fetch === "function" ? target.fetch : null;
          if (!explicit && !member) return async () => actorNoFetchHandlerResponse();
          return async (request) => {
            let timer = null;
            const deadline = new Promise((_, reject) => {
              timer = setTimeout(() => {
                timer = null;
                reject(actorFetchTimeoutError("actor", null, Number(fetchTimeoutMs)));
              }, Math.max(0, Number(fetchTimeoutMs)));
              if (!UNDER_NODE_TEST && typeof timer?.unref === "function") timer.unref();
            });
            const work = (async () => {
              const rebuilt = await rebuildRequest(request);
              let response;
              if (explicit) response = await explicit.call(target, rebuilt);
              else response = await member.call(target, rebuilt);
              if (!(response instanceof Response)) {
                throw new Error("fetch handler must return a Response");
              }
              const contentType = String(response.headers.get("content-type") || "").toLowerCase();
              const encoding = response.headers.get("content-encoding");
              if (contentType.startsWith("text/event-stream") && !encoding) {
                const headers = new Headers(response.headers);
                headers.delete("content-length");
                return new Response(response.body, {
                  status: response.status,
                  statusText: response.statusText,
                  headers,
                });
              }
              if ([204, 205, 304].includes(response.status)) {
                return new Response(null, {
                  status: response.status,
                  statusText: response.statusText,
                  headers: response.headers,
                });
              }
              const declared = Number(response.headers.get("content-length"));
              if (Number.isFinite(declared) && declared > maxFetchBodyBytes) {
                throw actorFetchTooLargeError(declared, maxFetchBodyBytes);
              }
              const body = await response.arrayBuffer();
              if (body.byteLength > maxFetchBodyBytes) {
                throw actorFetchTooLargeError(body.byteLength, maxFetchBodyBytes);
              }
              return new Response(body, {
                status: response.status,
                statusText: response.statusText,
                headers: response.headers,
              });
            })();
            try {
              return await Promise.race([work, deadline]);
            } catch (error) {
              throw flattenActorError(error);
            } finally {
              if (timer !== null) clearTimeout(timer);
            }
          };
        }
        if (prop.startsWith("_")) {
          return () => Promise.reject(actorPrivateMethodError(prop));
        }
        if (known && !known.has(prop) && !SPECIAL_METHODS.has(prop)) {
          return () => Promise.reject(actorUnknownMethodError(prop));
        }
        const value = target?.[prop];
        if (typeof value !== "function") {
          return () => Promise.reject(actorUnknownMethodError(prop));
        }
        return (...args) => {
          let result;
          try {
            result = value.apply(target, args);
          } catch (error) {
            return Promise.reject(flattenActorError(error));
          }
          return Promise.resolve(result).catch((error) => {
            throw flattenActorError(error);
          });
        };
      },
    },
  );
}

export default {
  METHOD_WALL_CLOCK_DEFAULT_MS,
  METHOD_WALL_CLOCK_MAX_MS,
  ALARM_WALL_CLOCK_MS,
  FETCH_TIMEOUT_MS,
  FETCH_MAX_BODY_BYTES,
  actorMethodError,
  actorPrivateMethodError,
  actorUnknownMethodError,
  actorMethodTimeoutError,
  actorFetchTimeoutError,
  actorFetchTooLargeError,
  actorNoFetchHandlerResponse,
  flattenActorError,
  createActorStub,
};
