import { expect, test } from "@playwright/test";

test("fleet setup is explicit, responsive, and never echoes the node credential", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let registered: Array<{ node_id: string; mcp_url: string; online: boolean }> = [];
  await page.route("**/api/nodes/health", async (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ nodes: registered }),
  }));
  await page.route("**/api/nodes/connect", async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    expect(body.node_id).toBe("e2e-fleet-node");
    expect(body.mcp_token).toBe("e2e-secret-do-not-return");
    registered = [{ node_id: "e2e-fleet-node", mcp_url: String(body.mcp_url), online: true }];
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ node: { ...registered[0], approval_configured: true } }),
    });
  });
  await page.route("**/api/nodes/e2e-fleet-node", async (route) => {
    registered = [];
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ removed: true }) });
  });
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
  await expect(page.getByText("Computer authenticated and connected. It was not selected for a run.")).toBeVisible();
  const nodeCard = page.locator(".fleet-node-card");
  await expect(nodeCard).toBeVisible();
  await expect(nodeCard.getByText("e2e-fleet-node", { exact: true })).toBeVisible();
  await expect(nodeCard.getByText("Connected", { exact: true })).toBeVisible();
  await expect(nodeCard.getByText("Endpoint: http://127.0.0.1:59999/v1/mcp")).toBeVisible();
  for (const action of await page.locator(".fleet-node-actions > button").all()) {
    const bounds = await action.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
  }

  await expect(page.getByLabel("Node bearer token")).toHaveValue("");
  await page.getByRole("button", { name: "Close settings" }).click();
  const target = page.getByRole("combobox", { name: "Run on computer" });
  await expect(target).toBeVisible();
  await expect(target).toHaveValue("");
  await expect(target.locator("option").first()).toHaveText("This computer");
  await expect(target.locator("option").nth(1)).toContainText("e2e-fleet-node");
  await expect(target.locator("option").nth(1)).toBeEnabled();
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
        endpoint_hostname: "studio-mac-a1b2c3d4e5.local",
        port: 8443,
        endpoint: "https://studio-mac-a1b2c3d4e5.local:8443/v1/mcp",
        addresses: ["192.168.1.42"],
        capabilities: ["browser", "desktop", "files"],
        status: "discovered",
        authenticated: false,
      }],
    }),
  }));
  await page.route("**/api/nodes/discovered/connect", async (route) => {
    connectBody = route.request().postDataJSON() as Record<string, unknown>;
    registered = [{ node_id: "studio-mac", mcp_url: "https://studio-mac-a1b2c3d4e5.local:8443/v1/mcp", online: true }];
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ node: { node_id: "studio-mac", online: true } }),
    });
  });

  await page.goto("/settings/fleet");
  await expect(page.getByText(/command-line tools launched from Terminal\.app or SSH are automatically allowed local-network access/)).toBeVisible();
  await expect(page.getByText(/Other launchers, including third-party terminals, may be represented by the launcher, interpreter, or packaged app/)).toBeVisible();
  const enableDiscovery = page.getByLabel("Enable LAN discovery");
  await expect(enableDiscovery).not.toBeChecked();
  await expect(page.getByRole("button", { name: "Scan local network" })).toBeDisabled();
  await page.getByLabel("Discovery interface IP").fill("192.168.1.20");
  await enableDiscovery.check();
  await expect(page.getByText("studio-mac.local", { exact: true })).toBeVisible();
  await expect(page.getByText("Endpoint: studio-mac-a1b2c3d4e5.local:8443", { exact: false })).toBeVisible();
  await expect(page.getByText("Not authenticated · Not connected")).toBeVisible();
  await expect(page.getByText(/does not connect a computer or grant access/)).toBeVisible();

  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(page.getByLabel("Node ID")).toHaveValue("studio-mac");
  await expect(page.getByLabel("MCP endpoint")).toHaveValue("https://studio-mac-a1b2c3d4e5.local:8443/v1/mcp");
  await page.getByLabel("Node bearer token").fill("private-node-token");
  await page.getByLabel("Fleet approval secret").fill("studio-approval-secret-is-at-least-thirty-two-bytes");
  await page.getByRole("button", { name: "Verify and connect" }).click();
  await expect(page.getByText("Node authenticated and connected. It was not selected for a run.")).toBeVisible();
  expect(connectBody).toEqual({
    node_id: "studio-mac",
    hostname: "studio-mac.local",
    mcp_url: "https://studio-mac-a1b2c3d4e5.local:8443/v1/mcp",
    mcp_token: "private-node-token",
    approval_secret: "studio-approval-secret-is-at-least-thirty-two-bytes",
    allow_insecure_http: false,
    confirm_insecure_http: false,
    tags: [],
  });

  await page.getByRole("button", { name: "Close settings" }).click();
  const runTarget = page.getByRole("combobox", { name: "Run on computer" });
  await expect(runTarget).toHaveValue("");
  await expect(runTarget.locator("option").nth(1)).toContainText("studio-mac");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test("saved fleet nodes show disconnected as a distinct state", async ({ page }) => {
  await page.route("**/api/nodes/health", async (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ nodes: [{
      node_id: "disconnected-node",
      hostname: "studio-mac.local",
      mcp_url: "http://studio-mac.local:8080/v1/mcp",
      online: false,
      connection_state: "disconnected",
      capabilities: ["files"],
      approval_configured: false,
      last_seen: null,
    }] }),
  }));

  await page.goto("/settings/fleet");
  const node = page.getByRole("article").filter({ hasText: "disconnected-node" });
  await expect(node.getByText("Disconnected", { exact: true })).toBeVisible();
  await expect(node.getByText("Offline", { exact: true })).toHaveCount(0);
});

