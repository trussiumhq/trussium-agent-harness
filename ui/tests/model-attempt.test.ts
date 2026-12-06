import assert from "node:assert/strict";
import test from "node:test";
import { modelAttemptLabel } from "../src/modelAttempt";

test("labels a proven pre-dispatch attempt without guessing token use", () => {
  assert.equal(modelAttemptLabel({ attempt: 1, outcome: "failed", usage_status: "not_dispatched" }),
    "Harness model call 1 · not sent to runtime");
});
test("prints confirmed completed-call counts, including a real zero output", () => {
  assert.equal(modelAttemptLabel({ attempt: 2, phase: "format_correction", outcome: "response_received",
    usage_status: "reported", input_tokens: 12, output_tokens: 0 }),
    "Harness model call 2 · response correction · reported: 12 input, 0 output tokens");
});
test("does not show counts from uncertain, missing, or malformed events", () => {
  assert.equal(modelAttemptLabel({ attempt: 1, outcome: "failed", usage_status: "unknown",
    input_tokens: 12, output_tokens: 4 }), "Harness model call 1 · usage unknown");
  assert.equal(modelAttemptLabel({ attempt: 2, phase: "pre_dispatch_retry", outcome: "response_received",
    usage_status: "reported", input_tokens: 0, output_tokens: 0 }),
    "Harness model call 2 · connection retry · usage unknown");
  assert.equal(modelAttemptLabel({ attempt: 3, usage_status: "reported", input_tokens: 12, output_tokens: -1 }),
    "Harness model call · usage unknown");
});
