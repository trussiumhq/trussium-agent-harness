import { expect, test } from "@playwright/test";

test("computer panel exposes only discovered capabilities and keeps a usable mobile view", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/api/computer/capabilities*", async (route) => {
    await route.fulfill({ json: { node_id: null, capabilities: ["browser", "desktop", "files"] } });
  });
  await page.route("**/api/desktop/screenshot", async (route) => {
    const request = route.request().postDataJSON() as { node_id?: string | null };
    expect(request.node_id).toBeNull();
    await route.fulfill({ json: { data: "cG5n", media_type: "image/png", width: 32, height: 24 } });
  });
  await page.route("**/api/files/search", async (route) => {
    await route.fulfill({ json: { query: "hello", matches: [{ path: "README.md", line: 1, text: "hello world" }] } });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Open browser panel" }).click();
  const tabs = page.getByRole("tablist", { name: "Computer tools" });
  await expect(tabs.getByRole("tab", { name: "desktop" })).toBeEnabled();
  await expect(tabs.getByRole("tab", { name: "files" })).toBeEnabled();

  await tabs.getByRole("tab", { name: "desktop" }).click();
  await page.getByRole("button", { name: "Capture desktop" }).click();
  await expect(page.getByAltText("Desktop screenshot from This computer")).toBeVisible();

  await tabs.getByRole("tab", { name: "files" }).click();
  await page.getByLabel("Search workspace files").fill("hello");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page.getByText("README.md:1")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test("computer panel labels unavailable Desktop and Files controls", async ({ page }) => {
  await page.route("**/api/computer/capabilities*", async (route) => {
    await route.fulfill({ json: { node_id: null, capabilities: ["browser"] } });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Open browser panel" }).click();
  const tabs = page.getByRole("tablist", { name: "Computer tools" });
  await expect(tabs.getByRole("tab", { name: "desktop" })).toHaveAttribute("data-unavailable", "true");
  await tabs.getByRole("tab", { name: "desktop" }).click();
  await expect(page.getByText(/Desktop is unavailable on this computer/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Capture desktop" })).toBeDisabled();
  await expect(tabs.getByRole("tab", { name: "files" })).toHaveAttribute("data-unavailable", "true");
  await tabs.getByRole("tab", { name: "files" }).click();
  await expect(page.getByText(/Files are unavailable on this computer/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Search", exact: true })).toBeDisabled();
});
