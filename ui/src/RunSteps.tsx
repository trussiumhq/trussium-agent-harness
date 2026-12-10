import { modelAttemptLabel } from "./modelAttempt";

/** The display projection accepts both live events and redacted browser history. */
export interface StepObservation {
  type: unknown;
  step?: unknown;
  _ts?: unknown;
  isSubagent?: unknown;
  subagent_id?: unknown;
  agent?: unknown;
  tool?: unknown;
  model?: unknown;
  status?: unknown;
  steps?: unknown;
  attempt?: unknown;
  phase?: unknown;
  outcome?: unknown;
  usage_status?: unknown;
  input_tokens?: unknown;
  output_tokens?: unknown;
}

interface StepPresentation {
  label: string;
  description: string;
  facts: string[];
  model?: string;
}

const actions = new Map([
  ["read_file", "Read a file"],
  ["search_files", "Search files"],
  ["write_file", "Write a file"],
  ["edit_file", "Edit a file"],
  ["run_command", "Run a command"],
  ["browser_navigate", "Navigate the browser"],
  ["browser_click", "Click in the browser"],
  ["browser_type", "Type in the browser"],
  ["desktop_click", "Click on the desktop"],
  ["desktop_type", "Type on the desktop"],
  ["desktop_hotkey", "Send a desktop shortcut"],
  ["desktop_scroll", "Scroll on the desktop"],
  ["app_focus", "Focus an app"],
]);

const roles = new Map([["coding", "Coding"], ["browser", "Browser"], ["vision", "Vision"]]);
const subagentOutcomes = new Map([
  ["completed", "Completed"],
  ["cancelled", "Cancelled"],
  ["max_steps_reached", "Step limit reached"],
  ["error", "Error reported"],
]);

function nonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** A browser arrival offset, not duration of work or time since run start. */
export function stepObservedOffset(timestamp: unknown, firstTimestamp: unknown): string | undefined {
  if (nonnegativeInteger(timestamp) && nonnegativeInteger(firstTimestamp) && timestamp >= firstTimestamp) {
    return ((timestamp - firstTimestamp) / 1000).toFixed(1);
  }
}

