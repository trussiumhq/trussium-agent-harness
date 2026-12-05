// Run against a disposable Vite build:
// node ui/node_modules/vite/bin/vite.js build ui --outDir /tmp/trussium-composer-build
// CHROME_BIN="/path/to/Chrome" node ui/tests/composer-submission.browser.mjs /tmp/trussium-composer-build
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
  const requests = [], responses = [], streams = [];
  const settings = {
    trussium_url: "", mcp_sandbox_url: "", mcp_sandbox_token: "",
    coding_model: "", vision_model: "", fallback_model: "",
    desktop_backend: "auto", screenshot_max_dim: 1024, approval_mode: "prompt",
  };
  window.fetch = (url, options) => {
    if (url === "/api/runs" && options.method === "POST") {
      requests.push(JSON.parse(options.body));
      return new Promise((resolve) => responses.push(resolve));
    }
    if (url === "/api/runs") return Promise.resolve(Response.json([]));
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
  const form = () => document.querySelector('form[aria-label="Run composer"]');
  const input = () => form().querySelector("textarea");
  const button = (label) => form().querySelector(`button[aria-label="${label}"]`);
  const queuedStatus = () => Array.from(form().querySelectorAll('[role="status"]'))
    .find((element) => element.textContent.includes("queued as drafts."));
  const sendKey = (init = {}) => input().dispatchEvent(new KeyboardEvent("keydown", {
    key: "Enter", bubbles: true, cancelable: true, ...init,
  }));
  async function type(text) {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input(), text);
    input().dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  const accept = (id) => responses.shift()(Response.json({ id }, { status: 201 }));
  async function test() {
    await waitFor(form, "composer did not appear");
    await type(" Keep this original draft ");
    check(sendKey({ shiftKey: true }), "Shift+Enter should not submit or suppress newline");
    check(sendKey({ isComposing: true }), "IME Enter should not submit or suppress composition");
    check(requests.length === 0, "non-submit keys made a POST");

    // Before React repaints, try both button and keyboard again.
    const runButton = button("Run Agent");
    sendKey();
    runButton.click();
    sendKey();
    await waitFor(() => button("Starting run"), "missing pending state");
    check(requests.length === 1 && button("Starting run").disabled, "duplicate pending POST");
    check(input().value === " Keep this original draft ", "draft cleared before acceptance");
    responses.shift()(Response.json({ detail: "rejected" }, { status: 422 }));
    await waitFor(() => form().querySelector('[role="alert"]'), "rejection not announced");
    check(input().value === " Keep this original draft ", "failed request lost draft");
    check(streams.length === 0, "rejected request opened a stream");

    button("Run Agent").click();
    await waitFor(() => requests.length === 2, "button retry not sent");
    await type("Next, keyboard");
    accept("run-1");
    await waitFor(() => button("Queue message"), "active queue button missing");
    check(input().value === "Next, keyboard", "new edits lost after successful POST");
    sendKey();
    await waitFor(() => input().value === "", "keyboard did not queue");
    await type("Next, button");
    button("Queue message").click();
    await waitFor(() => queuedStatus()?.textContent.includes("2 messages"), "button did not queue");
    check(requests.length === 2, "active queue incorrectly launched another run");
    check(streams[0].url === "/api/runs/run-1/events", "wrong event stream");

    // Terminal payload is not the end of the stream. A click here still queues.
    streams[0].onmessage({ data: JSON.stringify({ type: "completed" }) });
    await type("Third in line");
    button("Queue message").click();
    await waitFor(() => input().value === "", "terminal-before-done should still queue");
    streams[0].dispatchEvent(new Event("done"));
    await waitFor(() => input().value === "Next, keyboard", "queue did not restore first unsent draft");
    check(requests.length === 2, "queue automatically launched a run");
    check(queuedStatus()?.textContent.includes("2 messages"), "queue drained more than one draft");

    button("Run Agent").click();
    check(requests[2]?.goal === "Next, keyboard", "restored draft did not submit on explicit click");
  }
  window.addEventListener("load", () => void test().then(
    () => { document.documentElement.dataset.composerTest = "passed"; },
    (error) => { document.documentElement.dataset.composerTest = error.message; },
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
  const outcome = html.match(/data-composer-test="([^"]+)"/)?.[1];
  assert.equal(outcome, "passed", outcome || "browser test did not report a result");
  console.log("Composer browser test passed.");
} finally {
  server.close();
  await rm(profile, { recursive: true, force: true });
}
