import assert from "node:assert/strict";
import test from "node:test";
import { decodeRunStepHistory, snapshotForAssistantMessage, updateRunStepHistory } from "../src/RunStepSnapshot";

const owner = { sessionId: "sess-demo", runId: "run-a" };
const priorStep = { type: "step_started", step: 9, _ts: 100 };
const assistant = (run_id: string | null, session_id = owner.sessionId, role = "assistant") => ({
  run_id, session_id, role,
});

function encoded(events: readonly unknown[] = [priorStep]) {
  return updateRunStepHistory([], { ...owner, events })?.encoded ?? null;
}

function decodeFirst(raw: string | null, sessionId: string) {
  return decodeRunStepHistory(raw, sessionId)[0];
}

test("selects the owning assistant by exact conversation and accepted run, not transcript order", () => {
  const snapshot = decodeFirst(encoded(), owner.sessionId);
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
  assert.equal(decodeFirst(encoded(), "sess-other"), undefined);
  const base = { v: 1, ...owner, events: [priorStep], truncated: false };
  for (const value of [
    null, "not JSON", JSON.stringify([priorStep]), JSON.stringify({ ...base, v: 2 }),
    JSON.stringify({ ...base, runId: "" }), JSON.stringify({ ...base, runId: "run-a/other" }),
    JSON.stringify({ ...base, events: [] }), JSON.stringify({ ...base, events: [null] }),
    JSON.stringify({ ...base, events: [{ type: "raw-private-text" }] }),
    JSON.stringify({ ...base, events: Array(201).fill(priorStep) }),
    JSON.stringify({ ...base, truncated: "false" }), JSON.stringify({ ...base, extra: "x".repeat(32_001) }),
  ]) assert.equal(decodeFirst(value, owner.sessionId), undefined);
  assert.equal(updateRunStepHistory([], { ...owner, sessionId: "other/session", events: [priorStep] }), undefined);
  assert.equal(updateRunStepHistory([], { ...owner, events: [{ type: "unknown-private-label" }] }), undefined);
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
  assert.deepEqual(decodeFirst(result, owner.sessionId), expected);
  const edited = JSON.parse(result);
  edited.runs[0].events[0] = { ...edited.runs[0].events[0], ...raw };
  assert.deepEqual(decodeFirst(JSON.stringify(edited), owner.sessionId), expected);
  assert.deepEqual(decodeFirst(encoded([
    { type: "step_started", step: "5", _ts: -2 },
    { type: "completed", step: Infinity, _ts: 200.2 },
    { type: "cancelled", step: 0 },
  ]), owner.sessionId)?.events, [
    { type: "step_started" }, { type: "completed" }, { type: "cancelled", step: 0 },
  ]);
});

test("bounds persisted history and identifies a trimmed snapshot without reordering", () => {
  const events = Array.from({ length: 201 }, (_, step) => ({ type: "step_started", step }));
  const trimmed = decodeFirst(encoded(events), owner.sessionId);
  assert.equal(trimmed?.truncated, true);
  assert.deepEqual(trimmed?.events.map((event) => event.step), events.slice(1).map((event) => event.step));
  assert.equal(decodeFirst(encoded(events.slice(1)), owner.sessionId)?.truncated, false);
});

test("migrates an owned v1 observation on write and retains separate run gaps", () => {
  const old = decodeRunStepHistory(JSON.stringify({
    v: 1, ...owner, events: [priorStep], truncated: false, updatesInterrupted: true,
  }), owner.sessionId);
  assert.deepEqual(old, [{ ...owner, events: [priorStep], truncated: false }]);
  const b = { ...owner, runId: "run-b" };
  const c = { ...owner, runId: "run-c" };
  const gap = updateRunStepHistory(old, { ...b, events: [], updatesInterrupted: true });
  assert.ok(gap);
  const afterReconnect = updateRunStepHistory(gap.runs, { ...b, events: [priorStep] });
  assert.ok(afterReconnect);
  assert.equal(afterReconnect.runs.length, 2);
  const finished = updateRunStepHistory(afterReconnect.runs, { ...c, events: [{ type: "completed" }] });
  assert.ok(finished);
  const runs = decodeRunStepHistory(finished.encoded, owner.sessionId);
  assert.deepEqual(runs.map((item) => [item.runId, item.updatesInterrupted]), [
    ["run-a", undefined], ["run-b", true], ["run-c", undefined],
  ]);
  assert.equal(runs.find((item) => snapshotForAssistantMessage(item, assistant("run-b")))?.events[0]?.step, 9);
  assert.deepEqual(decodeRunStepHistory(finished.encoded, "sess-other"), []);
});

test("rejects ambiguous or malformed v2 ownership and preserves the byte and run limits", () => {
  const envelope = JSON.parse(encoded()!);
  const snapshot = envelope.runs[0];
  for (const items of [
    [snapshot, snapshot], Array.from({ length: 5 }, (_, i) => ({ ...snapshot, runId: `r${i}` })),
    [{ ...snapshot, sessionId: "sess-other" }],
    [{ ...snapshot, updatesInterrupted: "truthy" }],
    [{ ...snapshot, events: [] }],
  ]) {
    assert.deepEqual(decodeRunStepHistory(JSON.stringify({ ...envelope, runs: items }), owner.sessionId), []);
  }
  let runs = decodeRunStepHistory(encoded(), owner.sessionId);
  for (let i = 1; i <= 4; i++) {
    const update = updateRunStepHistory(runs, { ...owner, runId: `r${i}`, events: [priorStep] });
    assert.ok(update);
    runs = update.runs;
  }
  assert.deepEqual(runs.map((run) => run.runId), ["r1", "r2", "r3", "r4"]);
  const bulky = Array.from({ length: 200 }, () => ({
    type: "subagent_cancel_requested", step: Number.MAX_SAFE_INTEGER, _ts: Number.MAX_SAFE_INTEGER, isSubagent: true,
  }));
  for (let i = 0; i < 4; i++) {
    const update = updateRunStepHistory(runs, { ...owner, runId: `large-${i}`, events: bulky });
    assert.ok(update);
    assert.ok(update.encoded.length <= 32_000);
    runs = decodeRunStepHistory(update.encoded, owner.sessionId);
    assert.equal(runs.at(-1)?.events.length, 200);
  }
  assert.ok(runs.length < 4);
});
