const { open, shot, origin } = require("./browser.cjs");
const assert = require("node:assert/strict");
(async () => {
  const { p, b } = await open();
  try {
    await p.goto(origin);
    await p.waitForSelector("nav");
    await p.evaluate(() => document.fonts.ready);
    const font = await p.evaluate(() => {
      const body = getComputedStyle(document.body).fontFamily;
      const app = getComputedStyle(document.querySelector(".cc") || document.body).fontFamily;
      const faces = [...document.fonts]
        .filter((face) => face.family.replace(/["']/g, "") === "IBM Plex Sans")
        .map((face) => face.status);
      const ready = document.fonts.check('13px "IBM Plex Sans"');
      return { body, app, faces, ready };
    });
    assert.ok(font.body.startsWith('"IBM Plex Sans"') || font.body.startsWith("IBM Plex Sans"), "body font: " + font.body);
    assert.ok(font.app.startsWith('"IBM Plex Sans"') || font.app.startsWith("IBM Plex Sans"), "app font: " + font.app);
    assert.ok(font.ready && font.faces.includes("loaded"), "IBM Plex Sans face: " + font.faces.join(","));
    const links = p.locator("nav a");
    for (let i = 0; i < (await links.count()); i++) {
      const k = (await links.nth(i).getAttribute("href")).slice(1);
      if (process.argv[2] && !process.argv.slice(2).includes(k)) continue;
      await links.nth(i).click();
      await p.waitForTimeout(500);
      for (let [width, height] of [
        [1440, 900],
        [1280, 800],
        [1280, 720],
        [640, 400],
        [390, 844],
      ]) {
        await p.setViewportSize({ width, height });
        await shot(
          p,
          "after/" + k + "-" + width + "x" + height,
          width === 1440 || width === 390,
        );
      }
      if (i <= 4) {
        await p.setViewportSize({ width: 1280, height: 800 });
        await p.getByLabel("Theme", { exact: true }).selectOption("dark");
        await shot(p, "after/" + k + "-dark");
        await p.getByLabel("Theme", { exact: true }).selectOption("light");
      }
    }
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
