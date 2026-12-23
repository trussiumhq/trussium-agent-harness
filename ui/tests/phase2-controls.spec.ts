import { expect, test } from "@playwright/test";

test("provider secret settings show configured state without reading secrets and allow explicit clear", async ({ page }) => {
  const updates: Array<Record<string, unknown>> = [];
  const settings = {
    trussium_url: "http://127.0.0.1:9000",
    mcp_sandbox_url: "http://127.0.0.1:8080/v1/mcp",
    coding_model: "local",
    vision_model: "auto",
    fallback_model: "auto",
    cf_account_id: "",
    desktop_backend: "auto",
    screenshot_max_dim: 2048,
    approval_mode: "prompt",
    mcp_sandbox_token_configured: true,
    gemini_api_key_configured: true,
    openai_api_key_configured: false,
    anthropic_api_key_configured: false,
    cf_api_token_configured: false,
  };
  await page.route("**/api/settings", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(settings) });
      return;
    }
    const body = route.request().postDataJSON() as Record<string, unknown>;
    updates.push(body);
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ...settings, gemini_api_key_configured: !(body.clear_secret_fields as string[] | undefined)?.includes("gemini_api_key") }),
    });
  });

  await page.goto("/settings/providers");
  const sandboxToken = page.getByLabel("MCP_SANDBOX_TOKEN");
  await expect(sandboxToken).toHaveValue("");
  await expect(sandboxToken).toHaveAttribute("placeholder", "Saved token is configured");
  await expect(page.getByText("A node token is saved. Leave blank to keep it.")).toBeVisible();
  const geminiCard = page.locator(".settings-provider-card", { hasText: "Gemini" });
  await geminiCard.getByRole("button", { name: "Configure" }).click();
  await expect(geminiCard.getByLabel("Gemini API key")).toHaveAttribute("placeholder", "Saved key is configured");
  await geminiCard.getByRole("button", { name: "Clear saved key" }).click();
  await page.getByRole("button", { name: "Save Settings" }).click();
  await expect.poll(() => updates.length).toBe(1);
  expect(updates[0].clear_secret_fields).toContain("gemini_api_key");
  expect(updates[0]).not.toHaveProperty("gemini_api_key");
  expect(updates[0]).not.toHaveProperty("mcp_sandbox_token");
});

test("Settings -> Models Verify model setup calls /api/setup/verify and renders readiness and error states", async ({ page }) => {
  let callCount = 0;
  await page.route("**/api/setup/verify", async (route) => {
    callCount += 1;
    if (callCount === 1) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          model: "gpt-4o",
          runtime_url: "http://127.0.0.1:9000",
          latency_ms: 142,
          mcp_optional: true,
        }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: false,
        model: "gpt-4o",
        runtime_url: "http://127.0.0.1:9000",
        latency_ms: 53,
        mcp_optional: true,
        error: "Could not reach runtime at http://127.0.0.1:9000.",
      }),
    });
  });

  await page.goto("/settings/models");
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();

  const verifyBtn = page.getByRole("button", { name: "Verify model setup" });
  await expect(verifyBtn).toBeVisible();
  await verifyBtn.click();

  const statusBox = page.locator(".settings-setup-verify [role='status']");
  await expect(statusBox).toContainText("Model setup ready");
  await expect(statusBox).toContainText("142 ms");
  await expect(statusBox).toContainText("gpt-4o");
  await expect(statusBox).toContainText("Optional");

  await verifyBtn.click();
  const alertBox = page.locator(".settings-setup-verify [role='alert']");
  await expect(alertBox).toContainText("Model setup failed");
  await expect(alertBox).toContainText("53 ms");
  await expect(alertBox).toContainText("Could not reach runtime at http://127.0.0.1:9000.");
});

