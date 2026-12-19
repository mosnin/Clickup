// After a local build and node scripts/build-gallery.mjs, run this file with
// Node. All requests are fulfilled from the built gallery or blocked.
import { chromium } from "playwright-core";
import { CHROME } from "./lib/browser.mjs";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

const root = "/tmp/design-gallery",
  origin = "https://fixture.test";
const shots = process.env.OPERATE_SHOTS;
const panels = [
  "Decisions",
  "Agent capacity",
  "Commitments at risk",
  "Results due",
];
if (shots) mkdirSync(shots, { recursive: true });
assert(existsSync(join(root, "home.html")), "Build the gallery first");
const browser = await chromium.launch({
  headless: true,
  executablePath: CHROME,
});
try {
  for (const width of [1440, 390, 320]) {
    const desktop = width === 1440;
    const page = await browser.newPage({
      viewport: { width, height: desktop ? 990 : 844 },
      isMobile: !desktop,
      hasTouch: !desktop,
      serviceWorkers: "block",
      timezoneId: "America/New_York",
    });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.setDefaultTimeout(8000);
    await page.route("**/*", (r) => {
      const url = new URL(r.request().url());
      const file = join(root, url.pathname);
      return url.origin === origin &&
        file.startsWith(root + "/") &&
        existsSync(file)
        ? r.fulfill({ path: file })
        : r.abort();
    });
    const button = (name) => page.getByRole("button", { name, exact: true });
    const capture = async (name) => {
      await page.evaluate(() => document.fonts.ready.then(() => true));
      assert(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
        name + " overflows at " + width,
      );
      if (shots)
        await page.screenshot({
          path: join(shots, name + "_" + width + ".png"),
          animations: "disabled",
        });
    };
    for (const [view, path] of [
      ["ordinary", "home.html"],
      ["list", "list.html?view=list"],
      ["board", "list.html?view=board"],
    ]) {
      await page.goto(origin + "/" + path);
      await page
        .getByText("Write the rollback runbook", { exact: true })
        .first()
        .waitFor({ state: "attached" });
      assert.equal(await page.getByLabel("Operations desk").count(), 0);
      const columns = await page
        .locator('[aria-label$=" column options"]')
        .count();
      assert.equal(
        columns > 0,
        view === "board",
        "Unexpected view for " + view,
      );
      await capture(view);
    }
    await page.goto(origin + "/home.html?desk=1");
    await page.getByLabel("Operations desk").waitFor();
    for (const name of panels)
      await page.getByRole("region", { name, exact: true }).waitFor();
    await capture("home");
    const inspect = button("Inspect work").first();
    await inspect.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    await button("Reopen review").waitFor();
    await dialog.getByRole("region", { name: "Provider review" }).waitFor();
    await dialog.getByText("Receipt · receiver/21").waitFor();
    await capture("review");
    await dialog.getByText("Space connections").click();
    await button("Pause Govern").click();
    const confirm = button("Confirm change");
    assert(await confirm.isDisabled());
    await dialog
      .getByLabel("Reason for this change")
      .fill("Reconcile open receipts");
    assert(await confirm.isEnabled());
    await confirm.scrollIntoViewIfNeeded();
    await capture("connections");
    await button("Keep current state").click();
    await dialog.getByText("Space connections").click();
    const close = await dialog
      .getByRole("button", { name: "Close" })
      .boundingBox();
    assert(
      close &&
        close.x >= 0 &&
        close.x + close.width <= width + 1 &&
        close.y >= 0 &&
        close.y + close.height <= page.viewportSize().height,
    );
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await page.waitForFunction(
      () => document.activeElement?.textContent === "Inspect work",
    );
    assert(await inspect.evaluate((el) => el === document.activeElement));
    if (desktop) {
      await button("Customize").last().click();
      for (const name of panels) {
        const remove = button("Remove " + name);
        await remove.click();
        await remove.waitFor({ state: "detached" });
      }
      await button("Add operations desk").click();
      for (const name of panels) await button("Remove " + name).waitFor();
      await button("Remove Today's tasks").waitFor();
    }
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({
        width,
        views: ["ordinary", "list", "board", "desk", "review", "connections"],
        focusReturned: true,
        restore: desktop ? "passed" : "desktop only",
        close,
        errors,
      }),
    );
    await page.close();
  }
} finally {
  await browser.close();
}
