// One build version per build, checked on the page's normal state refresh.
// The server inlines the same version into the page bundle through
// next.config.mjs; a page from an older build gets {reload:true} instead of
// a snapshot in a shape it may not understand.
export const PAGE_VERSION_HEADER = "x-cc-page-version";

// A literal stamped into the shipped page script so release checks can read
// the version the browser will send straight from the page bundle.
export const PAGE_VERSION_MARK_PREFIX = "cc-page-version:";

// Session storage key: the server version the page has already reloaded for.
export const PAGE_RELOAD_KEY = "cc.pageReloadVersion";

export function pageVersion(env) {
  // Read the literal process.env name at build time so Next inlines the
  // configured value into both the page bundle and the server bundle.
  const value =
    env !== undefined
      ? String(env?.NEXT_PUBLIC_BUILD_VERSION ?? "").trim()
      : String(process.env.NEXT_PUBLIC_BUILD_VERSION ?? "").trim();
  return value || "dev";
}

export function pageVersionMark() {
  // The build sets this one literal so the shipped page script carries the
  // marker straight in its text for the release checks to read.
  const configured = String(process.env.NEXT_PUBLIC_PAGE_VERSION_MARK ?? "").trim();
  if (configured) return configured;
  return `${PAGE_VERSION_MARK_PREFIX}${pageVersion()}`;
}

export function pageVersionFromHeaders(headers) {
  if (!headers) return "";
  if (typeof headers.get === "function") {
    return String(headers.get(PAGE_VERSION_HEADER) ?? "").trim();
  }
  const key = Object.keys(headers).find((name) => name.toLowerCase() === PAGE_VERSION_HEADER);
  return key ? String(headers[key] ?? "").trim() : "";
}

export function pageVersionAnswer({ header, version = pageVersion() } = {}) {
  const sent = String(header ?? "").trim();
  if (sent && sent === version) return null;
  return { reload: true, pageVersion: version };
}

// A page reloads at most once for one server version. If it still sends an
// older bundle after that reload, it carries on with the server's version
// instead of locking the person out behind the reload notice.
export function pageReloadPlan({ serverVersion, reloadedVersion } = {}) {
  const server = String(serverVersion ?? "").trim();
  const done = String(reloadedVersion ?? "").trim();
  if (server && done && server === done) {
    return { action: "work-on", serverVersion: server };
  }
  return { action: "reload", serverVersion: server };
}

export function readReloadedVersion(storage) {
  try {
    return String(storage?.getItem?.(PAGE_RELOAD_KEY) ?? "").trim();
  } catch {
    return "";
  }
}

export function markReloadedVersion(storage, version) {
  try {
    const value = String(version ?? "").trim();
    if (value) storage?.setItem?.(PAGE_RELOAD_KEY, value);
  } catch {}
}

// Auto-reload is allowed only when the page has nothing that a reload would
// lose or interrupt: no active call, no draft, and no open dialog.
export function safeToAutoReload({
  activeCall = false,
  draft = false,
  dialogOpen = false,
} = {}) {
  return !activeCall && !draft && !dialogOpen;
}
