import { defineConfig } from "@playwright/test";

const port = Number(process.env.HARNESS_TEST_PORT ?? 8787);
const baseURL = process.env.HARNESS_TEST_BASE_URL ?? `http://127.0.0.1:${port}`;
const serverCommand = process.env.HARNESS_TEST_SERVER_COMMAND
  ?? `../.venv/bin/uvicorn trussium_agent_harness.server:create_app --factory --host 127.0.0.1 --port ${port}`;

export default defineConfig({
  testDir: "./tests",
  timeout: 30_000,
  use: {
    baseURL,
    headless: true,
  },
  webServer: {
    command: serverCommand,
    url: `${baseURL}/health/live`,
    reuseExistingServer: true,
    timeout: 20_000,
  },
});
