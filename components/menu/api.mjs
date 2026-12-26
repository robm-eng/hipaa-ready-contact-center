// HTTP client for /api/menus. Keeps the server's problem list and status so
// the screen can show the core's words beside the fields.
export async function menuRequest(body = null) {
  let response;
  try {
    response = await fetch("/api/menus", {
      cache: "no-store",
      ...(body
        ? {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }
        : {}),
    });
  } catch (error) {
    throw Object.assign(new Error("Could not reach the site. Try again."), {
      status: 0,
      problems: [],
      cause: error,
    });
  }
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const message =
      typeof payload?.error === "string" && payload.error.trim()
        ? payload.error.trim()
        : "Request failed. Try again.";
    throw Object.assign(new Error(message), {
      status: response.status,
      problems: Array.isArray(payload?.problems) ? payload.problems : [],
    });
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw Object.assign(new Error("Unexpected answer from the site. Try again."), {
      status: 0,
      problems: [],
    });
  }
  return payload;
}

export function loadMenuData() {
  return menuRequest();
}

export function menuAction(body) {
  return menuRequest(body);
}
