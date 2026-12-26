import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("transfer and outside panels move focus into their first field", async () => {
  const screen = await readFile("components/transfers/TransferScreen.jsx", "utf8");
  assert.match(screen, /function TransferPanel\([\s\S]*?const searchRef = useRef\(null\);/);
  assert.match(screen, /function TransferPanel\([\s\S]*?searchRef\.current\?\.focus\(\)/);
  assert.match(screen, /ref=\{searchRef\}[\s\S]*?type="search"/);
  assert.match(screen, /function OutsidePanel\([\s\S]*?const numberRef = useRef\(null\);/);
  assert.match(screen, /function OutsidePanel\([\s\S]*?numberRef\.current\?\.focus\(\)/);
  assert.match(screen, /function OutsidePanel\([\s\S]*?inputRef=\{numberRef\}/);
  const box = await readFile("components/workspace/Interaction.jsx", "utf8");
  assert.match(box, /function NumberBox\([\s\S]*?ref=\{inputRef\}\s+type="tel"/);
});

test("Escape closes the transfer or outside panel and returns focus to Transfer", async () => {
  const screen = await readFile("components/transfers/TransferScreen.jsx", "utf8");
  assert.match(screen, /const transferButtonRef = useRef\(null\);/);
  // Closing the panel replaces the Transfer button node, so focus returns in a
  // frame after the close commits; focusing synchronously landed on <body>.
  assert.match(screen, /const refocusTransfer = useRef\(false\);/);
  assert.match(
    screen,
    /const frame = requestAnimationFrame\(\(\) => transferButtonRef\.current\?\.focus\(\)\);/,
  );
  assert.match(
    screen,
    /if \(!transferPanelOpen\) return;[\s\S]*?function onKeyDown\(e\) \{\s*if \(e\.key !== "Escape"\) return;\s*e\.preventDefault\(\);\s*refocusTransfer\.current = true;\s*onPanel\?\.\(null\);/,
  );
  assert.match(screen, /window\.addEventListener\("keydown", onKeyDown, true\)/);
  assert.match(screen, /window\.removeEventListener\("keydown", onKeyDown, true\)/);
  assert.match(screen, /transferButtonRef=\{transferButtonRef\}/);
  assert.match(
    screen,
    /const transferPanelOpen = panelOpen && \(panel === "transfer" \|\| panel === "outside"\);/,
  );

  const bar = await readFile("components/workspace/CallBar.jsx", "utf8");
  assert.match(bar, /transferButtonRef = null/);
  assert.match(
    bar,
    /ref=\{button\.name === "transfer" \? transferButtonRef : undefined\}/,
  );
});

test("People dialogs return focus to Add person and the row's Remove button", async () => {
  const panel = await readFile("components/access/PeoplePanel.jsx", "utf8");
  assert.match(panel, /const addButtonRef = useRef\(null\);/);
  assert.match(panel, /const removeButtonRefs = useRef\(new Map\(\)\);/);
  assert.match(
    panel,
    /function closeAdd\([\s\S]*?addButtonRef\.current\?\.focus\(\);/,
  );
  assert.match(
    panel,
    /function cancelRemove\(personId\) \{\s*setConfirmRemove\(null\);\s*removeButtonRefs\.current\.get\(personId\)\?\.focus\(\);/,
  );
  assert.match(panel, /ref=\{addButtonRef\}[\s\S]*?onClick=\{openAdd\}/);
  assert.match(
    panel,
    /removeButtonRefs\.current\.set\(person\.id, node\)/,
  );
  assert.match(panel, /onClick=\{\(\) => cancelRemove\(person\.id\)\}/);
});
