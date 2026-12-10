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
  maxSteps,
  maxOutputTokens,
}: {
  events: readonly StepObservation[];
  elapsedMs: number;
  isActive: boolean;
  isLight: boolean;
  updatesInterrupted?: boolean;
  maxSteps?: number;
  maxOutputTokens?: number;
}) {
  const blue = isLight ? "#1d4ed8" : "#60a5fa";
  const muted = isLight ? "#475569" : "#94a3b8";
  const duration = formatWorkedDuration(elapsedMs);
  const completed = !isActive || events.some((event) => event.type === "completed");
  const phaseNames = ["Initialize agent", "Read documentation", "Extract changes", "Summarize results"];
  const phaseIndex = completed ? phaseNames.length : Math.min(phaseNames.length - 1, Math.max(0, events.filter((event) => event.type === "step_started").length));
  const observedSteps = events.reduce((highest, event) => Math.max(highest, typeof event.step === "number" ? event.step : 0), 0);
  const outputTokenEvents = events.filter((event) => event.type === "model_attempt" && typeof event.output_tokens === "number");
  const outputTokens = outputTokenEvents.reduce((total, event) => total + (event.output_tokens as number), 0);
  const outputTokensReported = outputTokenEvents.length > 0;
  const stepsLimit = maxSteps && maxSteps > 0 ? maxSteps : 12;
  const outputLimit = maxOutputTokens && maxOutputTokens > 0 ? maxOutputTokens : 4096;
  const progressPercent = (value: number, limit?: number) => limit ? Math.min(100, Math.round((value / limit) * 100)) : 0;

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
      {(stepsLimit || outputLimit) && events.length > 0 && (
            <div aria-label={isActive ? "Live usage" : "Run usage"} style={{ marginTop: 12, padding: "10px 12px", borderRadius: 10, background: isLight ? "rgba(255,255,255,.62)" : "rgba(15,23,42,.28)", border: isLight ? "1px solid #bfdbfe" : "1px solid rgba(147,197,253,.25)" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 8, marginBottom: 7 }}><strong style={{ color: blue }}>{isActive ? "Live usage" : "Run usage"}</strong><span style={{ color: muted, fontSize: 11 }}>{isActive ? "Updates in real time" : "Final observed usage"}</span></div>
              {stepsLimit && <div style={{ marginTop: 7 }}><div style={{ display: "flex", justifyContent: "space-between", color: muted }}><span>Steps</span><strong style={{ color: isLight ? "#1e3a8a" : "#dbeafe" }}>{Math.min(observedSteps, stepsLimit)} / {stepsLimit}</strong></div><div role="progressbar" aria-label="Steps used" aria-valuenow={Math.min(observedSteps, stepsLimit)} aria-valuemin={0} aria-valuemax={stepsLimit} style={{ height: 6, marginTop: 5, borderRadius: 999, background: isLight ? "#dbeafe" : "rgba(148,163,184,.25)", overflow: "hidden" }}><i style={{ display: "block", height: "100%", width: `${progressPercent(observedSteps, stepsLimit)}%`, background: blue, borderRadius: "inherit", transition: "width .25s ease" }} /></div></div>}
              {outputLimit && <div style={{ marginTop: 9 }}><div style={{ display: "flex", justifyContent: "space-between", color: muted }}><span>Output tokens</span><strong style={{ color: isLight ? "#1e3a8a" : "#dbeafe" }}>{outputTokensReported ? `${Math.min(outputTokens, outputLimit).toLocaleString()} / ${outputLimit.toLocaleString()}` : "Not reported"}</strong></div><div role="progressbar" aria-label="Output tokens used" aria-valuenow={outputTokensReported ? Math.min(outputTokens, outputLimit) : undefined} aria-valuemin={0} aria-valuemax={outputLimit} style={{ height: 6, marginTop: 5, borderRadius: 999, background: isLight ? "#dbeafe" : "rgba(148,163,184,.25)", overflow: "hidden" }}><i style={{ display: "block", height: "100%", width: `${outputTokensReported ? progressPercent(outputTokens, outputLimit) : 0}%`, background: blue, borderRadius: "inherit", transition: "width .25s ease" }} /></div></div>}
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
