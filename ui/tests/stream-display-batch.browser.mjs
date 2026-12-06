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
  const cachedB = { v: 1, sessionId: "B", runId: "prior-B", truncated: false, events: [{ type: "approval_required", step: 9 }] };
  localStorage.setItem("trussium_steps_B", JSON.stringify(cachedB));
  const assistant = (id, session_id, run_id, content) => ({ id, session_id, run_id, role: "assistant", content, created_at: "" });
  const aPrevious = assistant(1, "A", "prior-A", "Previous answer in A");
  const aCurrent = assistant(2, "A", "mock-0", "Synthetic done");
  const aUnrelated = assistant(3, "A", "other-A", "Unrelated newer answer in A");
  const bCurrent = assistant(4, "B", "prior-B", "Cached answer in B");
  const bUnrelated = assistant(5, "B", "other-B", "Unrelated newer answer in B");
  let firstFinished = false;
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
    if (url === "/api/sessions/A/messages") return Promise.resolve(Response.json(firstFinished ? [aPrevious, aCurrent, aUnrelated] : [aPrevious]));
    if (url === "/api/sessions/B/messages") return Promise.resolve(Response.json([bCurrent, bUnrelated]));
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
  const latest = (session) => {
    const saved = cache(session);
    return saved?.v === 2 ? saved.runs.at(-1) : saved;
  };
  const selector = () => document.querySelector('select[aria-label="Session"]');
  const selectSession = (session) => {
    selector().value = session;
    selector().dispatchEvent(new Event("change", { bubbles: true }));
  };
  const emit = (source, event) => source.onmessage({ data: JSON.stringify(event) });
  const step = (source, number) => emit(source, { type: "tool_executed", step: number, tool: "MOCK A action" });
  const cachedSteps = (session) => JSON.stringify(latest(session)?.events.map((event) => event.step));
  const bubble = (answer) => Array.from(document.querySelectorAll("div")).find((element) =>
    Array.from(element.childNodes).some((node) => node.nodeType === Node.TEXT_NODE && node.textContent === answer));
  const summary = (answer) => bubble(answer)?.querySelector("details > summary");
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
    await waitFor(() => selector()?.value === "A" && bubble(aPrevious.content), "fixture session A missing");
    const first = await start();
    await waitFor(() => document.body.textContent.includes("Steps (0) · Running") && !summary(aPrevious.content),
      "live run without its own assistant did not get standalone Steps");
    step(first, 1);
    emit(first, { type: "approval_required", step: 2, tool: "mock read-only input" });
    await waitFor(() => document.body.textContent.includes("APPROVAL REQUIRED"), "approval UI waited for the display frame");
    check(cache("A") === null && frames.size === 1 && timers.size === 1, "events did not wait for one shared display batch");
    firstFinished = true;
    emit(first, { type: "completed", step: 3, final_answer: aCurrent.content });
    first.dispatchEvent(new Event("done"));
    await waitFor(() => document.body.textContent.includes("Status: Completed"), "terminal state missing");
    check(cachedSteps("A") === "[1,2,3]" && first.closes === 1 && frames.size === 0 && timers.size === 0, "done lost or duplicated a tail event, or left a pending callback");
    check(cache("A").v === 2 && cache("A").sessionId === "A" && latest("A").runId === "mock-0",
      "first batch did not retain its accepted run/session ownership");
    const raw = localStorage.getItem("trussium_steps_A");
    check(!raw.includes("MOCK A action") && !raw.includes("mock read-only input") && !raw.includes(aCurrent.content),
      "persistent summary included live-only event text");
    await waitFor(() => summary(aCurrent.content)?.textContent.includes("Steps (3)"), "live run did not attach to its matching assistant");
    check(!summary(aPrevious.content) && !summary(aUnrelated.content), "live steps attached to an unrelated answer");
    const liveRows = bubble(aCurrent.content).querySelector('ol[aria-label="Observed step updates"]');
    check(liveRows?.querySelectorAll(".run-step-row").length === 3
      && liveRows.textContent.includes("Tool returned") && liveRows.textContent.includes("Approval needed")
      && !liveRows.textContent.includes("MOCK A action"), "assistant Steps did not use the scoped readable rows");
    step(first, 999);
    check(cachedSteps("A") === "[1,2,3]", "closed stream accepted a late event");

    const second = await start();
    step(second, 1);
    selectSession("B");
    await waitFor(() => summary(bCurrent.content)?.textContent.includes("Steps (1)") && bubble(bUnrelated.content),
      "current session did not restore the exact matching cached steps");
    check(!summary(bUnrelated.content), "cached steps attached to the newest but unrelated answer");
    check(summary(bCurrent.content).parentElement.textContent.includes("Step 9"), "cached step label was lost");
    check(!document.body.textContent.includes("APPROVAL REQUIRED"), "hydrated display invoked approval UI");
    check(!document.body.textContent.includes("MOCK A action"), "originating session's active events leaked into the selected session");
    check(JSON.stringify(cache("B")) === JSON.stringify(cachedB), "switching sessions rewrote the selected session cache");
    check(frames.size === 1 && timers.size === 1 && latest("A").runId === "mock-0",
      "changing session unexpectedly published the pending frame");
    selectSession("A");
    await waitFor(() => selector()?.value === "A" && bubble(aUnrelated.content)
      && document.body.textContent.includes("Steps (0) · Running"), "returning to A lost the live accepted run");
    check(frames.size === 1 && timers.size === 1 && latest("A").runId === "mock-0",
      "round trip did not preserve the pending Steps frame");
    frames.values().next().value();
    await waitFor(() => document.body.textContent.includes("Steps (1) · Running"), "pending frame did not publish to A on return");
    check(cachedSteps("A") === "[1]" && latest("A").runId === "mock-1" && !summary(aUnrelated.content)
      && frames.size === 0 && timers.size === 0, "returned Steps frame did not retain its accepted run and session");
    check(cache("A").runs[0].runId === "mock-0" && summary(aCurrent.content)?.textContent.includes("Steps (3)"),
      "next run replaced an earlier assistant's exact Steps");

    step(second, 2);
    selectSession("B");
    await waitFor(() => summary(bCurrent.content)?.textContent.includes("Steps (1)"), "second switch did not restore B");
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    check(cachedSteps("A") === "[1,2]" && latest("A").runId === "mock-1" && second.closes === 0,
      "cacheable pagehide did not preserve the originating run without closing");
    step(second, 3);
    if (typeof window.__trussiumProbeUnmount === "function") {
      window.__trussiumProbeUnmount();
      await settle();
      check(!document.querySelector('form[aria-label="Run composer"]'), "React fixture did not unmount");
    } else {
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false }));
    }
    check(cachedSteps("A") === "[1,2,3]" && second.closes === 1 && frames.size === 0 && timers.size === 0, "page departure did not drain its own tail and clean up");
    check(JSON.stringify(cache("B")) === JSON.stringify(cachedB), "background run wrote under the wrong session");
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false }));
    step(second, 4);
    check(cachedSteps("A") === "[1,2,3]" && second.closes === 1, "duplicate cleanup or late event changed the cache");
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
