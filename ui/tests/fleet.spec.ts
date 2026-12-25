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
  const addComputer = page.getByRole("region", { name: "Add a computer" });
  await expect(addComputer).toBeVisible();
  const addComputerBounds = await addComputer.boundingBox();
  expect(addComputerBounds).not.toBeNull();
  expect(addComputerBounds!.x + addComputerBounds!.width).toBeLessThanOrEqual(390);
  const addComputerFields = addComputer.locator(".fleet-add-computer-fields");
  const addComputerFieldMetrics = await addComputerFields.evaluate((fields) => ({
    width: fields.clientWidth,
    scrollWidth: fields.scrollWidth,
    columns: getComputedStyle(fields).gridTemplateColumns,
  }));
  expect(addComputerFieldMetrics.scrollWidth).toBeLessThanOrEqual(addComputerFieldMetrics.width);
  expect(addComputerFieldMetrics.columns.split(" ")).toHaveLength(1);
  const settingsContentMetrics = await page.locator(".settings-content").evaluate((content) => ({
    width: content.clientWidth,
    scrollWidth: content.scrollWidth,
  }));
  expect(settingsContentMetrics.scrollWidth).toBeLessThanOrEqual(settingsContentMetrics.width);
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
  await expect(permissionSummary.getByText(/Browser backend is available, but this Sandbox policy blocks browser actions/)).toBeVisible();

  permissions = ["read_file", "browser_navigate"];
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(permissionSummary.getByText("browser_navigate", { exact: true })).toBeVisible();
  await expect(permissionSummary.getByText(/Browser backend is available, but this Sandbox policy blocks browser actions/)).toHaveCount(0);

  permissions = undefined;
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(permissionSummary.getByText("Not reported by Sandbox")).toBeVisible();

  online = false;
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(permissionSummary.getByText("Unavailable while offline")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test("Fleet update status is an explicit authenticated read and reports activation availability", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 900 });
  await page.route("**/api/nodes/health", async (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ nodes: [{
      node_id: "update-worker",
      hostname: "update-worker.local",
      mcp_url: "https://update-worker-a1b2.local:8443/v1/mcp",
      online: true,
      capabilities: ["files"],
      approval_configured: true,
      info: { os: "darwin", arch: "x86_64", version: "0.3.0", allowed_tools: ["read_file"] },
    }] }),
  }));
  await page.route("**/api/nodes/update-worker/updates/status", async (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      node_id: "update-worker",
      version: "0.3.0",
      target: "macos-x86_64",
      policy: "manual",
      state: "idle",
      update: null,
      remote_activation: "unavailable",
    }),
  }));

  await page.goto("/settings/fleet");
  await page.getByRole("button", { name: "Worker updates" }).click();
  const updateState = page.getByRole("status", { name: "Worker update status for update-worker" });
  await expect(updateState).toContainText("Sandbox 0.3.0 · macos-x86_64 · update policy: manual · idle");
  await expect(updateState).toContainText("Remote activation is not available on this worker yet");
  await expect(updateState).toContainText("no update in progress");
});

