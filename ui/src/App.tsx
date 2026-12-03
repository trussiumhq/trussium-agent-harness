import { useEffect, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";

const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
const API_BASE = isTauri ? "http://127.0.0.1:8787" : "";

type Tab = "workspace" | "projects" | "settings";
type Target = "local" | "kubernetes";

interface Project {
  id: string;
  name: string;
  folder_path: string;
  target: Target;
  coding_model?: string | null;
  vision_model?: string | null;
}

interface Settings {
  trussium_url: string;
  mcp_sandbox_url: string;
  mcp_sandbox_token: string;
  coding_model: string;
  vision_model: string;
  fallback_model: string;
  desktop_backend: string;
  screenshot_max_dim: number;
  approval_mode: string;
}

interface SessionRecord {
  id: string;
  project_id?: string | null;
  title: string;
  created_at: string;
  updated_at: string;
}

interface SessionMessage {
  id: number;
  session_id: string;
  run_id?: string | null;
  role: string;
  content: string;
  created_at: string;
}

interface SubagentCard {
  id: string;
  role: string;
  model: string;
  status: string;
}

interface RunEvent {
  type: string;
  step?: number;
  subagent_id?: string;
  agent?: string;
  model?: string;
  from_model?: string;
  reason?: string;
  status?: string;
  tool?: string;
  arguments?: Record<string, unknown>;
  output?: string;
  url?: string;
  final_answer?: string;
  image_data?: string;
  image_media_type?: string;
  message?: string;
}

const cardStyle: React.CSSProperties = {
  background: "#1e293b",
  border: "1px solid #334155",
  borderRadius: 12,
  padding: 16,
};

const inputStyle: React.CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  background: "#0f172a",
  color: "#e2e8f0",
  border: "1px solid #475569",
  borderRadius: 8,
  padding: "8px 10px",
  fontSize: 13,
};

