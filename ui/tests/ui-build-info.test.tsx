// Run with the existing Vite/esbuild dependency; see tests/README.md.
import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { identifyUiBuild, UiBuildInfo } from "../src/UiBuildInfo";

test("uses only the loaded module's hashed entry basename", () => {
  assert.deepEqual(
    identifyUiBuild("https://example.test/ignored-prefix/assets/index-aB_3-07x.js?ignore=1#ignored", false),
    { kind: "production", filename: "index-aB_3-07x.js" },
  );
  assert.deepEqual(
    identifyUiBuild("tauri://localhost/assets/index-N7s4Rw-z.js", false),
    { kind: "production", filename: "index-N7s4Rw-z.js" },
  );
});

test("distinguishes development from unknown production entries", () => {
  assert.deepEqual(identifyUiBuild("https://example.test/src/main.tsx", true), { kind: "development" });
  for (const url of [
    "invalid URL",
    "https://example.test/src/main.tsx",
    "https://example.test/assets/index.js",
    "https://example.test/assets/index-foo.js.map",
    "https://example.test/assets/index-foo%2Fbar.js",
    "https://example.test/assets/other.js?target=index-i9.js",
  ]) {
    assert.deepEqual(identifyUiBuild(url, false), { kind: "unavailable" }, url);
  }
});

test("renders a read-only copyable ID and live feedback area for production only", () => {
  const html = renderToStaticMarkup(<UiBuildInfo build={{ kind: "production", filename: "index-aB_3-07x.js" }} />);
  assert.match(html, /aria-label="UI build ID"[^>]*readonly=""[^>]*value="index-aB_3-07x\.js"/);
  assert.match(html, /<button type="button">Copy UI build info<\/button>/);
  assert.match(html, /role="status"/);

  for (const [kind, label] of [
    ["development", "Development build"],
    ["unavailable", "Build ID unavailable"],
  ] as const) {
    const other = renderToStaticMarkup(<UiBuildInfo build={{ kind }} />);
    assert.ok(other.includes(label));
    assert.doesNotMatch(other, /<input|<button/);
  }
});
