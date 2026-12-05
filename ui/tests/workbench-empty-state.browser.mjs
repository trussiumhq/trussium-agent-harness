// Run against a disposable Vite build:
// node ui/node_modules/vite/bin/vite.js build ui --outDir /tmp/trussium-workbench-build
// CHROME_BIN="/path/to/Chrome" node ui/tests/workbench-empty-state.browser.mjs /tmp/trussium-workbench-build
// Optional: set SCREENSHOT_PATH to capture synthetic desktop and narrow views.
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
  const named = fixture.has("named");
  const narrow = fixture.has("narrow");
  let postCount = 0;
  window.fetch = (url, options) => {
    if (options?.method === "POST") postCount++;
    if (url === "/api/settings") return Promise.resolve(Response.json({
      trussium_url: "", mcp_sandbox_url: "", mcp_sandbox_token: "",
      coding_model: "auto", vision_model: "", fallback_model: "",
      desktop_backend: "auto", screenshot_max_dim: 1024, approval_mode: "prompt",
    }));
    if (url === "/api/models") return Promise.resolve(Response.json({ models: [] }));
    if (url === "/api/projects" && named) return Promise.resolve(Response.json([
      { id: "mock", name: "MOCK preview workspace", folder_path: "/synthetic", target: "kubernetes" },
    ]));
    if (url === "/api/sessions" && named) return Promise.resolve(Response.json([
      { id: "mock-session", title: "Mock design review", project_id: "mock" },
    ]));
    return Promise.resolve(Response.json([]));
  };

  const check = (value, label) => { if (!value) throw new Error(label); };
  async function waitFor(predicate, label) {
    for (let i = 0; i < 100; i++) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(label);
  }
  const textbox = () => document.querySelector('textarea[aria-label="Agent goal"]');
  const context = () => document.querySelector('[aria-label="Run scope"]')?.textContent ?? "";
  const bound = (el) => el.getBoundingClientRect();
  const contained = (el) => bound(el).left >= 0 && bound(el).right <= innerWidth + 1;

  async function test() {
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
    const contextGroup = form.querySelector('[aria-label="Context and model"]');
    check(contextGroup?.textContent.includes("Next-call context: unavailable") && !contextGroup.querySelector("meter, progress, [role=progressbar]"), "empty recipe reintroduced a guessed context bar");
    await waitFor(() => document.querySelector('select[aria-label="Model"]')?.selectedOptions[0].textContent.includes("Use default model (auto)"), "default model not labeled");

    if (named) {
      await waitFor(() => context().includes("MOCK preview workspace") && context().includes("Mock design review"), "project and conversation scope did not update");
      check(context().includes("Configured target: Kubernetes"), "Kubernetes target missing");
    } else {
      check(context().includes("Workspace: Default workspace"), "default workspace not named");
      check(context().includes("Conversation: One-off run"), "one-off scope not named");
      check(context().includes("Configured target: Local"), "local configured target not named");
    }
    if (narrow) {
      check(innerWidth === 390, "test did not use a 390px viewport");
      check(!document.querySelector(".workbench-drawer--left"), "sidebar hid first-run goal at narrow width");
      check(contained(form) && contained(textbox()) && contained(submit), "composer overflowed narrow viewport");
      check(bound(textbox()).width >= innerWidth - 75, "goal was compressed by sidebar width");
      const open = document.querySelector('button[title="Expand left sidebar"]');
      check(open && contained(open), "sidebar affordance inaccessible at narrow width");
      open.click();
      await waitFor(() => document.querySelector(".workbench-drawer--left"), "sidebar did not open");
      const drawer = document.querySelector(".workbench-drawer--left");
      check(getComputedStyle(drawer).position === "absolute", "sidebar took a grid column on narrow layout");
      check(contained(form) && bound(form).width >= innerWidth - 25, "opening sidebar compressed composer");
      drawer.querySelector('button[title="Minimize left sidebar"]').click();
      await waitFor(() => !document.querySelector(".workbench-drawer--left"), "sidebar did not close");
    }
    textbox().focus();
    check(document.activeElement === textbox() && getComputedStyle(textbox()).outlineStyle !== "none", "goal keyboard focus is not visible");
    textbox().blur();
    check(postCount === 0, "presentation check made a POST");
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
  const path = new URL(req.url, "http://127.0.0.1").pathname;
  if (path === "/narrow-host") return res.setHeader("Content-Type", "text/html").end(narrowHost);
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
  await runChrome("", "900,510", ["--dump-dom"]);
  await runChrome("?named=1", "900,510", ["--dump-dom"]);
  await runChrome("narrow-host", "390,690", ["--dump-dom"]);
  if (process.env.SCREENSHOT_PATH) {
    const image = resolve(process.env.SCREENSHOT_PATH);
    await runChrome("", "900,510", [`--screenshot=${image}`]);
    assert.equal((await readFile(image)).subarray(1, 4).toString(), "PNG");
    const narrowImage = resolve(image.replace(/\.png$/, "-narrow.png"));
    await runChrome("narrow-host", "390,690", [`--screenshot=${narrowImage}`]);
    assert.equal((await readFile(narrowImage)).subarray(1, 4).toString(), "PNG");
  }
  console.log("Workbench empty-state browser tests passed.");
} finally {
  server.close();
  await rm(profile, { recursive: true, force: true });
}
