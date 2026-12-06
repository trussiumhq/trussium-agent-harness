// Local-only frontend probe. Start with `ui` built into an isolated directory.
// CHROME_BIN=/path/to/chrome node ui/tests/frontend-perf-probe.mjs <build-dir> [samples=5]
// Uses instrumented, synthetic API responses and a real loopback SSE stream.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const build = resolve(process.argv[2] || ".");
const samples = Number(process.argv[3] || 5);
const chrome = process.env.CHROME_BIN || "chromium";
const eventCount = 120;
const intervalMs = 2;
const mockLaunchDelayMs = 40;
assert(process.argv[2] && Number.isInteger(samples) && samples >= 1 && samples <= 20, "expected a build path and 1–20 samples");

function installProbe(config) {
  const params = new URLSearchParams(location.search);
  const narrow = params.has("narrow");
  const size = (el) => Math.round(el.getBoundingClientRect().width);
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const now = () => performance.now();
  let storageWrites = 0, storageChars = 0, firstEventAt, lastEventAt, doneAt;
  let pendingAt, shellAt, lastDomAt, stepCount = 0, stepCommits = 0;
  let observeSteps = false, maxFrameGapMs = 0, lastFrameAt;
  const NativeEventSource = window.EventSource;
  const nativeSetItem = localStorage.setItem;
  Storage.prototype.setItem = function (key, value) {
    if (String(key).startsWith("trussium_steps_")) {
      storageWrites++;
      storageChars += String(value).length;
    }
    return nativeSetItem.call(this, key, value);
  };
  window.EventSource = class extends NativeEventSource {
    constructor(url) {
      super(url);
      this.addEventListener("message", () => {
        firstEventAt ??= now();
        lastEventAt = now();
      });
      this.addEventListener("done", () => { doneAt = now(); });
    }
  };
  window.fetch = async (url, options) => {
    if (url === "/api/runs" && options?.method === "POST") {
      await wait(config.launchDelay);
      return Response.json({ id: "mock-perf" }, { status: 201 });
    }
    if (url === "/api/settings") return Response.json({
      trussium_url: "", mcp_sandbox_url: "", mcp_sandbox_token: "",
      coding_model: "mock-local-small", vision_model: "mock-vision", fallback_model: "mock-remote",
      desktop_backend: "auto", screenshot_max_dim: 1024, approval_mode: "prompt",
    });
    if (url === "/api/models") return Response.json({ models: ["mock-local-small", "mock-local-medium", "mock-remote"] });
    if (url === "/api/sessions" && !narrow) {
      return Response.json([{ id: "perf-local", title: "MOCK browser benchmark" }]);
    }
    return Response.json([]);
  };

  const goal = () => document.querySelector('form[aria-label="Run composer"] textarea');
  const observer = new MutationObserver(() => {
    if (goal()) shellAt ??= now();
    if (document.querySelector('button[aria-label="Starting run"]')) pendingAt ??= now();
    if (!observeSteps) return;
    for (const summary of document.querySelectorAll("main details > summary")) {
      const count = Number(summary.textContent.match(/^Steps \((\d+)\)/)?.[1] ?? 0);
      if (count > stepCount) {
        stepCount = count;
        stepCommits++;
        lastDomAt = now();
      }
    }
  });
  observer.observe(document.documentElement, { childList: true, characterData: true, attributes: true, subtree: true });
  const frame = (timestamp) => {
    if (observeSteps && firstEventAt !== undefined && lastFrameAt !== undefined) {
      maxFrameGapMs = Math.max(maxFrameGapMs, timestamp - lastFrameAt);
    }
    lastFrameAt = timestamp;
    if (window.frontendProbe === undefined) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);

  async function until(predicate) {
    const limit = now() + 6000;
    while (!predicate()) {
      if (now() > limit) throw new Error("fixture timeout");
      await wait(2);
    }
  }
  function rounded(ms) { return Math.round(ms * 100) / 100; }
  async function test() {
    // Wait for model options and (on desktop) synthetic persisted session.
    await until(() => goal() && document.querySelector("option[value=mock-local-small]") &&
      (narrow || document.querySelector('select[aria-label="Session"]')?.value === "perf-local"));
    const shellReadyMs = rounded(shellAt ?? now());
    const bundleEnd = performance.getEntriesByType("resource").find((entry) => /\/assets\/.*\.js$/.test(entry.name))?.responseEnd;
    if (narrow) {
      const rect = goal().getBoundingClientRect();
      return {
        viewportPx: innerWidth, mainPx: size(document.querySelector("main")), goalPx: size(goal()),
        goalContained: rect.left >= 0 && rect.right <= innerWidth + 1, shellReadyMs,
      };
    }

    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(goal(), "MOCK run, no provider");
    goal().dispatchEvent(new Event("input", { bubbles: true }));
    await wait(0);
    observeSteps = true;
    const clickAt = now();
    document.querySelector('form[aria-label="Run composer"] button[type="submit"]').click();
    await until(() => doneAt !== undefined && stepCount === config.count + 1);
    await wait(60);
    const cached = JSON.parse(localStorage.getItem("trussium_steps_perf-local") || "null");
    const events = cached?.v === 2 ? cached.runs.at(-1)?.events : cached?.events ?? cached;
    const stepsInOrder = Array.isArray(events) && events.length === config.count + 1 &&
      events.every((event, index) => index === config.count ? event.type === "completed" : event.step === index + 1);
    return {
      shellReadyMs,
      bundleEndToShellMs: bundleEnd === undefined ? null : rounded(Math.max(0, shellReadyMs - bundleEnd)),
      clickToPendingMs: pendingAt === undefined ? null : rounded(pendingAt - clickAt),
      firstToLastSseMs: rounded(lastEventAt - firstEventAt),
      lastSseToDomMs: rounded(lastDomAt - lastEventAt),
      domStepCommits: stepCommits,
      storageWrites,
      storageChars,
      maxFrameGapMs: rounded(maxFrameGapMs),
      stepsInOrder,
    };
  }
  window.addEventListener("load", () => void test().then(
    (result) => { window.frontendProbe = result; observer.disconnect(); },
    (error) => { window.frontendProbe = { error: error.message }; observer.disconnect(); },
  ));
}

