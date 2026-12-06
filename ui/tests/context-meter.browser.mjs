// Run against a disposable Vite build:
// node ui/node_modules/vite/bin/vite.js build ui --outDir /tmp/trussium-context-build
// CHROME_BIN="/path/to/Chrome" node ui/tests/context-meter.browser.mjs /tmp/trussium-context-build
// Optional: set SCREENSHOT_PATH to capture the synthetic legacy-endpoint view.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";

const build = resolve(process.argv[2] || "");
if (!process.argv[2]) throw new Error("Pass the directory of an isolated Vite build.");
const chrome = process.env.CHROME_BIN || "chromium";

function installFixture() {
  const streams = [];
  const params = new URLSearchParams(location.search);
  const capture = params.has("capture");
  const telemetryCase = params.get("usage");
  const zero = { requests: 0, total_tokens: 0, estimated_cost_usd: 0, fallbacks: 0, cloud_tokens: 0, local_tokens: 0 };
  const totals = { requests: 211, total_tokens: 110007, estimated_cost_usd: 0.0068, fallbacks: 0, cloud_tokens: 110007, local_tokens: 0 };
  const validDay = { date: "2026-12-06", total_tokens: 11, estimated_cost_usd: 0.0002 };
  const telemetryVariants = {
    partial: { totals: { requests: 1, total_tokens: 12 } },
    "invalid-cost": { totals: { ...totals, estimated_cost_usd: "unavailable" } },
    "invalid-history": { totals, daily_history: { length: 1 } },
    "mixed-history": { totals, daily_history: [null, { ...validDay, date: "2026-12-05", estimated_cost_usd: null }, validDay] },
    "reported-zero": { available: true, totals: zero },
    unavailable: { available: false, totals, daily_history: [validDay] },
  };
  const telemetry = telemetryVariants[telemetryCase] ?? { totals: params.has("legacy-zero") ? zero : totals, daily_history: [] };
  const settings = {
    trussium_url: "", mcp_sandbox_url: "", mcp_sandbox_token: "",
    coding_model: "model-alpha", vision_model: "", fallback_model: "model-fallback",
    desktop_backend: "auto", screenshot_max_dim: 1024, approval_mode: "prompt",
  };
  window.fetch = (url, options) => {
    if (url === "/api/runs" && options.method === "POST") {
      return Promise.resolve(Response.json({ id: "mock-run" }, { status: 201 }));
    }
    if (url === "/api/settings") return Promise.resolve(Response.json(settings));
    if (url === "/api/models") return Promise.resolve(Response.json({
      models: ["model-alpha", "model-beta", "model-fallback", "MODEL-ALPHA"],
      ...(capture ? {} : { model_context_limits: { "model-alpha": 32768, "model-beta": 65536, "model-fallback": -7000 } }),
    }));
    if (url === "/api/telemetry/providers") return Promise.resolve(Response.json(telemetry));
    return Promise.resolve(Response.json([]));
  };
  window.EventSource = class extends EventTarget {
    constructor() { super(); streams.push(this); }
    close() {}
  };
  const check = (value, label) => { if (!value) throw new Error(label); };
  async function waitFor(predicate, label) {
    for (let i = 0; i < 100; i++) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(label);
  }
  const context = () => document.querySelector('[aria-label="Context and model"]');
  const runtime = () => document.querySelector('[aria-label="Aggregate runtime usage"]');
  const hasContext = (text) => context()?.textContent.includes(text);
  const modelSelect = () => document.querySelector('select[aria-label="Model"]');
  function selectModel(id) {
    modelSelect().value = id;
    modelSelect().dispatchEvent(new Event("change", { bubbles: true }));
  }
  function emit(type, fields = {}) {
    streams[0].onmessage({ data: JSON.stringify({ type, agent: "coding", ...fields }) });
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  function checkNoFakeMeter() {
    check(hasContext("Next-call context: unavailable"), "next-call context should remain explicitly unavailable");
    check(!context().querySelector('[role="progressbar"], progress, meter'), "unknown context had a meter");
    check(!hasContext("%") && !hasContext((110007).toLocaleString()), "aggregate or false percentage leaked into context");
  }

  async function test() {
    await waitFor(context, "context details missing");
    context().closest("details").open = true;
    await waitFor(() => hasContext("Selected model: model-alpha"), "configured model missing");
    checkNoFakeMeter();
    if (telemetryCase) {
      const usageButton = () => document.querySelector('button[title="Aggregate runtime token and cost utilization"]');
      const reported = ["invalid-history", "mixed-history", "reported-zero"].includes(telemetryCase);
      const expected = reported
        ? telemetryCase === "reported-zero" ? "0 tokens · est. $0.0000" : `${(110007).toLocaleString()} tokens · est. $0.0068`
        : "not reported";
      await waitFor(() => runtime()?.textContent.includes(expected), "wrong aggregate availability");
      usageButton().click();
      await waitFor(() => usageButton()?.getAttribute("aria-expanded") === "true", "usage details failed to render");
      check(document.body.textContent.includes("Daily Usage (Time Series)") === (telemetryCase === "mixed-history"), "invalid daily history affected the chart");
      check(document.querySelectorAll('[title^="2026-12-"]').length === (telemetryCase === "mixed-history" ? 1 : 0), "invalid daily rows appeared");
      const input = document.querySelector('form[aria-label="Run composer"] textarea');
      check(input && !input.disabled, "composer lost its input");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input, "Synthetic draft");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      selectModel("model-beta");
      await waitFor(() => hasContext("Selected model: model-beta"), "composer stopped accepting model selection");
      check(input.value === "Synthetic draft" && !document.querySelector('button[aria-label="Run Agent"]').disabled, "composer stopped accepting input");
      checkNoFakeMeter();
      return;
    }
    if (params.has("legacy-zero")) {
      check(runtime().textContent.includes("Runtime total: not reported"), "legacy zero fallback presented as measured utilization");
      return;
    }
    await waitFor(() => runtime()?.textContent.includes("Runtime total"), "aggregate not displayed");
    check(runtime().textContent.includes((110007).toLocaleString()), "synthetic aggregate missing");
    if (capture) {
      check(!hasContext("Reported model window"), "legacy endpoint should not invent a window");
      return;
    }
    check(hasContext(`Reported model window: ${(32768).toLocaleString()} tokens`), "reported capacity missing");
    selectModel("MODEL-ALPHA");
    await waitFor(() => hasContext("Selected model: MODEL-ALPHA"), "model selection not reflected");
    check(!hasContext("Reported model window"), "capacity applied to a different exact model ID");
    selectModel("model-beta");
    await waitFor(() => hasContext(`Reported model window: ${(65536).toLocaleString()} tokens`), "did not update selection's capacity");
    selectModel("auto");
    await waitFor(() => hasContext("Selected model: Auto (chosen at run time)"), "did not identify Auto routing");
    check(!hasContext("Reported model window"), "old window carried across Auto");

    const input = document.querySelector('form[aria-label="Run composer"] textarea');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input, "Synthetic context example");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    document.querySelector('button[aria-label="Run Agent"]').click();
    await waitFor(() => streams.length === 1, "mock stream did not open");
    emit("model_context", { model: "model-beta", input_tokens: 1234, context_limit: 65536 });
    await waitFor(() => hasContext(`Last completed call input: ${(1234).toLocaleString()} tokens`), "measured last-call input missing");
    checkNoFakeMeter();
    emit("tool_executed", { model: "request-alias", tool: "mock_tool" });
    await settle();
    check(hasContext("Reported run model: model-beta") && hasContext(`Last completed call input: ${(1234).toLocaleString()} tokens`), "same-step tool alias erased the attributed sample");
    emit("model_context", { subagent_id: "child", model: "child-model", input_tokens: 8888, context_limit: 9999 });
    await settle();
    check(!hasContext("child-model") && hasContext(`Last completed call input: ${(1234).toLocaleString()} tokens`), "subagent sample contaminated root context");

    emit("model_switched", { from_model: "model-beta", model: "model-fallback" });
    await waitFor(() => hasContext("Reported run model: model-fallback"), "fallback not reflected");
    check(!hasContext("Last completed call input") && !hasContext("Reported model window"), "old or invalid values remained after switching models");
    emit("model_context", { model: "model-fallback", input_tokens: 0, context_limit: 7000 });
    await waitFor(() => hasContext("Last completed call input: 0 tokens"), "valid zero input sample not shown");
    emit("model_context", { model: null, input_tokens: 9999, context_limit: null });
    await waitFor(() => !hasContext("Last completed call input"), "unattributed call retained stale input sample");
    emit("model_context", { model: "model-fallback", input_tokens: 1.75, context_limit: -3 });
    await waitFor(() => !hasContext("Last completed call input") && !hasContext("Reported model window"), "invalid number was presented as measured");
    emit("completed", { model: "model-fallback", final_answer: "Synthetic run finished." });
    streams[0].dispatchEvent(new Event("done"));
    await waitFor(() => hasContext("Selected model: Auto (chosen at run time)"), "stale run model shown for next configured run");
    checkNoFakeMeter();
  }
  window.addEventListener("load", () => void test().then(
    () => { document.documentElement.dataset.contextTest = "passed"; },
    (error) => { document.documentElement.dataset.contextTest = error.message; },
  ));
}

