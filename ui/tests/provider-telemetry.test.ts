import assert from "node:assert/strict";
import test from "node:test";
import { decodeProviderTelemetry } from "../src/ProviderTelemetry";

const zero = { requests: 0, fallbacks: 0, total_tokens: 0, cloud_tokens: 0, local_tokens: 0, estimated_cost_usd: 0 };
const totals = { requests: 2, fallbacks: 1, total_tokens: 12, cloud_tokens: 8, local_tokens: 4, estimated_cost_usd: 0.0012 };
const daily = { date: "2026-12-06", total_tokens: 7, estimated_cost_usd: 0.0007 };

test("preserves reported totals and explicitly reported zero without inventing legacy zero", () => {
  assert.deepEqual(decodeProviderTelemetry({ totals }), { totals, dailyHistory: [] });
  assert.deepEqual(decodeProviderTelemetry({ available: true, totals: zero })?.totals, zero);
  assert.equal(decodeProviderTelemetry({ totals: zero })?.totals, null);
  assert.equal(decodeProviderTelemetry({ available: false, totals, daily_history: [daily] }), null);
  assert.equal(decodeProviderTelemetry({ available: "true", totals }), null);
});

test("rejects incomplete, malformed and unrepresentable totals", () => {
  assert.equal(decodeProviderTelemetry([]), null);
  assert.equal(decodeProviderTelemetry({ available: true })?.totals, null);
  for (const key of Object.keys(totals)) {
    for (const value of [undefined, null, true, "12", Infinity, NaN, -1]) {
      assert.equal(decodeProviderTelemetry({ available: true, totals: { ...totals, [key]: value } })?.totals, null, key);
    }
  }
  assert.equal(decodeProviderTelemetry({ totals: { ...totals, requests: 1.2 } })?.totals, null);
  assert.equal(decodeProviderTelemetry({ totals: { ...totals, local_tokens: Number.MAX_SAFE_INTEGER + 1 } })?.totals, null);
});

test("history is independent of totals and retains only the visible, valid shape", () => {
  assert.deepEqual(decodeProviderTelemetry({ totals, daily_history: { length: 1 } }), { totals, dailyHistory: [] });
  assert.deepEqual(decodeProviderTelemetry({
    totals: { requests: 2 },
    daily_history: [null, { ...daily, date: [] }, { ...daily, total_tokens: -1 }, { ...daily, estimated_cost_usd: "0" },
      { ...daily, providers: ["unused"] }, { ...daily, total_tokens: 8 }],
  }), { totals: null, dailyHistory: [daily] });
  const ascending = Array.from({ length: 20 }, (_, i) => ({ ...daily, date: `2026-12-${String(i + 1).padStart(2, "0")}` }));
  assert.deepEqual(decodeProviderTelemetry({ totals, daily_history: ascending })?.dailyHistory, ascending.slice(-14));
});
