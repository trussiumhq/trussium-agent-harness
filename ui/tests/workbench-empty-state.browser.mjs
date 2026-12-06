// Run against a disposable Vite build:
// node ui/node_modules/vite/bin/vite.js build ui --outDir /tmp/trussium-workbench-build
// CHROME_BIN="/path/to/Chrome" node ui/tests/workbench-empty-state.browser.mjs /tmp/trussium-workbench-build
// Optional screenshots: SCREENSHOT_PATH, BROWSER_FOCUS_SCREENSHOT_PATH, NARROW_SCOPE_SCREENSHOT_PATH, CAPABILITY_SCREENSHOT_PATH.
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
  const fixture = new URLSearchParams(location.search);
  const longScope = fixture.has("long-scope");
  const named = fixture.has("named") || longScope;
  const workspace = longScope ? "Mock Product Quality Shared Library East" : "MOCK preview workspace";
  const conversation = longScope ? "Mock Launch Review Stakeholder Checklist" : "Mock design review";
  const narrow = fixture.has("narrow");
  const known = fixture.has("known");
  const approvalMode = fixture.has("unknown") ? undefined : named ? "auto" : "prompt";
  const streams = [];
  const clipboardWrites = [];
  let clipboardRejected = false;
  let requestCount = 0;
  let postCount = 0;
  if (fixture.has("capabilities")) {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: async (text) => {
        if (clipboardRejected) throw new Error("Synthetic clipboard error");
        clipboardWrites.push(text);
      },
    } });
  }
  window.fetch = (url, options) => {
    requestCount++;
    if (options?.method === "POST") postCount++;
    if (url === "/api/runs" && known && options?.method === "POST") {
      return Promise.resolve(Response.json({ id: "synthetic-run" }, { status: 201 }));
    }
    if (url === "/api/settings") return Promise.resolve(Response.json({
      trussium_url: "", mcp_sandbox_url: "", mcp_sandbox_token: "",
      coding_model: "auto", vision_model: "", fallback_model: known ? "mock-fallback-model" : "",
      desktop_backend: "auto", screenshot_max_dim: 1024, approval_mode: approvalMode,
    }));
    if (url === "/api/models") return Promise.resolve(Response.json(
      known ? { models: ["mock-context-model"], model_context_limits: { "mock-context-model": 8192 } } : { models: [] },
    ));
    if (url === "/api/telemetry/providers" && known) return Promise.resolve(Response.json({
      totals: { requests: 2, fallbacks: 0, total_tokens: 4321, cloud_tokens: 0, local_tokens: 4321, estimated_cost_usd: 0 },
    }));
    if (url === "/api/projects" && named) return Promise.resolve(Response.json([
      { id: "mock", name: workspace, folder_path: "/synthetic", target: "kubernetes" },
    ]));
    if (url === "/api/sessions" && named) return Promise.resolve(Response.json([
      { id: "mock-session", title: conversation, project_id: "mock" },
    ]));
    return Promise.resolve(Response.json([]));
  };
  window.EventSource = class extends EventTarget {
    constructor() { super(); streams.push(this); }
    close() {}
  };

  const check = (value, label) => { if (!value) throw new Error(label); };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  async function waitFor(predicate, label) {
    for (let i = 0; i < 100; i++) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(label);
  }
  const textbox = () => document.querySelector('textarea[aria-label="Agent goal"]');
  const scope = () => document.querySelector('.run-scope');
  const scopeGroup = () => document.querySelector('[aria-label="Run scope"]');
  const details = () => document.querySelector('.run-details-control');
  const capabilities = () => document.querySelector(".workbench-header .workbench-capabilities");
  const context = () => document.querySelector('[aria-label="Context and model"]');
  const runtime = () => document.querySelector('[aria-label="Aggregate runtime usage"]');
  const model = () => document.querySelector('select[aria-label="Model"]');
  const bound = (el) => el.getBoundingClientRect();
  const contained = (el) => bound(el).left >= 0 && bound(el).right <= innerWidth + 1;
  const buttonWithLabel = (within, label) => Array.from(within.querySelectorAll("button")).find((button) => button.textContent.trim() === label);
  function openDisclosure(disclosure) {
    const summary = disclosure.querySelector("summary");
    summary.focus();
    check(document.activeElement === summary && summary.tabIndex >= 0, "disclosure is not keyboard focusable");
    summary.click();
    check(disclosure.open, "native disclosure did not open");
    return summary;
  }
  function escapeDisclosure(disclosure, from) {
    const innermost = from ?? disclosure.querySelector("summary");
    innermost.focus();
    innermost.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    check(!disclosure.open && document.activeElement === disclosure.querySelector("summary"), "Escape did not close and restore summary focus");
  }
  function emit(type, fields = {}) {
    streams[0].onmessage({ data: JSON.stringify({ type, agent: "coding", ...fields }) });
  }

  function markMock() {
    const badge = document.createElement("span");
    badge.textContent = "MOCK · synthetic data";
    badge.setAttribute("aria-hidden", "true");
    Object.assign(badge.style, {
      position: "fixed", bottom: "2px", right: "10px", zIndex: "60", fontSize: "10px",
      color: "#cbd5e1", pointerEvents: "none",
    });
    document.body.appendChild(badge);
  }

  async function testBrowserFocus() {
    const openButton = () => document.querySelector('button[title="Expand right browser"]');
    const panel = () => document.querySelector(".workbench-drawer--right");
    const closeButton = () => panel()?.querySelector('button[title="Minimize right browser"]');
    const failures = [];
    if (narrow) check(innerWidth === 390, "browser pane check was not 390px");
    await waitFor(openButton, "browser launcher missing");
    openButton().focus();
    openButton().click();
    await waitFor(closeButton, "browser panel did not open");
    if (document.activeElement !== closeButton()) failures.push(`open left focus on ${document.activeElement.tagName}`);
    closeButton().focus();
    closeButton().click();
    await waitFor(openButton, "browser panel did not close");
    if (document.activeElement !== openButton()) failures.push(`close left focus on ${document.activeElement.tagName}`);
    openButton().focus();
    openButton().click();
    await waitFor(closeButton, "browser panel did not reopen");
    const address = panel().querySelector("input");
    address.focus();
    address.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await settle();
    if (panel()) failures.push("Escape from the address field did not close");
    else if (document.activeElement !== openButton()) failures.push("Escape did not restore launcher focus");
    check(postCount === 0, "browser pane navigation made a POST");
    check(failures.length === 0, failures.join("; "));
    if (fixture.has("capture")) {
      openButton().click();
      await waitFor(closeButton, "browser panel capture did not open");
      check(document.activeElement === closeButton(), "browser panel capture did not show close focus");
      markMock();
    }
  }

  async function testLongScope() {
    check(narrow && innerWidth === 390, "long scope fixture did not run at exactly 390px");
    await waitFor(() => scope()?.querySelector("summary")?.getAttribute("aria-label")?.includes(conversation), "synthetic named scope was not selected");
    const summary = scope().querySelector("summary");
    const intent = summary.querySelector(".run-scope-intent");
    const mode = summary.querySelector(".run-scope-mode");
    if (fixture.has("large-text")) {
      const fonts = [summary, mode].map((el) => parseFloat(getComputedStyle(el).fontSize));
      [summary, mode].forEach((el, i) => { el.style.fontSize = `${fonts[i] * 2}px`; });
    }
    if (fixture.has("capture")) {
      markMock();
      return;
    }
    const failures = [];
    for (const [index, expected] of [workspace, conversation].entries()) {
      const name = intent.querySelectorAll(".run-scope-name")[index];
      const range = document.createRange();
      range.selectNodeContents(name);
      const nameBox = bound(name);
      const fragments = Array.from(range.getClientRects()).filter((r) => r.width >= 1);
      const summaryBox = bound(summary);
      if (name.textContent.trim().endsWith(expected) && fragments.length > 0 && fragments.every((r) =>
        r.left >= nameBox.left - 1 && r.right <= nameBox.right + 1 && r.left >= summaryBox.left && r.right <= summaryBox.right,
      )) continue;
      failures.push(expected);
    }
    check(failures.length === 0, `Selected scope clips at ${innerWidth}px: ${failures.join("; ")}`);
    check(!scope().open && contained(summary) && summary.scrollWidth <= summary.clientWidth + 1, "closed scope overflows the composer");
    check(contained(mode) && mode.textContent.includes("Automatic"), "approval mode disappeared at 390px");
    check(intent.textContent.includes("Kubernetes") && summary.getAttribute("aria-label").includes(workspace), "configured target or accessible workspace name changed");
    openDisclosure(scope());
    check(scopeGroup().textContent.includes(workspace) && scopeGroup().textContent.includes(conversation), "open scope lost full names");
    escapeDisclosure(scope(), buttonWithLabel(scopeGroup(), "Change workspace"));
    check(postCount === 0, "scope disclosure made a POST");
  }

  async function testCapabilities() {
    await waitFor(textbox, "workbench did not appear");
    await waitFor(() => model()?.selectedOptions[0].textContent.includes("Default model (auto)"), "mock app did not settle");
    await settle();
    if (narrow) check(innerWidth === 390, "capability disclosure test did not run at exactly 390px");
    const disclosure = capabilities();
    check(disclosure, "Capabilities reference is missing from the workbench header");
    const summary = disclosure.querySelector("summary");
    const panel = disclosure.querySelector(".workbench-capability-panel");
    check(summary.textContent.trim() === "Capabilities" && contained(summary), "discoverable capability label is missing or clipped");
    check(!details().querySelector(".workbench-capabilities") && document.querySelectorAll(".workbench-capabilities").length === 1, "reference was duplicated under Run details");
    check(!disclosure.open && panel.getClientRects().length === 0, "reference should start collapsed");
    const requestsBefore = requestCount;
    openDisclosure(disclosure);
    const bounds = bound(panel);
    const composer = document.querySelector('[aria-label="Run composer"]');
    check(panel.getClientRects().length > 0 && contained(panel) && panel.scrollWidth <= panel.clientWidth + 1, "reference panel overflows the workbench");
    check(bounds.bottom <= bound(composer).top, "reference covers the primary composer");
    panel.focus();
    check(document.activeElement === panel && panel.tabIndex === 0 && panel.scrollHeight > panel.clientHeight,
      "scrolling static catalog sections is not keyboard reachable");
    check(panel.textContent.includes("Reference only") && panel.textContent.includes("does not load or select skills"), "reference gives a false impression of live skills");
    check(!details().open, "opening the reference changed Run details state");
    const command = panel.querySelector('button[aria-label="Copy trussium version"]');
    if (fixture.has("capture")) {
      summary.focus();
      markMock();
      return;
    }
    command.focus();
    command.click();
    await waitFor(() => panel.querySelector('[role="status"]').textContent.includes("Copied trussium version"), "copy was not announced");
    check(clipboardWrites.length === 1 && clipboardWrites[0] === "trussium version", "copy did not use exactly the named text");
    clipboardRejected = true;
    command.click();
    await waitFor(() => panel.querySelector('[role="status"]').textContent.includes("Clipboard unavailable"), "copy failure was not announced");
    escapeDisclosure(disclosure, command);
    check(requestCount === requestsBefore && postCount === 0, "capability navigation or copy made a request");
  }

  async function test() {
    if (fixture.has("capabilities")) return testCapabilities();
    if (fixture.has("browser-focus")) return testBrowserFocus();
    if (longScope) return testLongScope();
    await waitFor(textbox, "goal does not have an accessible name");
    const form = document.querySelector('form[aria-label="Run composer"]');
    const heading = document.querySelector("main h1");
    check(heading?.textContent.trim() === "What should the agent do?", "empty heading missing");
    check(document.querySelectorAll("main h1").length === 1, "more than one top-level heading");
    const guidance = document.getElementById(textbox().getAttribute("aria-describedby"));
    check(guidance?.textContent.includes("leave unchanged"), "goal guidance not associated");
    const submit = form.querySelector('button[type="submit"]');
    check(submit.textContent.trim() === "Run agent" && submit.disabled, "clear Run label or empty handling missing");
    check(form.querySelectorAll('button[type="submit"]').length === 1, "more than one primary submit");
    await waitFor(() => model()?.selectedOptions[0].textContent.includes("Default model (auto)"), "default model not labeled");
    check(!scope().open && !details().open && context().getClientRects().length === 0, "diagnostics should start collapsed");
    check(bound(scope()).bottom <= bound(textbox()).top, "compact scope is not above the prompt");
    check(context().textContent.includes("Next-call context: unavailable") && !context().querySelector("meter, progress, [role=progressbar]"), "empty recipe reintroduced a guessed context bar");
    if (named) {
      await waitFor(() => scopeGroup().textContent.includes("MOCK preview workspace") && scopeGroup().textContent.includes("Mock design review"), "project and conversation scope did not update");
      check(scopeGroup().textContent.includes("Configured target: Kubernetes"), "Kubernetes target missing");
    } else {
      check(scopeGroup().textContent.includes("Workspace: Default workspace"), "default workspace not named");
      check(scopeGroup().textContent.includes("Conversation: One-off run"), "one-off scope not named");
      check(scopeGroup().textContent.includes("Configured target: Local"), "local configured target not named");
    }
    const expectedApproval = approvalMode === "prompt" ? "Ask first" : approvalMode === "auto" ? "Automatic" : "Not reported";
    await waitFor(() => scope().querySelector("summary").getAttribute("aria-label").includes(`approval mode ${expectedApproval}`), "truthful approval mode not exposed");
    check(scope().querySelector(".run-scope-mode").textContent.includes(expectedApproval), "approval mode is not visible above the prompt");
    if (narrow) {
      check(innerWidth === 390, "test did not use a 390px viewport");
      check(!document.querySelector(".workbench-drawer--left"), "sidebar hid first-run goal at narrow width");
      check(contained(form) && contained(textbox()) && contained(submit) && contained(scope()), "composer overflowed narrow viewport");
      check(Math.abs(bound(model()).top - bound(submit).top) < 8, "model selector is not beside Run at 390px");
      check(bound(textbox()).width >= innerWidth - 75, "goal was compressed by sidebar width");
      check(contained(scope().querySelector("summary")) && scope().querySelector("summary").scrollWidth <= scope().clientWidth, "scope summary overflowed narrow viewport");
      const defaultIntent = scope().querySelector(".run-scope-intent");
      const defaultNameLines = Array.from(defaultIntent.querySelectorAll(".run-scope-name")).map((name) => bound(name).top);
      check(Math.abs(defaultNameLines[0] - defaultNameLines[1]) < 1, "short default scope no longer fits on one line");
    }

    openDisclosure(scope());
    escapeDisclosure(scope(), buttonWithLabel(scopeGroup(), "Change conversation"));
    openDisclosure(scope());
    buttonWithLabel(scopeGroup(), "Change workspace").click();
    await waitFor(() => document.activeElement.matches('aside button[aria-pressed="true"]'), "workspace action did not focus selected native control");
    check(!scope().open, "scope disclosure did not close when revealing workspace");
    if (narrow) {
      const drawer = document.querySelector(".workbench-drawer--left");
      check(getComputedStyle(drawer).position === "absolute", "sidebar took a grid column on narrow layout");
      check(contained(form) && bound(form).width >= innerWidth - 25, "opening sidebar compressed composer");
      drawer.querySelector('button[title="Minimize left sidebar"]').click();
      await waitFor(() => !document.querySelector(".workbench-drawer--left"), "sidebar did not close");
      check(document.activeElement === scope().querySelector("summary"), "closing drawer did not restore scope focus");
    }
    openDisclosure(scope());
    buttonWithLabel(scopeGroup(), "Change conversation").click();
    await waitFor(() => document.activeElement.matches('select[aria-label="Session"]'), "conversation action did not focus native selector");
    if (narrow) document.querySelector('button[title="Minimize left sidebar"]').click();

    openDisclosure(details());
    check(context().getClientRects().length > 0 && contained(details().querySelector(".run-details-panel")), "Run details are clipped or hidden after opening");
    check(context().textContent.includes("Selected model: Auto (chosen at run time)"), "full selected model is not in details");
    check(!context().textContent.includes("Reported model window"), "unknown window was guessed");
    check(runtime() && !context().textContent.includes("Runtime total"), "aggregate totals were mixed with model context");
    escapeDisclosure(details());

    textbox().focus();
    check(document.activeElement === textbox() && getComputedStyle(textbox()).outlineStyle !== "none", "goal keyboard focus is not visible");
    textbox().blur();
    check(postCount === 0, "presentation controls made a POST");

    if (known) {
      await waitFor(() => model().querySelector('option[value="mock-context-model"]'), "synthetic model option missing");
      model().value = "mock-context-model";
      model().dispatchEvent(new Event("change", { bubbles: true }));
      openDisclosure(details());
      await waitFor(() => context().textContent.includes("Selected model: mock-context-model"), "details did not track selected model");
      check(context().textContent.includes("Configured fallback: mock-fallback-model"), "configured fallback not shown");
      check(context().textContent.includes(`Reported model window: ${(8192).toLocaleString()} tokens`), "known window not displayed");
      check(runtime().textContent.includes((4321).toLocaleString()), "runtime token total not reported separately");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(textbox(), "Synthetic scope test, no live run");
      textbox().dispatchEvent(new Event("input", { bubbles: true }));
      await settle();
      submit.click();
      await waitFor(() => streams.length === 1, "synthetic stream not connected");
      emit("model_context", { model: "mock-context-model", input_tokens: 456, context_limit: 8192 });
      await waitFor(() => context().textContent.includes("Last completed call input: 456 tokens"), "measured input not shown separately");
      escapeDisclosure(details());
      emit("approval_required", { tool: "Synthetic approval" });
      await waitFor(() => document.body.textContent.includes("APPROVAL REQUIRED"), "live blocking approval was hidden with Run details closed");
      openDisclosure(capabilities());
      const approvalButtons = Array.from(document.querySelectorAll("button")).filter((button) =>
        ["Approve", "Deny"].includes(button.textContent.trim()),
      );
      check(approvalButtons.length === 2 && approvalButtons.every((button) => {
        const rect = bound(button);
        return document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) === button;
      }), "capability panel hid existing approval controls");
      escapeDisclosure(capabilities());
      check(postCount === 1 && !details().open, "mock UI made an unexpected approval or run request");
      emit("completed", { final_answer: "Synthetic result." });
      streams[0].dispatchEvent(new Event("done"));
    }

    if (fixture.has("details")) openDisclosure(details());
    if (fixture.has("capture")) markMock();
  }
  window.addEventListener("load", () => void test().then(
    () => { document.documentElement.dataset.workbenchTest = "passed"; },
    (error) => { document.documentElement.dataset.workbenchTest = error.message; },
  ));
}

