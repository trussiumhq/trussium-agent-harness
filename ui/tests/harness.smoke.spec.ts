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

test("automatic execution uses Local while signed out and explains the choice", async ({ page }) => {
  await page.addInitScript(() => window.localStorage.removeItem("trussium_execution_mode"));
  await page.route("**/api/auth/status", (route) => route.fulfill({ json: { signed_in: false, email: null, plan: null, cloud_url: "https://trussiumhq.com" } }));
  await page.route("**/api/projects", (route) => route.fulfill({ json: [] }));
  await page.goto("/");

  await expect(page.getByRole("status", { name: "Local execution status" })).toContainText("Using Local");
  await expect(page.getByRole("status", { name: "Local execution status" })).toContainText("You’re signed out");
});

test("runtime settings let the user choose a persistent default execution mode", async ({ page }) => {
  await page.route("**/api/auth/status", (route) => route.fulfill({ json: { signed_in: false, email: null, plan: null, cloud_url: "https://trussiumhq.com" } }));
  await page.route("**/api/projects", (route) => route.fulfill({ json: [] }));
  await page.goto("/settings/runtime");

  const mode = page.getByRole("combobox", { name: "Default execution mode" });
  await expect(mode).toHaveValue("auto");
  await mode.selectOption("local");
  await expect.poll(() => page.evaluate(() => window.localStorage.getItem("trussium_execution_mode"))).toBe("local");
});

test("automatic execution selects Cloud when signed in, while Cloud never silently falls back", async ({ page }) => {
  let signedIn = true;
  await page.route("**/api/auth/status", (route) => route.fulfill({ json: { signed_in: signedIn, email: signedIn ? "user@example.com" : null, plan: signedIn ? "free" : null, cloud_url: "https://trussiumhq.com" } }));
  await page.route("**/api/projects", (route) => route.fulfill({ json: [] }));
  await page.goto("/");

  await expect(page.locator(".run-scope-summary")).toContainText("Execution: Trussium Cloud");
  await page.evaluate(() => window.localStorage.setItem("trussium_execution_mode", "cloud"));
  signedIn = false;
  await page.reload();

  await expect(page.locator(".run-scope-summary")).toContainText("Execution: Trussium Cloud");
  await expect(page.getByRole("status", { name: "Cloud sign-in required" })).toContainText("No local fallback will be used");
});
