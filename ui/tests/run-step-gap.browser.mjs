// CHROME_BIN=/path/to/installed/chromium node ui/tests/run-step-gap.browser.mjs /path/to/vite-build
// Loads the exact built JavaScript in a temporary local document, with no HTTP server.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

if (!process.argv[2]) throw new Error("Pass a Vite build directory.");
const build = resolve(process.argv[2]);
const chrome = process.env.CHROME_BIN || "chromium";

function installFixture() {
  const streams = [];
  let launches = 0;
  let acceptSecond;
  window.fetch = (url, options) => {
    if (url === "/api/runs" && options?.method === "POST") {
      launches++;
      if (launches === 1) return Promise.resolve(Response.json({ id: "fixture-first" }, { status: 201 }));
      if (launches === 2) {
        return new Promise((resolve) => {
          acceptSecond = () => resolve(Response.json({ id: "fixture-second" }, { status: 201 }));
        });
      }
      throw new Error("Unexpected run launch");
    }
    if (options?.method && options.method !== "GET") throw new Error("Unexpected fixture mutation");
    if (url === "/api/settings") return Promise.resolve(Response.json({ coding_model: "", vision_model: "", approval_mode: "prompt" }));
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
  const button = (label) => form().querySelector('button[aria-label="' + label + '"]');
  const textIncludes = (text) => document.body.textContent.includes(text);
  const note = () => Array.from(document.querySelectorAll('[role="note"]')).some(
    (element) => element.textContent.includes("Some steps may be missing because run updates were interrupted."),
  );
  const disconnected = () => form().querySelector('[role="alert"]')?.textContent.includes("Run updates disconnected");
  const check = (value, message) => { if (!value) throw new Error(message); };
  async function waitFor(condition, message) {
    for (let i = 0; i < 150; i++) {
      if (condition()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(message);
  }

  async function submit() {
    const textarea = form().querySelector("textarea");
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(textarea, "Synthetic browser fixture");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await waitFor(() => button("Run Agent") && !button("Run Agent").disabled, "Run is unavailable");
    button("Run Agent").click();
  }

  async function test() {
    await waitFor(form, "Missing composer");
    check(!note(), "Step gap appeared before a run");
    await submit();
    await waitFor(() => streams.length === 1 && button("Stop Agent"), "First accepted run did not become active");
    const first = streams[0];
    check(first.url === "/api/runs/fixture-first/events", "Wrong first stream");
    first.onopen();
    first.send({ type: "step_started", agent: "coding", step: 1 });
    await waitFor(() => textIncludes("Steps (1)"), "No observed step");
    check(!note(), "Gap appeared before an interruption");
    first.onerror();
    await waitFor(() => disconnected() && note(), "Interruption did not mark potential missing steps");
    check(button("Stop Agent"), "Disconnect disabled Stop");

    first.onopen();
    await waitFor(() => !disconnected(), "Live connection warning survived reconnect");
    check(note(), "Reconnect falsely implied complete history");
    check(button("Stop Agent") && launches === 1 && streams.length === 1, "Reconnect altered launch or Stop state");

    first.send({ type: "completed", final_answer: "First synthetic answer is intact." });
    first.done();
    await waitFor(() => textIncludes("First synthetic answer is intact.") && button("Run Agent"), "Observed completion was lost");
    check(note() && textIncludes("Steps (2)"), "Terminal run lost the gap note or observed steps");

    await submit();
    await waitFor(() => acceptSecond, "Second launch was not requested");
    check(note() && textIncludes("First synthetic answer is intact."), "Pending launch removed the last accepted run's result or gap");
    acceptSecond();
    await waitFor(() => streams.length === 2 && button("Stop Agent"), "Second accepted run did not become active");
    check(!note(), "Next accepted run inherited the first run's gap");
    first.onerror(); // A late callback from the finished stream must not annotate the next run.
    const second = streams[1];
    second.onopen();
    second.send({ type: "completed", final_answer: "Second synthetic answer." });
    second.done();
    await waitFor(() => textIncludes("Second synthetic answer.") && button("Run Agent"), "Second run did not complete");
    check(!note() && launches === 2, "Stale event contaminated the next run, or a duplicate launch occurred");
  }

  window.addEventListener("load", () => void test().then(
    () => { document.documentElement.dataset.runStepGapTest = "passed"; },
    (err) => { document.documentElement.dataset.runStepGapTest = err.message; },
  ));
}

const index = await readFile(join(build, "index.html"), "utf8");
const assets = [...index.matchAll(/<script\b[^>]*\bsrc="(\/assets\/[a-zA-Z0-9_.-]+\.js)"[^>]*><\/script>/g)];
assert.equal(assets.length, 1, "Expected one bundled module");
const compiled = await readFile(join(build, assets[0][1]), "utf8");
const escapeScript = (script) => script.replace(/<\/script/gi, "<\\/script");
const html = index.replace(assets[0][0], () => [
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; connect-src \'none\'">',
  "<script>(" + installFixture + ")();</script>",
  '<script type="module">' + escapeScript(compiled) + "</script>",
].join("\n"));

const scratch = await mkdtemp(join(tmpdir(), "trussium-step-gap-fixture-"));
try {
  const fixturePath = join(scratch, "index.html");
  await writeFile(fixturePath, html);
  const child = spawn(chrome, [
    "--headless", "--disable-gpu", "--no-first-run", "--disable-background-networking", "--disable-extensions",
    "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND",
    "--virtual-time-budget=10000", "--dump-dom", "--window-size=1024,650",
    "--user-data-dir=" + join(scratch, "profile"), pathToFileURL(fixturePath).href,
  ], { stdio: ["ignore", "pipe", "ignore"], timeout: 25000 });
  let observed = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { observed += chunk; });
  const [code] = await once(child, "close");
  assert.equal(code, 0, "Headless Chromium did not exit cleanly");
  const outcome = observed.match(/data-run-step-gap-test="([^"]+)"/)?.[1];
  assert.equal(outcome, "passed", outcome || "Browser fixture did not report a result");
  console.log("Run Steps gap browser regression passed.");
} finally {
  await rm(scratch, { recursive: true, force: true });
}