test("Run checkpoints Undo edits handles 200 success and 409 conflict -> Force undo", async ({ page }) => {
  const sessionId = "sess-phase2-undo";
  const runSuccessId = "run-undo-ok";
  const runConflictId = "run-undo-conflict";
  const undoBodies: Array<Record<string, unknown>> = [];

  await page.route("**/api/sessions", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([
          {
            id: sessionId,
            project_id: null,
            title: "Undo Test Session",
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
          content: "Edit file one",
          created_at: "2026-01-01T00:00:01Z",
        },
        {
          id: 2,
          session_id: sessionId,
          run_id: runSuccessId,
          role: "assistant",
          content: "Updated file one and created helper.",
          created_at: "2026-01-01T00:00:02Z",
        },
        {
          id: 3,
          session_id: sessionId,
          run_id: null,
          role: "user",
          content: "Edit file two",
          created_at: "2026-01-01T00:00:03Z",
        },
        {
          id: 4,
          session_id: sessionId,
          run_id: runConflictId,
          role: "assistant",
          content: "Updated app.py.",
          created_at: "2026-01-01T00:00:04Z",
        },
      ]),
    });
  });

  await page.route(`**/api/runs/${runSuccessId}/checkpoints`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([
        {
          run_id: runSuccessId,
          path: "src/one.ts",
          existed_before: true,
          undone_at: null,
          created_at: "2026-01-01T00:00:01Z",
          updated_at: "2026-01-01T00:00:02Z",
        },
        {
          run_id: runSuccessId,
          path: "src/helper.ts",
          existed_before: false,
          undone_at: null,
          created_at: "2026-01-01T00:00:01Z",
          updated_at: "2026-01-01T00:00:02Z",
        },
      ]),
    });
  });

  await page.route(`**/api/runs/${runConflictId}/checkpoints`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([
        {
          run_id: runConflictId,
          path: "src/app.py",
          existed_before: true,
          undone_at: null,
          created_at: "2026-01-01T00:00:03Z",
          updated_at: "2026-01-01T00:00:04Z",
        },
      ]),
    });
  });

  await page.route(`**/api/runs/${runSuccessId}/undo`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        run_id: runSuccessId,
        restored: ["src/one.ts"],
        deleted: ["src/helper.ts"],
        forced: false,
      }),
    });
  });

  await page.route(`**/api/runs/${runConflictId}/undo`, async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    undoBodies.push(body);
    if (!body?.force) {
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          detail: "checkpoint_conflict",
          conflicts: ["src/app.py"],
        }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        run_id: runConflictId,
        restored: ["src/app.py"],
        deleted: [],
        forced: true,
      }),
    });
  });

  await page.goto("/");

  // 1. Happy path undo
  const successContainer = page.locator(`.run-checkpoint-actions[data-run-id="${runSuccessId}"]`);
  const undoSuccessBtn = successContainer.getByRole("button", { name: "Undo edits (2 files)" });
  await expect(undoSuccessBtn).toBeVisible();
  await undoSuccessBtn.click();

  await expect(successContainer.getByRole("status")).toContainText("Undone: 1 file restored, 1 file deleted.");
  await expect(undoSuccessBtn).toHaveCount(0);

  // 2. Conflict -> Force undo path
  const conflictContainer = page.locator(`.run-checkpoint-actions[data-run-id="${runConflictId}"]`);
  const undoConflictBtn = conflictContainer.getByRole("button", { name: "Undo edits (1 file)" });
  await expect(undoConflictBtn).toBeVisible();
  await undoConflictBtn.click();

  const conflictAlert = conflictContainer.getByRole("alert");
  await expect(conflictAlert).toContainText("src/app.py");
  const forceUndoBtn = conflictContainer.getByRole("button", { name: "Force undo" });
  await expect(forceUndoBtn).toBeVisible();
  await forceUndoBtn.click();

  await expect(conflictContainer.getByRole("status")).toContainText("Undone: 1 file restored.");
  await expect(conflictAlert).toHaveCount(0);
  expect(undoBodies).toEqual([{}, { force: true }]);
});
