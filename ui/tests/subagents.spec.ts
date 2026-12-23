import { expect, test } from "@playwright/test";

test("run progress shows delegated subagent start and finish", async ({ page }) => {
  let runAccepted = false;
  await page.addInitScript(() => window.localStorage.setItem("trussium_execution_mode", "local"));
  await page.route("**/api/auth/status", (route) =>
    route.fulfill({ json: { signed_in: false, email: null, plan: null, cloud_url: "https://trussiumhq.com" } }),
  );
  await page.route("**/api/sessions", (route) =>
    route.fulfill({
      json: [{
        id: "session-subagent-ui",
        project_id: null,
        title: "Delegation UI check",
        created_at: "2026-12-23T00:00:00Z",
        updated_at: "2026-12-23T00:00:00Z",
        archived: false,
      }],
    }),
  );
  await page.route("**/api/sessions/session-subagent-ui/messages", (route) =>
    route.fulfill({
      json: runAccepted
        ? [
            {
              id: 1,
              session_id: "session-subagent-ui",
              run_id: "run-subagent-ui",
              role: "user",
              content: "Delegate a short review to a coding subagent",
              created_at: "2026-12-23T00:00:00Z",
            },
            {
              id: 2,
              session_id: "session-subagent-ui",
              run_id: "run-subagent-ui",
              role: "assistant",
              content: "Review complete.",
              created_at: "2026-12-23T00:00:01Z",
            },
          ]
        : [],
    }),
  );
  await page.route("**/api/runs", async (route) => {
    if (route.request().method() === "POST") {
      runAccepted = true;
      await route.fulfill({ status: 201, json: { id: "run-subagent-ui" } });
      return;
    }
    await route.continue();
  });
  await page.route("**/api/runs/run-subagent-ui/events", (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/event-stream",
      body: [
        { type: "step_started", step: 1, agent: "coding", model: "qwen2.5-coder:7b" },
        {
          type: "subagent_started",
          step: 1,
          subagent_id: "sub-demo",
          agent: "coding",
          model: "qwen2.5-coder:7b",
          goal: "Review the sample change",
        },
        {
          type: "subagent_completed",
          step: 1,
          subagent_id: "sub-demo",
          agent: "coding",
          model: "qwen2.5-coder:7b",
          status: "completed",
          steps: 2,
        },
        { type: "completed", step: 1, agent: "coding", final_answer: "Review complete." },
      ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "event: done\ndata: {}\n\n",
    }),
  );

  await page.goto("/");
  await expect(page.getByRole("button", { name: "Sync session" })).toBeVisible();
  await page.getByLabel("Agent goal").fill("Delegate a short review to a coding subagent");
  await page.getByRole("button", { name: "Run agent" }).last().click();
  await expect(page.getByText(/sub-demo \(coding\): qwen2.5-coder:7b/)).toBeVisible();

  const progress = page.getByLabel("Task progress");
  await expect(progress).toBeVisible();
  await progress.locator("summary").click();
  await expect(progress).toContainText("Subagent started");
  await expect(progress).toContainText("Subagent finished");
  await expect(progress).toContainText("Outcome: Completed");
  await progress.screenshot({ path: "/tmp/trussium-subagent-progress.png" });
});
