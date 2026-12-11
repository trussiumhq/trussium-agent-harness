import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests",
  timeout: 30_000,
  use: {
    baseURL: "http://127.0.0.1:8787",
    headless: true,
  },
  webServer: {
    command: "../.venv/bin/uvicorn trussium_agent_harness.server:create_app --factory --host 127.0.0.1 --port 8787",
    url: "http://127.0.0.1:8787/health/live",
    reuseExistingServer: true,
    timeout: 20_000,
  },
});