const index = (await readFile(join(build, "index.html"), "utf8")).replace(
  "</head>", `<script>(${installFixture})();</script></head>`,
);
// Chrome's desktop window has a minimum layout width larger than its
// requested screenshot size. Use a borderless, exact-width child viewport.
const narrowHost = `<!doctype html><meta charset="utf-8"><title>Narrow workbench fixture</title>
  <body style="margin:0;background:#18181b">
    <iframe title="390 pixel workbench" src="/?narrow=1" style="display:block;border:0;width:390px;height:690px"></iframe>
    <script>
      const timer = setInterval(() => {
        const result = document.querySelector("iframe").contentDocument?.documentElement.dataset.workbenchTest;
        if (result) {
          document.documentElement.dataset.workbenchTest = result;
          clearInterval(timer);
        }
      }, 10);
    </script>
  </body>`;
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const path = url.pathname;
  if (path === "/narrow-host") {
    let fixtureOptions = "narrow=1";
    for (const flag of ["capture", "browser-focus", "long-scope", "large-text", "capabilities", "known"]) {
      if (url.searchParams.has(flag)) fixtureOptions += `&amp;${flag}=1`;
    }
    return res.setHeader("Content-Type", "text/html").end(narrowHost.replace("narrow=1", fixtureOptions));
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
async function runChrome(query, size, extra) {
  const browserProfile = await mkdtemp(join(profile, "profile-"));
  const child = spawn(chrome, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
    "--force-dark-mode", `--window-size=${size}`, `--user-data-dir=${browserProfile}`,
    "--virtual-time-budget=12000", ...extra,
    `http://127.0.0.1:${server.address().port}/${query}`,
  ], { stdio: ["ignore", "pipe", "ignore"], timeout: 25000 });
  let html = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { html += chunk; });
  const [code] = await once(child, "close");
  assert.equal(code, 0, "headless Chrome should exit cleanly");
  if (extra.includes("--dump-dom")) {
    const outcome = html.match(/data-workbench-test="([^"]+)"/)?.[1];
    assert.equal(outcome, "passed", outcome || "browser test did not report a result");
  }
}
try {
  await runChrome("narrow-host?capabilities=1", "390,690", ["--dump-dom"]);
  await runChrome("?capabilities=1", "900,600", ["--dump-dom"]);
  if (process.env.CAPABILITY_SCREENSHOT_PATH) {
    const image = resolve(process.env.CAPABILITY_SCREENSHOT_PATH);
    await runChrome("narrow-host?capabilities=1&capture=1", "390,690", [`--screenshot=${image}`]);
    assert.equal((await readFile(image)).subarray(1, 4).toString(), "PNG");
  }
  if (process.env.NARROW_SCOPE_SCREENSHOT_PATH) {
    const image = resolve(process.env.NARROW_SCOPE_SCREENSHOT_PATH);
    await runChrome("narrow-host?long-scope=1&capture=1", "390,690", [`--screenshot=${image}`]);
    assert.equal((await readFile(image)).subarray(1, 4).toString(), "PNG");
  }
  await runChrome("narrow-host?long-scope=1", "390,690", ["--dump-dom"]);
  await runChrome("narrow-host?long-scope=1&large-text=1", "390,690", ["--dump-dom"]);
  await runChrome("narrow-host?browser-focus=1", "390,690", ["--dump-dom"]);
  await runChrome("?browser-focus=1", "900,510", ["--dump-dom"]);
  await runChrome("", "900,510", ["--dump-dom"]);
  await runChrome("?named=1", "900,510", ["--dump-dom"]);
  await runChrome("?known=1", "900,510", ["--dump-dom"]);
  await runChrome("narrow-host?known=1", "390,690", ["--dump-dom"]);
  await runChrome("?unknown=1", "900,510", ["--dump-dom"]);
  await runChrome("narrow-host", "390,690", ["--dump-dom"]);
  if (process.env.SCREENSHOT_PATH) {
    const image = resolve(process.env.SCREENSHOT_PATH);
    await runChrome("?capture=1", "900,510", [`--screenshot=${image}`]);
    assert.equal((await readFile(image)).subarray(1, 4).toString(), "PNG");
    const narrowImage = resolve(image.replace(/\.png$/, "-narrow.png"));
    await runChrome("narrow-host?capture=1", "390,690", [`--screenshot=${narrowImage}`]);
    assert.equal((await readFile(narrowImage)).subarray(1, 4).toString(), "PNG");
    const detailsImage = resolve(image.replace(/\.png$/, "-details.png"));
    await runChrome("?capture=1&details=1", "900,510", [`--screenshot=${detailsImage}`]);
    assert.equal((await readFile(detailsImage)).subarray(1, 4).toString(), "PNG");
  }
  if (process.env.BROWSER_FOCUS_SCREENSHOT_PATH) {
    const image = resolve(process.env.BROWSER_FOCUS_SCREENSHOT_PATH);
    await runChrome("narrow-host?browser-focus=1&capture=1", "390,690", [`--screenshot=${image}`]);
    assert.equal((await readFile(image)).subarray(1, 4).toString(), "PNG");
  }
  console.log("Workbench empty-state browser tests passed.");
} finally {
  server.close();
  await rm(profile, { recursive: true, force: true });
}