export function App() {
  const [tab, setTab] = useState<Tab>("workspace");
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string>("");
  const [settings, setSettings] = useState<Settings | null>(null);
  const [goal, setGoal] = useState("");
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [runId, setRunId] = useState<string | null>(null);
  const [runStatus, setRunStatus] = useState("Idle");
  const [pendingApproval, setPendingApproval] = useState<{ tool: string; arguments: Record<string, unknown> } | null>(null);
  const [previewSrc, setPreviewSrc] = useState<string | null>(null);
  const [browserUrl, setBrowserUrl] = useState("https://example.com");
  const [browserTypeText, setBrowserTypeText] = useState("");
  const [browserLoading, setBrowserLoading] = useState(false);
  const [browserError, setBrowserError] = useState<string | null>(null);
  const [liveStream, setLiveStream] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [activeAgent, setActiveAgent] = useState<string | null>(null);
  const [liveModels, setLiveModels] = useState<Record<string, string>>({});
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string>("");
  const [sessionMessages, setSessionMessages] = useState<SessionMessage[]>([]);
  const [subagents, setSubagents] = useState<Record<string, SubagentCard>>({});
  const [workspaceModel, setWorkspaceModel] = useState<string>("");
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [savedNotice, setSavedNotice] = useState(false);

  const [newName, setNewName] = useState("");
  const [newPath, setNewPath] = useState("");
  const [newTarget, setNewTarget] = useState<Target>("local");
  const [newCodingModel, setNewCodingModel] = useState<string>("");
  const [newVisionModel, setNewVisionModel] = useState<string>("");

  useEffect(() => {
    void refreshData();
  }, []);

  useEffect(() => {
    if (!activeSessionId) {
      setSessionMessages([]);
      return;
    }
    void fetchSessionMessages(activeSessionId);
  }, [activeSessionId]);

  useEffect(() => {
    if (!liveStream) return;
    const wsBase = API_BASE
      ? API_BASE.replace(/^http/, "ws")
      : `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}`;
    const ws = new WebSocket(`${wsBase}/api/browser/stream`);
    ws.onmessage = (event) => {
      try {
        const frame = JSON.parse(String(event.data)) as {
          media_type?: string;
          data?: string;
          url?: string;
        };
        if (frame.url) {
          setBrowserUrl(frame.url);
        }
        if (frame.media_type && frame.data) {
          setPreviewSrc(`data:${frame.media_type};base64,${frame.data}`);
          setBrowserError(null);
        }
      } catch {
        // Ignore malformed frames
      }
    };
    ws.onerror = () => {
      setBrowserError("Live browser stream disconnected");
      setLiveStream(false);
    };
    return () => {
      ws.close();
    };
  }, [liveStream]);

  async function refreshData() {
    const [projRes, setRes, modRes, sessRes] = await Promise.all([
      fetch(`${API_BASE}/api/projects`),
      fetch(`${API_BASE}/api/settings`),
      fetch(`${API_BASE}/api/models`),
      fetch(`${API_BASE}/api/sessions`),
    ]);
    const projData = (await projRes.json()) as Project[];
    const setData = (await setRes.json()) as Settings;
    if (modRes.ok) {
      const modData = (await modRes.json()) as { models?: string[] };
      setAvailableModels(modData.models ?? []);
    }
    if (sessRes.ok) {
      const sessData = (await sessRes.json()) as SessionRecord[];
      setSessions(sessData);
      if (sessData.length > 0 && !activeSessionId) {
        setActiveSessionId(sessData[0].id);
      }
    }
    setProjects(projData);
    setSettings(setData);
    if (projData.length > 0 && !activeProjectId) {
      setActiveProjectId(projData[0].id);
    }
  }

  async function fetchSessionMessages(sessionId: string) {
    const res = await fetch(`${API_BASE}/api/sessions/${sessionId}/messages`);
    if (res.ok) {
      setSessionMessages((await res.json()) as SessionMessage[]);
    }
  }

  async function createSession() {
    const res = await fetch(`${API_BASE}/api/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        project_id: activeProjectId || null,
        title: `Session ${sessions.length + 1}`,
      }),
    });
    if (res.ok) {
      const created = (await res.json()) as SessionRecord;
      setSessions((prev) => [created, ...prev]);
      setActiveSessionId(created.id);
      setSessionMessages([]);
    }
  }

  async function browseFolder() {
    if (!isTauri) return;
    const selected = await openDialog({ directory: true, multiple: false, title: "Select Project Folder" });
    if (typeof selected === "string" && selected.trim()) {
      setNewPath(selected);
    }
  }

  async function createProject() {
    if (!newName.trim() || !newPath.trim()) return;
    const res = await fetch(`${API_BASE}/api/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: newName,
        folder_path: newPath,
        target: newTarget,
        coding_model: newCodingModel || null,
        vision_model: newVisionModel || null,
      }),
    });
    if (res.ok) {
      const created = (await res.json()) as Project;
      setProjects((prev) => [created, ...prev]);
      setActiveProjectId(created.id);
      setNewName("");
      setNewPath("");
      setNewCodingModel("");
      setNewVisionModel("");
      setTab("workspace");
    }
  }

  async function deleteProject(id: string) {
    await fetch(`${API_BASE}/api/projects/${id}`, { method: "DELETE" });
    setProjects((prev) => prev.filter((p) => p.id !== id));
  }

  async function saveSettings() {
    if (!settings) return;
    const res = await fetch(`${API_BASE}/api/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(settings),
    });
    if (res.ok) {
      setSettings((await res.json()) as Settings);
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 1800);
    }
  }

  async function startRun() {
    if (!goal.trim()) return;
    setEvents([]);
    setPendingApproval(null);
    setPreviewSrc(null);
    setLiveModels({});
    setSubagents({});
    setRunStatus("Running...");

    const res = await fetch(`${API_BASE}/api/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        goal,
        project_id: activeProjectId || null,
        session_id: activeSessionId || null,
        coding_model: workspaceModel || null,
        vision_model: workspaceModel || null,
      }),
    });
    const run = (await res.json()) as { id: string };
    setRunId(run.id);

    const es = new EventSource(`${API_BASE}/api/runs/${run.id}/events`);
    es.onmessage = (msg) => {
      const ev = JSON.parse(msg.data) as RunEvent;
      setEvents((prev) => [...prev, ev]);
      if (ev.subagent_id) {
        setSubagents((prev) => {
          const existing = prev[ev.subagent_id as string];
          const nextStatus =
            ev.type === "subagent_completed" ? ev.status || "completed" : existing?.status || "running";
          return {
            ...prev,
            [ev.subagent_id as string]: {
              id: ev.subagent_id as string,
              role: ev.agent || existing?.role || "coding",
              model: ev.model || existing?.model || "",
              status: nextStatus,
            },
          };
        });
      }
      if (ev.agent && !ev.subagent_id) {
        setActiveAgent(ev.agent);
        if (ev.model) {
          setLiveModels((prev) => ({ ...prev, [ev.agent as string]: ev.model as string }));
        }
      }
      if (ev.type === "approval_required" && ev.tool) {
        setPendingApproval({ tool: ev.tool, arguments: ev.arguments ?? {} });
        setRunStatus("Waiting for approval");
      } else if (ev.type === "tool_executed") {
        if (ev.url) {
          setBrowserUrl(ev.url);
        }
        if (ev.image_data && ev.image_media_type) {
          setPreviewSrc(`data:${ev.image_media_type};base64,${ev.image_data}`);
        }
      } else if (ev.type === "paused") {
        setIsPaused(true);
        setRunStatus("Paused (Human Takeover)");
      } else if (ev.type === "resumed") {
        setIsPaused(false);
        setRunStatus("Running...");
      } else if (ev.type === "completed" && !ev.subagent_id) {
        setRunStatus("Completed");
      } else if (ev.type === "error" && !ev.subagent_id) {
        setRunStatus("Error");
      }
    };
    es.addEventListener("done", () => {
      es.close();
      setPendingApproval(null);
      setIsPaused(false);
      setActiveAgent(null);
      setRunStatus((prev) => (prev === "Running..." ? "Finished" : prev));
      if (activeSessionId) {
        void fetchSessionMessages(activeSessionId);
      }
    });
  }

  async function resolveApproval(approved: boolean) {
    if (!runId) return;
    await fetch(`${API_BASE}/api/runs/${runId}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ approved }),
    });
    setPendingApproval(null);
    setRunStatus("Running...");
  }

  async function toggleTakeover() {
    if (!runId) return;
    const action = isPaused ? "resume" : "pause";
    const res = await fetch(`${API_BASE}/api/runs/${runId}/${action}`, { method: "POST" });
    if (res.ok) {
      setIsPaused(!isPaused);
      setRunStatus(isPaused ? "Running..." : "Paused (Human Takeover)");
    }
  }

  function handleViewportClick(e: React.MouseEvent<HTMLImageElement>) {
    if (browserLoading) return;
    const img = e.currentTarget;
    const rect = img.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const scaleX = (img.naturalWidth || rect.width) / rect.width;
    const scaleY = (img.naturalHeight || rect.height) / rect.height;
    const x = Math.max(0, Math.round((e.clientX - rect.left) * scaleX));
    const y = Math.max(0, Math.round((e.clientY - rect.top) * scaleY));
    void callBrowserApi("/api/browser/click", { x, y });
  }

  async function callBrowserApi(path: string, body?: Record<string, unknown>) {
    setBrowserLoading(true);
    setBrowserError(null);
    try {
      const res = await fetch(`${API_BASE}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body ?? {}),
      });
      const data = (await res.json()) as { url?: string; image_data?: string; image_media_type?: string; detail?: string };
      if (!res.ok) {
        setBrowserError(data.detail ?? `Browser request failed (${res.status})`);
        return;
      }
      if (data.url) {
        setBrowserUrl(data.url);
      }
      if (data.image_data && data.image_media_type) {
        setPreviewSrc(`data:${data.image_media_type};base64,${data.image_data}`);
      }
    } catch (err) {
      setBrowserError(err instanceof Error ? err.message : "Browser request failed");
    } finally {
      setBrowserLoading(false);
    }
  }

  const activeProject = projects.find((p) => p.id === activeProjectId);

  return (
    <div style={{ maxWidth: 1120, margin: "0 auto", padding: 20, display: "flex", flexDirection: "column", gap: 16 }}>
      <header style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 12, borderBottom: "1px solid #334155", paddingBottom: 12 }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 18 }}>Trussium Agent Harness</h1>
          <div style={{ fontSize: 12, color: "#94a3b8" }}>
            {activeProject ? `${activeProject.name} (${activeProject.folder_path})` : "No project linked"}
          </div>
        </div>
        <nav style={{ display: "flex", gap: 8 }}>
          {(["workspace", "projects", "settings"] as Tab[]).map((t) => (
            <button
              key={t}
              onClick={() => setTab(t)}
              style={{
                padding: "6px 14px",
                borderRadius: 8,
                border: "1px solid #475569",
                background: tab === t ? "#2563eb" : "#1e293b",
                color: "#f8fafc",
                cursor: "pointer",
                fontSize: 13,
                textTransform: "capitalize",
              }}
            >
              {t}
            </button>
          ))}
        </nav>
      </header>

      {tab === "workspace" && (
        <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: 16 }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <div style={cardStyle}>
              <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 8 }}>
                <strong>Run Goal</strong>
                <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                  <select
                    aria-label="Session"
                    value={activeSessionId}
                    onChange={(e) => setActiveSessionId(e.target.value)}
                    style={{ ...inputStyle, width: "auto" }}
                  >
                    <option value="">One-off run (no session)</option>
                    {sessions.map((s) => (
                      <option key={s.id} value={s.id}>{s.title}</option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => void createSession()}
                    style={{ padding: "6px 10px", borderRadius: 8, border: "1px solid #475569", background: "#0f172a", color: "#e2e8f0", cursor: "pointer", fontSize: 12 }}
                  >
                    + New Session
                  </button>
                  <select
                    value={activeProjectId}
                    onChange={(e) => setActiveProjectId(e.target.value)}
                    style={{ ...inputStyle, width: "auto" }}
                  >
                    <option value="">Default workspace</option>
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>{p.name}</option>
                    ))}
                  </select>
                </div>
              </div>
              <textarea
                rows={3}
                value={goal}
                onChange={(e) => setGoal(e.target.value)}
                placeholder="Describe coding, Playwright browser, or desktop UI goal..."
                style={inputStyle}
              />
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 10, gap: 10, flexWrap: "wrap" }}>
                <span style={{ fontSize: 12, color: "#94a3b8" }}>Status: {runStatus}</span>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <select
                    aria-label="Model"
                    value={workspaceModel}
                    onChange={(e) => setWorkspaceModel(e.target.value)}
                    style={{ ...inputStyle, width: "auto", padding: "6px 10px", fontSize: 12 }}
                  >
                    <option value="">
                      Default ({activeProject?.coding_model || settings?.coding_model || "auto"})
                    </option>
                    <option value="auto">Auto (role + fallback)</option>
                    {availableModels.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                  <button onClick={() => void startRun()} style={{ padding: "8px 16px", borderRadius: 8, border: "none", background: "#2563eb", color: "#fff", cursor: "pointer", fontWeight: 600 }}>
                    Run Agent
                  </button>
                </div>
              </div>
              {settings && (
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10, paddingTop: 10, borderTop: "1px solid #334155" }}>
                  {[
                    { role: "coding", label: "Coding Agent", model: liveModels.coding || workspaceModel || activeProject?.coding_model || settings.coding_model },
                    { role: "vision", label: "Vision Agent", model: liveModels.vision || workspaceModel || activeProject?.vision_model || settings.vision_model },
                    { role: "browser", label: "Browser Agent", model: liveModels.browser || workspaceModel || activeProject?.coding_model || settings.coding_model },
                  ].map((item) => {
                    const isActive = activeAgent === item.role;
                    return (
                      <span
                        key={item.role}
                        style={{
                          fontSize: 11,
                          padding: "3px 8px",
                          borderRadius: 999,
                          border: `1px solid ${isActive ? "#3b82f6" : "#334155"}`,
                          background: isActive ? "#1d4ed8" : "#0f172a",
                          color: isActive ? "#fff" : "#cbd5e1",
                        }}
                      >
                        <strong>{item.label}</strong>: <code>{item.model}</code>
                      </span>
                    );
                  })}
                  {Object.values(subagents).map((sub) => (
                    <span
                      key={sub.id}
                      style={{
                        fontSize: 11,
                        padding: "3px 8px",
                        borderRadius: 999,
                        border: `1px solid ${sub.status === "running" ? "#10b981" : "#475569"}`,
                        background: sub.status === "running" ? "#065f46" : "#0f172a",
                        color: "#e2e8f0",
                      }}
                    >
                      <strong>{sub.id}</strong> ({sub.role}): <code>{sub.model}</code>
                    </span>
                  ))}
                </div>
              )}
            </div>

            {sessionMessages.length > 0 && (
              <div style={cardStyle}>
                <strong style={{ display: "block", marginBottom: 8 }}>Session Conversation ({sessionMessages.length} turns)</strong>
                <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 180, overflowY: "auto" }}>
                  {sessionMessages.map((m) => (
                    <div key={m.id} style={{ padding: 8, borderRadius: 8, background: "#0f172a", border: "1px solid #334155", fontSize: 12 }}>
                      <strong style={{ color: m.role === "user" ? "#93c5fd" : "#a7f3d0" }}>{m.role}:</strong> {m.content}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {pendingApproval && (
              <div style={{ ...cardStyle, borderColor: "#f59e0b" }}>
                <div style={{ fontSize: 12, color: "#fbbf24", fontWeight: 700, marginBottom: 6 }}>APPROVAL REQUIRED</div>
                <div style={{ fontSize: 13, marginBottom: 10 }}>
                  Tool <code>{pendingApproval.tool}</code> with <code>{JSON.stringify(pendingApproval.arguments)}</code>
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button onClick={() => void resolveApproval(true)} style={{ padding: "6px 12px", borderRadius: 6, border: "none", background: "#16a34a", color: "#fff", cursor: "pointer" }}>
                    Approve
                  </button>
                  <button onClick={() => void resolveApproval(false)} style={{ padding: "6px 12px", borderRadius: 6, border: "1px solid #ef4444", background: "transparent", color: "#ef4444", cursor: "pointer" }}>
                    Deny
                  </button>
                </div>
              </div>
            )}

            <div style={cardStyle}>
              <strong style={{ display: "block", marginBottom: 8 }}>Execution Timeline</strong>
              {events.length === 0 ? (
                <div style={{ fontSize: 13, color: "#94a3b8" }}>No events yet.</div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {events.map((ev, i) => (
                    <div key={i} style={{ padding: 10, borderRadius: 8, background: "#0f172a", border: "1px solid #334155", fontSize: 12 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <span>
                          <strong>{ev.type}</strong> {ev.step ? `· step ${ev.step}` : ""} {ev.tool ? `· ${ev.tool}` : ""}
                        </span>
                        {(ev.agent || ev.model || ev.subagent_id) && (
                          <span style={{ fontSize: 11, padding: "2px 7px", borderRadius: 999, background: "#1e293b", border: "1px solid #475569", color: "#93c5fd" }}>
                            {ev.subagent_id ? `${ev.subagent_id} · ` : ""}{ev.agent ? `${ev.agent} · ` : ""}{ev.model ?? ""}
                          </span>
                        )}
                      </div>
                      {ev.arguments && Object.keys(ev.arguments).length > 0 && (
                        <pre style={{ marginTop: 6, marginBottom: 0, padding: 6, borderRadius: 6, background: "#020617", color: "#93c5fd", overflowX: "auto", fontSize: 11 }}>{JSON.stringify(ev.arguments)}</pre>
                      )}
                      {ev.output && (
                        <pre style={{ marginTop: 6, marginBottom: 0, padding: 6, borderRadius: 6, background: "#020617", color: "#a7f3d0", overflowX: "auto", whiteSpace: "pre-wrap", fontSize: 11 }}>{ev.output}</pre>
                      )}
                      {ev.from_model && ev.model && (
                        <div style={{ marginTop: 4, color: "#fbbf24" }}>
                          Switched <code>{ev.from_model}</code> → <code>{ev.model}</code>{ev.reason ? ` (${ev.reason})` : ""}
                        </div>
                      )}
                      {ev.final_answer && <div style={{ marginTop: 6, color: "#cbd5e1", whiteSpace: "pre-wrap" }}>{ev.final_answer}</div>}
                      {ev.message && <div style={{ marginTop: 4, color: "#f87171" }}>{ev.message}</div>}
                    </div>
                  ))}
                  {Object.values(subagents).map((sub) => (
                    <span
                      key={sub.id}
                      style={{
                        fontSize: 11,
                        padding: "3px 8px",
                        borderRadius: 999,
                        border: `1px solid ${sub.status === "running" ? "#10b981" : "#475569"}`,
                        background: sub.status === "running" ? "#065f46" : "#0f172a",
                        color: "#e2e8f0",
                      }}
                    >
                      <strong>{sub.id}</strong> ({sub.role}): <code>{sub.model}</code>
                    </span>
                  ))}
                </div>
              )}
            </div>

            {sessionMessages.length > 0 && (
              <div style={cardStyle}>
                <strong style={{ display: "block", marginBottom: 8 }}>Session Conversation ({sessionMessages.length} turns)</strong>
                <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 180, overflowY: "auto" }}>
                  {sessionMessages.map((m) => (
                    <div key={m.id} style={{ padding: 8, borderRadius: 8, background: "#0f172a", border: "1px solid #334155", fontSize: 12 }}>
                      <strong style={{ color: m.role === "user" ? "#93c5fd" : "#a7f3d0" }}>{m.role}:</strong> {m.content}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div style={cardStyle}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8, gap: 6, flexWrap: "wrap" }}>
              <strong>Internal Browser</strong>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                {(runStatus === "Running..." || isPaused || runStatus === "Waiting for approval") && runId && (
                  <button
                    onClick={() => void toggleTakeover()}
                    style={{
                      padding: "4px 10px",
                      borderRadius: 6,
                      border: "none",
                      background: isPaused ? "#16a34a" : "#d97706",
                      color: "#fff",
                      fontWeight: 600,
                      cursor: "pointer",
                      fontSize: 12,
                    }}
                  >
                    {isPaused ? "Resume Agent" : "Take Control"}
                  </button>
                )}
                <button
                  disabled={browserLoading}
                  onClick={() => void callBrowserApi("/api/browser/back")}
                  title="Back"
                  style={{ padding: "4px 8px", borderRadius: 6, border: "1px solid #475569", background: "#0f172a", color: "#e2e8f0", cursor: "pointer", fontSize: 12 }}
                >
                  ←
                </button>
                <button
                  disabled={browserLoading}
                  onClick={() => void callBrowserApi("/api/browser/forward")}
                  title="Forward"
                  style={{ padding: "4px 8px", borderRadius: 6, border: "1px solid #475569", background: "#0f172a", color: "#e2e8f0", cursor: "pointer", fontSize: 12 }}
                >
                  →
                </button>
                <button
                  disabled={browserLoading}
                  onClick={() => void callBrowserApi("/api/browser/scroll", { delta_x: 0, delta_y: -450 })}
                  title="Scroll up"
                  style={{ padding: "4px 8px", borderRadius: 6, border: "1px solid #475569", background: "#0f172a", color: "#e2e8f0", cursor: "pointer", fontSize: 12 }}
                >
                  ↑
                </button>
                <button
                  disabled={browserLoading}
                  onClick={() => void callBrowserApi("/api/browser/scroll", { delta_x: 0, delta_y: 450 })}
                  title="Scroll down"
                  style={{ padding: "4px 8px", borderRadius: 6, border: "1px solid #475569", background: "#0f172a", color: "#e2e8f0", cursor: "pointer", fontSize: 12 }}
                >
                  ↓
                </button>
                <button
                  disabled={browserLoading}
                  onClick={() => void callBrowserApi("/api/browser/screenshot", { full_page: false })}
                  style={{ padding: "4px 8px", borderRadius: 6, border: "1px solid #475569", background: "#0f172a", color: "#e2e8f0", cursor: "pointer", fontSize: 12 }}
                >
                  {browserLoading ? "Loading…" : "Refresh"}
                </button>
                <button
                  onClick={() => setLiveStream((v) => !v)}
                  style={{
                    padding: "4px 8px",
                    borderRadius: 6,
                    border: "1px solid #475569",
                    background: liveStream ? "#16a34a" : "#0f172a",
                    color: "#fff",
                    cursor: "pointer",
                    fontSize: 12,
                    fontWeight: liveStream ? 600 : 400,
                  }}
                >
                  {liveStream ? "Live: On" : "Live: Off"}
                </button>
              </div>
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (browserUrl.trim()) {
                  void callBrowserApi("/api/browser/navigate", { url: browserUrl.trim() });
                }
              }}
              style={{ display: "flex", gap: 6, marginBottom: 10 }}
            >
              <input
                value={browserUrl}
                onChange={(e) => setBrowserUrl(e.target.value)}
                placeholder="https://example.com"
                style={{ ...inputStyle, padding: "6px 10px", fontSize: 12 }}
              />
              <button
                type="submit"
                disabled={browserLoading || !browserUrl.trim()}
                style={{ background: "#2563eb", color: "#fff", border: "none", borderRadius: 8, padding: "6px 12px", fontWeight: 600, fontSize: 12, cursor: "pointer" }}
              >
                Go
              </button>
            </form>
            {browserError && <div style={{ fontSize: 12, color: "#f87171", marginBottom: 8 }}>{browserError}</div>}
            {previewSrc ? (
              <>
                <img
                  src={previewSrc}
                  alt="Internal browser viewport"
                  onClick={handleViewportClick}
                  title="Click anywhere on the viewport to interact"
                  style={{ width: "100%", borderRadius: 8, border: "1px solid #334155", cursor: browserLoading ? "wait" : "crosshair" }}
                />
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (browserTypeText) {
                      const text = browserTypeText;
                      setBrowserTypeText("");
                      void callBrowserApi("/api/browser/type", { text, submit: true });
                    }
                  }}
                  style={{ display: "flex", gap: 6, marginTop: 8 }}
                >
                  <input
                    value={browserTypeText}
                    onChange={(e) => setBrowserTypeText(e.target.value)}
                    placeholder="Type into focused element (Enter submits)…"
                    style={{ ...inputStyle, padding: "6px 10px", fontSize: 12 }}
                  />
                  <button
                    type="button"
                    disabled={browserLoading || !browserTypeText}
                    onClick={() => {
                      const text = browserTypeText;
                      setBrowserTypeText("");
                      void callBrowserApi("/api/browser/type", { text, submit: false });
                    }}
                    style={{ padding: "6px 10px", borderRadius: 8, border: "1px solid #475569", background: "#0f172a", color: "#e2e8f0", fontSize: 12, cursor: "pointer" }}
                  >
                    Type
                  </button>
                  <button
                    type="button"
                    disabled={browserLoading}
                    onClick={() => void callBrowserApi("/api/browser/type", { key: "Enter" })}
                    style={{ padding: "6px 8px", borderRadius: 8, border: "1px solid #475569", background: "#0f172a", color: "#e2e8f0", fontSize: 12, cursor: "pointer" }}
                  >
                    ↵
                  </button>
                  <button
                    type="button"
                    disabled={browserLoading}
                    onClick={() => void callBrowserApi("/api/browser/type", { key: "Backspace" })}
                    title="Backspace"
                    style={{ padding: "6px 8px", borderRadius: 8, border: "1px solid #475569", background: "#0f172a", color: "#e2e8f0", fontSize: 12, cursor: "pointer" }}
                  >
                    ⌫
                  </button>
                </form>
              </>
            ) : (
              <div style={{ fontSize: 12, color: "#94a3b8" }}>Enter a URL above and click Go, or run a browser/desktop goal to view the live viewport.</div>
            )}
          </div>
        </div>
      )}

      {tab === "projects" && (
        <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: 16 }}>
          <div style={cardStyle}>
            <strong style={{ display: "block", marginBottom: 10 }}>Linked Projects</strong>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {projects.map((p) => (
                <div key={p.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: 10, borderRadius: 8, background: "#0f172a", border: "1px solid #334155" }}>
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 13 }}>{p.name} ({p.target})</div>
                    <div style={{ fontSize: 12, color: "#94a3b8", fontFamily: "monospace" }}>{p.folder_path}</div>
                  </div>
                  <div style={{ display: "flex", gap: 8 }}>
                    <button onClick={() => { setActiveProjectId(p.id); setTab("workspace"); }} style={{ padding: "4px 10px", borderRadius: 6, border: "1px solid #475569", background: "#1e293b", color: "#fff", cursor: "pointer", fontSize: 12 }}>
                      Open
                    </button>
                    <button onClick={() => void deleteProject(p.id)} style={{ padding: "4px 10px", borderRadius: 6, border: "1px solid #ef4444", background: "transparent", color: "#ef4444", cursor: "pointer", fontSize: 12 }}>
                      Delete
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
          <div style={cardStyle}>
            <strong style={{ display: "block", marginBottom: 10 }}>Create Project</strong>
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <input placeholder="Project name" value={newName} onChange={(e) => setNewName(e.target.value)} style={inputStyle} />
              <div style={{ display: "flex", gap: 6 }}>
                <input placeholder="Linked folder path" value={newPath} onChange={(e) => setNewPath(e.target.value)} style={{ ...inputStyle, flex: 1 }} />
                {isTauri && (
                  <button type="button" onClick={() => void browseFolder()} style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid #475569", background: "#0f172a", color: "#e2e8f0", cursor: "pointer", fontSize: 12 }}>
                    Browse…
                  </button>
                )}
              </div>
              <select value={newTarget} onChange={(e) => setNewTarget(e.target.value as Target)} style={inputStyle}>
                <option value="local">Local Host</option>
                <option value="kubernetes">Kubernetes</option>
              </select>
              <select value={newCodingModel} onChange={(e) => setNewCodingModel(e.target.value)} style={inputStyle}>
                <option value="">Coding model: Inherit Settings</option>
                <option value="auto">Coding model: auto</option>
                {availableModels.map((m) => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </select>
              <select value={newVisionModel} onChange={(e) => setNewVisionModel(e.target.value)} style={inputStyle}>
                <option value="">Vision model: Inherit Settings</option>
                <option value="auto">Vision model: auto</option>
                {availableModels.map((m) => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </select>
              <button onClick={() => void createProject()} style={{ padding: "8px 12px", borderRadius: 8, border: "none", background: "#2563eb", color: "#fff", cursor: "pointer", fontWeight: 600 }}>
                Create &amp; Link
              </button>
            </div>
          </div>
        </div>
      )}

      {tab === "settings" && settings && (
        <div style={{ ...cardStyle, display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14 }}>
          <label style={{ fontSize: 12 }}>TRUSSIUM_URL<input value={settings.trussium_url} onChange={(e) => setSettings({ ...settings, trussium_url: e.target.value })} style={inputStyle} /></label>
          <label style={{ fontSize: 12 }}>MCP_SANDBOX_URL<input value={settings.mcp_sandbox_url} onChange={(e) => setSettings({ ...settings, mcp_sandbox_url: e.target.value })} style={inputStyle} /></label>
          <label style={{ fontSize: 12 }}>MCP_SANDBOX_TOKEN<input type="password" value={settings.mcp_sandbox_token} onChange={(e) => setSettings({ ...settings, mcp_sandbox_token: e.target.value })} style={inputStyle} /></label>
          <label style={{ fontSize: 12 }}>
            coding_model
            <select value={settings.coding_model} onChange={(e) => setSettings({ ...settings, coding_model: e.target.value })} style={inputStyle}>
              <option value="auto">auto (role + fallback)</option>
              {Array.from(new Set([...availableModels, settings.coding_model].filter((m) => m && m !== "auto"))).map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
          </label>
          <label style={{ fontSize: 12 }}>
            vision_model
            <select value={settings.vision_model} onChange={(e) => setSettings({ ...settings, vision_model: e.target.value })} style={inputStyle}>
              <option value="auto">auto (role + fallback)</option>
              {Array.from(new Set([...availableModels, settings.vision_model].filter((m) => m && m !== "auto"))).map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
          </label>
          <label style={{ fontSize: 12 }}>
            fallback_model
            <select value={settings.fallback_model} onChange={(e) => setSettings({ ...settings, fallback_model: e.target.value })} style={inputStyle}>
              <option value="">None (auto-pick next available)</option>
              {Array.from(new Set([...availableModels, settings.fallback_model].filter((m) => m && m !== "auto"))).map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
          </label>
          <label style={{ fontSize: 12 }}>DESKTOP_BACKEND<input value={settings.desktop_backend} onChange={(e) => setSettings({ ...settings, desktop_backend: e.target.value })} style={inputStyle} /></label>
          <label style={{ fontSize: 12 }}>SCREENSHOT_MAX_DIM<input type="number" value={settings.screenshot_max_dim} onChange={(e) => setSettings({ ...settings, screenshot_max_dim: Number(e.target.value) })} style={inputStyle} /></label>
          <label style={{ fontSize: 12 }}>approval_mode<select value={settings.approval_mode} onChange={(e) => setSettings({ ...settings, approval_mode: e.target.value })} style={inputStyle}><option value="prompt">prompt</option><option value="auto">auto</option><option value="deny_side_effects">deny_side_effects</option></select></label>
          <div style={{ gridColumn: "1 / -1", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span style={{ fontSize: 12, color: "#4ade80" }}>{savedNotice ? "Settings saved" : ""}</span>
            <button onClick={() => void saveSettings()} style={{ padding: "8px 16px", borderRadius: 8, border: "none", background: "#2563eb", color: "#fff", cursor: "pointer", fontWeight: 600 }}>
              Save Settings
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
