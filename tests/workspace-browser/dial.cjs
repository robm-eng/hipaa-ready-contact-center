// Browser check for the redesigned Dial screen: label, fixed help line, quiet
// +1 prefix, caret-aware dialpad, delete over punctuation, paste with hidden
// characters, Enter on an incomplete number, contact pick, 375 px stacking,
// and a keyboard-only pass. Runs against a fresh demo server (see README.md).
const { open, origin } = require("./browser.cjs"),
  assert = require("node:assert/strict");

(async () => {
  const { p, b } = await open();
  const posts = [];
  p.on("request", (r) => {
    if (r.method() !== "POST" || !r.url().includes("/api/calls")) return;
    try {
      const body = r.postDataJSON();
      if (body?.action === "outbound") posts.push(body);
    } catch {}
  });
  const input = () => p.getByLabel("Phone number or contact");
  const help = () => p.locator("#dial-help");
  const pad = () => p.getByRole("group", { name: "Dialpad" });
  const padKey = (name) => pad().getByRole("button", { name, exact: true });
  const prefix = () => p.locator(".dial-prefix");
  const settle = () => p.waitForTimeout(80);
  const helpKind = () => help().getAttribute("data-kind");
  const helpText = async () => (await help().innerText()).replace(/\s+/g, " ").trim();

  try {
    await p.goto(origin);
    await input().waitFor();

    // Label, quiet +1 prefix, exact empty help line, and no E.164 jargon.
    await p.getByText("Phone number or contact", { exact: true }).waitFor();
    assert.equal(
      await helpText(),
      "Type a 10-digit US or Canada number. For other countries, start with + and the country code.",
    );
    assert.equal(await helpKind(), "empty");
    assert.equal(await prefix().innerText(), "+1");
    assert.ok(await prefix().getAttribute("aria-hidden"));
    assert.equal(await input().getAttribute("aria-describedby"), "dial-help");
    assert.equal(
      await p.locator(".cc").evaluate((el) => el.textContent.includes("E.164")),
      false,
      "staff never see E.164",
    );
    assert.equal(await p.getByRole("button", { name: "Call", exact: true }).isDisabled(), true);
    assert.equal(await p.getByRole("button", { name: "Dial pad" }).count(), 0);

    // The help line keeps one height across the common states at 1440.
    const heights = new Set();
    const measure = async () => {
      const box = await help().boundingBox();
      heights.add(Math.round(box.height));
    };
    await measure();

    // Caret insert: move the caret into "212", press 9, keep the caret and focus.
    await input().click();
    await p.keyboard.type("212");
    await p.keyboard.press("ArrowLeft");
    await p.keyboard.press("ArrowLeft");
    await padKey("9 WXYZ").click();
    assert.equal(await input().inputValue(), "2912");
    assert.deepEqual(
      await input().evaluate((el) => [el.selectionStart, el.selectionEnd]),
      [2, 2],
      "caret stays after the inserted digit",
    );
    assert.equal(
      await input().evaluate((el) => document.activeElement === el),
      true,
      "pad click does not steal focus from the box",
    );

    // Delete removes the digit before the caret and skips punctuation/spaces.
    await input().fill("(212) ");
    await padKey("Delete").click();
    assert.equal(await input().inputValue(), "(21) ");
    assert.equal(
      await input().evaluate((el) => document.activeElement === el),
      true,
      "delete keeps focus in the box",
    );

    // Plus only goes in at the start.
    await input().fill("212");
    await input().evaluate((el) => el.setSelectionRange(1, 1));
    await input().dispatchEvent("select");
    await padKey("Plus").click();
    assert.equal(await input().inputValue(), "212", "plus ignored mid-number");
    await input().fill("212");
    await input().evaluate((el) => el.setSelectionRange(0, 0));
    await input().dispatchEvent("select");
    await padKey("Plus").click();
    assert.equal(await input().inputValue(), "+212");

    // Paste with tabs, NBSP, bidi marks, and an en dash reads as the same number.
    await p.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await p.evaluate(() =>
      navigator.clipboard.writeText("\u200e+1\u00a0(212)\t555\u20130123\u200f"),
    );
    await input().fill("");
    await input().focus();
    await p.keyboard.press("ControlOrMeta+V");
    await settle();
    assert.equal(await helpKind(), "ready");
    assert.equal(await helpText(), "Will call +1 (212) 555-0123");
    assert.equal(await prefix().count(), 0, "prefix hides for pasted + number");
    await measure();

    // Partial count is neutral; Enter shows the reason and calls nobody.
    await input().fill("212555");
    assert.equal(await helpKind(), "partial");
    assert.equal(await helpText(), "6 of 10 digits");
    assert.equal(await p.getByRole("button", { name: "Call", exact: true }).isDisabled(), true);
    await measure();
    await input().press("Enter");
    await settle();
    assert.equal(await helpKind(), "wrong");
    assert.match(await helpText(), /too short/i);
    assert.match(await helpText(), /10 digits/i);
    assert.equal(posts.length, 0, "Enter on incomplete dials nobody");
    await measure();

    // Leaving the box on an incomplete number also turns the line red.
    await input().fill("2125550");
    assert.equal(await helpKind(), "partial");
    await input().evaluate((el) => el.blur());
    assert.equal(await helpKind(), "wrong");

    // Too many US digits, short codes, and letters get plain next steps.
    await input().fill("21255501234");
    assert.equal(await helpKind(), "wrong");
    assert.match(await helpText(), /too many digits/i);
    await input().fill("911");
    assert.equal(await helpKind(), "wrong");
    assert.match(await helpText(), /regular phone/i);
    assert.equal(await prefix().count(), 0);
    await input().fill("1-800-FLOWERS");
    assert.equal(await helpKind(), "wrong");
    assert.match(await helpText(), /digits/i);
    assert.equal(await prefix().count(), 0);

    // Foreign number is ready, allowed, and does not promise connection.
    await input().fill("+44 20 7946 0018");
    assert.equal(await helpKind(), "ready");
    assert.equal(await helpText(), "Will call +442079460018, outside the US and Canada");
    assert.equal(await prefix().count(), 0);
    assert.equal(await p.getByRole("button", { name: "Call", exact: true }).isDisabled(), false);
    await measure();
    assert.equal(heights.size, 1, `help line height stays fixed: ${[...heights]}`);

    // Ten NANP-looking digits after + offer a fill button and stay callable.
    await input().fill("+2125550123");
    assert.equal(await helpKind(), "ready");
    assert.match(await helpText(), /Did you mean \+1 \(212\) 555-0123\?/);
    await p.getByRole("button", { name: "Use +1 (212) 555-0123" }).click();
    assert.equal(await input().inputValue(), "+1 (212) 555-0123");
    assert.equal(await helpText(), "Will call +1 (212) 555-0123");

    // Contact filter by name and pick fills the box.
    await input().fill("Riley");
    assert.equal(await helpKind(), "name");
    assert.equal(await prefix().count(), 0);
    assert.equal(await p.getByRole("button", { name: /Jordan Alvarez/ }).count(), 0);
    await p.getByRole("button", { name: /Riley Nguyen/ }).click();
    assert.equal(await input().inputValue(), "+1 (415) 555-0182");
    assert.equal(await helpText(), "Will call +1 (415) 555-0182");
    assert.equal(await prefix().count(), 0);

    // 375 px: stacked pad then contacts, no sideways scroll, fixed help height.
    await p.setViewportSize({ width: 375, height: 812 });
    await input().fill("");
    await settle();
    const emptyHeight = Math.round((await help().boundingBox()).height);
    await input().fill("2125550123");
    await settle();
    const readyHeight = Math.round((await help().boundingBox()).height);
    assert.equal(readyHeight, emptyHeight, "help height stays fixed at 375");
    const padBox = await pad().boundingBox();
    const contactsBox = await p.locator(".contacts").boundingBox();
    assert.ok(padBox && contactsBox);
    assert.ok(
      padBox.y + padBox.height <= contactsBox.y + 1,
      "contacts sit below the dialpad at 375 px",
    );
    const callBox = await p.getByRole("button", { name: "Call", exact: true }).boundingBox();
    assert.ok(callBox.x + callBox.width <= 375);
    assert.equal(
      await p.evaluate(
        () =>
          document.documentElement.scrollWidth <= innerWidth + 1 &&
          document.querySelector("main").scrollWidth <=
            document.querySelector("main").clientWidth + 1,
      ),
      true,
      "no horizontal overflow at 375 px",
    );
    await p.getByRole("group", { name: "Dialpad" }).waitFor();

    // Keyboard only: Tab to the box, type, Enter explains, Tab to pad, Enter adds.
    await p.setViewportSize({ width: 1440, height: 900 });
    await p.reload();
    await input().waitFor();
    await p.evaluate(() => document.body.focus());
    let reached = false;
    for (let i = 0; i < 80; i++) {
      await p.keyboard.press("Tab");
      if (await p.evaluate(() => document.activeElement?.id === "dial-number")) {
        reached = true;
        break;
      }
    }
    assert.equal(reached, true, "keyboard reaches the dial box");
    await p.keyboard.type("212555");
    await p.keyboard.press("Enter");
    await settle();
    assert.equal(await helpKind(), "wrong");
    assert.match(await helpText(), /too short/i);
    await p.keyboard.press("Tab");
    assert.equal(
      await p.evaluate(() => document.activeElement?.getAttribute("aria-label")),
      "1",
    );
    await p.keyboard.press("Tab");
    assert.equal(
      await p.evaluate(() => document.activeElement?.getAttribute("aria-label")),
      "2 ABC",
      "next Tab reaches dialpad key 2",
    );
    await p.keyboard.press("Enter");
    await settle();
    assert.equal(await input().inputValue(), "2125552");
    assert.equal(await helpKind(), "partial");
    assert.equal(await helpText(), "7 of 10 digits");
    await p.keyboard.press("Space");
    await settle();
    assert.equal(await input().inputValue(), "21255522");
    assert.equal(posts.length, 0, "keyboard-only pass made no call");

    console.log(
      "PASS dial label/help/prefix, caret insert, delete over punctuation, paste, Enter incomplete, contacts, 375px, keyboard-only dialpad",
    );
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