const config = JSON.stringify({ count: eventCount, launchDelay: mockLaunchDelayMs });
const index = (await readFile(join(build, "index.html"), "utf8")).replace(
  "</head>", `<script>(${installProbe})(${config});</script></head>`,
);
const narrowHost = '<!doctype html><meta charset="utf-8"><iframe src="/?narrow=1" style="border:0;width:390px;height:690px"></iframe>';
const server = createServer(async (req, res) => {
  const path = new URL(req.url, "http://127.0.0.1").pathname;
  if (path === "/narrow-host") return res.setHeader("Content-Type", "text/html").end(narrowHost);
  if (path === "/") return res.setHeader("Content-Type", "text/html").end(index);
  if (path === "/api/runs/mock-perf/events") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    res.flushHeaders();
    let step = 0;
    const timer = setInterval(() => {
      step++;
      if (step <= eventCount) {
        res.write(`data: ${JSON.stringify({
          type: "tool_executed", step, tool: "mock_probe", output: "x".repeat(128), agent: "coding", model: "mock-local-small",
        })}\n\n`);
      } else {
        clearInterval(timer);
        res.end(`data: ${JSON.stringify({ type: "completed", step, final_answer: "Synthetic result" })}\n\nevent: done\ndata: {}\n\n`);
      }
    }, intervalMs);
    res.on("close", () => clearInterval(timer));
    return;
  }
  if (!/^\/assets\/[a-zA-Z0-9_.-]+\.(?:js|css)$/.test(path)) return res.writeHead(404).end();
  try {
    const asset = await readFile(join(build, path));
    res.setHeader("Content-Type", path.endsWith(".css") ? "text/css" : "application/javascript").end(asset);
  } catch { res.writeHead(404).end(); }
});

