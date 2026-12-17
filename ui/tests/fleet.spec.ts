import { expect, test } from "@playwright/test";

test("fleet setup is explicit, responsive, and never echoes the node credential", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/settings/fleet");

  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await expect(page.getByText("Register and manage the computers connected to this Harness.")).toBeVisible();
  const settingsTabs = page.getByRole("navigation", { name: "Settings sections" });
  await expect(settingsTabs.getByRole("button")).toHaveCount(6);
  const tabBounds = await settingsTabs.getByRole("button").evaluateAll((buttons) =>
    buttons.map((button) => {
      const rect = button.getBoundingClientRect();
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
    }),
  );
  const navBounds = await settingsTabs.evaluate((nav) => {
    const rect = nav.getBoundingClientRect();
    return { left: rect.left, right: rect.right, width: nav.clientWidth, scrollWidth: nav.scrollWidth };
  });
  expect(navBounds.scrollWidth).toBeLessThanOrEqual(navBounds.width);
  for (const bounds of tabBounds) {
    expect(bounds.left).toBeGreaterThanOrEqual(navBounds.left);
    expect(bounds.right).toBeLessThanOrEqual(navBounds.right);
  }
  await expect(page.getByRole("region", { name: "Add a computer" })).toBeVisible();
  await expect(page.getByLabel("Fleet approval secret")).toBeVisible();
  await expect(page.getByText(/Mutating actions require Harness approval/)).toBeVisible();
  await expect(page.getByText("Ask before actions", { exact: true })).toHaveCount(0);

  await page.getByLabel("Node ID").fill("e2e-fleet-node");
  await page.getByLabel("MCP endpoint").fill("http://127.0.0.1:59999/v1/mcp");
  await page.getByLabel("Node bearer token").fill("e2e-secret-do-not-return");
  await page.getByLabel("Fleet approval secret").fill("e2e-approval-secret-with-at-least-32-bytes");
  await page.getByRole("button", { name: "Connect computer" }).click();
  await expect(page.getByText("Computer saved. Test the connection before selecting it for a run.")).toBeVisible();
  await expect(page.getByText("e2e-fleet-node", { exact: true })).toBeVisible();
  await expect(page.getByText("Offline", { exact: true })).toBeVisible();
  const nodeCard = page.locator(".fleet-node-card");
  await expect(nodeCard).toBeVisible();
  for (const action of await page.locator(".fleet-node-actions > button").all()) {
    const bounds = await action.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
  }

  const nodeList = await page.request.get("/api/nodes");
  const nodeBody = await nodeList.text();
  expect(nodeBody).toContain("e2e-fleet-node");
  expect(nodeBody).not.toContain("e2e-secret-do-not-return");
  expect(nodeBody).not.toContain("e2e-approval-secret-with-at-least-32-bytes");
  await page.getByRole("button", { name: "Close settings" }).click();
  const target = page.getByRole("combobox", { name: "Run on computer" });
  await expect(target).toBeVisible();
  await expect(target).toHaveValue("");
  await expect(target.locator("option").first()).toHaveText("This computer");
  await expect(target.locator("option").nth(1)).toContainText("e2e-fleet-node · Offline");
  await expect(target.locator("option").nth(1)).toBeDisabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

  await page.goto("/settings/fleet");
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await page.getByRole("button", { name: "Disconnect" }).click();
  await expect(page.getByText("e2e-fleet-node", { exact: true })).toHaveCount(0);
});

test("Fleet Settings shows the Sandbox's effective tool permissions", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let permissions: string[] | undefined = ["read_file", "search_files", "browser_navigate"];
  let online = true;
  await page.route("**/api/nodes/health", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        nodes: [{
          node_id: "permissions-node",
          mcp_url: "http://100.64.0.2:8080/v1/mcp",
          online,
          last_seen: "2026-12-16T19:00:00Z",
          capabilities: ["browser", "files"],
          info: online ? {
            os: "linux",
            arch: "x86_64",
            cpu_count: 8,
            capabilities: ["browser", "files"],
            ...(permissions === undefined ? {} : { allowed_tools: permissions }),
          } : null,
        }],
      }),
    });
  });

  await page.goto("/settings/fleet");
  const permissionSummary = page.getByRole("group", { name: "Sandbox permissions for permissions-node" });
  await expect(permissionSummary.getByText("read_file", { exact: true })).toBeVisible();
  await expect(permissionSummary.getByText("browser_navigate", { exact: true })).toBeVisible();

  permissions = ["all"];
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(permissionSummary.getByText("All tools allowed by Sandbox")).toBeVisible();

  permissions = [];
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(permissionSummary.getByText("No tools allowed")).toBeVisible();

  permissions = undefined;
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(permissionSummary.getByText("Not reported by Sandbox")).toBeVisible();

  online = false;
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(permissionSummary.getByText("Unavailable while offline")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});
