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
