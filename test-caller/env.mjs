import { existsSync, readFileSync } from "node:fs";

function readEnvFile(url) {
  if (!existsSync(url)) return;
  const text = readFileSync(url, "utf8");
  const values = new Map();
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const index = trimmed.indexOf("=");
    const key = trimmed.slice(0, index).trim();
    let value = trimmed.slice(index + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key) values.set(key, value);
  }
  return values;
}

export function loadLocalEnv() {
  const merged = new Map();
  for (const name of [".env", ".env.local"]) {
    const values = readEnvFile(new URL(`../${name}`, import.meta.url));
    if (!values) continue;
    for (const [key, value] of values) merged.set(key, value);
  }
  for (const [key, value] of merged) {
    if (!process.env[key]) process.env[key] = value;
  }
}
