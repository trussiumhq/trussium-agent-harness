// Run against a disposable Vite build:
// node ui/node_modules/vite/bin/vite.js build ui --outDir /tmp/trussium-results-build
// CHROME_BIN="/path/to/Chrome" node ui/tests/one-off-run-result.browser.mjs /tmp/trussium-results-build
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
  const requests = [], responses = [], streams = [], copies = [], heldCopies = [];
  let fetches = 0, writes = 0, clipboardMode = "write";
  const nativeSet = Storage.prototype.setItem;
  Storage.prototype.setItem = function (...args) {
    writes++;
    return nativeSet.apply(this, args);
  };
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText(text) {
        copies.push(text);
        if (clipboardMode === "deny") return Promise.reject(new Error("clipboard denied"));
        if (clipboardMode === "hold") return new Promise((resolve) => heldCopies.push(resolve));
        return Promise.resolve();
      },
    },
  });
  const session = { id: "session-1", title: "Saved conversation" };
  const settings = {
    trussium_url: "", mcp_sandbox_url: "", mcp_sandbox_token: "",
    coding_model: "", vision_model: "", fallback_model: "",
    desktop_backend: "auto", screenshot_max_dim: 1024, approval_mode: "prompt",
  };
  window.fetch = (url, options) => {
    fetches++;
    if (url === "/api/runs" && options?.method === "POST") {
      requests.push(JSON.parse(options.body));
      return new Promise((resolve) => responses.push(resolve));
    }
    if (url === "/api/settings") return Promise.resolve(Response.json(settings));
    if (url === "/api/models") return Promise.resolve(Response.json({ models: [] }));
    if (url === "/api/sessions") return Promise.resolve(Response.json([session]));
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
      await tick();
    }
    throw new Error(label);
  }
  const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
  const form = () => document.querySelector('form[aria-label="Run composer"]');
  const input = () => form().querySelector("textarea");
  const result = () => document.querySelector('section[aria-label="One-off run result"]');
  const copy = () => result()?.querySelector('button[type="button"]');
  function checkChangeEvidence() {
    check(result()?.querySelector("p > strong")?.textContent === "Change evidence unavailable.", "missing separate change evidence label");
    check(result()?.textContent.includes("That does not mean nothing changed."), "unavailable evidence was ambiguous");
  }
  const sessionSelect = () => document.querySelector('select[aria-label="Session"]');
  async function selectSession(id) {
    sessionSelect().value = id;
    sessionSelect().dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
  }
  async function post(text, expectedSession) {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input(), text);
    input().dispatchEvent(new Event("input", { bubbles: true }));
    await tick();
    const count = requests.length;
    form().requestSubmit();
    await waitFor(() => requests.length === count + 1, "run request missing");
    check(requests.at(-1).session_id === expectedSession, "run launched in the wrong scope");
    return responses.shift();
  }
  async function accept(id, respond) {
    respond(Response.json({ id }, { status: 201 }));
    await waitFor(() => streams.at(-1)?.url === `/api/runs/${id}/events`, "accepted stream missing");
    return streams.at(-1);
  }
  const emit = (stream, event) => stream.onmessage({ data: JSON.stringify(event) });
  const done = (stream) => stream.dispatchEvent(new Event("done"));
  async function test() {
    await waitFor(() => form() && sessionSelect().value === session.id, "workspace fixture did not initialize");
    await selectSession("");
    const first = await accept("run-1", await post("A one-off", null));
    emit(first, { type: "completed", subagent_id: "child", final_answer: "Wrong answer" });
    await tick();
    check(!result(), "child terminal event appeared as a run result");
    const sendsBeforeEvidence = requests.length;
    const fetchesBeforeEvidence = fetches;
    emit(first, { type: "model_attempt", step: 1, attempt: 1, phase: "initial",
      outcome: "failed", usage_status: "not_dispatched", input_tokens: null, output_tokens: null });
    emit(first, { type: "model_attempt", step: 1, attempt: 2, phase: "pre_dispatch_retry",
      model: "mock-requested-alias", outcome: "response_received", usage_status: "reported", input_tokens: 12, output_tokens: 0 });
    emit(first, { type: "model_attempt", step: 2, attempt: 1, phase: "initial",
      outcome: "failed", usage_status: "unknown", input_tokens: 42, output_tokens: 0 });
    emit(first, { type: "tool_executed", step: 3, tool: "read_file", agent: "coding",
      arguments: { path: "fixture-private-path" }, output: "fixture-private-result" });
    const attemptSteps = () => [...document.querySelectorAll("summary")].find((summary) =>
      summary.textContent.includes("Steps (") && summary.parentElement.textContent.includes("Harness model call"))?.parentElement;
    await waitFor(attemptSteps, "attempt evidence did not reach Steps");
    const steps = attemptSteps();
    steps.open = true;
    check(steps.textContent.includes("Harness model call 1 · not sent to runtime"), "known unsent attempt mislabeled");
    check(steps.textContent.includes("Harness model call 2 · connection retry · reported: 12 input, 0 output tokens"), "reported usage not labeled");
    check(steps.textContent.includes("Requested model: mock-requested-alias"), "request alias mislabeled as an executed model");
    check(steps.textContent.includes("Harness model call 1 · usage unknown") && !steps.textContent.includes("42 input"), "unknown usage rendered as measured");
    const rows = steps.querySelector('ol[aria-label="Observed step updates"]');
    check(rows?.querySelectorAll(".run-step-row").length === 5 && rows.textContent.includes("Read a file")
      && rows.textContent.includes("Step 3") && !rows.textContent.includes("fixture-private"),
      "one-off Steps did not show the safe action and real step without the payload");
    check(requests.length === sendsBeforeEvidence && fetches === fetchesBeforeEvidence, "displaying attempt evidence made a request");
    const answer = "  I updated the example file.\n  <" + "script>this is text</" + "script>  ";
    const evidenceFetches = fetches, evidenceWrites = writes;
    emit(first, { type: "completed", final_answer: answer });
    done(first);
    await waitFor(() => result()?.textContent.includes(answer), "one-off answer not rendered");
    checkChangeEvidence();
    check(fetches === evidenceFetches && writes === evidenceWrites, "showing change-evidence status started collection");
    check(!result().querySelector("script"), "one-off answer was injected as markup");
    check(copies.length === 0, "answer was copied without a request");
    const copyFetches = fetches, copyPosts = requests.length, copyWrites = writes;
    const firstCopy = copy();
    check(firstCopy?.textContent === "Copy answer", "answered result has no explicit copy action");
    firstCopy.focus();
    firstCopy.click();
    await waitFor(() => result()?.textContent.includes("Answer copied."), "copy success not announced");
    check(copies.length === 1 && copies[0] === answer, "copy changed text or whitespace");
    check(document.activeElement === firstCopy, "copy moved focus");
    clipboardMode = "deny";
    firstCopy.click();
    await waitFor(() => result()?.textContent.includes("Select the answer text"), "clipboard fallback missing");
    check(document.activeElement === firstCopy, "clipboard denial moved focus");
    check(fetches === copyFetches && requests.length === copyPosts && writes === copyWrites, "copy caused fetch, run, or storage side effect");
    clipboardMode = "hold";
    firstCopy.click();
    await waitFor(() => heldCopies.length === 1, "delayed clipboard fixture missing");

    const reject = await post("Keep the draft", null);
    check(result()?.textContent.includes(answer), "pending submit erased the previous result");
    reject(Response.json({ detail: "rejected" }, { status: 422 }));
    await waitFor(() => form().querySelector('[role="alert"]'), "rejection not announced");
    check(result()?.textContent.includes(answer), "rejected submit erased the previous result");
    check(input().value === "Keep the draft", "rejected submit erased the draft");

    const second = await accept("run-2", await post("Next one-off", null));
    check(!result(), "accepted submit kept the previous result");
    emit(first, { type: "completed", final_answer: "Late old result" });
    await tick();
    check(!result(), "late event from another run became the result");
    const nextAnswer = "A different answer from the next run.";
    emit(second, { type: "completed", final_answer: nextAnswer });
    done(second);
    await waitFor(() => result()?.textContent.includes(nextAnswer), "next answered result missing");
    heldCopies.shift()();
    await tick();
    check(!result().textContent.includes("Answer copied."), "late clipboard result leaked to the next run");
    clipboardMode = "write";
    copy().click();
    await waitFor(() => result()?.textContent.includes("Answer copied."), "next result did not copy");
    check(copies.at(-1) === nextAnswer, "next copy used a stale result");

    const third = await accept("run-3", await post("Reach step limit", null));
    emit(third, { type: "max_steps_reached" });
    done(third);
    await waitFor(() => result()?.textContent.includes("Step limit reached"), "step-limit result missing");
    checkChangeEvidence();
    check(!result().textContent.includes(nextAnswer), "step-limit result included prior answer");
    check(!copy(), "step-limit result displayed copy");

    const fourth = await accept("run-4", await post("No terminal event", null));
    done(fourth);
    await waitFor(() => result()?.textContent.includes("Run result unavailable"), "missing terminal result was not disclosed");
    checkChangeEvidence();
    check(!copy(), "unavailable result displayed copy");

    await selectSession(session.id);
    check(!result(), "one-off result bled into a saved conversation");
    const fifth = await accept("run-5", await post("Saved session run", session.id));
    emit(fifth, { type: "completed", final_answer: "Saved session answer" });
    done(fifth);
    await tick();
    check(!result(), "saved session showed one-off result card");
  }
  window.addEventListener("load", () => void test().then(
    () => { document.documentElement.dataset.oneOffResultTest = "passed"; },
    (error) => { document.documentElement.dataset.oneOffResultTest = error.message; },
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
const profile = await mkdtemp(join(tmpdir(), "trussium-result-test-"));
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
  const outcome = html.match(/data-one-off-result-test="([^"]+)"/)?.[1];
  assert.equal(outcome, "passed", outcome || "browser test did not report a result");
  console.log("One-off run result browser test passed.");
} finally {
  server.close();
  await rm(profile, { recursive: true, force: true });
}
