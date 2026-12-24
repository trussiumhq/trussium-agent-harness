/** A display-only view of steps already observed by this browser, not a run receipt. */
const stepTypes = [
  "approval_required", "cancelled", "completed", "error", "max_steps_reached",
  "model_context", "model_switched", "paused", "resumed", "step_started",
  "subagent_cancel_requested", "subagent_completed", "subagent_started",
  "tool_denied", "tool_executed",
] as const;
const stepTypeSet = new Set<string>(stepTypes);
const maxStoredSteps = 200;
const maxStoredRuns = 4;
const maxEncodedLength = 32_000;

type RunStepType = (typeof stepTypes)[number];

export interface RunStepSummary {
  type: RunStepType;
  step?: number;
  _ts?: number;
  isSubagent?: true;
  agent?: "coding" | "browser" | "vision";
  status?: "completed" | "cancelled" | "max_steps_reached" | "error";
  steps?: number;
}

interface RunStepOwnership {
  sessionId: string;
  runId: string;
}

export interface RunStepSnapshot extends RunStepOwnership {
  events: RunStepSummary[];
  truncated: boolean;
  updatesInterrupted?: true;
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
  if (source.agent === "coding" || source.agent === "browser" || source.agent === "vision") {
    summary.agent = source.agent;
  }
  if (source.status === "completed" || source.status === "cancelled"
    || source.status === "max_steps_reached" || source.status === "error") {
    summary.status = source.status;
  }
  if (validCount(source.steps)) summary.steps = source.steps;
  if (source.isSubagent === true || (!fromCache && typeof source.subagent_id === "string" && source.subagent_id)) {
    summary.isSubagent = true;
  }
  return summary;
}

type ObservedSteps = RunStepOwnership & { events: readonly unknown[]; updatesInterrupted?: boolean };

function projectSnapshot(input: ObservedSteps): RunStepSnapshot | undefined {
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
  if (!events.length && !input.updatesInterrupted) return;
  return {
    sessionId: input.sessionId, runId: input.runId, events: events.reverse(), truncated,
    ...(input.updatesInterrupted ? { updatesInterrupted: true as const } : {}),
  };
}

function readSnapshot(
  snapshot: Record<string, unknown> | undefined,
  sessionId: string,
  legacy: boolean,
): RunStepSnapshot | undefined {
  const interrupted = !legacy && snapshot?.updatesInterrupted === true;
  if (!snapshot || !validId(snapshot.runId) || typeof snapshot.truncated !== "boolean"
    || (snapshot.sessionId !== undefined && snapshot.sessionId !== sessionId)
    || (!legacy && snapshot.updatesInterrupted !== undefined && !interrupted)
    || !Array.isArray(snapshot.events) || snapshot.events.length > maxStoredSteps
    || (!snapshot.events.length && !interrupted)) return;
  const events: RunStepSummary[] = [];
  for (const value of snapshot.events) {
    const event = projectEvent(value, true);
    if (!event) return;
    events.push(event);
  }
  return {
    sessionId, runId: snapshot.runId, events, truncated: snapshot.truncated,
    ...(interrupted ? { updatesInterrupted: true as const } : {}),
  };
}

export function decodeRunStepHistory(raw: string | null, sessionId: string): RunStepSnapshot[] {
  if (!raw || raw.length > maxEncodedLength || !validId(sessionId)) return [];
  let envelope: Record<string, unknown> | undefined;
  try {
    envelope = record(JSON.parse(raw));
  } catch {
    return [];
  }
  if (!envelope || envelope.sessionId !== sessionId) return [];
  if (envelope.v === 1) {
    const snapshot = readSnapshot(envelope, sessionId, true);
    return snapshot ? [snapshot] : [];
  }
  if (envelope.v !== 2 || !Array.isArray(envelope.runs) || envelope.runs.length > maxStoredRuns) return [];
  const runs: RunStepSnapshot[] = [];
  const knownRuns = new Set<string>();
  for (const value of envelope.runs) {
    const snapshot = readSnapshot(record(value), sessionId, false);
    if (!snapshot || knownRuns.has(snapshot.runId)) return [];
    knownRuns.add(snapshot.runId);
    runs.push(snapshot);
  }
  return runs;
}

/** Preserve recent observations under the old per-conversation byte budget. */
export function updateRunStepHistory(
  previous: readonly RunStepSnapshot[],
  input: ObservedSteps,
): { runs: RunStepSnapshot[]; encoded: string } | undefined {
  const snapshot = projectSnapshot(input);
  if (!snapshot) return;
  const ownHistory = previous.filter((run) => run.sessionId === snapshot.sessionId);
  const matching = ownHistory.find((run) => run.runId === snapshot.runId);
  if (matching?.updatesInterrupted) snapshot.updatesInterrupted = true;
  const runs = [...ownHistory.filter((run) => run.runId !== snapshot.runId), snapshot].slice(-maxStoredRuns);
  const encode = () => JSON.stringify({
    v: 2,
    sessionId: snapshot.sessionId,
    runs: runs.map(({ runId, events, truncated, updatesInterrupted }) => ({ runId, events, truncated, updatesInterrupted })),
  });
  let encoded = encode();
  while (encoded.length > maxEncodedLength && runs.length > 1) {
    runs.shift();
    encoded = encode();
  }
  return encoded.length <= maxEncodedLength ? { runs, encoded } : undefined;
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
