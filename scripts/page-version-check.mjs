// Shared reads for the release checks that compare the build version the
// page carries (meta tag and shipped script files) with /api/state's.
export const PAGE_VERSION_HEADER = "x-cc-page-version";
export const SCRIPT_MARKER_PREFIX = "cc-page-version:";

export const VERSION_WAY_BACK =
  "Rebuild and ship the site with scripts/pack-site.sh <commit> <folder> (it writes build-version.txt and embeds that one version in the page and the server), or remove build-version.txt and leave CC_BUILD_VERSION unset so both sides use dev; then reload the page.";

export function pageVersionFromHtml(html) {
  if (typeof html !== "string") return null;
  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = match[0];
    if (!/\bname=["']x-cc-page-version["']/i.test(tag)) continue;
    const content = tag.match(/\bcontent=["']([^"']*)["']/i);
    return content ? content[1] : "";
  }
  return null;
}

export function scriptUrlsFromHtml(html, baseUrl = "") {
  if (typeof html !== "string") return [];
  const urls = new Set();
  let origin = "";
  if (baseUrl) {
    try {
      origin = new URL(baseUrl).origin;
    } catch {
      origin = "";
    }
  }
  for (const match of html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)) {
    const raw = String(match[1] ?? "").trim();
    if (!raw) continue;
    try {
      if (origin) {
        const resolved = new URL(raw, `${origin}/`);
        if (resolved.origin !== origin) continue;
        urls.add(resolved.href);
      } else {
        urls.add(raw);
      }
    } catch {
      /* ignore malformed script addresses */
    }
  }
  return [...urls];
}

export function pageVersionFromScript(text) {
  if (typeof text !== "string") return null;
  const match = /cc-page-version:([A-Za-z0-9._-]+)/.exec(text);
  return match ? match[1] : null;
}

function textVersion(version) {
  const value = String(version ?? "").trim();
  return value || "(empty)";
}

export function pageVersionsFromScripts(texts) {
  const versions = [];
  for (const text of Array.isArray(texts) ? texts : [texts]) {
    const version = pageVersionFromScript(text);
    if (version !== null && !versions.includes(version)) versions.push(version);
  }
  return versions;
}

// Compares the page version sources (the home page meta tag, the shipped
// script files, and /api/state's reply header). Returns problem entries for
// any source that is missing or disagrees with /api/state's version.
export function comparePageVersions({ htmlVersion, scriptVersion, scriptVersions, stateVersion }) {
  const problems = [];
  const state = String(stateVersion ?? "").trim();
  const scripts =
    scriptVersions !== undefined
      ? (Array.isArray(scriptVersions) ? scriptVersions : [scriptVersions]).filter(
          (value) => value !== null && value !== undefined && String(value).trim() !== "",
        )
      : scriptVersion === null || scriptVersion === undefined || String(scriptVersion).trim() === ""
        ? []
        : [String(scriptVersion).trim()];
  if (!state) {
    problems.push({
      code: "SITE_STATE_VERSION_MISSING",
      message: `/api/state did not report its page version (${PAGE_VERSION_HEADER} header), so the page can be reloaded for the wrong build. ${VERSION_WAY_BACK}`,
    });
  }
  if (htmlVersion === null) {
    problems.push({
      code: "SITE_PAGE_VERSION_MISSING",
      message: `The site home page / did not carry its ${PAGE_VERSION_HEADER} meta value. ${VERSION_WAY_BACK}`,
    });
  } else if (state && String(htmlVersion).trim() !== state) {
    problems.push({
      code: "SITE_PAGE_VERSION_MISMATCH",
      message: `The page version ${textVersion(htmlVersion)} does not match /api/state's version ${state}. ${VERSION_WAY_BACK}`,
    });
  }
  if (scripts.length === 0) {
    problems.push({
      code: "SITE_SCRIPT_VERSION_MISSING",
      message: `The shipped page script files did not carry their ${SCRIPT_MARKER_PREFIX} build mark. ${VERSION_WAY_BACK}`,
    });
  } else if (scripts.length > 1) {
    problems.push({
      code: "SITE_SCRIPT_VERSION_MISMATCH",
      message: `The shipped page script files carry different page versions (${scripts.map(textVersion).join(", ")}). ${VERSION_WAY_BACK}`,
    });
  } else if (state && String(scripts[0]).trim() !== state) {
    problems.push({
      code: "SITE_SCRIPT_VERSION_MISMATCH",
      message: `The shipped page script files carry version ${textVersion(scripts[0])}, which does not match /api/state's version ${state}. ${VERSION_WAY_BACK}`,
    });
  }
  return problems;
}
