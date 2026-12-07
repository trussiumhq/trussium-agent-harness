// Run against a disposable Vite build:
// node ui/node_modules/vite/bin/vite.js build ui --outDir /tmp/trussium-workbench-build
// CHROME_BIN="/path/to/Chrome" node ui/tests/workbench-empty-state.browser.mjs /tmp/trussium-workbench-build
// Set SCOPE_FIXTURE=compact, contrast, narrow-default, or browser-toggle for a focused check.
// Optional screenshots: SCREENSHOT_PATH, BROWSER_FOCUS_SCREENSHOT_PATH, NARROW_SCOPE_SCREENSHOT_PATH, CAPABILITY_SCREENSHOT_PATH, SCOPE_CAPTURE_PATH.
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
  const browserFocus = fixture.has("browser-focus");
  const lightScope = fixture.has("scope-light");
  if (lightScope) {
    const matchMedia = window.matchMedia.bind(window);
    window.matchMedia = (query) => {
      const media = matchMedia(query);
      if (query === "(prefers-color-scheme: light)") Object.defineProperty(media, "matches", { value: true });
      return media;
    };
  }
  const named = fixture.has("named") || longScope || browserFocus;
  const workspace = longScope || browserFocus ? "Mock Product Quality Shared Library East" : "MOCK preview workspace";
  const conversation = longScope ? "Mock Launch Review Stakeholder Checklist" : "Mock design review";
  const narrow = fixture.has("narrow");
  const known = fixture.has("known") || browserFocus;
  const approvalMode = fixture.has("unknown") ? undefined : named ? "auto" : "prompt";
  const streams = [];
  const clipboardWrites = [];
  let clipboardRejected = false;
  let requestCount = 0;
  let postCount = 0;
  let browserAccesses = 0;
  if (browserFocus) {
    window.WebSocket = class {
      constructor() { browserAccesses++; throw new Error("Synthetic fixture blocks browser WebSocket"); }
    };
  }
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
    if (browserFocus && url.startsWith("/api/browser/")) {
      browserAccesses++;
      return Promise.reject(new Error("Synthetic fixture blocks access to the internal browser"));
    }
    if (browserFocus && url === "/api/sessions/mock-session/messages") return Promise.resolve(Response.json(
      Array.from({ length: 24 }, (_, i) => ({ id: i + 1, session_id: "mock-session", role: i % 2 ? "assistant" : "user",
        content: `Mock scroll record ${i + 1}. Synthetic text for exercising the header during conversation scroll.`, created_at: "" })),
    ));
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
  const scopeGroup = () => document.querySelector(".run-scope-panel[role=group]");
  const details = () => document.querySelector('.run-details-control');
  const capabilities = () => document.querySelector(".workbench-header .workbench-capabilities");
  const context = () => document.querySelector('[aria-label="Context and model"]');
  const runtime = () => document.querySelector('[aria-label="Aggregate runtime usage"]');
  const model = () => document.querySelector('select[aria-label="Model"]');
  const bound = (el) => el.getBoundingClientRect();
  const scopeSummary = () => scope().querySelector("summary");
  const leftSidebar = () => document.querySelector(".workbench-drawer--left");
  const visibleText = (element) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const parts = [];
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      if (!text.textContent.trim() || getComputedStyle(text.parentElement).visibility !== "visible") continue;
      const range = document.createRange();
      range.selectNodeContents(text);
      if ([...range.getClientRects()].some((rect) => rect.width >= 1 && rect.height >= 1)) parts.push(text.textContent.trim());
    }
    return parts.join(" ");
  };
  const fragmentsFit = (element, outer = element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const box = bound(outer);
    const parts = [...range.getClientRects()].filter((rect) => rect.width >= 1 && rect.height >= 1);
    return parts.length > 0 && parts.every((rect) => rect.left >= box.left - 1 && rect.right <= box.right + 1
      && rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1);
  };
  const scopeNames = () => named ? [workspace, conversation] : ["Default workspace", "One-off"];
  const approvalText = () => approvalMode === "prompt" ? "Ask first" : approvalMode === "auto" ? "Automatic" : "Not reported";
  function assertScopeSummary(sidebarOpen) {
    const summary = scopeSummary();
    const label = summary.getAttribute("aria-label");
    const rendered = visibleText(summary);
    const target = named ? "Kubernetes" : "Local";
    const mode = approvalText();
    check(Boolean(leftSidebar()) === sidebarOpen, "fixture did not reach the expected sidebar state");
    check(scopeNames().every((value) => label.includes(value)) && label.includes(target) && label.includes(mode), "scope accessible name lost full context");
    // Do not mistake the always-complete accessible name or hidden DOM for visible duplication.
    check(scopeNames().every((value) => rendered.includes(value) === !sidebarOpen), sidebarOpen
      ? "workspace or conversation still duplicated while sidebar is visible"
      : "compact scope lost workspace or conversation with sidebar closed");
    check(rendered.includes(target) && rendered.includes(mode), "configured target or approval disappeared from the visible scope");
    check(/execution|target/i.test(rendered) && /approval/i.test(rendered), "target or approval lost its visible meaning");
    check(contained(summary) && summary.scrollWidth <= summary.clientWidth + 1, "scope summary overflows the composer");
  }
  function colorParts(value) {
    const parts = value.match(/-?[0-9.]+/g)?.map(Number);
    check(/^rgba?\(/.test(value) && parts && (parts.length === 3 || parts.length === 4), `unexpected computed color: ${value}`);
    return [parts[0], parts[1], parts[2], parts[3] ?? 1];
  }
  function composite(top, bottom) {
    return [0, 1, 2].map((i) => top[i] * top[3] + bottom[i] * (1 - top[3]));
  }
  function relativeLuminance(color) {
    return color.reduce((total, value, i) => {
      const srgb = value / 255;
      return total + [0.2126, 0.7152, 0.0722][i] * (srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4);
    }, 0);
  }
  function textContrast(button) {
    // Workbench layers have solid colors, ending in an opaque panel. Include
    // the theme button's translucent background over that reachable surface.
    const layers = [];
    for (let layer = button; layer; layer = layer.parentElement) {
      const fill = colorParts(getComputedStyle(layer).backgroundColor);
      layers.push(fill);
      if (fill[3] === 1) break;
    }
    check(layers.at(-1)[3] === 1, "scope button did not have an opaque rendered backing");
    const background = layers.reduceRight((under, layer) => composite(layer, under), [255, 255, 255]);
    const foreground = composite(colorParts(getComputedStyle(button).color), background);
    const a = relativeLuminance(foreground);
    const b = relativeLuminance(background);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  }
  function assertScopeButtons() {
    const theme = document.querySelector(".workbench-shell").dataset.theme;
    check(theme === (lightScope ? "light" : "dark"), "scope did not render the intended theme");
    const group = scopeGroup();
    const ratios = [];
    for (const action of ["Change workspace", "Change conversation"]) {
      const button = buttonWithLabel(group, action);
      check(button && visibleText(button) === action && fragmentsFit(button) && contained(button), `${action} label is clipped`);
      const ratio = textContrast(button);
      ratios.push(ratio);
      check(ratio >= 4.5, `${theme} ${action} text contrast ${ratio.toFixed(2)}:1 is below 4.5:1`);
      const before = getComputedStyle(button).boxShadow;
      button.focus();
      const focused = getComputedStyle(button);
      check(document.activeElement === button && ((focused.outlineStyle !== "none" && parseFloat(focused.outlineWidth) > 0)
        || (focused.boxShadow !== "none" && focused.boxShadow !== before)), `${action} has no visible focus indicator`);
    }
    document.documentElement.dataset.scopeContrast = `${theme}: ${Math.min(...ratios).toFixed(2)}:1`;
  }
  function assertActionsOnly() {
    const group = scopeGroup();
    check(group.querySelectorAll("button").length === 2 && !group.querySelector("dl"), "open scope duplicates its summary details");
    check(visibleText(group) === "Change workspace Change conversation", "open scope is not action-only");
    assertScopeButtons();
  }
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
  function pressEscape(element) {
    element.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  }
  function escapeDisclosure(disclosure, from) {
    const innermost = from ?? disclosure.querySelector("summary");
    innermost.focus();
    pressEscape(innermost);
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
    const selector = 'button[aria-label="Open browser panel"], button[aria-label="Close browser panel"]';
    const toggle = () => document.querySelector(selector);
    const panel = () => document.querySelector(".workbench-drawer--right");
    const header = () => document.querySelector(".workbench-header");
    const intersects = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    const hit = (element) => {
      const rect = bound(element);
      return element.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
    };
    const scaled = new WeakSet();
    const scaleText = (within) => {
      if (!fixture.has("large-text")) return;
      const elements = [within, ...within.querySelectorAll("*")].filter((el) => !scaled.has(el));
      const fonts = elements.map((el) => parseFloat(getComputedStyle(el).fontSize));
      elements.forEach((el, i) => { el.style.fontSize = `${fonts[i] * 2}px`; scaled.add(el); });
    };
    if (narrow) check(innerWidth === 390, "browser pane check was not 390px");
    await waitFor(() => toggle() && document.body.textContent.includes("Mock scroll record 24"), "synthetic workbench not ready");
    await settle();
    const control = toggle();
    const reads = requestCount;
    scaleText(header());
    function assertCorner(open, stage) {
      check(document.querySelectorAll(selector).length === 1 && toggle() === control, `${stage}: browser toggle was duplicated or replaced`);
      const box = bound(control);
      const edge = innerWidth - box.right;
      check(box.width >= 20 && box.height >= 20 && edge >= 0 && edge <= 34 && box.top >= 0 && box.top <= 32,
        `${stage}: browser control not top-right (${Math.round(edge)} px from right, ${Math.round(box.top)} px from top at ${innerWidth}px)`);
      check(control.tabIndex >= 0 && control.getAttribute("aria-expanded") === String(open)
        && control.getAttribute("aria-label") === `${open ? "Close" : "Open"} browser panel`, `${stage}: browser toggle name or expanded state is wrong`);
      check(hit(control), `${stage}: browser control is obscured`);
    }
    assertCorner(false, "initial closed");
    const launch = capabilities().querySelector("summary");
    check(hit(launch) && !intersects(bound(control), bound(launch)), "browser control overlaps the Capabilities launcher");
    openDisclosure(capabilities());
    assertCorner(false, "while Capabilities is expanded");
    escapeDisclosure(capabilities());

    const mainScroll = [...document.querySelectorAll("main *")].find((el) =>
      /auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight - el.clientHeight > 100);
    check(mainScroll, "fixture did not create a scrollable conversation");
    mainScroll.scrollTop = 180;
    check(mainScroll.scrollTop > 80, "conversation did not scroll");
    assertCorner(false, "after conversation scroll");
    control.focus({ preventScroll: true });
    control.click();
    await waitFor(panel, "browser pane did not open");
    assertCorner(true, "open pane");
    check(document.activeElement === control, "opening with the toggle lost focus");
    const controlled = control.getAttribute("aria-controls");
    check(controlled === "workbench-browser-panel" && document.getElementById(controlled) === panel(), "toggle controls the wrong browser pane");
    scaleText(panel());
    const filler = document.createElement("div");
    filler.style.height = "1200px";
    filler.setAttribute("aria-hidden", "true");
    panel().append(filler);
    panel().scrollTop = 220;
    check(panel().scrollTop > 80, "fixture drawer did not scroll");
    assertCorner(true, "after drawer scroll");
    filler.remove();
    panel().scrollTop = 0;
    control.click();
    await waitFor(() => !panel(), "browser pane did not close via the same button");
    assertCorner(false, "closed again");
    check(document.activeElement === control, "closing via the toggle lost focus");
    control.click();
    await waitFor(panel, "browser pane did not reopen");
    const address = panel().querySelector("input");
    check(address, "browser address control missing");
    address.focus();
    pressEscape(address);
    await waitFor(() => !panel() && document.activeElement === control, "Escape did not close the browser pane and restore focus");
    assertCorner(false, "after Escape");
    check(requestCount === reads && postCount === 0 && streams.length === 0 && browserAccesses === 0,
      "browser or Capabilities presentation tried to access a service");

    if (fixture.has("capture")) {
      mainScroll.scrollTop = 0;
      markMock();
      return;
    }

    // Only this mocked run acceptance produces a request. No approval is sent.
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(textbox(), "Mock prompt, no provider");
    textbox().dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    document.querySelector('form[aria-label="Run composer"] button[type="submit"]').click();
    await waitFor(() => streams.length === 1, "synthetic approval run did not start");
    emit("subagent_started", { subagent_id: "mock-role-with-a-long-badge-name", model: "mock-role-model", agent: "coding" });
    emit("approval_required", { tool: "Synthetic approval" });
    await waitFor(() => document.body.textContent.includes("APPROVAL REQUIRED"), "synthetic approval prompt disappeared");
    scaleText(header());
    assertCorner(false, "pending approval and extra role badge");
    const approval = [...document.querySelectorAll("button")].filter((button) => ["Approve", "Deny"].includes(button.textContent.trim()));
    check(approval.length === 2 && approval.every((button) => hit(button) && !intersects(bound(control), bound(button))),
      "browser toggle overlaps pending approval buttons");
    const before = requestCount;
    control.focus({ preventScroll: true });
    control.click();
    await waitFor(panel, "browser pane did not open during pending approval");
    assertCorner(true, "open with approval pending");
    check(approval.every((button) => !intersects(bound(control), bound(button))), "open toggle overlaps pending approvals");
    pressEscape(panel().querySelector("input"));
    await waitFor(() => !panel(), "browser pane did not close after pending approval check");
    check(approval.every(hit), "previous pending approval controls were not restored");
    check(requestCount === before && postCount === 1 && browserAccesses === 0, "scope toggle made a live request or decision");
    emit("completed", { final_answer: "Mock completion" });
    streams[0].dispatchEvent(new Event("done"));
  }

  async function testLongScope() {
    check(narrow && innerWidth === 390, "long scope fixture did not run at exactly 390px");
    await waitFor(() => scope()?.querySelector("summary")?.getAttribute("aria-label")?.includes(conversation), "synthetic named scope was not selected");
    const summary = scopeSummary();
    const names = summary.querySelectorAll(".run-scope-name");
    if (fixture.has("large-text")) {
      const elements = [summary, ...summary.querySelectorAll("*")];
      const fonts = elements.map((element) => parseFloat(getComputedStyle(element).fontSize));
      elements.forEach((element, index) => { element.style.fontSize = `${fonts[index] * 2}px`; });
    }
    if (fixture.has("capture")) {
      markMock();
      return;
    }
    await settle();
    const requestsBefore = requestCount;
    assertScopeSummary(false);
    check(names.length === 2 && [...names].every((name) => fragmentsFit(name, summary)), "long selected names clip at 390px");
    openDisclosure(scope());
    assertActionsOnly();
    escapeDisclosure(scope(), buttonWithLabel(scopeGroup(), "Change workspace"));
    openDisclosure(scope());
    buttonWithLabel(scopeGroup(), "Change conversation").click();
    await waitFor(() => document.activeElement.matches('input[placeholder="Search conversations..."]'), "long scope did not focus the conversation search");
    assertScopeSummary(true);
    leftSidebar().querySelector('button[title="Minimize left sidebar"]').click();
    await waitFor(() => !leftSidebar(), "long scope drawer did not close");
    assertScopeSummary(false);
    check(document.activeElement === summary, "long scope focus was not restored");
    check(requestCount === requestsBefore && postCount === 0 && streams.length === 0, "scope disclosures made a request");
  }

  async function testScopeContrast() {
    await waitFor(() => scope() && model()?.selectedOptions[0].textContent.includes("Default model (auto)"), "scope did not load");
    const requestsBefore = requestCount;
    openDisclosure(scope());
    assertScopeButtons();
    if (fixture.has("scope-capture")) {
      check(narrow && innerWidth === 390, "scope capture must be 390 px");
      buttonWithLabel(scopeGroup(), "Change workspace").focus();
      markMock();
      return;
    }
    escapeDisclosure(scope(), buttonWithLabel(scopeGroup(), "Change conversation"));
    check(requestCount === requestsBefore && postCount === 0 && streams.length === 0, "scope button focus or Escape made a request");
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
    if (fixture.has("scope-contrast")) return testScopeContrast();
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
    await waitFor(() => scopeNames().every((name) => scopeSummary().getAttribute("aria-label").includes(name))
      && scopeSummary().getAttribute("aria-label").includes(approvalText()), "project or conversation scope did not settle");
    await settle();
    const scopeReadsBefore = requestCount;
    assertScopeSummary(!narrow);
    if (narrow) {
      check(innerWidth === 390, "test did not use a 390px viewport");
      check(!document.querySelector(".workbench-drawer--left"), "sidebar hid first-run goal at narrow width");
      check(contained(form) && contained(textbox()) && contained(submit) && contained(scope()), "composer overflowed narrow viewport");
      check(Math.abs(bound(model()).top - bound(submit).top) < 8, "model selector is not beside Run at 390px");
      check(bound(textbox()).width >= innerWidth - 75, "goal was compressed by sidebar width");
      check(contained(scope().querySelector("summary")) && scope().querySelector("summary").scrollWidth <= scope().clientWidth, "scope summary overflowed narrow viewport");
      if (!named) {
        const names = [...scopeSummary().querySelectorAll(".run-scope-name")];
        check(names.length === 2 && names.every((name) => fragmentsFit(name, scopeSummary())), "short default scope clips at 390px");
        const rows = names.flatMap((name) => {
          const range = document.createRange();
          range.selectNodeContents(name);
          return [...range.getClientRects()].filter((rect) => rect.width >= 1).map((rect) => rect.top);
        });
        check(rows.length >= 2 && Math.max(...rows) - Math.min(...rows) < 1, "short default scope no longer fits on one line");
      }
    }

    if (!narrow) {
      leftSidebar().querySelector('button[title="Minimize left sidebar"]').click();
      await waitFor(() => !leftSidebar(), "desktop sidebar did not collapse");
      assertScopeSummary(false);
    }
    const promptTopBefore = bound(textbox()).top;
    openDisclosure(scope());
    assertActionsOnly();
    check(Math.abs(bound(textbox()).top - promptTopBefore) <= 1, "open scope moved the prompt before any approval was pending");
    escapeDisclosure(scope(), buttonWithLabel(scopeGroup(), "Change conversation"));
    openDisclosure(scope());
    buttonWithLabel(scopeGroup(), "Change workspace").click();
    await waitFor(() => document.activeElement.matches('aside button[aria-pressed="true"]'), "workspace action did not focus selected native control");
    check(!scope().open, "scope disclosure did not close when revealing workspace");
    assertScopeSummary(true);
    if (narrow) {
      const drawer = document.querySelector(".workbench-drawer--left");
      check(getComputedStyle(drawer).position === "absolute", "sidebar took a grid column on narrow layout");
      check(contained(form) && bound(form).width >= innerWidth - 25, "opening sidebar compressed composer");
      pressEscape(document.activeElement);
      await waitFor(() => !leftSidebar(), "Escape did not close an action-opened drawer");
      check(document.activeElement === scopeSummary(), "Escape did not restore scope focus");
      assertScopeSummary(false);
    }
    openDisclosure(scope());
    buttonWithLabel(scopeGroup(), "Change conversation").click();
    await waitFor(() => document.activeElement.matches('input[placeholder="Search conversations..."]'), "conversation action did not focus the conversation search");
    assertScopeSummary(true);
    if (narrow) {
      leftSidebar().querySelector('button[title="Minimize left sidebar"]').click();
      await waitFor(() => !leftSidebar(), "scope drawer stayed open");
      assertScopeSummary(false);
    } else {
      pressEscape(document.activeElement);
      await waitFor(() => document.activeElement === scopeSummary(), "Escape did not return focus from an already-visible sidebar");
      assertScopeSummary(true);
    }
    check(requestCount === scopeReadsBefore && postCount === 0 && streams.length === 0, "scope display or focus unexpectedly made a request");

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
      const approvalButtonsReachable = () => approvalButtons.length === 2 && approvalButtons.every((button) => {
        const rect = bound(button);
        return document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) === button;
      });
      check(approvalButtonsReachable(), "capability panel hid existing approval controls");
      escapeDisclosure(capabilities());
      openDisclosure(scope());
      check(approvalButtonsReachable(), "scope panel hid existing approval controls");
      escapeDisclosure(scope(), buttonWithLabel(scopeGroup(), "Change conversation"));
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
const fixtureHeaders = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-src 'self'; connect-src 'none'",
};
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const path = url.pathname;
  if (path === "/narrow-host") {
    let fixtureOptions = "narrow=1";
    for (const flag of ["capture", "browser-focus", "long-scope", "large-text", "capabilities", "known", "scope-light", "scope-contrast", "scope-capture"]) {
      if (url.searchParams.has(flag)) fixtureOptions += `&amp;${flag}=1`;
    }
    return res.writeHead(200, fixtureHeaders).end(narrowHost.replace("narrow=1", fixtureOptions));
  }
  if (path === "/") return res.writeHead(200, fixtureHeaders).end(index);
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
  try {
    const child = spawn(chrome, [
      "--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
      "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--force-dark-mode", `--window-size=${size}`, `--user-data-dir=${browserProfile}`,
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
      if (query.includes("scope-contrast")) console.log(`Minimum scope button contrast ${html.match(/data-scope-contrast="([^"]+)"/)?.[1]}.`);
    }
  } finally {
    await rm(browserProfile, { recursive: true, force: true });
  }
}
try {
  const focus = process.env.SCOPE_FIXTURE;
  if (focus === "contrast") {
    await runChrome("?scope-contrast=1", "900,650", ["--dump-dom"]);
    await runChrome("?scope-contrast=1&scope-light=1", "900,650", ["--dump-dom"]);
  } else if (focus === "compact") {
    await runChrome("?named=1", "900,650", ["--dump-dom"]);
  } else if (focus === "browser-toggle") {
    await runChrome("narrow-host?browser-focus=1", "390,690", ["--dump-dom"]);
    await runChrome("narrow-host?browser-focus=1&large-text=1", "390,690", ["--dump-dom"]);
    await runChrome("?browser-focus=1", "1000,690", ["--dump-dom"]);
    await runChrome("?browser-focus=1&large-text=1", "1000,690", ["--dump-dom"]);
  } else if (focus === "narrow-default") {
    await runChrome("narrow-host?known=1", "390,690", ["--dump-dom"]);
    await runChrome("narrow-host", "390,690", ["--dump-dom"]);
  } else if (focus !== "capture") {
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
    await runChrome("narrow-host?long-scope=1&large-text=1&scope-light=1", "390,690", ["--dump-dom"]);
    await runChrome("?scope-contrast=1&scope-light=1", "900,650", ["--dump-dom"]);
    await runChrome("narrow-host?browser-focus=1", "390,690", ["--dump-dom"]);
    await runChrome("narrow-host?browser-focus=1&large-text=1", "390,690", ["--dump-dom"]);
    await runChrome("?browser-focus=1", "1000,690", ["--dump-dom"]);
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
  }
  if (process.env.BROWSER_FOCUS_SCREENSHOT_PATH) {
    const image = resolve(process.env.BROWSER_FOCUS_SCREENSHOT_PATH);
    await runChrome("narrow-host?browser-focus=1&capture=1", "390,690", [`--screenshot=${image}`]);
    assert.equal((await readFile(image)).subarray(1, 4).toString(), "PNG");
  }
  if (process.env.SCOPE_CAPTURE_PATH) {
    const image = resolve(process.env.SCOPE_CAPTURE_PATH);
    await runChrome("narrow-host?scope-contrast=1&scope-capture=1", "390,690", [`--screenshot=${image}`]);
    assert.equal((await readFile(image)).subarray(1, 4).toString(), "PNG");
  }
  console.log(`Workbench browser tests passed${focus ? ` (${focus})` : ""}.`);
} finally {
  server.close();
  await rm(profile, { recursive: true, force: true });
}