test("LAN discovery starts automatically and refreshes only while enabled and Fleet settings are open", async ({ page }) => {
  await page.clock.install();
  let discoveryCalls = 0;
  await page.route("**/api/nodes/health", async (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ nodes: [] }),
  }));
  await page.route("**/api/nodes/discovered?**", async (route) => {
    discoveryCalls += 1;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ nodes: [] }) });
  });

  await page.goto("/settings/fleet");
  await page.getByLabel("Enable LAN discovery").check();
  await expect.poll(() => discoveryCalls).toBe(1);
  await expect(page.getByText("Refreshing every 30 seconds while this section is open")).toBeVisible();
  await page.clock.fastForward(30_000);
  await expect.poll(() => discoveryCalls).toBe(2);

  await page.getByRole("button", { name: "Close settings" }).click();
  await page.clock.fastForward(60_000);
  expect(discoveryCalls).toBe(2);

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Fleet" }).click();
  await expect.poll(() => discoveryCalls).toBe(3);
  await page.clock.fastForward(30_000);
  await expect.poll(() => discoveryCalls).toBe(4);
  await page.getByLabel("Enable LAN discovery").uncheck();
  await page.clock.fastForward(60_000);
  expect(discoveryCalls).toBe(4);
  await expect(page.getByText("Discovery off")).toBeVisible();
});

test("disabling LAN discovery discards an in-flight scan result", async ({ page }) => {
  let releaseResponse: (() => void) | undefined;
  await page.route("**/api/nodes/discovered?**", async (route) => {
    await new Promise<void>((resolve) => { releaseResponse = resolve; });
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ nodes: [{
        node_id: "late-node",
        hostname: "late-node.local",
        endpoint_hostname: "late-node-identity.local",
        port: 8080,
        endpoint: "http://late-node-identity.local:8080/v1/mcp",
        addresses: ["192.168.1.43"],
        capabilities: ["files"],
        status: "discovered",
        authenticated: false,
      }] }),
    });
  });
  await page.goto("/settings/fleet");
  await page.getByLabel("Enable LAN discovery").check();
  await expect.poll(() => releaseResponse !== undefined).toBe(true);
  await page.getByLabel("Enable LAN discovery").uncheck();
  releaseResponse?.();
  await expect(page.getByText("Discovery is off.")).toBeVisible();
  await expect(page.getByText("late-node.local", { exact: true })).toHaveCount(0);
});

test("LAN discovery warns before using an unencrypted HTTP endpoint", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.route("**/api/nodes/discovered?**", async (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ nodes: [{
      node_id: "worker-1",
      hostname: "worker-1.local",
      endpoint_hostname: "worker-1-service.local",
      port: 8080,
      endpoint: "http://worker-1-service.local:8080/v1/mcp",
      addresses: ["10.0.0.9"],
      capabilities: ["files"],
      status: "discovered",
      authenticated: false,
    }] }),
  }));
  await page.goto("/settings/fleet");
  await page.getByLabel("Enable LAN discovery").check();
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

test("a failed rescan clears old discovery results and keeps manual fallback available", async ({ page }) => {
  await page.route("**/api/nodes/health", async (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ nodes: [] }),
  }));
  let scanCount = 0;
  await page.route("**/api/nodes/discovered?**", async (route) => {
    scanCount += 1;
    if (scanCount > 1) {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ detail: "Local network discovery is unavailable" }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ nodes: [{
        node_id: "worker-a",
        hostname: "worker-a.local",
        endpoint_hostname: "worker-a-identity.local",
        port: 8080,
        endpoint: "http://worker-a-identity.local:8080/v1/mcp",
        addresses: ["192.168.1.42"],
        capabilities: ["files"],
        status: "discovered",
        authenticated: false,
      }] }),
    });
  });

  await page.goto("/settings/fleet");
  await page.getByLabel("Enable LAN discovery").check();
  const scan = page.getByRole("button", { name: "Scan local network" });
  await expect(page.getByText("worker-a.local", { exact: true })).toBeVisible();

  await scan.click();
  await expect(page.getByText("worker-a.local", { exact: true })).toHaveCount(0);
  await expect(page.getByText(/Local network discovery is unavailable/)).toBeVisible();
  await expect(page.getByRole("region", { name: "Add a computer" })).toBeVisible();
});
