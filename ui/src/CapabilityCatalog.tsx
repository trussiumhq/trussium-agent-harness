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
    <details style={{ border: `1px solid ${border}`, borderRadius: 8, fontSize: 13, padding: "8px 12px" }}>
      <summary style={{ cursor: "pointer", fontWeight: 600 }}>Capability reference</summary>
      <div style={{ lineHeight: 1.5, color: secondary }}>
        <p>Reference only. This panel does not check which tools are connected or change what a run can use.</p>
        <section aria-label="Agent roles">
          <h3>Agents</h3>
          <p>Coding, browser, and vision are built-in roles, not selectable agent profiles.</p>
        </section>
        <section aria-label="Skill support">
          <h3>Skills</h3>
          <p>This harness does not load or select skills.</p>
        </section>
        <section aria-label="Command references">
          <h3>Commands</h3>
          <p>Examples for a terminal with the Trussium runtime CLI installed. Copying does not run them.</p>
          <ul style={{ paddingInlineStart: 20 }}>
            {commandReferences.map(({ command, description }) => (
              <li key={command} style={{ marginBlock: 6 }}>
                <code style={{ overflowWrap: "anywhere" }}>{command}</code>{" "}
                <button
                  type="button"
                  aria-label={`Copy ${command}`}
                  onClick={() => void copyReference(command)}
                >
                  Copy
                </button>
                <div>{description}</div>
              </li>
            ))}
          </ul>
          <p role="status">{announcement}</p>
        </section>
        <section aria-label="Plugin and MCP distinctions">
          <h3>Plugins &amp; MCP</h3>
          <dl>
            <dt>Provider adapters</dt>
            <dd>Configured by the runtime owner. This panel does not verify which adapters are configured.</dd>
            <dt>MCP tools</dt>
            <dd>
              A configured sandbox may advertise tools. Advertising a tool does not grant permission to use it.
              Tool approval and the actual sandbox workspace are not verified here.
            </dd>
          </dl>
          <p>This panel cannot install or enable plugins or MCP tools.</p>
        </section>
      </div>
    </details>
  );
}
