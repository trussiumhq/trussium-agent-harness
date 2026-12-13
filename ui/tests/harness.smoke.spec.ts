import { expect, test } from "@playwright/test";

test("renders harness UI, settings providers, and new conversation without console errors", async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  await page.goto("/");
  await expect(page.getByLabel("Agent goal")).toBeVisible();
  await expect(page.getByRole("button", { name: "Run agent" }).last()).toBeVisible();

  await page.getByRole("button", { name: "+ New Conversation" }).click();
  await expect(page.getByLabel("Agent goal")).toBeVisible();

  expect(consoleErrors).toEqual([]);
});

test("mobile composer and sidebars fit the viewport", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");

  const reasoning = page.locator(".composer-toolbar .run-reasoning-menu");
  const details = page.locator(".composer-toolbar .run-details-control");
  const submit = page.getByRole("button", { name: "Run agent" }).last();
  const reasoningBox = await reasoning.boundingBox();
  const detailsBox = await details.boundingBox();
  const submitBox = await submit.boundingBox();
  expect(reasoningBox && detailsBox && submitBox).toBeTruthy();
  expect(reasoningBox!.y + reasoningBox!.height).toBeLessThan(detailsBox!.y);
  expect(detailsBox!.x + detailsBox!.width).toBeLessThan(submitBox!.x);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

  await page.getByRole("button", { name: "Toggle left sidebar" }).click();
  await expect(page.getByRole("button", { name: "Open browser panel" })).toBeHidden();
  await page.mouse.click(350, 420);
  await expect(page.locator(".workbench-drawer--left")).toHaveCount(0);

  await page.getByRole("button", { name: "Open browser panel" }).click();
  await expect(page.locator(".workbench-drawer--right")).toBeVisible();
  const browserPanel = await page.locator(".workbench-drawer--right").boundingBox();
  expect(browserPanel?.x).toBe(0);
  expect(browserPanel?.width).toBe(390);
});