export function describeStep(event: StepObservation): StepPresentation {
  const subagent = event.isSubagent === true
    || (typeof event.subagent_id === "string" && event.subagent_id.length > 0);
  const step = nonnegativeInteger(event.step) ? event.step : undefined;
  const facts: string[] = [];
  if (event.type === "cancelled" && step !== undefined) {
    facts.push(`Completed steps: ${step}`);
  } else if (step !== undefined && step > 0) {
    facts.push(event.type === "max_steps_reached" ? `Step limit: ${step}` : `Step ${step}`);
  }
  if (subagent) facts.push("Subagent");
  const role = typeof event.agent === "string" ? roles.get(event.agent) : undefined;
  if (role) facts.push(`Role: ${role}`);
  if (event.type === "approval_required" || event.type === "tool_executed" || event.type === "tool_denied") {
    const action = typeof event.tool === "string" ? actions.get(event.tool) : undefined;
    if (action) facts.push(action);
  }
  if (event.type === "subagent_completed") {
    const status = typeof event.status === "string" ? subagentOutcomes.get(event.status) : undefined;
    if (status) facts.push(`Outcome: ${status}`);
    if (nonnegativeInteger(event.steps)) facts.push(`Steps reported: ${event.steps}`);
  }

  // Retain the pre-existing live model badge, not raw agent names, URLs, or
  // arbitrary strings from model/tool events. Cached summaries never have a model.
  const model = typeof event.model === "string" && /^[A-Za-z0-9][A-Za-z0-9._/:@+-]{0,127}$/.test(event.model)
    && !event.model.includes("://") ? event.model : undefined;
  const row = (label: string, description: string): StepPresentation => ({ label, description, facts, model });

  switch (event.type) {
    case "step_started":
      return row("Step started", "The worker began a new iteration.");
    case "model_attempt":
      return row(modelAttemptLabel(event),
        event.outcome === "failed" && event.usage_status === "not_dispatched"
          ? "The Harness could not send this call to the runtime."
          : event.outcome === "response_received"
            ? "The Harness received a response. This does not count downstream attempts."
            : event.outcome === "failed"
              ? "The Harness reported a failed call. Downstream execution is not confirmed."
              : "No response outcome was reported.");
    case "model_context":
      return row("Model context update", "The runtime returned a response. Context figures may not have been reported.");
    case "model_switched":
      return row("Model changed", "The worker reported a change in model.");
    case "approval_required":
      return row("Approval needed", "The Harness asked for a decision before this action could run.");
    case "tool_executed":
      return row("Tool returned", "The sandbox returned a response. This alone does not confirm success or changes.");
    case "tool_denied":
      return row("Tool not approved", "The requested tool action did not run.");
    case "subagent_started":
      return row("Subagent started", "The worker started a delegated task.");
    case "subagent_completed":
      return row("Subagent finished", "The delegated task returned an outcome.");
    case "subagent_cancel_requested":
      return row("Subagent stop requested", "This request alone does not confirm the subagent stopped.");
    case "paused":
      return row("Pause acknowledged", "The Harness accepted the pause request.");
    case "resumed":
      return row("Resume acknowledged", "The Harness accepted the resume request.");
    case "cancelled":
      if (step !== undefined) {
        return row(subagent ? "Subagent reported cancellation" : "Worker reported cancellation",
          "The worker reported exiting because of cancellation.");
      }
      return subagent
        ? row("Subagent cancellation update", "No worker exit step was reported.")
        : row("Stop request acknowledged", "This acknowledgement alone does not confirm the worker stopped.");
    case "completed":
      return row(subagent ? "Subagent answer ready" : "Run completed", "The worker returned an answer.");
    case "max_steps_reached":
      return row("Step limit reached", "The worker reached its configured iteration limit without completing.");
    case "error":
      return row("Error reported", "The Harness reported an error. This panel does not include raw messages.");
    default:
      return { label: "Other update", description: "No details are available for this event type.", facts: [] };
  }
}

export function RunStepRows({ events, isLight }: { events: readonly StepObservation[]; isLight: boolean }) {
  if (!events.length) return null;
  const firstTimestamp = events[0]._ts;
  const muted = isLight ? "#475569" : "#a1a1aa";
  return (
    <>
      {nonnegativeInteger(firstTimestamp) && (
        <p style={{ margin: "8px 0 0", color: muted }}>Times are measured from the first update shown in this browser.</p>
      )}
      <ol aria-label="Observed step updates" role="list" style={{ display: "grid", gap: 6, padding: 0, margin: "8px 0 0", listStyle: "none" }}>
        {events.map((event, i) => {
          const row = describeStep(event);
          const offset = stepObservedOffset(event._ts, firstTimestamp);
          return (
            <li key={i} className="run-step-row" style={{
              minWidth: 0, padding: "7px 10px", borderRadius: 8, overflowWrap: "anywhere",
              background: isLight ? "#e2e8f0" : "#0f172a",
              border: isLight ? "1px solid #cbd5e1" : "1px solid #334155",
            }}>
              <div style={{ display: "flex", gap: "2px 8px", flexWrap: "wrap", justifyContent: "space-between" }}>
                <strong>{row.label}</strong>
                {offset !== undefined && (
                  <span style={{ color: muted, whiteSpace: "nowrap" }} aria-label={`${offset} seconds after the first update shown`}>+{offset}s</span>
                )}
              </div>
              {row.facts.length > 0 && <div style={{ color: muted }}>{row.facts.join(" · ")}</div>}
              <div>{row.description}</div>
              {row.model && (
                <div style={{ color: isLight ? "#334155" : "#bfdbfe" }}>
                  {event.type === "model_attempt" ? "Requested model: " : "Model: "}{row.model}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </>
  );
}
