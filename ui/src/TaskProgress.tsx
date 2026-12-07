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

  return (
    <details
      aria-label="Task progress"
      style={{
        padding: "9px 14px",
        borderRadius: 14,
        background: isLight ? "#eff6ff" : "rgba(30, 58, 138, 0.16)",
        border: isLight ? "1px solid #bfdbfe" : "1px solid rgba(96, 165, 250, 0.24)",
        fontSize: 12,
      }}
    >
      <summary style={{ cursor: "pointer", display: "flex", alignItems: "center", gap: 10, listStylePosition: "inside" }}>
        <strong style={{ color: blue }}>{isActive ? "Working" : "Worked"} for {duration}</strong>
        <span style={{ color: muted }}>{events.length} observed {events.length === 1 ? "update" : "updates"}</span>
      </summary>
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