function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function poll(fn, ms = 11000) {
  const limit = Date.now() + ms;
  while (Date.now() < limit) {
    const result = await fn();
    if (result !== undefined && result !== null) return result;
    await wait(10);
  }
  throw new Error("probe timeout");
}
async function cdp(url) {
  const ws = new WebSocket(url);
  await Promise.race([
    once(ws, "open"), once(ws, "error").then(() => { throw new Error("CDP connection failed"); }),
  ]);
  let seq = 0;
  const outstanding = new Map();
  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(event.data);
    const p = outstanding.get(msg.id);
    if (!p) return;
    outstanding.delete(msg.id);
    clearTimeout(p.deadline);
    if (msg.error) p.reject(new Error(msg.error.message));
    else p.resolve(msg.result);
  });
  return {
    call(method, params = {}) {
      const id = ++seq;
      return new Promise((resolve, reject) => {
        const deadline = setTimeout(() => {
          outstanding.delete(id);
          reject(new Error(`CDP timed out: ${method}`));
        }, 3000);
        outstanding.set(id, { resolve, reject, deadline });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    close: () => ws.close(),
  };
}
const profiles = await mkdtemp(join(tmpdir(), "trussium-perf-ui-"));
async function sample(narrow, index) {
  const profile = await mkdtemp(join(profiles, `sample-${index}-`));
  const child = spawn(chrome, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking", "--no-proxy-server",
    "--window-size=1000,700", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "about:blank",
  ], { stdio: "ignore" });
  let launchError;
  child.on("error", (error) => { launchError = error; });
  let client;
  try {
    const port = await poll(async () => {
      if (launchError) throw launchError;
      return (await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => null))?.split("\n")[0] || null;
    });
    const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    client = await cdp(tabs.find((tab) => tab.type === "page").webSocketDebuggerUrl);
    await client.call("Page.navigate", { url: `http://127.0.0.1:${server.address().port}/${narrow ? "narrow-host" : ""}` });
    const metrics = await poll(async () => {
      const evaluated = await client.call("Runtime.evaluate", {
        expression: narrow
          ? "document.querySelector('iframe')?.contentWindow.frontendProbe ?? null"
          : "window.frontendProbe ?? null",
        returnByValue: true,
      });
      return evaluated.result.value;
    });
    assert(!metrics.error, metrics.error);
    if (!narrow) assert(metrics.stepsInOrder && metrics.clickToPendingMs !== null, "missing run events or pending transition");
    else assert.equal(metrics.viewportPx, 390);
    return metrics;
  } finally {
    client?.close();
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      const deadline = setTimeout(() => child.kill("SIGKILL"), 2500);
      await exited;
      clearTimeout(deadline);
    }
  }
}

function aggregate(rows) {
  const out = {};
  for (const key of Object.keys(rows[0]).filter((key) => typeof rows[0][key] === "number")) {
    const values = rows.map((row) => row[key]).filter((n) => typeof n === "number").sort((a, b) => a - b);
    const mid = values.length >> 1;
    const median = values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
    out[key] = { min: values[0], median: Math.round(median * 100) / 100, max: values.at(-1) };
  }
  return out;
}
server.listen(0, "127.0.0.1");
await once(server, "listening");
try {
  const desktop = [];
  for (let i = 0; i < samples; i++) desktop.push(await sample(false, i));
  const narrow = await sample(true, samples);
  console.log(JSON.stringify({
    synthetic: true, samples, payload: { eventCount, intervalMs, mockLaunchDelayMs }, desktop, narrow,
    desktopSummary: aggregate(desktop),
  }, null, 2));
} finally {
  server.closeAllConnections();
  server.close();
  await rm(profiles, { recursive: true, force: true, maxRetries: 3 });
}
