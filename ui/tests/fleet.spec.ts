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
  await page.getByLabel(/I understand the credential exposure risk/).check();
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

test("LAN discovery is opt-in, unauthenticated until explicit credential verification, and responsive", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let registered: Array<{ node_id: string; mcp_url: string; online: boolean }> = [];
  let connectBody: Record<string, unknown> | null = null;
  await page.route("**/api/nodes/health", async (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ nodes: registered }),
  }));
  await page.route("**/api/nodes/discovered?**", async (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ nodes: [{
      node_id: "node-a", hostname: "workstation.local", port: 8080,
      endpoint: "http://workstation.local:8080/v1/mcp", addresses: ["192.168.1.25"],
      status: "discovered", authenticated: false, capabilities: ["browser", "files"],
    }] }),
  }));
  await page.route("**/api/nodes/discovered/connect", async (route) => {
    connectBody = route.request().postDataJSON() as Record<string, unknown>;
    registered = [{ node_id: "node-a", mcp_url: "http://workstation.local:8080/v1/mcp", online: true }];
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ node: { node_id: "node-a", hostname: "workstation.local", online: true, connection_state: "connected" } }) });
  });
  await page.goto("/settings/fleet");
  await expect(page.getByRole("region", { name: "Local network discovery" })).toBeVisible();
  await page.getByLabel("Enable LAN discovery").check();
  await page.getByRole("button", { name: "Scan local network" }).click();
  await expect(page.getByText("workstation.local", { exact: true })).toBeVisible();
  await expect(page.getByText("Not authenticated · Not connected")).toBeVisible();
  expect(connectBody).toBeNull();
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(page.getByLabel("Node ID")).toHaveValue("node-a");
  await page.getByLabel("Node bearer token").fill("node-secret");
  await page.getByLabel("Fleet approval secret").fill("e2e-approval-secret-with-at-least-32-bytes");
  const connect = page.getByRole("button", { name: "Verify and connect" });
  await expect(connect).toBeDisabled();
  await page.getByLabel(/I understand the credential exposure risk/).check();
  await connect.click();
  await expect.poll(() => connectBody).not.toBeNull();
  expect(connectBody?.node_id).toBe("node-a");
  expect(connectBody?.hostname).toBe("workstation.local");
  expect(connectBody?.allow_insecure_http).toBe(true);
  expect(connectBody?.mcp_token).toBe("node-secret");
  await expect(page.getByText(/Node authenticated and connected/)).toBeVisible();
  await expect(page.getByLabel("Node bearer token")).toHaveValue("");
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

test("LAN discovery is opt-in, unauthenticated until explicit credential verification, and responsive", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let registered: Array<{ node_id: string; mcp_url: string; online: boolean }> = [];
  let connectBody: Record<string, unknown> | null = null;
  await page.route("**/api/nodes/health", async (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ nodes: registered }),
  }));
  await page.route("**/api/nodes/discovered?**", async (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      authenticated: false,
      nodes: [{
        node_id: "studio-mac",
        hostname: "studio-mac.local",
        port: 8443,
        endpoint: "https://studio-mac.local:8443/v1/mcp",
        addresses: ["192.168.1.42"],
        capabilities: ["browser", "desktop", "files"],
        status: "discovered",
        authenticated: false,
      }],
    }),
  }));
  await page.route("**/api/nodes/discovered/connect", async (route) => {
    connectBody = route.request().postDataJSON() as Record<string, unknown>;
    registered = [{ node_id: "studio-mac", mcp_url: "https://studio-mac.local:8443/v1/mcp", online: true }];
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ node: { node_id: "studio-mac", online: true } }),
    });
  });

  await page.goto("/settings/fleet");
  const enableDiscovery = page.getByLabel("Enable LAN discovery");
  await expect(enableDiscovery).not.toBeChecked();
  await expect(page.getByRole("button", { name: "Scan local network" })).toBeDisabled();
  await enableDiscovery.check();
  await page.getByLabel("Discovery interface IP").fill("192.168.1.20");
  await page.getByRole("button", { name: "Scan local network" }).click();
  await expect(page.getByText("studio-mac.local", { exact: true })).toBeVisible();
  await expect(page.getByText("Not authenticated · Not connected")).toBeVisible();
  await expect(page.getByText(/does not connect a computer or grant access/)).toBeVisible();

  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(page.getByLabel("Node ID")).toHaveValue("studio-mac");
  await expect(page.getByLabel("MCP endpoint")).toHaveValue("https://studio-mac.local:8443/v1/mcp");
  await page.getByLabel("Node bearer token").fill("private-node-token");
  await page.getByLabel("Fleet approval secret").fill("studio-approval-secret-is-at-least-thirty-two-bytes");
  await page.getByRole("button", { name: "Verify and connect" }).click();
  await expect(page.getByText("Node authenticated and connected. It was not selected for a run.")).toBeVisible();
  expect(connectBody).toEqual({
    node_id: "studio-mac",
    hostname: "studio-mac.local",
    mcp_url: "https://studio-mac.local:8443/v1/mcp",
    mcp_token: "private-node-token",
    approval_secret: "studio-approval-secret-is-at-least-thirty-two-bytes",
    allow_insecure_http: false,
    tags: [],
  });

  await page.getByRole("button", { name: "Close settings" }).click();
  const runTarget = page.getByRole("combobox", { name: "Run on computer" });
  await expect(runTarget).toHaveValue("");
  await expect(runTarget.locator("option").nth(1)).toContainText("studio-mac");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test("LAN discovery warns before using an unencrypted HTTP endpoint", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.route("**/api/nodes/discovered?**", async (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ nodes: [{
      node_id: "worker-1",
      hostname: "worker-1.local",
      port: 8080,
      endpoint: "http://worker-1.local:8080/v1/mcp",
      addresses: ["10.0.0.9"],
      capabilities: ["files"],
      status: "discovered",
      authenticated: false,
    }] }),
  }));
  await page.goto("/settings/fleet");
  await page.getByLabel("Enable LAN discovery").check();
  await page.getByRole("button", { name: "Scan local network" }).click();
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  const warning = page.getByRole("alert");
  await expect(warning).toContainText("A spoofed local advertisement could capture the bearer token");
  await page.getByLabel("Node bearer token").fill("private-node-token");
  await page.getByLabel("Fleet approval secret").fill("worker-approval-secret-is-at-least-thirty-two-bytes");
  const connect = page.getByRole("button", { name: "Verify and connect" });
  await expect(connect).toBeDisabled();
  await warning.getByLabel(/I understand the credential exposure risk/).check();
  await expect(connect).toBeEnabled();
});
