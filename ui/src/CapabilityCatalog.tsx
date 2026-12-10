import { useState } from "react";

const commandReferences = [
  {
    command: "trussium version",
    description: "Print the installed runtime CLI version.",
  },
  {
    command: "trussium config validate",
    description: "Check local runtime settings without starting a server.",
  },
  {
    command: "trussium capabilities",
    description: "List capability metadata from the running local runtime. The command’s default target is port 9000.",
  },
] as const;

type CommandReference = (typeof commandReferences)[number]["command"];

/** A build-time reference only. It does not read live workspace or tool state. */
export function CapabilityCatalog({ isLight }: { isLight: boolean }) {
  const [announcement, setAnnouncement] = useState("");
  const border = isLight ? "#cbd5e1" : "#334155";
  const secondary = isLight ? "#475569" : "#cbd5e1";
  const text = isLight ? "#0f172a" : "#e2e8f0";
  const headingStyle = { color: text, fontSize: 13, margin: "8px 0 2px" };
  const lineStyle = { margin: "0 0 5px" };

  async function copyReference(command: CommandReference) {
    setAnnouncement("");
    try {
      await navigator.clipboard.writeText(command);
      setAnnouncement(`Copied ${command}.`);
    } catch {
      setAnnouncement("Clipboard unavailable. Select the command text and copy it manually.");
    }
  }

  return (
    <details
      className="workbench-capabilities"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !event.currentTarget.open) return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.open = false;
        event.currentTarget.querySelector("summary")?.focus();
      }}
    >
      <summary aria-label="Capabilities reference" style={{ borderColor: border, color: text }}>Capabilities</summary>
      <div
        className="workbench-capability-panel"
        role="group"
        aria-label="Read-only capability reference"
        tabIndex={0}
        style={{ border: `1px solid ${border}`, background: isLight ? "#ffffff" : "#18181b", borderRadius: 8, fontSize: 13, padding: "8px 12px", lineHeight: 1.5, color: secondary }}
      >
        <p style={{ margin: "6px 0" }}>Reference only. This panel does not check which tools are connected or change what a run can use.</p>
        <section aria-label="Agent roles">
          <h3 style={headingStyle}>Agents</h3>
          <p style={lineStyle}>Coding, browser, and vision are built-in roles, not selectable agent profiles.</p>
        </section>
        <section aria-label="Skill support">
          <h3 style={headingStyle}>Skills</h3>
          <p style={lineStyle}>This harness does not load or select skills.</p>
        </section>
        <section aria-label="Command references">
          <h3 style={headingStyle}>Commands</h3>
          <p style={lineStyle}>Examples for a terminal with the Trussium runtime CLI installed. Copying does not run them.</p>
          <ul style={{ marginBlock: 4, paddingInlineStart: 20 }}>
            {commandReferences.map(({ command, description }) => (
              <li key={command} style={{ marginBlock: 6 }}>
                <code style={{ overflowWrap: "anywhere" }}>{command}</code>{" "}
                <button
                  type="button"
                  aria-label={`Copy ${command}`}
                  style={{ color: text, border: `1px solid ${border}`, borderRadius: 4, fontSize: 12, padding: "3px 7px", minHeight: 28, cursor: "pointer" }}
                  onClick={() => void copyReference(command)}
                >
                  Copy
                </button>
                <div>{description}</div>
              </li>
            ))}
          </ul>
          <p role="status" style={{ margin: "4px 0" }}>{announcement}</p>
        </section>
        <section aria-label="Plugin and MCP distinctions">
          <h3 style={headingStyle}>Plugins &amp; MCP</h3>
          <dl style={{ margin: "4px 0" }}>
            <dt style={{ fontWeight: 600 }}>Provider adapters</dt>
            <dd style={lineStyle}>Configured by the runtime owner. This panel does not verify which adapters are configured.</dd>
            <dt style={{ fontWeight: 600 }}>MCP tools</dt>
            <dd style={lineStyle}>
              A configured sandbox may advertise tools. Advertising a tool does not grant permission to use it.
              Tool approval and the actual sandbox workspace are not verified here.
            </dd>
          </dl>
          <p style={lineStyle}>This panel cannot install or enable plugins or MCP tools.</p>
        </section>
      </div>
    </details>
  );
}
