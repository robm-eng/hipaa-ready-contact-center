// Static environment-name scan: follows relative imports from one entry file
// and lists every process.env name or env-param read. Used by the environment
// inventory test so a new read fails until it is listed and provided for.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

// Env properties that are runtime binding handles on the actor/function env
// object, not environment variable names (declared by the manifest bindings).
const BINDING_HANDLES = new Set(["CENTER", "SENDER", "ROOMS", "SECRETS", "TELNYX", "DB"]);

function stripComments(text) {
  let out = "";
  let i = 0;
  let state = "code";
  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    if (state === "code") {
      if (c === "/" && n === "/") {
        state = "line";
        i += 2;
        continue;
      }
      if (c === "/" && n === "*") {
        state = "block";
        i += 2;
        continue;
      }
      if (c === "'" || c === '"' || c === "`") {
        state = c;
        out += c;
        i += 1;
        continue;
      }
      out += c;
      i += 1;
      continue;
    }
    if (state === "line") {
      if (c === "\n") {
        state = "code";
        out += c;
      }
      i += 1;
      continue;
    }
    if (state === "block") {
      if (c === "*" && n === "/") {
        state = "code";
        i += 2;
      } else {
        if (c === "\n") out += c;
        i += 1;
      }
      continue;
    }
    out += c;
    if (c === "\\") {
      out += n ?? "";
      i += 2;
      continue;
    }
    if (c === state) state = "code";
    i += 1;
  }
  return out;
}

function resolveImport(from, spec) {
  if (!spec.startsWith(".") && !spec.startsWith("/")) return null;
  const base = resolve(dirname(from), spec);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.mjs`,
    `${base}.js`,
    `${base}/index.ts`,
    `${base}/index.mjs`,
    `${base}/index.js`,
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function importSpecs(text) {
  const specs = [];
  const re =
    /(?:import\s+(?:[^'"]*?\s+from\s+)?|export\s+[^'"]*?\s+from\s+|import\s*\(\s*|require\s*\(\s*)["']([^"']+)["']/g;
  let match;
  while ((match = re.exec(text))) specs.push(match[1]);
  return specs;
}

function namesInFile(text) {
  const found = [];
  const consts = new Map();
  for (const match of text.matchAll(
    /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*["']([A-Z][A-Z0-9_]*)["']/g,
  )) {
    consts.set(match[1], match[2]);
  }
  for (const match of text.matchAll(/process\.env\.([A-Z][A-Z0-9_]+)/g)) {
    found.push(match[1]);
  }
  for (const match of text.matchAll(/process\.env\[\s*["']([A-Z][A-Z0-9_]+)["']\s*\]/g)) {
    found.push(match[1]);
  }
  for (const match of text.matchAll(/\{([^}]*)\}\s*=\s*process\.env\b/g)) {
    for (const part of match[1].split(",")) {
      const name = part
        .trim()
        .split(":")[0]
        .trim()
        .replace(/=.*$/, "")
        .trim();
      if (/^[A-Z][A-Z0-9_]+$/.test(name)) found.push(name);
    }
  }
  for (const match of text.matchAll(/(?<![.\w$])env(?:\?\.|\.)([A-Z][A-Z0-9_]+)\b/g)) {
    if (!BINDING_HANDLES.has(match[1])) found.push(match[1]);
  }
  for (const match of text.matchAll(
    /(?<![.\w$])env(?:\?\.)?\[\s*["']([A-Z][A-Z0-9_]+)["']\s*\]/g,
  )) {
    if (!BINDING_HANDLES.has(match[1])) found.push(match[1]);
  }
  for (const match of text.matchAll(
    /(?<![.\w$])env(?:\?\.)?\[\s*([A-Za-z_$][\w$]*)\s*\]/g,
  )) {
    const resolved = consts.get(match[1]);
    if (resolved) found.push(resolved);
  }
  return found;
}

export function scanEnvNames(entry, { root = process.cwd() } = {}) {
  const entryFile = resolve(root, entry);
  const seen = new Set();
  const queue = [entryFile];
  const names = new Map();
  while (queue.length > 0) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    const text = stripComments(readFileSync(file, "utf8"));
    for (const name of namesInFile(text)) {
      if (!names.has(name)) names.set(name, []);
      names.get(name).push(file);
    }
    for (const spec of importSpecs(text)) {
      const target = resolveImport(file, spec);
      if (target && !seen.has(target)) queue.push(target);
    }
  }
  return {
    files: [...seen].sort(),
    names: [...names.keys()].sort(),
    sources: Object.fromEntries([...names.entries()].map(([name, files]) => [name, files.sort()])),
  };
}

// Minimal TOML reader for the manifest tables this project uses: top-level
// key = value, [section], [[array]] blocks. Values are kept as strings.
export function parseManifest(text) {
  const sections = [];
  const arrays = {};
  let current = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const arrayMatch = line.match(/^\[\[([^\]]+)\]\]$/);
    if (arrayMatch) {
      current = { name: arrayMatch[1], values: {} };
      (arrays[arrayMatch[1]] ??= []).push(current);
      continue;
    }
    const sectionMatch = line.match(/^\[([^\]]+)\]$/);
    if (sectionMatch) {
      current = { name: sectionMatch[1], values: {} };
      sections.push(current);
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
    if (!kv || !current) continue;
    let value = kv[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    } else if (value.startsWith("{") && value.endsWith("}")) {
      value = value.slice(1, -1).trim();
    }
    current.values[kv[1]] = value;
  }
  return {
    sections,
    arrays,
    table(name) {
      const found = sections.filter((section) => section.name === name);
      return found.length > 0 ? Object.assign({}, ...found.map((section) => section.values)) : {};
    },
    array(name) {
      return arrays[name] ?? [];
    },
  };
}
