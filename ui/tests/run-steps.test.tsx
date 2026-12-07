import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { describeStep, RunStepRows, stepObservedOffset } from "../src/RunSteps";
import { decodeRunStepHistory, updateRunStepHistory } from "../src/RunStepSnapshot";
import { formatWorkedDuration, TaskProgress } from "../src/TaskProgress";

test("public event metadata is concrete without echoing opaque payloads", () => {
  const live = {
    type: "tool_executed", tool: "read_file", step: 3, agent: "coding", model: "local/sample:latest",
    output: "fixture-output", arguments: { path: "fixture-path" }, url: "https://fixture.test",
  };
  const row = describeStep(live);
  assert.equal(row.label, "Tool returned");
  assert.deepEqual(row.facts, ["Step 3", "Role: Coding", "Read a file"]);
  assert.match(row.description, /does not confirm success or changes/);
  assert.equal(row.model, "local/sample:latest");
  assert.doesNotMatch(JSON.stringify(row), /fixture|read_file/);
  for (const opaqueTool of ["constructor", "fixture-custom-tool"]) {
    const opaque = describeStep({ ...live, tool: opaqueTool, agent: "fixture-agent", model: "https://fixture.test/model" });
    assert.deepEqual(opaque.facts, ["Step 3"]);
    assert.equal(opaque.model, undefined);
  }
  assert.deepEqual(describeStep({ ...live, type: "fixture-private-type" }),
    { label: "Other update", description: "No details are available for this event type.", facts: [] });
});

test("steps, limit, stop acknowledgement and worker exit have different meanings", () => {
  assert.deepEqual(describeStep({ type: "step_started", step: 2 }).facts, ["Step 2"]);
  assert.deepEqual(describeStep({ type: "step_started", step: 0 }).facts, []);
  assert.deepEqual(describeStep({ type: "error", step: "7" }).facts, []);
  assert.deepEqual(describeStep({ type: "approval_required" }).facts, []);
  assert.deepEqual(describeStep({ type: "max_steps_reached", step: 9 }).facts, ["Step limit: 9"]);
  const acknowledgement = describeStep({ type: "cancelled" });
  assert.equal(acknowledgement.label, "Stop request acknowledged");
  assert.match(acknowledgement.description, /does not confirm/);
  const report = describeStep({ type: "cancelled", step: 0 });
  assert.equal(report.label, "Worker reported cancellation");
  assert.deepEqual(report.facts, ["Completed steps: 0"]);
  const child = describeStep({ type: "cancelled", step: 2, isSubagent: true });
  assert.equal(child.label, "Subagent reported cancellation");
  assert.deepEqual(child.facts, ["Completed steps: 2", "Subagent"]);
});

test("bounded subagent outcomes and model attempt meaning are not fabricated", () => {
  const finished = describeStep({ type: "subagent_completed", subagent_id: "fixture-id",
    agent: "browser", status: "max_steps_reached", steps: 3 });
  assert.deepEqual(finished.facts, ["Subagent", "Role: Browser", "Outcome: Step limit reached", "Steps reported: 3"]);
  assert.deepEqual(describeStep({ type: "subagent_completed", status: "fixture arbitrary status", steps: -1 }).facts, []);
  assert.match(describeStep({ type: "model_attempt", attempt: 2, phase: "pre_dispatch_retry",
    outcome: "failed", usage_status: "not_dispatched" }).label, /call 2 · connection retry · not sent to runtime/);
  const uncertain = describeStep({ type: "model_attempt", attempt: 9, phase: "fixture phase",
    outcome: "failed", usage_status: "unknown", input_tokens: 42 });
  assert.equal(uncertain.label, "Harness model call · usage unknown");
  assert.match(uncertain.description, /not confirmed/);
});

test("timing denotes locally observed offsets and omits invalid times", () => {
  assert.equal(stepObservedOffset(0, 0), "0.0");
  assert.equal(stepObservedOffset(1960, 1000), "1.0");
  assert.equal(stepObservedOffset(500, 1000), undefined);
  assert.equal(stepObservedOffset(500, undefined), undefined);
  assert.equal(stepObservedOffset(Infinity, 0), undefined);
  const html = renderToStaticMarkup(<RunStepRows isLight events={[
    { type: "step_started", step: 1, _ts: 1000 },
    { type: "tool_executed", step: 1, _ts: 1250, tool: "search_files" },
  ]} />);
  assert.match(html, /<ol aria-label="Observed step updates"/);
  assert.match(html, /aria-label="0.3 seconds after the first update shown"/);
  assert.match(html, /first update shown in this browser/);
  assert.match(html, /Search files/);
});

test("restored history gains descriptions without storing any newly displayed details", () => {
  const sessionId = "session-test";
  const update = updateRunStepHistory([], { sessionId, runId: "run-demo", events: [
    { type: "tool_executed", step: 1, agent: "coding", model: "fixture-model", tool: "write_file", _ts: 1000 },
    { type: "subagent_completed", step: 1, status: "completed", steps: 3, subagent_id: "fixture-child" },
  ] });
  assert.ok(update);
  const restored = decodeRunStepHistory(update.encoded, sessionId)[0].events;
  assert.deepEqual(restored, [{ type: "tool_executed", step: 1, _ts: 1000 },
    { type: "subagent_completed", step: 1, isSubagent: true }]);
  const html = renderToStaticMarkup(<RunStepRows isLight={false} events={restored} />);
  assert.match(html, /Tool returned/);
  assert.match(html, /Subagent finished/);
  assert.doesNotMatch(html, /Write a file|Role: Coding|Outcome:|Steps reported:|fixture/);
});

test("task progress summary is collapsed, time-bounded, and only uses observed steps", () => {
  assert.equal(formatWorkedDuration(-5), "0s");
  assert.equal(formatWorkedDuration(34_999), "34s");
  assert.equal(formatWorkedDuration(61_000), "1m 1s");
  assert.equal(formatWorkedDuration(3_600_000), "1h");

  const active = renderToStaticMarkup(<TaskProgress events={[
    { type: "step_started", step: 1 },
    { type: "tool_executed", step: 1, tool: "read_file", output: "private output" },
  ]} elapsedMs={34_999} isActive isLight={false} />);
  assert.match(active, /<details aria-label="Task progress"/);
  assert.doesNotMatch(active, /<details[^>]* open/);
  assert.match(active, /Working for 34s/);
  assert.match(active, /2 observed updates/);
  assert.match(active, /Step started/);
  assert.match(active, /Tool returned/);
  assert.doesNotMatch(active, /private output/);

  const finished = renderToStaticMarkup(<TaskProgress events={[]} elapsedMs={12_000} isActive={false} isLight />);
  assert.match(finished, /Worked for 12s/);
  assert.match(finished, /No progress updates were reported/);
});
