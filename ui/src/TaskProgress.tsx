import { RunStepRows, type StepObservation } from "./RunSteps";

export function formatWorkedDuration(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
}

export function TaskProgress({
  events,
  elapsedMs,
  isActive,
  isLight,
  updatesInterrupted,
}: {
  events: readonly StepObservation[];
  elapsedMs: number;
  isActive: boolean;
  isLight: boolean;
  updatesInterrupted?: boolean;
}) {
  const blue = isLight ? "#1d4ed8" : "#60a5fa";
  const muted = isLight ? "#475569" : "#94a3b8";
  const duration = formatWorkedDuration(elapsedMs);
  const completed = !isActive || events.some((event) => event.type === "completed");
  const phaseNames = ["Initialize agent", "Read documentation", "Extract changes", "Summarize results"];
  const phaseIndex = completed ? phaseNames.length : Math.min(phaseNames.length - 1, Math.max(0, events.filter((event) => event.type === "step_started").length));

  return (
    <details
      className={isActive ? "task-progress task-progress--active" : "task-progress"}
      aria-label="Task progress"
      style={{
        padding: "9px 14px",
        borderRadius: 14,
        background: isLight ? "#eff6ff" : "rgba(30, 58, 138, 0.16)",
        border: isLight ? "1px solid #93c5fd" : "1px solid rgba(96, 165, 250, 0.36)",
        boxShadow: isActive ? (isLight ? "0 0 0 3px rgba(59,130,246,.10), 0 10px 28px rgba(37,99,235,.12)" : "0 0 0 3px rgba(59,130,246,.10), 0 10px 28px rgba(37,99,235,.24)") : undefined,
        fontSize: 12,
      }}
    >
      <summary style={{ cursor: "pointer", display: "flex", alignItems: "center", gap: 10, listStylePosition: "inside" }}>
        <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: "50%", background: blue, boxShadow: isActive ? `0 0 0 4px ${isLight ? "rgba(37,99,235,.14)" : "rgba(96,165,250,.18)"}, 0 0 14px ${blue}` : undefined }} />
        <strong style={{ color: blue, animation: isActive ? "working-pulse 1.8s ease-in-out infinite" : undefined }}>{isActive ? "Working" : "Worked"} for {duration}</strong>
        <span style={{ color: muted }}>{events.length} observed {events.length === 1 ? "update" : "updates"}</span>
      </summary>
      {isActive && (
        <div className="working-stepper" aria-label="Working steps">
          <div className="working-stepper__meta"><strong>Working</strong><span>{Math.min(phaseIndex + 1, phaseNames.length)} of {phaseNames.length} steps</span><span className="working-stepper__bar"><i style={{ width: `${Math.max(12, (phaseIndex / phaseNames.length) * 100)}%` }} /></span></div>
          <ol>
            {phaseNames.map((name, index) => {
              const done = index < phaseIndex;
              const current = index === phaseIndex;
              return <li key={name} className={done ? "is-done" : current ? "is-current" : ""}><span className="working-stepper__dot">{done ? "✓" : current ? "" : ""}</span><span><strong>{name}</strong><small>{done ? "Completed" : current ? "In progress…" : "Pending"}</small></span></li>;
            })}
          </ol>
        </div>
      )}
      <div style={{ marginTop: 8, paddingLeft: 20 }}>
        {events.length > 0
          ? <RunStepRows events={events} isLight={isLight} />
          : <p style={{ margin: 0, color: muted }}>{isActive ? "Waiting for the first progress update…" : "No progress updates were reported for this run."}</p>}
        {updatesInterrupted && (
          <p role="note" style={{ margin: "8px 0 0", color: muted }}>Some progress updates were interrupted and may be missing.</p>
        )}
      </div>
    </details>
  );
}
