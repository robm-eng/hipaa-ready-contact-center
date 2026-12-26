import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("root layout ignores browser-extension attributes on html and body", async () => {
  const layout = await readFile("app/layout.jsx", "utf8");
  assert.match(layout, /<html lang="en" suppressHydrationWarning>/);
  assert.match(layout, /<body className=\{plex\.variable\} suppressHydrationWarning>/);
});

test("IBM Plex Sans uses its own next/font variable, not Tailwind's --font-sans", async () => {
  const layout = await readFile("app/layout.jsx", "utf8");
  const css = await readFile("app/design-system.css", "utf8");
  assert.match(layout, /variable: "--font-plex"/);
  assert.match(css, /--font-ui:\s*var\(--font-plex,\s*"IBM Plex Sans"\),\s*"IBM Plex Sans"/);
  assert.doesNotMatch(css, /var\(--font-sans\)/);
});
