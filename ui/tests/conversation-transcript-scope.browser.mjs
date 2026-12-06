// Point this at a disposable Vite output or the checked-in static directory:
// CHROME_BIN="/path/to/Chrome" node ui/tests/conversation-transcript-scope.browser.mjs /tmp/trussium-transcript-build
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

function installFixture() {
  const sessions = [{ id: "sess-a", title: "Conversation Alpha" }, { id: "sess-b", title: "Conversation Beta" }];
  const settings = {
    trussium_url: "", mcp_sandbox_url: "", mcp_sandbox_token: "", coding_model: "auto", vision_model: "",
    fallback_model: "", desktop_backend: "auto", screenshot_max_dim: 1024, approval_mode: "prompt",
  };
  const pending = new Map(), counts = new Map(), streams = [], effects = [], errors = [];
  window.addEventListener("error", (event) => errors.push(event.message || "page error"));
  window.addEventListener("unhandledrejection", (event) => errors.push(String(event.reason || "unhandled rejection")));
  window.fetch = (url, init) => {
    if (url === "/api/settings") return Promise.resolve(Response.json(settings));
    if (url === "/api/models") return Promise.resolve(Response.json({ models: [] }));
    if (url === "/api/sessions" && !init?.method) return Promise.resolve(Response.json(sessions));
    const match = /^\/api\/sessions\/(sess-[ab])\/messages$/.exec(url);
    if (match && !init?.method) {
      const session = match[1];
      const number = (counts.get(session) || 0) + 1;
      counts.set(session, number);
      return new Promise((resolve) => pending.set(`${session}:${number}`, { session, resolve }));
    }
    if (url === "/api/runs" && init?.method === "POST" && JSON.parse(init.body).session_id === "sess-a") {
      effects.push("synthetic run acceptance");
      return Promise.resolve(Response.json({ id: "fixture-run" }, { status: 201 }));
    }
    if (url === "/api/projects" || url === "/api/runs") return Promise.resolve(Response.json([]));
    if (url === "/api/auth/status" || url === "/api/telemetry/providers") return Promise.resolve(Response.json({}));
    errors.push(`unexpected request ${url}`);
    throw new Error("Unexpected request");
  };
  window.EventSource = class extends EventTarget {
    constructor(url) { super(); streams.push({ url, stream: this }); }
    close() {}
  };

  const check = (value, label) => { if (!value) throw new Error(label); };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  async function waitFor(test, label) {
    for (let n = 0; n < 120; n++) {
      if (test()) return;
      await settle();
    }
    throw new Error(label);
  }
  const selector = () => document.querySelector('select[aria-label="Session"]');
  const composer = () => document.querySelector('form[aria-label="Run composer"] textarea');
  const sees = (answer) => document.body.textContent.includes(answer);
  const prompt = "Synthetic refresh, no model call";
  const promptCount = () => Array.from(document.querySelectorAll("main div")).filter((element) =>
    Array.from(element.childNodes).some((node) => node.nodeType === Node.TEXT_NODE && node.textContent === prompt),
  ).length;
  function select(session) {
    selector().value = session;
    selector().dispatchEvent(new Event("change", { bubbles: true }));
  }
  function release(key, content, includeSavedPrompt = false) {
    const request = pending.get(key);
    check(request, `request did not wait: ${key}`);
    pending.delete(key);
    const message = { session_id: request.session, run_id: "fixture-run", created_at: "" };
    request.resolve(Response.json([
      ...(includeSavedPrompt ? [{ ...message, id: 3, role: "user", content: prompt }] : []),
      { ...message, id: request.session === "sess-a" ? 1 : 2, role: "assistant", content },
    ]));
  }
  const waitForRead = (key) => waitFor(() => pending.has(key), `read did not start: ${key}; ${errors.join(", ")}`);
  async function afterRender() {
    // Allow React to commit Promise continuations even in dump-DOM virtual time.
    for (let frame = 0; frame < 4; frame++) await settle();
  }

  async function test() {
    await waitForRead("sess-a:1");
    release("sess-a:1", "Alpha initial answer");
    await waitFor(() => sees("Alpha initial answer"), "initial transcript missing");

    select("sess-b");
    await waitForRead("sess-b:1");
    check(!sees("Alpha initial answer"), "previous conversation stayed visible while Beta was loading");
    select("sess-a");
    await waitForRead("sess-a:2");
    release("sess-a:2", "Alpha selected answer");
    await waitFor(() => sees("Alpha selected answer"), "new Alpha transcript missing");
    release("sess-b:1", "Beta late answer");
    await afterRender();
    check(selector().value === "sess-a" && sees("Alpha selected answer") && !sees("Beta late answer"),
      "late Beta response replaced the selected Alpha transcript");

    select("sess-b");
    await waitForRead("sess-b:2");
    select("sess-a");
    await waitForRead("sess-a:3");
    select("sess-b");
    await waitForRead("sess-b:3");
    select("sess-a");
    await waitForRead("sess-a:4");
    release("sess-a:4", "Alpha revisited answer");
    await waitFor(() => sees("Alpha revisited answer"), "second Alpha selection did not load");
    release("sess-a:3", "Alpha older visit answer");
    release("sess-b:2", "Beta second late answer");
    release("sess-b:3", "Beta third late answer");
    await afterRender();
    check(selector().value === "sess-a" && sees("Alpha revisited answer")
      && !sees("Alpha older visit answer") && !sees("Beta second late answer") && !sees("Beta third late answer"),
      "an older visit to the same conversation replaced its newest transcript");

    select("sess-b");
    await waitForRead("sess-b:4");
    select("sess-a");
    await waitForRead("sess-a:5");
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(composer(), prompt);
    composer().dispatchEvent(new Event("input", { bubbles: true }));
    await waitFor(() => {
      const launch = document.querySelector('button[aria-label="Run Agent"]');
      return launch && !launch.disabled;
    }, "fixture composer disabled");
    document.querySelector('button[aria-label="Run Agent"]').click();
    await waitFor(() => streams.length === 1, "synthetic stream missing");
    check(streams[0].url === "/api/runs/fixture-run/events", "unexpected stream");
    await waitFor(() => promptCount() === 1, "optimistic message was not scoped to the selected conversation");
    release("sess-a:5", "Alpha snapshot from before run acceptance");
    await afterRender();
    check(promptCount() === 1 && !sees("Alpha snapshot from before run acceptance"),
      "a transcript read from before acceptance removed the optimistic prompt while the run was active");
    streams[0].stream.dispatchEvent(new Event("done"));
    await waitForRead("sess-a:6");
    release("sess-a:6", "Alpha latest answer", true);
    await waitFor(() => sees("Alpha latest answer"), "post-run transcript refresh missing");
    release("sess-b:4", "Beta fourth late answer");
    await afterRender();
    check(selector().value === "sess-a" && sees("Alpha latest answer") && promptCount() === 1
      && !sees("Alpha snapshot from before run acceptance") && !sees("Beta fourth late answer"),
      "post-run refresh lost or duplicated the prompt or replaced the newest answer");
    check(effects.length === 1 && errors.length === 0, `unexpected fixture activity: ${errors.join(", ")}`);
  }
  window.addEventListener("load", () => void test().then(
    () => { document.documentElement.dataset.transcriptScopeTest = "passed"; },
    (error) => { document.documentElement.dataset.transcriptScopeTest = error.message; },
  ));
}

