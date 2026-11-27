// Tabs are kept in the client cache for minutes so moving between them is
// instant. These guard what that could break: numbers going stale after a
// write, and the pull-to-refresh gesture that forces fresh data by hand.

import { expect, mock, test, unique } from "./helpers.mjs";

test.beforeEach(async ({}, testInfo) => {
  testInfo.skip(testInfo.project.name !== "small", "behavior, not layout: one device is enough");
  await mock.faults({});
});

const phoneNav = (page) => page.locator('nav[data-surface="phone"]');

async function accountsText(page) {
  await phoneNav(page).getByRole("link", { name: "Accounts", exact: true }).click();
  await page.waitForURL("**/balances");
  await page.waitForTimeout(400);
  return page.locator("main").innerText();
}

test("a saved transaction shows up on tabs that were already cached", async ({ page }) => {
  const description = unique("cached");
  await page.goto("/");
  await page.waitForLoadState("networkidle");

  // Visit both tabs first, so each has a cached copy that predates the write.
  const accountsBefore = await accountsText(page);
  await phoneNav(page).getByRole("link", { name: "Activity", exact: true }).click();
  await page.waitForURL("**/recent");
  await expect(page.locator("main")).not.toContainText(description);

  await phoneNav(page).getByRole("button", { name: /add transaction/i }).click();
  await page.locator('input[inputmode="decimal"]').first().fill("41.37");
  await page.getByPlaceholder("Whole Foods").fill(description);
  await page.getByRole("button", { name: /^Add expense/ }).click();
  await page.waitForTimeout(1200);

  await phoneNav(page).getByRole("link", { name: "Home", exact: true }).click();
  await page.waitForURL((u) => u.pathname === "/");
  await phoneNav(page).getByRole("link", { name: "Activity", exact: true }).click();
  await page.waitForURL("**/recent");
  await expect(page.locator("main")).toContainText(description);
  expect(await accountsText(page), "the balance on Accounts didn't change").not.toBe(accountsBefore);
});

test("pulling down from the top follows the finger, then lets go cleanly", async ({ page }) => {
  await page.goto("/budget");
  await page.waitForLoadState("networkidle");
  const cdp = await page.context().newCDPSession(page);
  const touch = (type, y) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: 180, y }] });
  const transform = () =>
    page.locator("main .relative.bg-bg").first().evaluate((el) => el.style.transform);

  await touch("touchStart", 150);
  await touch("touchMove", 200);
  expect(await transform(), "the page didn't follow the finger").toBe("translateY(25px)");
  // Small steps, like a finger: Chromium throttles touchmove once a pan starts.
  for (let y = 210; y <= 400; y += 10) {
    await touch("touchMove", y);
    await page.waitForTimeout(16);
  }
  await expect.poll(transform, { message: "the pull isn't capped" }).toBe("translateY(96px)");
  await expect(page.getByText("Release to refresh")).toBeVisible();

  await touch("touchEnd");
  await expect(page.getByText("Release to refresh")).toBeHidden();
  await expect
    .poll(transform, { timeout: 3000, message: "a transform at rest breaks position: fixed on the page" })
    .toBe("");
});