test("LAN discovery starts automatically without IP entry and stays unauthenticated until explicit verification", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let registered: Array<{ node_id: string; mcp_url: string; online: boolean }> = [{
    node_id: "studio-mac",
    mcp_url: "https://old-studio-endpoint.local:8443/v1/mcp",
    online: false,
  }];
  let pairBody: Record<string, unknown> | null = null;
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
  await page.route("**/api/nodes/discovered/pair", async (route) => {
    pairBody = route.request().postDataJSON() as Record<string, unknown>;
    registered = [{ node_id: "studio-mac", mcp_url: "https://studio-mac-a1b2c3d4e5.local:8443/v1/mcp", online: true }];
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ node: { node_id: "studio-mac", online: true } }),
    });
  });

  await page.goto("/settings/fleet");
  const enableDiscovery = page.getByLabel("Discover computers automatically");
  await expect(enableDiscovery).toBeChecked();
  await expect(page.getByRole("status", { name: "LAN discovery status" })).toContainText("unverified Sandbox advertisement");
  await expect(page.getByRole("status", { name: "LAN discovery status" })).toContainText("Discovery does not authenticate or connect nodes");
  await expect(page.getByText("studio-mac.local", { exact: true })).toBeVisible();
  await expect(page.getByText("Endpoint: studio-mac-a1b2c3d4e5.local:8443", { exact: false })).toBeVisible();
  await expect(page.getByText(/no IP address needs to be entered or shared/)).toBeVisible();
  await expect(page.getByText(/LAN IP:/)).toHaveCount(0);
  await expect(page.getByText("Registered node offline · advertisement unverified")).toBeVisible();
  await expect(page.getByText(/does not connect a computer or grant access/)).toBeVisible();

  await page.getByRole("button", { name: "Pair securely", exact: true }).click();
  await expect(page.getByLabel("Pairing node ID")).toHaveValue("studio-mac · studio-mac.local");
  await expect(page.getByLabel("One-time pairing code")).toBeVisible();
  await page.getByLabel("One-time pairing code").fill("ABCD-EFGH-JKMN-PQRS");
  await page.getByRole("button", { name: "Pair and connect" }).click();
  await expect(page.getByText("Node paired and connected. It was not selected for a run.")).toBeVisible();
  expect(pairBody).toEqual({
    node_id: "studio-mac",
    hostname: "studio-mac.local",
    mcp_url: "https://studio-mac-a1b2c3d4e5.local:8443/v1/mcp",
    code: "ABCD-EFGH-JKMN-PQRS",
    tags: [],
  });
  expect(pairBody).not.toHaveProperty("mcp_token");
  expect(pairBody).not.toHaveProperty("approval_secret");

  await page.getByRole("button", { name: "Close settings" }).click();
  const runTarget = page.getByRole("combobox", { name: "Run on computer" });
  await expect(runTarget).toHaveValue("");
  await expect(runTarget.locator("option").nth(1)).toContainText("studio-mac");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test("LAN discovery distinguishes advertisement trust from saved node connection state", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let registered: Array<{ node_id: string; mcp_url: string; online: boolean; connection_state: string }> = [{
    node_id: "studio-mac",
    mcp_url: "https://studio-mac-service.local:8443/v1/mcp",
    online: true,
    connection_state: "connected",
  }];
  await page.route("**/api/nodes/health", async (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ nodes: registered }),
  }));
  await page.route("**/api/nodes/discovered?**", async (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ nodes: [{
      node_id: "studio-mac",
      hostname: "studio-mac.local",
      endpoint_hostname: "studio-mac-service.local",
      port: 8443,
      endpoint: "https://studio-mac-service.local:8443/v1/mcp",
      addresses: ["192.168.1.42"],
      capabilities: ["files"],
      status: "discovered",
      authenticated: false,
    }] }),
  }));

  await page.goto("/settings/fleet");
  await expect(page.getByText("Found 1 unverified Sandbox advertisement. Discovery does not authenticate or connect nodes; choose one and verify its credentials before use.")).toBeVisible();
  await expect(page.getByText("Advertisement unverified · registered node connected")).toBeVisible();
  await expect(page.getByRole("button", { name: "Connected", exact: true })).toBeDisabled();

  registered = [{ ...registered[0], online: false, connection_state: "offline" }];
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByText("Found 1 unverified Sandbox advertisement. Discovery does not authenticate or connect nodes; choose one and verify its credentials before use.")).toBeVisible();
  await expect(page.getByText("Registered node offline · advertisement unverified")).toBeVisible();
  await expect(page.getByRole("button", { name: "Pair securely", exact: true })).toBeEnabled();

  registered = [{ ...registered[0], connection_state: "authentication_failed" }];
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByText("Authentication failed · not connected")).toBeVisible();

  registered = [{ ...registered[0], connection_state: "identity_mismatch" }];
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByText("Identity mismatch · not connected")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test("enabled LAN discovery refreshes periodically and removes stale hints", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.clock.install();
  let scans = 0;
  await page.addInitScript(() => {
    window.localStorage.setItem("trussium_fleet_discovery_enabled", "true");
  });
  await page.route("**/api/nodes/health", async (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ nodes: [] }),
  }));
  await page.route("**/api/nodes/discovered?**", async (route) => {
    scans += 1;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ nodes: scans === 1 ? [{
        node_id: "worker-lan",
        hostname: "worker-lan.local",
        endpoint_hostname: "worker-lan-f00d.local",
        port: 8080,
        scheme: "http",
        endpoint: "http://worker-lan-f00d.local:8080/v1/mcp",
        addresses: ["192.168.1.43"],
        capabilities: ["files"],
        status: "discovered",
        authenticated: false,
      }] : [] }),
    });
  });

  await page.goto("/settings/fleet");
  await expect(page.getByText("worker-lan.local", { exact: true })).toBeVisible();
  expect(scans).toBe(1);
  await page.clock.fastForward(30_000);
  await expect(page.getByText("No Sandbox computers found.")).toBeVisible();
  await expect(page.getByText("worker-lan.local", { exact: true })).toHaveCount(0);
  expect(scans).toBe(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test("LAN discovery warns before using an unencrypted HTTP endpoint", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.route("**/api/nodes/health", async (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ nodes: [] }),
  }));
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
  await expect(page.getByLabel("Discover computers automatically")).toBeChecked();
  await page.getByRole("button", { name: "Connect manually", exact: true }).click();
  const warning = page.getByRole("alert");
  await expect(warning).toContainText("A spoofed local advertisement could capture the bearer token");
  await page.getByLabel("Node bearer token").fill("private-node-token");
  await page.getByLabel("Fleet approval secret").fill("worker-approval-secret-is-at-least-thirty-two-bytes");
  const connect = page.getByRole("button", { name: "Verify and connect" });
  await expect(connect).toBeDisabled();
  await warning.getByLabel(/I understand the credential exposure risk/).check();
  await expect(connect).toBeEnabled();
});