const index = (await readFile(join(build, "index.html"), "utf8")).replace(
  "</head>", `<script>(${installFixture})();</script></head>`,
);
const server = createServer(async (req, res) => {
  const path = new URL(req.url, "http://127.0.0.1").pathname;
  if (path === "/") return res.setHeader("Content-Type", "text/html").end(index);
  if (!/^\/assets\/[a-zA-Z0-9_.-]+\.(?:js|css)$/.test(path)) return res.writeHead(404).end();
  try {
    const asset = await readFile(join(build, path));
    const type = path.endsWith(".css") ? "text/css" : "application/javascript";
    res.setHeader("Content-Type", type).end(asset);
  } catch { res.writeHead(404).end(); }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const profile = await mkdtemp(join(tmpdir(), "trussium-ui-test-"));
async function runChrome(query, extra) {
  const browserProfile = await mkdtemp(join(profile, "profile-"));
  const child = spawn(chrome, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
    "--force-dark-mode", "--window-size=900,470", `--user-data-dir=${browserProfile}`,
    "--virtual-time-budget=12000", ...extra,
    `http://127.0.0.1:${server.address().port}/${query}`,
  ], { stdio: ["ignore", "pipe", "ignore"], timeout: 25000 });
  let html = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { html += chunk; });
  const [code] = await once(child, "close");
  assert.equal(code, 0, "headless Chrome should exit cleanly");
  if (extra.includes("--dump-dom")) {
    const outcome = html.match(/data-context-test="([^"]+)"/)?.[1];
    assert.equal(outcome, "passed", outcome || "browser test did not report a result");
  }
}
try {
  await runChrome("", ["--dump-dom"]);
  await runChrome("?legacy-zero=1", ["--dump-dom"]);
  await runChrome("?capture=1", ["--dump-dom"]);
  for (const variant of ["partial", "invalid-cost", "invalid-history", "mixed-history", "reported-zero", "unavailable"]) {
    await runChrome(`?usage=${variant}`, ["--dump-dom", "--window-size=390,844"]);
  }
  if (process.env.SCREENSHOT_PATH) {
    const image = resolve(process.env.SCREENSHOT_PATH);
    await runChrome("?capture=1", [`--screenshot=${image}`]);
    assert.equal((await readFile(image)).subarray(1, 4).toString(), "PNG");
  }
  console.log("Context meter browser tests passed.");
} finally {
  server.close();
  await rm(profile, { recursive: true, force: true });
}
