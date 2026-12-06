import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  CapabilityDiscoveryPreview,
  presentCapabilityDiscovery,
  type CapabilityDiscoveryScope,
} from "../src/CapabilityDiscoveryPreview";

const selection: CapabilityDiscoveryScope = { targetKey: "fixture-a", revision: 1 };
const payload = {
  capabilities: [
    { name: "fixture.z", version: "v2", description: "A <tag> is plain text.", supports_streaming: false, provider: "ignore-fixture-extra" },
    { name: "fixture.a", supports_streaming: true },
    { name: "fixture.third" },
  ],
};
const received = (value: unknown, scope = selection) => ({ kind: "received", scope, payload: value }) as const;

test("preserves registration order, maps only known public contract fields, and stays read-only", () => {
  const result = presentCapabilityDiscovery(selection, received(payload));
  assert.equal(result.kind, "configured");
  if (result.kind !== "configured") return;
  assert.deepEqual(result.contracts.map(({ name }) => name), ["fixture.z", "fixture.a", "fixture.third"]);
  assert.deepEqual(result.contracts.map(({ supportsStreaming }) => supportsStreaming), [false, true, undefined]);
  const html = renderToStaticMarkup(<CapabilityDiscoveryPreview selection={selection} sample={received(payload)} />);
  assert.match(html, /<ol>.*fixture\.z.*fixture\.a.*fixture\.third.*<\/ol>/);
  assert.match(html, /Contract version: v2/);
  assert.match(html, /A &lt;tag&gt; is plain text\./);
  assert.match(html, /Configuration metadata does not verify availability, health, or permission/);
  assert.match(html, /Contract streaming: not supported.*Contract streaming: supported/);
  assert.equal((html.match(/Contract streaming:/g) ?? []).length, 2);
  assert.doesNotMatch(html, /ignore-fixture-extra|fixture-a|<button\b|<form\b|<a\b|<input\b/);
});

test("keeps a valid empty catalog distinct from absent, failed, or malformed data", () => {
  const empty = received({ capabilities: [] });
  assert.deepEqual(presentCapabilityDiscovery(selection, empty), { kind: "empty" });
  assert.match(renderToStaticMarkup(<CapabilityDiscoveryPreview selection={selection} sample={empty} />),
    /reported no configured contracts/);
  for (const sample of [null, { kind: "unavailable", scope: selection } as const,
    ...[null, {}, { capabilities: null }, { capabilities: [{ name: "fixture.first" }, { name: "not valid" }] },
      { capabilities: [{ name: "duplicate" }, { name: "duplicate" }] },
      { capabilities: [{ name: "bad\n" }] },
      { capabilities: [{ name: "fixture.first", version: "v1\n" }] },
      { capabilities: [{ name: "fixture.first", supports_streaming: "false" }] },
      { capabilities: [{ name: "fixture.first", description: "with\nnewline" }] },
      { capabilities: [{ name: "fixture.first", description: "a".repeat(161) }] },
      { capabilities: Array.from({ length: 129 }, (_, i) => ({ name: `bounded.${i}` })) },
    ].map((value) => received(value)),
  ]) {
    assert.deepEqual(presentCapabilityDiscovery(selection, sample), { kind: "unavailable" });
    const html = renderToStaticMarkup(<CapabilityDiscoveryPreview selection={selection} sample={sample} />);
    assert.match(html, /Capability metadata is unavailable/);
    assert.doesNotMatch(html, /reported no configured contracts|<ol>/);
  }
});

test("hides old claims on target change, reselection, and superseding discovery", () => {
  const original = received(payload);
  const sameRevisionOtherTarget = { targetKey: "fixture-b", revision: 1 };
  const returnedToOriginal = { targetKey: selection.targetKey, revision: 3 };
  const latestAttempt = { targetKey: selection.targetKey, revision: 4 };
  for (const target of [null, sameRevisionOtherTarget, returnedToOriginal, latestAttempt]) {
    assert.deepEqual(presentCapabilityDiscovery(target, original), { kind: "unavailable" });
    assert.doesNotMatch(renderToStaticMarkup(<CapabilityDiscoveryPreview selection={target} sample={original} />),
      /fixture\.z|A &lt;tag&gt;/);
  }
  assert.deepEqual(presentCapabilityDiscovery(latestAttempt, received({ capabilities: [] }, returnedToOriginal)), { kind: "unavailable" });
  assert.equal(presentCapabilityDiscovery(latestAttempt, received(payload, latestAttempt)).kind, "configured");
});
