import assert from "node:assert/strict";
import test from "node:test";
import { decodeRunStepSnapshot, encodeRunStepSnapshot, snapshotForAssistantMessage } from "../src/RunStepSnapshot";

const owner = { sessionId: "sess-demo", runId: "run-a" };
const priorStep = { type: "step_started", step: 9, _ts: 100 };
const assistant = (run_id: string | null, session_id = owner.sessionId, role = "assistant") => ({
  run_id, session_id, role,
});

function encoded(events: readonly unknown[] = [priorStep]) {
  return encodeRunStepSnapshot({ ...owner, events }) ?? null;
}

test("selects the owning assistant by exact conversation and accepted run, not transcript order", () => {
  const snapshot = decodeRunStepSnapshot(encoded(), owner.sessionId);
  assert.ok(snapshot);
  const transcript = [assistant("run-a"), assistant("run-b")];
  assert.deepEqual(transcript.map((message) => snapshotForAssistantMessage(snapshot, message)?.events), [
    [priorStep], undefined,
  ]);
  assert.equal(snapshotForAssistantMessage(snapshot, assistant("run-a", "sess-other")), undefined);
  assert.equal(snapshotForAssistantMessage(snapshot, assistant("run-a", owner.sessionId, "user")), undefined);
  assert.equal(snapshotForAssistantMessage(snapshot, assistant("run-a", owner.sessionId, "tool")), undefined);
  assert.equal(snapshotForAssistantMessage(snapshot, assistant(null)), undefined);
  assert.equal(snapshotForAssistantMessage(undefined, assistant("run-a")), undefined);
});

test("ignores unowned legacy arrays and invalid or foreign snapshots", () => {
  assert.equal(decodeRunStepSnapshot(encoded(), "sess-other"), undefined);
  const base = { v: 1, ...owner, events: [priorStep], truncated: false };
  for (const value of [
    null, "not JSON", JSON.stringify([priorStep]), JSON.stringify({ ...base, v: 2 }),
    JSON.stringify({ ...base, runId: "" }), JSON.stringify({ ...base, runId: "run-a/other" }),
    JSON.stringify({ ...base, events: [] }), JSON.stringify({ ...base, events: [null] }),
    JSON.stringify({ ...base, events: [{ type: "raw-private-text" }] }),
    JSON.stringify({ ...base, events: Array(201).fill(priorStep) }),
    JSON.stringify({ ...base, truncated: "false" }), JSON.stringify({ ...base, extra: "x".repeat(32_001) }),
  ]) assert.equal(decodeRunStepSnapshot(value, owner.sessionId), undefined);
  assert.equal(encodeRunStepSnapshot({ ...owner, sessionId: "other/session", events: [priorStep] }), undefined);
  assert.equal(encodeRunStepSnapshot({ ...owner, events: [{ type: "unknown-private-label" }] }), undefined);
});

test("writes and restores only fixed labels, numeric metadata and a subagent flag", () => {
  const raw = {
    type: "approval_required", step: 4, _ts: 120, subagent_id: "fixture-subagent",
    tool: "fixture-tool", model: "fixture-model", agent: "fixture-agent", arguments: { sample: "fixture-argument" },
    output: "fixture-output", url: "https://stub.invalid/", final_answer: "fixture-answer", message: "fixture-error",
    reason: "fixture-reason", evidence: "fixture-evidence", image_data: "fixture-image", approval: "fixture-approval",
  };
  const result = encoded([raw, { type: "fixture-unknown-label" }]);
  assert.ok(result);
  assert.doesNotMatch(result, /fixture|stub\.invalid/);
  const expected = { ...owner, truncated: false, events: [{ type: "approval_required", step: 4, _ts: 120, isSubagent: true }] };
  assert.deepEqual(decodeRunStepSnapshot(result, owner.sessionId), expected);
  const edited = JSON.parse(result);
  edited.events[0] = { ...edited.events[0], ...raw };
  assert.deepEqual(decodeRunStepSnapshot(JSON.stringify(edited), owner.sessionId), expected);
  assert.deepEqual(decodeRunStepSnapshot(encoded([
    { type: "step_started", step: "5", _ts: -2 },
    { type: "completed", step: Infinity, _ts: 200.2 },
    { type: "cancelled", step: 0 },
  ]), owner.sessionId)?.events, [
    { type: "step_started" }, { type: "completed" }, { type: "cancelled", step: 0 },
  ]);
});

test("bounds persisted history and identifies a trimmed snapshot without reordering", () => {
  const events = Array.from({ length: 201 }, (_, step) => ({ type: "step_started", step }));
  const trimmed = decodeRunStepSnapshot(encoded(events), owner.sessionId);
  assert.equal(trimmed?.truncated, true);
  assert.deepEqual(trimmed?.events.map((event) => event.step), events.slice(1).map((event) => event.step));
  assert.equal(decodeRunStepSnapshot(encoded(events.slice(1)), owner.sessionId)?.truncated, false);
});
