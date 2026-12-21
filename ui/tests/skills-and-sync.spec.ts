import { expect, test } from "@playwright/test";

test("Settings -> General Skills & Trust supports Trust, Revoke, and hash_mismatch", async ({ page }) => {
  const skillsState = [
    {
      name: "deploy-check",
      description: "Verify workspace deploy checklist",
      source: "workspace",
      workspace_local: true,
      sha256: "abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890",
      trusted: false,
      hash_mismatch: false,
      trust_status: "untrusted" as "trusted" | "untrusted" | "hash_mismatch",
    },
    {
      name: "ext-audit",
      description: "External security audit",
      source: "external",
      workspace_local: false,
      sha256: "99999988888877776666555544443333222211110000aaaabbbbccccddddeeee",
      trusted: false,
      hash_mismatch: true,
      trust_status: "hash_mismatch" as "trusted" | "untrusted" | "hash_mismatch",
    },
  ];
  const trustPayloads: Array<Record<string, unknown>> = [];

  await page.route("**/api/skills**", async (route) => {
    const req = route.request();
    const url = req.url();
    if (req.method() === "GET" && url.includes("/api/skills") && !url.includes("/trust")) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ skills: skillsState }),
      });
      return;
    }
    if (req.method() === "POST" && url.endsWith("/trust")) {
      const body = req.postDataJSON() as Record<string, unknown>;
      trustPayloads.push(body);
      const name = decodeURIComponent(url.split("/api/skills/")[1].split("/trust")[0]);
      const target = skillsState.find((s) => s.name === name);
      if (target) {
        target.trusted = true;
        target.hash_mismatch = false;
        target.trust_status = "trusted";
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ skill: target, trusted: true }),
      });
      return;
    }
    if (req.method() === "DELETE" && url.endsWith("/trust")) {
      const name = decodeURIComponent(url.split("/api/skills/")[1].split("/trust")[0]);
      const target = skillsState.find((s) => s.name === name);
      if (target) {
        target.trusted = false;
        target.hash_mismatch = false;
        target.trust_status = "untrusted";
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ name, trusted: false, removed: true }),
      });
      return;
    }
    await route.continue();
  });

  await page.goto("/settings/general");
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();

  const skillsSection = page.getByRole("region", { name: "Skills & Trust" });
  await expect(skillsSection).toBeVisible();

  const deployRow = page.getByTestId("skill-row-deploy-check");
  await expect(deployRow).toContainText("deploy-check");
  await expect(deployRow).toContainText("abcdef123456");
  await expect(deployRow).toContainText("workspace-local");
  await expect(deployRow).toContainText("untrusted");

  const auditRow = page.getByTestId("skill-row-ext-audit");
  await expect(auditRow).toContainText("ext-audit");
  await expect(auditRow).toContainText("external");
  await expect(auditRow).toContainText("hash_mismatch");

  // Trust deploy-check
  await deployRow.getByRole("button", { name: "Trust" }).click();
  expect(trustPayloads[0]?.sha256).toBe(skillsState[0].sha256);
  await expect(deployRow).toContainText("trusted");

  // Revoke deploy-check
  await deployRow.getByRole("button", { name: "Revoke" }).click();
  await expect(deployRow).toContainText("untrusted");
});

test("Header Sync session handles 200 success and 409 version conflict", async ({ page }) => {
  const sessionId = "sess-sync-e2e";
  let syncCalls = 0;

  await page.route("**/api/sessions", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([
          {
            id: sessionId,
            project_id: null,
            title: "Sync E2E Session",
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
          },
        ]),
      });
      return;
    }
    await route.continue();
  });

  await page.route(`**/api/sessions/${sessionId}/messages`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([
        {
          id: 1,
          session_id: sessionId,
          run_id: null,
          role: "user",
          content: "Hello cloud sync",
          created_at: "2026-01-01T00:00:01Z",
        },
      ]),
    });
  });

  await page.route(`**/api/cloud/sessions/${sessionId}/sync`, async (route) => {
    syncCalls += 1;
    const body = route.request().postDataJSON() as { opt_in?: boolean; version?: number };
    expect(body.opt_in).toBe(true);
    if (syncCalls === 1) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          session: { id: sessionId, opt_in: true, version: 1 },
        }),
      });
      return;
    }
    await route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({
        detail: "session_version_conflict",
        current_version: 2,
        session: { id: sessionId, opt_in: true, version: 2 },
      }),
    });
  });

  await page.goto(`/chat/${sessionId}`);
  const syncBtn = page.getByRole("button", { name: "Sync session" });
  await expect(syncBtn).toBeVisible();

  // First sync -> 200 v1
  await syncBtn.click();
  await expect(page.locator(".session-sync-controls [role='status']")).toContainText("Synced v1");

  // Second sync -> 409 conflict
  await syncBtn.click();
  const conflictAlert = page.locator(".session-sync-controls [role='alert']");
  await expect(conflictAlert).toContainText("Sync conflict (409)");
  await expect(conflictAlert).toContainText("v2");
});
