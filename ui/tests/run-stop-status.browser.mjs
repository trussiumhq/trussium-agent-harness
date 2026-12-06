// CHROME_BIN="/path/to/Chrome" node ui/tests/run-stop-status.browser.mjs /path/to/isolated/vite-build
// Optional: STOP_SCREENSHOT_PATH=/tmp/stop-status-mock.png to capture the 390px fixture.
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
  const params = new URLSearchParams(location.search);
  const cancels = [], streams = [];
  const settings = { coding_model: "", vision_model: "", approval_mode: "prompt" };
  window.fetch = (url, options) => {
    if (url === "/api/runs" && options?.method === "POST") {
      return Promise.resolve(Response.json({ id: `mock-${streams.length + 1}` }, { status: 201 }));
    }
    if (/^\/api\/runs\/mock-\d+\/cancel$/.test(url) && options?.method === "POST") {
      return new Promise((resolve, reject) => cancels.push({ url, resolve, reject }));
    }
    if (url === "/api/settings") return Promise.resolve(Response.json(settings));
    if (url === "/api/models") return Promise.resolve(Response.json({ models: [] }));
    return Promise.resolve(Response.json([]));
  };
  window.EventSource = class extends EventTarget {
    constructor(url) { super(); this.url = url; streams.push(this); }
    close() {}
    send(event) { this.onmessage({ data: JSON.stringify(event) }); }
    done() { this.dispatchEvent(new Event("done")); }
  };

  const form = () => document.querySelector('form[aria-label="Run composer"]');
  const button = (label) => form().querySelector(`button[aria-label="${label}"]`);
  const runStatus = () => document.querySelector('.workbench-header-summary [role="status"]')?.textContent;
  const check = (value, label) => { if (!value) throw new Error(label); };
  async function waitFor(predicate, label) {
    for (let i = 0; i < 100; i++) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(label);
  }
  async function start() {
    const textarea = form().querySelector("textarea");
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(textarea, "Synthetic stop-status fixture");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await waitFor(() => !button("Run Agent")?.disabled, "Run never became available");
    button("Run Agent").click();
    await waitFor(() => button("Stop Agent"), "Stop never became available");
    return streams.at(-1);
  }
  async function test() {
    await waitFor(form, "Missing composer");
    if (params.has("narrow")) check(innerWidth === 390, "Stop test did not run at 390px");
    const first = await start();
    if (params.has("capture")) {
      button("Stop Agent").click();
      first.send({ type: "cancelled", run_id: "mock-1" });
      cancels[0].resolve(Response.json({ cancelled: true }));
      await waitFor(() => document.body.textContent.includes("Stop request acknowledged"), "Missing capture state");
      const label = document.createElement("div");
      label.textContent = "MOCK · Synthetic run";
      label.style.cssText = "position:fixed;top:60px;right:10px;z-index:99;background:#172554;color:#fff;padding:5px 8px;border:1px solid #60a5fa;border-radius:5px;font:700 11px system-ui";
      document.body.append(label);
      return;
    }
    const stop = button("Stop Agent");
    stop.focus();
    stop.click();
    stop.click();
    check(cancels.length === 1, `Double-click issued ${cancels.length} Stop requests`);
    check(cancels[0].url === "/api/runs/mock-1/cancel", "Stop targeted the wrong run");
    await waitFor(() => runStatus()?.includes("Sending stop request"), "No pending request status");
    check(stop.getAttribute("aria-disabled") === "true", "Pending Stop remains available to accessibility tools");
    check(document.activeElement === stop, "Pending Stop lost keyboard focus");

    cancels[0].resolve(Response.json({ detail: "rejected" }, { status: 404 }));
    await waitFor(() => form().querySelector('[role="alert"]')?.textContent.includes("Stop request was rejected"), "Rejected Stop not announced");
    check(runStatus()?.includes("Running"), "Rejection claimed a stop");
    const retry = button("Stop Agent");
    check(retry?.getAttribute("aria-disabled") === "false", "Rejected Stop could not be retried");
    retry.click();

    cancels[1].resolve(Response.json({ cancelled: true }));
    await waitFor(() => runStatus()?.includes("Stopping"), "Positive HTTP acknowledgement did not show Stopping");
    check(document.body.textContent.includes("Steps (0) · Stopping") && document.body.textContent.includes("Waiting for the run to finish"),
      "Steps still show ordinary running after the Stop acknowledgement");
    first.send({ type: "cancelled", run_id: "mock-1" });
    first.send({ type: "cancelled", subagent_id: "mock-child", step: 0 });
    await waitFor(() => document.body.textContent.includes("Stop request acknowledged"), "Activity mislabeled the acknowledgement as cancellation");
    check(runStatus()?.includes("Stopping"), "Immediate server acknowledgement was shown as terminal");
    check(!document.body.textContent.includes("Run cancelled"), "Result announced cancellation while active");
    check(!button("Run Agent"), "Composer offered another launch before done");
    button("Stopping").click();
    check(cancels.length === 2, "Acknowledged Stop made a duplicate POST");
    first.onerror();
    await waitFor(() => form().querySelector('[role="alert"]')?.textContent.includes("may still be active"), "Disconnected Stop falsely implied a finished run");
    check(runStatus()?.includes("Stopping") && !document.body.textContent.includes("Run cancelled"), "Disconnect fabricated a cancelled result");
    first.onopen();
    check(document.documentElement.scrollWidth === innerWidth && form().getBoundingClientRect().right <= innerWidth,
      "Stop status overflowed the workbench");

    first.send({ type: "cancelled", step: 0 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    check(runStatus()?.includes("Stopping"), "Run was shown as stopped before its stream closed");
    first.done();
    await waitFor(() => runStatus()?.includes("Cancelled"), "Worker cancellation and done did not settle status");
    check(document.body.textContent.includes("Run cancelled"), "Worker cancellation did not render an honest result");

    const second = await start();
    button("Stop Agent").click();
    second.send({ type: "cancelled", run_id: "mock-2" });
    await waitFor(() => runStatus()?.includes("Stopping"), "Stream acknowledgement did not show Stopping ahead of HTTP");
    second.send({ type: "completed", final_answer: "Synthetic completion won the race." });
    second.done();
    await waitFor(() => runStatus()?.includes("Completed"), "Late Stop overrode an actual completion");
    check(document.body.textContent.includes("Synthetic completion won the race."), "Completion result was lost");

    const third = await start();
    cancels[2].resolve(Response.json({ cancelled: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    check(runStatus()?.includes("Running") && button("Stop Agent"), "Old HTTP response contaminated the next run");
    button("Stop Agent").click();
    cancels[3].reject(new Error("synthetic network loss"));
    await waitFor(() => form().querySelector('[role="alert"]')?.textContent.includes("Could not confirm the stop request"), "Unknown delivery was not reported");
    check(runStatus()?.includes("Running"), "Unknown delivery implied a stop");
    third.send({ type: "cancelled", run_id: "mock-3" });
    await waitFor(() => runStatus()?.includes("Stopping"), "Late acknowledgement did not update status");
    check(!form().querySelector('[role="alert"]'), "Late acknowledgement did not clear the Stop error");
    third.done();
    await waitFor(() => runStatus()?.includes("Result unavailable"), "Acknowledgement plus unlabelled done fabricated cancellation");
    check(document.body.textContent.includes("Run result unavailable"), "Missing terminal outcome was not distinguished");
    check(!document.body.textContent.includes("Run cancelled"), "Acknowledgement alone rendered a cancelled result");
  }
  window.addEventListener("load", () => void test().then(
    () => { document.documentElement.dataset.stopTest = "passed"; },
    (error) => { document.documentElement.dataset.stopTest = error.message; },
  ));
}
const index = (await readFile(join(build, "index.html"), "utf8")).replace(
  "</head>", `<script>(${installFixture})();</script></head>`,
);
// Chromium's desktop window imposes a minimum outer width. Use an exact-width iframe.
const narrowHost = `<!doctype html><meta charset="utf-8"><body style="margin:0;background:#18181b">
  <iframe title="390 pixel workbench" src="/?narrow=1" style="display:block;border:0;width:390px;height:690px"></iframe>
  <script>
    const timer = setInterval(() => {
      const result = document.querySelector("iframe").contentDocument?.documentElement.dataset.stopTest;
      if (result) { document.documentElement.dataset.stopTest = result; clearInterval(timer); }
    }, 10);
  </script></body>`;
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const path = url.pathname;
  if (path === "/narrow-host") {
    return res.setHeader("Content-Type", "text/html").end(url.searchParams.has("capture")
      ? narrowHost.replace("narrow=1", "narrow=1&amp;capture=1")
      : narrowHost);
  }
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
async function runChrome(path, size, args) {
  const browserProfile = await mkdtemp(join(profile, "profile-"));
  const child = spawn(chrome, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking", "--hide-scrollbars",
    `--user-data-dir=${browserProfile}`, "--virtual-time-budget=12000", `--window-size=${size}`, ...args,
    `http://127.0.0.1:${server.address().port}/${path}`,
  ], { stdio: ["ignore", "pipe", "ignore"], timeout: 25000 });
  let html = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { html += chunk; });
  const [code] = await once(child, "close");
  assert.equal(code, 0, "headless Chrome should exit cleanly");
  if (args.includes("--dump-dom")) {
    const outcome = html.match(/data-stop-test="([^"]+)"/)?.[1];
    assert.equal(outcome, "passed", outcome || "browser test did not report a result");
  }
}
try {
  await runChrome("", "900,560", ["--dump-dom"]);
  await runChrome("narrow-host", "390,690", ["--dump-dom"]);
  if (process.env.STOP_SCREENSHOT_PATH) {
    const image = resolve(process.env.STOP_SCREENSHOT_PATH);
    await runChrome("narrow-host?capture=1", "390,690", [`--screenshot=${image}`]);
    assert.equal((await readFile(image)).subarray(1, 4).toString(), "PNG");
  }
  console.log("Run Stop status browser tests passed (desktop and 390px).");
} finally {
  server.close();
  await rm(profile, { recursive: true, force: true });
}
