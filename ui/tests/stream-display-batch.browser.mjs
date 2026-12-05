// Run against a disposable Vite build:
// node ui/node_modules/vite/bin/vite.js build ui --outDir /tmp/trussium-stream-build
// CHROME_BIN="/path/to/Chrome" node ui/tests/stream-display-batch.browser.mjs /tmp/trussium-stream-build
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
  const sessions = [{ id: "A", title: "MOCK A" }, { id: "B", title: "MOCK B" }];
  const cachedB = [{ type: "tool_executed", step: 9, tool: "saved-B" }];
  localStorage.setItem("trussium_steps_B", JSON.stringify(cachedB));
  const frames = new Map(), timers = new Map();
  let seq = 0;
  window.requestAnimationFrame = (callback) => { frames.set(++seq, callback); return seq; };
  window.cancelAnimationFrame = (id) => { frames.delete(id); };
  const timeout = window.setTimeout.bind(window);
  const clear = window.clearTimeout.bind(window);
  window.setTimeout = (callback, ms, ...args) => {
    if (ms !== 50) return timeout(callback, ms, ...args);
    timers.set(++seq, callback);
    return seq;
  };
  window.clearTimeout = (id) => { if (!timers.delete(id)) clear(id); };
  const settings = {
    trussium_url: "", mcp_sandbox_url: "", mcp_sandbox_token: "",
    coding_model: "auto", vision_model: "", fallback_model: "",
    desktop_backend: "auto", screenshot_max_dim: 1024, approval_mode: "prompt",
  };
  window.fetch = (url, options) => {
    if (url === "/api/runs" && options.method === "POST") return Promise.resolve(Response.json({ id: `mock-${streams.length}` }, { status: 201 }));
    if (url === "/api/settings") return Promise.resolve(Response.json(settings));
    if (url === "/api/models") return Promise.resolve(Response.json({ models: [] }));
    if (url === "/api/sessions") return Promise.resolve(Response.json(sessions));
    return Promise.resolve(Response.json([]));
  };
  window.EventSource = class extends EventTarget {
    constructor() { super(); this.closes = 0; streams.push(this); }
    close() { this.closes++; }
  };

  const check = (value, label) => { if (!value) throw new Error(label); };
  const settle = () => new Promise((resolve) => timeout(resolve, 0));
  async function waitFor(predicate, label) {
    for (let i = 0; i < 100; i++) {
      if (predicate()) return;
      await settle();
    }
    throw new Error(label);
  }
  const cache = (session) => JSON.parse(localStorage.getItem(`trussium_steps_${session}`));
  const selector = () => document.querySelector('select[aria-label="Session"]');
  const emit = (source, event) => source.onmessage({ data: JSON.stringify(event) });
  const step = (source, number) => emit(source, { type: "tool_executed", step: number, tool: "MOCK A action" });
  const cachedSteps = (session) => JSON.stringify(cache(session)?.map((event) => event.step));
  async function start() {
    const before = streams.length;
    const input = document.querySelector('form[aria-label="Run composer"] textarea');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input, "Synthetic stream, no provider");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    document.querySelector('button[aria-label="Run Agent"]').click();
    await waitFor(() => streams.length === before + 1, "mock stream not started");
    return streams[before];
  }

  async function test() {
    await waitFor(() => selector()?.value === "A", "fixture session A missing");
    const first = await start();
    step(first, 1);
    emit(first, { type: "approval_required", step: 2, tool: "mock read-only input" });
    await waitFor(() => document.body.textContent.includes("APPROVAL REQUIRED"), "approval UI waited for the display frame");
    check(cache("A") === null && frames.size === 1 && timers.size === 1, "events did not wait for one shared display batch");
    emit(first, { type: "completed", step: 3, final_answer: "Synthetic done" });
    first.dispatchEvent(new Event("done"));
    await waitFor(() => document.body.textContent.includes("Status: Completed"), "terminal state missing");
    check(cachedSteps("A") === "[1,2,3]" && first.closes === 1 && frames.size === 0 && timers.size === 0, "done lost or duplicated a tail event, or left a pending callback");
    step(first, 999);
    check(cachedSteps("A") === "[1,2,3]", "closed stream accepted a late event");

    const second = await start();
    step(second, 1);
    selector().value = "B";
    selector().dispatchEvent(new Event("change", { bubbles: true }));
    await waitFor(() => document.body.textContent.includes("saved-B"), "current session did not restore its own steps");
    check(!document.body.textContent.includes("MOCK A action"), "originating session's active events leaked into the selected session");
    check(JSON.stringify(cache("B")) === JSON.stringify(cachedB), "switching sessions rewrote the selected session cache");

    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    check(cachedSteps("A") === "[1]" && second.closes === 0, "cacheable pagehide did not persist without closing");
    step(second, 2);
    if (typeof window.__trussiumProbeUnmount === "function") {
      window.__trussiumProbeUnmount();
      await settle();
      check(!document.querySelector('form[aria-label="Run composer"]'), "React fixture did not unmount");
    } else {
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false }));
    }
    check(cachedSteps("A") === "[1,2]" && second.closes === 1 && frames.size === 0 && timers.size === 0, "page departure did not drain its own tail and clean up");
    check(JSON.stringify(cache("B")) === JSON.stringify(cachedB), "background run wrote under the wrong session");
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false }));
    step(second, 3);
    check(cachedSteps("A") === "[1,2]" && second.closes === 1, "duplicate cleanup or late event changed the cache");
  }
  window.addEventListener("load", () => void test().then(
    () => { document.documentElement.dataset.streamBatchTest = "passed"; },
    (error) => { document.documentElement.dataset.streamBatchTest = error.message; },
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
  const outcome = html.match(/data-stream-batch-test="([^"]+)"/)?.[1];
  assert.equal(outcome, "passed", outcome || "browser test did not report a result");
  console.log("Stream batch browser test passed.");
} finally {
  server.close();
  await rm(profile, { recursive: true, force: true });
}