test("unavailable LAN discovery explains multicast blockers and keeps manual setup usable on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/api/nodes/health", async (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ nodes: [] }),
  }));
  await page.route("**/api/nodes/discovered?**", async (route) => route.fulfill({
    status: 503,
    contentType: "application/json",
    body: JSON.stringify({ detail: "Local network discovery is unavailable" }),
  }));

  await page.goto("/settings/fleet");
  await expect(page.getByLabel("Discover computers automatically")).toBeChecked();

  const scanStatus = page.getByRole("status", { name: "LAN discovery status" });
  await expect(scanStatus).toContainText("Check local multicast access, UDP 5353, and Wi-Fi client isolation");
  await expect(scanStatus).toContainText("A local hostname can be entered below if needed");
  await expect(page.getByLabel("MCP endpoint")).toBeVisible();
  await page.getByLabel("MCP endpoint").fill("http://worker.local:8080/v1/mcp");
  await expect(page.getByLabel("MCP endpoint")).toHaveValue("http://worker.local:8080/v1/mcp");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test("desktop Fleet layout stays within the viewport and a run targets only the explicitly selected node", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.route("**/api/nodes/health", async (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ nodes: [{
      node_id: "desktop-fleet-node",
      mcp_url: "http://desktop-fleet-node.local:8080/v1/mcp",
      online: true,
      last_seen: "2026-12-22T18:00:00Z",
      capabilities: ["files"],
      info: { os: "linux", arch: "x86_64", cpu_count: 8, capabilities: ["files"] },
    }] }),
  }));
  await page.route("**/api/nodes/discovered?**", async (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ nodes: [] }),
  }));

  let submittedRun: Record<string, unknown> | null = null;
  await page.route("**/api/runs", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    submittedRun = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({ detail: "fleet_node_offline" }),
    });
  });

  await page.goto("/settings/fleet");
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Add a computer" })).toBeVisible();
  await expect(page.getByRole("article").getByText("desktop-fleet-node", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1280);
  await page.getByRole("button", { name: "Close settings" }).click();

  const target = page.getByRole("combobox", { name: "Run on computer" });
  await expect(target).toHaveValue("");
  await expect(target.locator("option").nth(1)).toContainText("desktop-fleet-node");
  await expect(target.locator("option").nth(1)).toBeEnabled();
  await target.selectOption("desktop-fleet-node");
  await expect(target).toHaveValue("desktop-fleet-node");

  const goalInput = page.getByPlaceholder(/Describe the outcome you want/);
  await goalInput.fill("Summarize the repository");
  await page.getByRole("button", { name: "Run agent" }).click();
  await expect.poll(() => submittedRun).not.toBeNull();
  expect(submittedRun).toMatchObject({ goal: "Summarize the repository", node_id: "desktop-fleet-node" });
  await expect(page.getByText(/run request was rejected \(HTTP 409\)/i)).toBeVisible();
  await expect(goalInput).toHaveValue("Summarize the repository");
});

test("Fleet saves per-worker update policy and refreshes attempt state while open", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.clock.install();
  let healthCalls = 0;
  let savedPolicy: Record<string, unknown> | null = null;
  await page.addInitScript(() => {
    window.localStorage.setItem("trussium_fleet_discovery_enabled", "false");
  });
  await page.route("**/api/nodes/health", async (route) => {
    healthCalls += 1;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ nodes: [{
        node_id: "policy-worker",
        mcp_url: "https://policy-worker.local:8443/v1/mcp",
        online: true,
        approval_configured: true,
        update_policy: savedPolicy ?? { mode: "manual", timezone: null, start: null, end: null },
        update_attempt: savedPolicy ? { state: "queued", version: "0.4.0" } : null,
        info: { os: "linux", arch: "x86_64", cpu_count: 8, allowed_tools: ["read_file"] },
      }] }),
    });
  });
  await page.route("**/api/nodes/policy-worker/updates/policy", async (route) => {
    if (route.request().method() === "PUT") {
      savedPolicy = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ policy: savedPolicy }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ policy: savedPolicy ?? { mode: "manual" } }) });
  });

  await page.goto("/settings/fleet");
  await expect(page.getByRole("combobox", { name: "Update policy for policy-worker" })).toHaveValue("manual");
  await page.getByRole("combobox", { name: "Update policy for policy-worker" }).selectOption("maintenance_window");
  await page.getByLabel("Timezone for policy-worker").fill("America/Los_Angeles");
  await page.getByLabel("Window start for policy-worker").fill("01:30");
  await page.getByLabel("Window end for policy-worker").fill("04:30");
  await page.getByRole("button", { name: "Save policy" }).click();
  await expect.poll(() => savedPolicy).toEqual({
    mode: "maintenance_window",
    timezone: "America/Los_Angeles",
    start: "01:30",
    end: "04:30",
  });
  await expect(page.getByText("Last automatic update: queued")).toBeVisible();

  const callsBeforeTimer = healthCalls;
  await page.clock.fastForward(30_000);
  await expect.poll(() => healthCalls).toBeGreaterThan(callsBeforeTimer);
});