const source = process.argv[2];
assert.ok(source, "Pass a compiled UI directory");
const directory = resolve(source);
const index = await readFile(join(directory, "index.html"), "utf8");
const entry = /<script type="module"[^>]+src="\/?(assets\/[\w.-]+\.js)"[^>]*><\/script>/.exec(index);
assert.ok(entry, "Expected the compiled module entry in index.html");
const bundle = (await readFile(join(directory, entry[1]), "utf8")).replace(/<\/script/gi, "<\\/script");
const fixture = await mkdtemp(join(tmpdir(), "trussium-synthetic-transcript-"));
try {
  const html = join(fixture, "index.html");
  const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'">`;
  await writeFile(html, `<!doctype html><meta charset="UTF-8">${csp}<script>(${installFixture})();</script><div id="root"></div><script type="module">${bundle}</script>`);
  const child = spawn(process.env.CHROME_BIN || "chromium", [
    "--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
    "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND", "--window-size=1150,700",
    `--user-data-dir=${join(fixture, "profile")}`, "--virtual-time-budget=12000", "--dump-dom", pathToFileURL(html).href,
  ], { stdio: ["ignore", "pipe", "ignore"], timeout: 25000 });
  let dom = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { dom += chunk; });
  const [code] = await once(child, "close");
  assert.equal(code, 0, "headless Chrome should exit cleanly");
  const outcome = dom.match(/data-transcript-scope-test="([^"]+)"/)?.[1];
  assert.equal(outcome, "passed", outcome || "browser test did not report a result");
  console.log("Conversation transcript scope passed (A → B → A, delayed same-session reads, and optimistic prompt lifecycle).");
} finally {
  await rm(fixture, { recursive: true, force: true });
}
