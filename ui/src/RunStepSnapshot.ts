/** A display-only view of steps already observed by this browser, not a run receipt. */
const stepTypes = [
  "approval_required", "cancelled", "completed", "error", "max_steps_reached",
  "model_context", "model_switched", "paused", "resumed", "step_started",
  "subagent_cancel_requested", "subagent_completed", "subagent_started",
  "tool_denied", "tool_executed",
] as const;
const stepTypeSet = new Set<string>(stepTypes);
const maxStoredSteps = 200;
const maxEncodedLength = 32_000;

type RunStepType = (typeof stepTypes)[number];

export interface RunStepSummary {
  type: RunStepType;
  step?: number;
  _ts?: number;
  isSubagent?: true;
}

interface RunStepOwnership {
  sessionId: string;
  runId: string;
}

export interface RunStepSnapshot extends RunStepOwnership {
  events: RunStepSummary[];
  truncated: boolean;
}

interface MessageOwner {
  session_id: string;
  run_id?: string | null;
  role: string;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function validId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
}

function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// Only structural labels and numeric display metadata survive persistence.
// In particular, a tool/model name, argument, result, error or screenshot may contain free text.
function projectEvent(value: unknown, fromCache: boolean): RunStepSummary | undefined {
  const source = record(value);
  if (!source || typeof source.type !== "string" || !stepTypeSet.has(source.type)) return;
  const summary: RunStepSummary = { type: source.type as RunStepType };
  if (validCount(source.step)) summary.step = source.step;
  if (validCount(source._ts)) summary._ts = source._ts;
  if (source.isSubagent === true || (!fromCache && typeof source.subagent_id === "string" && source.subagent_id)) {
    summary.isSubagent = true;
  }
  return summary;
}

export function encodeRunStepSnapshot(input: RunStepOwnership & { events: readonly unknown[] }): string | undefined {
  if (!validId(input.sessionId) || !validId(input.runId)) return;
  const events: RunStepSummary[] = [];
  let truncated = false;
  for (let index = input.events.length - 1; index >= 0; index--) {
    const event = projectEvent(input.events[index], false);
    if (!event) continue;
    if (events.length === maxStoredSteps) {
      truncated = true;
      break;
    }
    events.push(event);
  }
  if (!events.length) return;
  return JSON.stringify({
    v: 1, sessionId: input.sessionId, runId: input.runId, events: events.reverse(), truncated,
  });
}

export function decodeRunStepSnapshot(raw: string | null, sessionId: string): RunStepSnapshot | undefined {
  if (!raw || raw.length > maxEncodedLength || !validId(sessionId)) return;
  let snapshot: Record<string, unknown> | undefined;
  try {
    snapshot = record(JSON.parse(raw));
  } catch {
    return;
  }
  if (!snapshot || snapshot.v !== 1 || snapshot.sessionId !== sessionId || !validId(snapshot.runId)
    || typeof snapshot.truncated !== "boolean" || !Array.isArray(snapshot.events)
    || !snapshot.events.length || snapshot.events.length > maxStoredSteps) return;
  const events: RunStepSummary[] = [];
  for (const value of snapshot.events) {
    const event = projectEvent(value, true);
    if (!event) return;
    events.push(event);
  }
  return { sessionId, runId: snapshot.runId, events, truncated: snapshot.truncated };
}

/** Match by recorded ownership, never by a message's position in the transcript. */
export function snapshotForAssistantMessage<T extends RunStepOwnership>(
  snapshot: T | null | undefined,
  message: MessageOwner,
): T | undefined {
  if (snapshot && message.role === "assistant" && validId(message.run_id)
    && message.session_id === snapshot.sessionId && message.run_id === snapshot.runId) return snapshot;
  return undefined;
}
