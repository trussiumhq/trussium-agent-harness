// Run against a disposable Vite build:
// node ui/node_modules/vite/bin/vite.js build ui --outDir /tmp/trussium-approval-build
// CHROME_BIN="/path/to/Chrome" node ui/tests/approval-requests.browser.mjs /tmp/trussium-approval-build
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
  const launches = [], decisions = [], responses = [], streams = [];
  const settings = {
    trussium_url: "", mcp_sandbox_url: "", mcp_sandbox_token: "",
    coding_model: "", vision_model: "", fallback_model: "",
    desktop_backend: "auto", screenshot_max_dim: 1024, approval_mode: "prompt",
  };
  window.fetch = (url, options) => {
    if (url === "/api/runs" && options.method === "POST") {
      launches.push(JSON.parse(options.body));
      return Promise.resolve(Response.json({ id: "test-run" }, { status: 201 }));
    }
    if (url === "/api/runs/test-run/approve" && options.method === "POST") {
      decisions.push(JSON.parse(options.body));
      return new Promise((resolve) => responses.push(resolve));
    }
    if (url === "/api/settings") return Promise.resolve(Response.json(settings));
    if (url === "/api/models") return Promise.resolve(Response.json({ models: [] }));
    return Promise.resolve(Response.json([]));
  };
  window.EventSource = class extends EventTarget {
    constructor(url) { super(); this.url = url; streams.push(this); }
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
  const byLabel = (label) => document.querySelector(`[aria-label="${label}"]`);
  const card = (id) => byLabel(`Approval request ${id}`);
  const decisionButton = (id, approve) => card(id).querySelectorAll("button")[approve ? 0 : 1];
  function emit(type, fields) {
    streams[0].onmessage({ data: JSON.stringify({ type, run_id: "test-run", ...fields }) });
  }
  function requireApproval(id, action, more = {}) {
    emit("approval_required", { approval_id: id, tool: "example_tool", arguments: { action }, ...more });
  }
  function checkDecision(index, id, approved) {
    check(JSON.stringify(decisions[index]) === JSON.stringify({ approval_id: id, approved }), "decision wrong for " + id);
  }

  async function test() {
    await waitFor(() => byLabel("Run Agent"), "run control missing");
    const input = document.querySelector('textarea[placeholder="Ask anything..."]');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input, "Synthetic approval check");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    byLabel("Run Agent").click();
    await waitFor(() => streams.length === 1, "synthetic run did not subscribe");
    check(launches[0]?.approval_protocol === 2, "approval protocol was not negotiated");

    requireApproval(undefined, "unverifiable");
    requireApproval("WRONG", "other run", { run_id: "other-run" });
    requireApproval("alpha-01", "first");
    requireApproval("beta-02", "second");
    requireApproval("alpha-01", "this duplicate must not overwrite");
    await waitFor(() => card("alpha-01") && card("beta-02"), "both pending approvals were not shown");
    check(!card("WRONG") && document.querySelector('[role="alert"]'), "unverified/cross-run challenge handling failed");
    check(card("alpha-01").textContent.includes("first") && !card("alpha-01").textContent.includes("duplicate"), "replayed prompt changed the original card");

    // Pick the second card and attempt the opposite button before repaint.
    decisionButton("beta-02", false).click();
    decisionButton("beta-02", true).click();
    check(decisions.length === 1, "duplicate click sent another decision");
    checkDecision(0, "beta-02", false);
    responses[0](Response.json({ detail: "not pending" }, { status: 409 }));
    await waitFor(() => card("beta-02").querySelector('[role="alert"]'), "rejected decision did not stay on its card");
    check(card("alpha-01") && !card("alpha-01").querySelector('[role="alert"]'), "rejection affected the other card");

    decisionButton("beta-02", false).click();
    decisionButton("alpha-01", true).click();
    checkDecision(1, "beta-02", false);
    checkDecision(2, "alpha-01", true);
    responses[1](Response.json({ approved: false }));
    await waitFor(() => card("beta-02").textContent.includes("Waiting for the run to confirm"), "HTTP response falsely completed approval");
    check(card("alpha-01"), "other decision disappeared");
    emit("approval_resolved", { approval_id: "alpha-01", reason: "expired", approved: false });
    await waitFor(() => !card("alpha-01"), "expired card did not leave the queue");
    responses[2](Response.json({ detail: "late response" }, { status: 409 }));
    requireApproval("alpha-01", "delayed replay");
    await new Promise((resolve) => setTimeout(resolve, 0));
    check(!card("alpha-01") && card("beta-02"), "a late response or replay resurrected the expired card");
    emit("approval_resolved", { approval_id: "beta-02", reason: "denied", approved: false, run_id: "other-run" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    check(card("beta-02"), "cross-run resolution removed a pending card");
    emit("approval_resolved", { approval_id: "beta-02", reason: "denied", approved: false });
    await waitFor(() => !card("beta-02"), "denial did not clear the exact request");

    requireApproval("gamma-03", "remaining");
    await waitFor(() => card("gamma-03"), "third approval did not appear");
    decisionButton("gamma-03", true).click();
    checkDecision(3, "gamma-03", true);
    emit("cancelled");
    streams[0].dispatchEvent(new Event("done"));
    responses[3](Response.json({ approved: true }));
    await waitFor(() => document.body.textContent.includes("Status: Cancelled"), "terminal status not preserved");
    check(!card("gamma-03") && !document.body.textContent.includes("Status: Running"), "late success overwrote terminal state");
  }
  window.addEventListener("load", () => void test().then(
    () => { document.documentElement.dataset.approvalTest = "passed"; },
    (error) => { document.documentElement.dataset.approvalTest = error.message; },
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
try {
  const child = spawn(chrome, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
    `--user-data-dir=${profile}`, "--virtual-time-budget=12000", "--dump-dom",
    `http://127.0.0.1:${server.address().port}/`,
  ], { stdio: ["ignore", "pipe", "ignore"], timeout: 25000 });
  let html = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { html += chunk; });
  const [code] = await once(child, "close");
  assert.equal(code, 0, "headless Chrome should exit cleanly");
  const outcome = html.match(/data-approval-test="([^"]+)"/)?.[1];
  assert.equal(outcome, "passed", outcome || "browser test did not report a result");
  console.log("Approval request browser test passed.");
} finally {
  server.close();
  await rm(profile, { recursive: true, force: true });
}
