import { expect, test } from "@playwright/test";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("image generation run shows parallax dot-matrix loader with percentage and replaces it with rendered image", async ({ page }) => {
  const sessionId = "session-image-ui";
  const runId = "run-image-gen";
  const imageModel = "@cf/black-forest-labs/flux-1-schnell";
  let runCompleted = false;
  let releaseEvents!: () => void;
  const eventsGate = new Promise<void>((resolve) => {
    releaseEvents = resolve;
  });

  await page.addInitScript(() => {
    window.localStorage.setItem("trussium_execution_mode", "local");
  });

  await page.route("**/api/auth/status", (route) =>
    route.fulfill({ json: { signed_in: false, email: null, plan: null, cloud_url: "https://trussiumhq.com" } }),
  );

  await page.route("**/api/projects", (route) => route.fulfill({ json: [] }));

  await page.route("**/api/settings", (route) =>
    route.fulfill({
      json: {
        trussium_url: "https://trussiumhq.com",
        mcp_sandbox_url: "",
        coding_model: imageModel,
        vision_model: imageModel,
        fallback_model: "",
      },
    }),
  );

  await page.route("**/api/models", (route) =>
    route.fulfill({
      json: {
        models: [imageModel],
        model_capabilities: {
          [imageModel]: { image_generation: true },
        },
        model_context_limits: {},
      },
    }),
  );

  await page.route("**/api/sessions", (route) =>
    route.fulfill({
      json: [
        {
          id: sessionId,
          project_id: null,
          title: "Image generation UI check",
          created_at: "2026-12-29T00:00:00Z",
          updated_at: "2026-12-29T00:00:00Z",
          archived: false,
        },
      ],
    }),
  );

  await page.route(`**/api/sessions/${sessionId}/messages`, (route) => {
    if (!runCompleted) {
      return route.fulfill({ json: [] });
    }
    return route.fulfill({
      json: [
        {
          id: 1,
          session_id: sessionId,
          run_id: runId,
          role: "user",
          content: "Generate a neon synthwave mountain",
          created_at: "2026-12-29T00:00:00Z",
        },
        {
          id: 2,
          session_id: sessionId,
          run_id: runId,
          role: "assistant",
          content: JSON.stringify({
            image_media_type: "image/png",
            image_data: TINY_PNG_BASE64,
          }),
          created_at: "2026-12-29T00:00:02Z",
        },
      ],
    });
  });

  await page.route("**/api/image/generate", async (route) => {
    await eventsGate;
    runCompleted = true;
    await route.fulfill({
      status: 200,
      json: {
        provider: "cloudflare",
        model: imageModel,
        session_id: sessionId,
        image: { image_media_type: "image/png", image_data: TINY_PNG_BASE64 },
      },
    });
  });

  await page.route(`**/api/runs/${runId}/events`, async (route) => {
    await eventsGate;
    runCompleted = true;
    await route.fulfill({
      status: 200,
      contentType: "text/event-stream",
      body:
        [
          { type: "step_started", step: 1, agent: "image", model: imageModel },
          { type: "completed", step: 1, agent: "image", final_answer: "Image generated." },
        ]
          .map((event) => `data: ${JSON.stringify(event)}\n\n`)
          .join("") + "event: done\ndata: {}\n\n",
    });
  });

  await page.goto(`/chat/${sessionId}`);
  await expect(page.getByLabel("Agent goal")).toBeVisible();

  await page.getByLabel("Agent goal").fill("Generate a neon synthwave mountain");
  await page.getByRole("button", { name: "Run agent" }).last().click();

  const loader = page.getByTestId("image-generation-loader");
  const percent = page.getByTestId("image-generation-percent");
  await expect(loader).toBeVisible();
  await expect(loader).toHaveAttribute("role", "status");
  await expect(loader).toHaveAttribute("aria-label", "Generating image");
  await expect(percent).toBeVisible();
  await expect(percent).toHaveText(/^\d+%$/);

  releaseEvents();

  await expect(loader).toBeHidden();
  await expect(page.getByRole("img", { name: "Generated result" })).toBeVisible();
});
