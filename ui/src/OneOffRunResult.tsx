import { useRef, useState } from "react";

type TerminalKind = "answered" | "no_answer" | "step_limit" | "cancelled" | "quota" | "error" | "unavailable";

interface TerminalEvent {
  type: string;
  subagent_id?: string;
  final_answer?: string;
  message?: string;
}

export type OneOffRunOutcome =
  | { kind: "answered"; answer: string }
  | { kind: Exclude<TerminalKind, "answered"> };

const outcomeCopy: Record<TerminalKind, { title: string; description?: string }> = {
  answered: { title: "Run result" },
  no_answer: { title: "Finished without an answer", description: "The run ended without returning a final answer." },
  step_limit: { title: "Step limit reached", description: "The run reached its step limit before returning a final answer." },
  quota: { title: "Provider quota reached", description: "The provider rejected this run because its current quota or rate limit was reached. Wait for the provider reset or choose another configured model." },
  cancelled: { title: "Run cancelled", description: "No final answer was returned." },
  error: { title: "Run failed", description: "An error stopped the run before it returned a final answer." },
  unavailable: { title: "Run result unavailable", description: "No final result was received. That does not confirm the run failed or made no changes." },
};

/** Only a parent run's terminal event can supply its result. */
export function outcomeFromRunEvent(event: TerminalEvent): OneOffRunOutcome | null {
  if (event.subagent_id) return null;

  switch (event.type) {
    case "completed":
      return typeof event.final_answer === "string" && event.final_answer.trim()
        ? { kind: "answered", answer: event.final_answer }
        : { kind: "no_answer" };
    case "max_steps_reached":
      return { kind: "step_limit" };
    case "cancelled":
      return { kind: "cancelled" };
    case "error":
      return /provider quota reached|rate limit|resource exhausted/i.test(event.message ?? "")
        ? { kind: "quota" } : { kind: "error" };
    default:
      return null;
  }
}

export function OneOffRunResult({ outcome, isLight }: { outcome: OneOffRunOutcome; isLight: boolean }) {
  const { title, description } = outcomeCopy[outcome.kind];
  const [copyNotice, setCopyNotice] = useState<{ outcome: OneOffRunOutcome; message: string } | null>(null);
  const copyAttempt = useRef(0);
  const foreground = isLight ? "#0f172a" : "#e4e4e7";
  const border = isLight ? "#cbd5e1" : "#334155";

  async function copyAnswer() {
    if (outcome.kind !== "answered") return;
    const attempt = ++copyAttempt.current;
    setCopyNotice(null);
    let message: string;
    try {
      await navigator.clipboard.writeText(outcome.answer);
      message = "Answer copied.";
    } catch {
      message = "Clipboard unavailable. Select the answer text to copy it manually.";
    }
    if (copyAttempt.current === attempt) {
      setCopyNotice({ outcome, message });
    }
  }

  return (
    <section
      aria-label="One-off run result"
      style={{ maxWidth: 960, width: "100%", margin: "0 auto 12px", padding: "0 24px", boxSizing: "border-box" }}
    >
      <div
        style={{
          padding: "10px 14px",
          borderRadius: 16,
          border: `1px solid ${border}`,
          background: isLight ? "#f1f5f9" : "#0f172a",
          color: foreground,
          overflowWrap: "anywhere",
        }}
      >
        <div role="status">
          <h2 style={{ margin: "0 0 4px", fontSize: 14 }}>{title}</h2>
          <div style={{ whiteSpace: "pre-wrap", fontSize: 14, lineHeight: 1.55 }}>
            {outcome.kind === "answered" ? outcome.answer : description}
          </div>
        </div>
        {outcome.kind === "answered" && (
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginTop: 8 }}>
            <button
              type="button"
              onClick={() => void copyAnswer()}
              style={{ color: foreground, border: `1px solid ${border}`, borderRadius: 6, fontSize: 12, padding: "5px 8px", minHeight: 28, cursor: "pointer" }}
            >
              Copy answer
            </button>
            <span role="status" style={{ fontSize: 12 }}>
              {copyNotice?.outcome === outcome ? copyNotice.message : ""}
            </span>
          </div>
        )}
        <p style={{ margin: "8px 0 0", fontSize: 12, lineHeight: 1.5, color: isLight ? "#475569" : "#cbd5e1" }}>
          <strong>Change evidence unavailable.</strong>{" "}
          This result does not verify file changes or external actions. That does not mean nothing changed.
        </p>
      </div>
    </section>
  );
}
