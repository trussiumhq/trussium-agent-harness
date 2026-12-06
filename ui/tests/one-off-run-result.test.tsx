// Run with the existing Vite/esbuild dependency; see tests/README.md.
import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { OneOffRunResult, outcomeFromRunEvent } from "../src/OneOffRunResult";

test("renders a parent one-off final answer as escaped, whitespace-preserving text", () => {
  const answer = "Created report.\nThis is text: <script>alert(1)</script>";
  const outcome = outcomeFromRunEvent({ type: "completed", final_answer: answer });
  assert.deepEqual(outcome, { kind: "answered", answer });
  assert.ok(outcome);
  const html = renderToStaticMarkup(<OneOffRunResult outcome={outcome} isLight={false} />);
  assert.match(html, /aria-label="One-off run result"/);
  assert.match(html, /role="status"/);
  assert.match(html, /white-space:pre-wrap/);
  assert.match(html, /Created report\.\nThis is text: &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /<button type="button"[^>]*>Copy answer<\/button>/);
});

test("ignores non-terminal events and terminal events from subagents", () => {
  assert.equal(outcomeFromRunEvent({ type: "completed", subagent_id: "child", final_answer: "Not the run result" }), null);
  assert.equal(outcomeFromRunEvent({ type: "cancelled", subagent_id: "child" }), null);
  assert.equal(outcomeFromRunEvent({ type: "tool_executed", final_answer: "Not terminal" }), null);
});

test("states why no answer is available without inventing success", () => {
  const cases = [
    [{ type: "completed", final_answer: " \n " }, /Finished without an answer/],
    [{ type: "completed" }, /Finished without an answer/],
    [{ type: "max_steps_reached" }, /Step limit reached/],
    [{ type: "cancelled" }, /Run cancelled/],
    [{ type: "error" }, /An error stopped the run/],
  ] as const;

  for (const [event, expected] of cases) {
    const outcome = outcomeFromRunEvent(event);
    assert.ok(outcome);
    const html = renderToStaticMarkup(<OneOffRunResult outcome={outcome} isLight />);
    assert.match(html, expected);
    assert.doesNotMatch(html, /Copy answer/);
    assert.doesNotMatch(html, /<h2[^>]*>Run result<\/h2>/);
  }

  const unknown = renderToStaticMarkup(<OneOffRunResult outcome={{ kind: "unavailable" }} isLight />);
  assert.match(unknown, /No final result was received/);
  assert.match(unknown, /does not confirm the run failed or made no changes/);
  assert.doesNotMatch(unknown, /Copy answer/);
});

test("distinguishes unverified change evidence from an empty change list", () => {
  const outcomes = [
    { kind: "answered", answer: "I updated the example file." },
    { kind: "error" },
    { kind: "unavailable" },
  ] as const;
  for (const outcome of outcomes) {
    const html = renderToStaticMarkup(<OneOffRunResult outcome={outcome} isLight />);
    assert.match(html, /<strong>Change evidence unavailable\.<\/strong>/);
    assert.match(html, /This result does not verify file changes or external actions\./);
    assert.match(html, /That does not mean nothing changed\./);
  }
});
