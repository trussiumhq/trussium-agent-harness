import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CapabilityCatalog } from "../src/CapabilityCatalog";

test("exposes a native disclosure and clearly distinguishes roles, skills, and adapters", () => {
  const html = renderToStaticMarkup(<CapabilityCatalog isLight={false} />);
  assert.match(html, /^<details\b[^>]*><summary\b[^>]*aria-label="Capabilities reference"[^>]*>Capabilities<\/summary>/);
  assert.match(html, /aria-label="Read-only capability reference"/);
  assert.match(html, /built-in roles, not selectable agent profiles/);
  assert.match(html, /does not load or select skills/);
  assert.match(html, /Configured by the runtime owner/);
  assert.match(html, /Advertising a tool does not grant permission/);
  assert.match(html, /actual sandbox workspace are not verified/);
  assert.doesNotMatch(html, /<form\b|<input\b|<a\b/);
});

test("only exposes copy buttons for the fixed diagnostic references", () => {
  const html = renderToStaticMarkup(<CapabilityCatalog isLight />);
  const buttons = Array.from(html.matchAll(/<button type="button" aria-label="([^"]+)"[^>]*>Copy<\/button>/g), ([, label]) => label);
  assert.deepEqual(buttons, [
    "Copy trussium version",
    "Copy trussium config validate",
    "Copy trussium capabilities",
  ]);
  assert.equal(Array.from(html.matchAll(/<button\b/g)).length, buttons.length);
  assert.match(html, /Copying does not run them/);
  assert.match(html, /role="status"/);
  assert.doesNotMatch(html, /run_command|Bearer |https?:\/\//);
});
