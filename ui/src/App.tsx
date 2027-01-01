import { CodeReview, type ReviewSource } from "./CodeReview";
import { ImageGenerationLoader } from "./ImageGenerationLoader";
import { TaskProgress } from "./TaskProgress";
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { UiBuildInfo, type UiBuild } from "./UiBuildInfo";
import { OneOffRunResult, outcomeFromRunEvent, type OneOffRunOutcome } from "./OneOffRunResult";
import { decodeProviderTelemetry, type ProviderTelemetry } from "./ProviderTelemetry";
import { decodeRunStepHistory, updateRunStepHistory, type RunStepSnapshot } from "./RunStepSnapshot";

const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
const savedRuntimeUrl = typeof window !== "undefined" ? window.localStorage.getItem("trussium_runtime_url") : null;
const API_BASE = savedRuntimeUrl ?? (isTauri ? "http://127.0.0.1:8787" : "");

type Tab = "workspace" | "projects" | "settings";
type Target = "local" | "cloud" | "kubernetes";
type ExecutionMode = "auto" | "local" | "cloud";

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
  mcp_sandbox_token?: string;
  coding_model: string;
  vision_model: string;
  fallback_model: string;
  gemini_api_key?: string;
  cf_account_id?: string;
  cf_api_token?: string;
  openai_api_key?: string;
  anthropic_api_key?: string;
  mcp_sandbox_token_configured?: boolean;
  gemini_api_key_configured?: boolean;
  openai_api_key_configured?: boolean;
  anthropic_api_key_configured?: boolean;
  cf_api_token_configured?: boolean;
  clear_secret_fields?: string[];
  desktop_backend: string;
  screenshot_max_dim: number;
  approval_mode: string;
}

interface SkillTrustRecord {
  name: string;
  description?: string;
  source: string;
  workspace_local: boolean;
  sha256: string;
  trusted: boolean;
  hash_mismatch: boolean;
  trust_status: "trusted" | "untrusted" | "hash_mismatch";
  trusted_sha256?: string | null;
  trusted_at?: string | null;
}

interface FleetNode {
  node_id: string;
  hostname?: string;
  mcp_url: string;
  tags?: string[];
  online?: boolean;
  connection_state?: "discovered" | "connected" | "offline" | "authentication_failed" | "identity_mismatch" | "disconnected";
  last_seen?: string | null;
  capabilities?: string[];
  approval_configured?: boolean;
  update_policy?: FleetUpdatePolicy;
  update_attempt?: { state?: string; message?: string; version?: string; finished_at?: string } | null;
  info?: {
    hostname?: string;
    version?: string;
    os?: string;
    arch?: string;
    cpu_count?: number;
    load_1m?: number;
    gpu_name?: string | null;
    allowed_tools?: string[];
  } | null;
}

interface FleetUpdatePolicy {
  mode: "manual" | "automatic" | "maintenance_window";
  timezone: string | null;
  start: string | null;
  end: string | null;
}

interface FleetUpdateStatus {
  node_id: string;
  version: string;
  target: string;
  policy: string;
  state: string;
  update: { id?: string; version?: string; state?: string; progress?: number } | null;
  remote_activation: "available" | "unavailable" | "maintenance_required";
}

interface DiscoveredFleetNode {
  node_id: string;
  hostname: string;
  endpoint_hostname: string;
  port: number;
  endpoint: string;
  addresses: string[];
  capabilities: string[];
  status: "discovered";
  authenticated: false;
}

interface SessionRecord {
  id: string;
  project_id?: string | null;
  title: string;
  created_at: string;
  updated_at: string;
  archived?: boolean;
}

interface SessionMessage {
  id: number;
  session_id: string;
  run_id?: string | null;
  role: string;
  content: string;
  created_at: string;
}

interface AcceptedConversationPrompt extends SessionMessage {
  scope: string;
  run_id: string;
  role: "user";
}

/** Render image payloads as media instead of exposing their base64 envelope. */
function renderMessageContent(content: string, isLight: boolean): ReactNode {
  const value = content.trim();
  let mediaType = "image/png";
  let data = "";
  let text = content;
  try {
    const parsed = JSON.parse(value) as { image_data?: unknown; image_media_type?: unknown; data?: unknown; mime_type?: unknown };
    if (typeof parsed.image_data === "string") {
      data = parsed.image_data;
      mediaType = typeof parsed.image_media_type === "string" ? parsed.image_media_type : mediaType;
      text = "";
    } else if (typeof parsed.data === "string" && /^image\//i.test(String(parsed.mime_type ?? ""))) {
      data = parsed.data;
      mediaType = String(parsed.mime_type);
      text = "";
    }
  } catch {
    // Plain text or a markdown/data URI follows below.
  }
  const mdImg = value.match(/!\[[^\]]*\]\((data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+))\)/i);
  if (!data && mdImg) {
    mediaType = mdImg[2];
    data = mdImg[3].replace(/\s+/g, "");
    text = "";
  }
  const dataUri = value.match(/data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i);
  if (!data && dataUri) {
    mediaType = dataUri[1];
    data = dataUri[2].replace(/\s+/g, "");
    text = "";
  }
  // Some providers return a bare base64 image. Only treat long, valid payloads as media.
  if (!data && /^[a-z0-9+/\s]+=*$/i.test(value) && value.replace(/\s+/g, "").length > 512) {
    data = value.replace(/\s+/g, "");
    text = "";
  }
  if (data) {
    return <img src={`data:${mediaType};base64,${data}`} alt="Generated result" title="Generated image" style={{ display: "block", maxWidth: "100%", maxHeight: 520, borderRadius: 10, border: `1px solid ${isLight ? "#bfdbfe" : "#334155"}`, objectFit: "contain", background: isLight ? "#f8fafc" : "#111827" }} />;
  }
  const parts = text.split(/(data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+)/ig);
  return <>{parts.map((part, index) => {
    const match = part.match(/^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=]+)$/i);
    return match ? <img key={index} src={part} alt="Generated result" style={{ display: "block", maxWidth: "100%", maxHeight: 520, borderRadius: 10 }} /> : <span key={index}>{part}</span>;
  })}</>;
}

const maxAcceptedConversationPrompts = 16;

function isPersistedPrompt(message: SessionMessage, pending: AcceptedConversationPrompt): boolean {
  return message.session_id === pending.session_id && message.run_id === pending.run_id
    && message.role === "user";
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
  _ts?: number;
  steps?: number;
  subagent_id?: string;
  agent?: string;
  model?: string | null;
  from_model?: string;
  context_limit?: number | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
  attempt?: number;
  phase?: string;
  outcome?: string;
  usage_status?: string;
  reason?: string;
  status?: string;
  tool?: string;
  node_id?: string;
  node_name?: string;
  arguments?: Record<string, unknown>;
  output?: string;
  url?: string;
  final_answer?: string;
  image_data?: string;
  image_media_type?: string;
  message?: string;
}

interface LiveRunSteps {
  scope: string;
  sessionId: string;
  runId: string;
  events: RunEvent[];
  updatesInterrupted?: boolean;
}

interface RunFileCheckpointInfo {
  run_id: string;
  path: string;
  existed_before: boolean;
  sha256_before?: string | null;
  sha256_after?: string | null;
  undone_at?: string | null;
  created_at: string;
  updated_at: string;
}

interface RunUndoState {
  busy?: boolean;
  undoneSummary?: string;
  conflictFiles?: string[];
  error?: string;
}

interface SetupVerifyResult {
  ok: boolean;
  model: string;
  runtime_url?: string;
  latency_ms: number;
  mcp_optional: boolean;
  error?: string;
}

interface ObservedRunStepCache {
  raw: string | null;
  runs: RunStepSnapshot[];
}

const maxInMemoryStepSessions = 4;

function readObservedRunStepCache(sessionId: string, known?: ObservedRunStepCache): ObservedRunStepCache {
  try {
    const raw = localStorage.getItem(`trussium_steps_${sessionId}`);
    return known?.raw === raw ? known : { raw, runs: decodeRunStepHistory(raw, sessionId) };
  } catch {
    // Storage can be disabled; previously observed Steps in this tab are still useful.
    return known ?? { raw: null, runs: [] };
  }
}

function rememberObservedRunStepCache(
  cache: Map<string, ObservedRunStepCache>, sessionId: string, known: ObservedRunStepCache,
) {
  cache.delete(sessionId);
  if (!known.runs.length) return;
  cache.set(sessionId, known);
  if (cache.size > maxInMemoryStepSessions) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

type StopRequest = { runId: string } & (
  | { phase: "sending" | "acknowledged" }
  | { phase: "failed"; message: string }
);

interface RunContextSample {
  scope: string;
  model: string;
  contextLimit?: number;
  inputTokens?: number;
}

function tokenCount(value: unknown, minimum = 1): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum ? value : undefined;
}

function workerReportedStop(event: RunEvent): boolean {
  // The endpoint emits an immediate acknowledgement without a step;
  // the worker reports the step where it exits because of cancellation.
  return event.type === "cancelled" && !event.subagent_id && tokenCount(event.step, 0) !== undefined;
}

function approvalModeLabel(mode: string | undefined): string {
  switch (mode) {
    case "prompt": return "Ask first";
    case "auto": return "Automatic";
    case "deny_side_effects": return "Deny side effects";
    default: return "Not reported";
  }
}

function closeDisclosureOnEscape(event: React.KeyboardEvent<HTMLDetailsElement>) {
  if (event.key !== "Escape" || !event.currentTarget.open) return;
  event.preventDefault();
  event.stopPropagation();
  event.currentTarget.open = false;
  event.currentTarget.querySelector("summary")?.focus();
}

function SessionActionIcon({ kind }: { kind: "rename" | "archive" | "restore" }) {
  if (kind === "rename") return <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="m4 20 4.4-1 10.7-10.7a2.1 2.1 0 0 0-3-3L5.4 16 4 20Z"/><path d="m14.7 6.7 3 3"/></svg>;
  if (kind === "restore") return <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>;
  return <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9M10 13h4"/></svg>;
}

const cardStyle: React.CSSProperties = {
  background: "#18181b",
  border: "1px solid #27272a",
  borderRadius: 10,
  padding: 14,
};

const inputStyle: React.CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  background: "#111113",
  color: "#e4e4e7",
  border: "1px solid #27272a",
  borderRadius: 8,
  padding: "8px 10px",
  fontSize: 13,
};

function encodePcmWav(samples: Float32Array[], sampleRate: number): Blob {
  const sampleCount = samples.reduce((total, chunk) => total + chunk.length, 0);
  const buffer = new ArrayBuffer(44 + sampleCount * 2);
  const view = new DataView(buffer);
  const writeAscii = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index += 1) view.setUint8(offset + index, value.charCodeAt(index));
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + sampleCount * 2, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, sampleCount * 2, true);
  let offset = 44;
  for (const chunk of samples) {
    for (const sample of chunk) {
      const clamped = Math.max(-1, Math.min(1, sample));
      view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
      offset += 2;
    }
  }
  return new Blob([buffer], { type: "audio/wav" });
}

export function App({ uiBuild }: { uiBuild: UiBuild }) {
  if (isTauri && !savedRuntimeUrl) {
    const selectRuntime = (url: string) => {
      window.localStorage.setItem("trussium_runtime_url", url);
      window.location.reload();
    };
    return (
      <main style={{ minHeight: "100vh", display: "grid", placeItems: "center", background: "#090d16", color: "#f8fafc", padding: 24, fontFamily: "Inter, system-ui, sans-serif" }}>
        <div style={{ maxWidth: 520, width: "100%", background: "#0d1526", border: "1px solid #1e293b", borderRadius: 12, padding: 28 }}>
          <p style={{ fontSize: 11, letterSpacing: 1.2, color: "#60a5fa", fontWeight: 700, margin: "0 0 8px" }}>TRUSSIUM AGENT HARNESS</p>
          <h1 style={{ fontSize: 22, margin: "0 0 8px" }}>Choose your runtime</h1>
          <p style={{ fontSize: 13, color: "#94a3b8", margin: "0 0 20px" }}>
            Select how you want to run Trussium. You can change this anytime in Settings.
          </p>
          <div style={{ display: "grid", gap: 12 }}>
            <button type="button" onClick={() => selectRuntime("https://trussiumhq.com")} style={{ textAlign: "left", padding: 16, borderRadius: 10, border: "1px solid #3b82f6", background: "rgba(59,130,246,0.12)", color: "#f8fafc", cursor: "pointer" }}>
              <strong style={{ display: "block", fontSize: 14, marginBottom: 4 }}>Trussium Cloud (Hosted)</strong>
              <span style={{ fontSize: 12, color: "#94a3b8" }}>Works out of the box with https://trussiumhq.com</span>
            </button>
            <button type="button" onClick={() => selectRuntime("http://127.0.0.1:8787")} style={{ textAlign: "left", padding: 16, borderRadius: 10, border: "1px solid #1e293b", background: "#090d16", color: "#f8fafc", cursor: "pointer" }}>
              <strong style={{ display: "block", fontSize: 14, marginBottom: 4 }}>Local Runtime</strong>
              <span style={{ fontSize: 12, color: "#94a3b8" }}>Connect to your local runtime (http://127.0.0.1:8787)</span>
            </button>
          </div>
        </div>
      </main>
    );
  }
  const savedCloudToken = typeof window !== "undefined" ? window.localStorage.getItem("trussium_cloud_token") : null;
  if (isTauri && API_BASE === "https://trussiumhq.com" && !savedCloudToken) {
    return (
      <main style={{ minHeight: "100vh", display: "grid", placeItems: "center", background: "#090d16", color: "#f8fafc", padding: 24, fontFamily: "Inter, system-ui, sans-serif" }}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const input = (e.currentTarget.elements.namedItem("token") as HTMLInputElement)?.value.trim();
            if (!input) return;
            window.localStorage.setItem("trussium_cloud_token", input);
            window.location.reload();
          }}
          style={{ maxWidth: 460, width: "100%", background: "#0d1526", border: "1px solid #1e293b", borderRadius: 12, padding: 28, display: "grid", gap: 12 }}
        >
          <p style={{ fontSize: 11, letterSpacing: 1.2, color: "#60a5fa", fontWeight: 700, margin: 0 }}>TRUSSIUM CLOUD AUTH</p>
          <h1 style={{ fontSize: 22, margin: 0 }}>Connect your account</h1>
          <p style={{ fontSize: 13, color: "#94a3b8", margin: 0 }}>
            Sign in at{" "}
            <a href="https://trussiumhq.com" target="_blank" rel="noreferrer" style={{ color: "#60a5fa", textDecoration: "underline" }}>
              https://trussiumhq.com
            </a>{" "}
            and paste your session token below to access the hosted runtime.
          </p>
          <input name="token" type="password" required placeholder="Paste Trussium Cloud token…" style={{ padding: "10px 12px", borderRadius: 8, border: "1px solid #1e293b", background: "#090d16", color: "#f8fafc", fontSize: 13 }} />
          <div style={{ display: "flex", gap: 10 }}>
            <button type="submit" style={{ flex: 1, padding: "10px 14px", borderRadius: 8, border: 0, background: "#3b82f6", color: "#f8fafc", fontWeight: 700, cursor: "pointer" }}>
              Connect
            </button>
            <button
              type="button"
              onClick={() => {
                window.localStorage.removeItem("trussium_runtime_url");
                window.location.reload();
              }}
              style={{ padding: "10px 14px", borderRadius: 8, border: "1px solid #334155", background: "transparent", color: "#cbd5e1", cursor: "pointer" }}
            >
              Switch Runtime
            </button>
          </div>
        </form>
      </main>
    );
  }
  const [tab, setTab] = useState<Tab>(() => {
    const path = window.location.pathname;
    return path === "/projects" ? "projects" : path.startsWith("/settings") ? "settings" : "workspace";
  });
  const [activeGoal, setActiveGoal] = useState<{ text: string; status: "paused" | "running"; elapsedMs: number } | null>(null);
  const [goalExpanded, setGoalExpanded] = useState(false);

  useEffect(() => {
    if (!activeGoal || activeGoal.status !== "running") return;
    const id = window.setInterval(() => {
      setActiveGoal((g) => (g && g.status === "running" ? { ...g, elapsedMs: g.elapsedMs + 1000 } : g));
    }, 1000);
    return () => window.clearInterval(id);
  }, [activeGoal?.status]);
  const [enabledModels, setEnabledModels] = useState<string[] | null>(() => {
    try {
      const raw = localStorage.getItem("trussium_enabled_models");
      return raw ? (JSON.parse(raw) as string[]) : null;
    } catch {
      return null;
    }
  });
  const [enabledProviders, setEnabledProviders] = useState<Record<string, boolean>>(() => {
    try { return JSON.parse(localStorage.getItem("trussium_enabled_providers") || "null") || { Gemini: true, OpenAI: true, Anthropic: true, "Cloudflare Workers AI": true, "Ollama (Local)": true }; } catch { return { Gemini: true, OpenAI: true, Anthropic: true, "Cloudflare Workers AI": true, "Ollama (Local)": true }; }
  });
  const [configuredProvider, setConfiguredProvider] = useState<string | null>(null);
  const [routingProfile, setRoutingProfile] = useState<string>(() => {
    try {
      return localStorage.getItem("trussium_routing_profile") || "balanced";
    } catch {
      return "balanced";
    }
  });
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string>("");
  const [settings, setSettings] = useState<Settings | null>(null);
  const [pendingSecretClears, setPendingSecretClears] = useState<string[]>([]);
  const [goal, setGoal] = useState("");
  const latestGoal = useRef("");
  const [submissionMessage, setSubmissionMessage] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submissionPhase = useRef<"idle" | "starting" | "active">("idle");
  const [isRunActive, setIsRunActive] = useState(false);
  const [runTiming, setRunTiming] = useState<{ runId: string; startedAt: number; elapsedMs: number } | null>(null);
  const [liveRunSteps, setLiveRunSteps] = useState<LiveRunSteps | null>(null);
  const [cachedRunSteps, setCachedRunSteps] = useState<{ scope: string; runs: RunStepSnapshot[] } | null>(null);
  const observedRunStepCache = useRef(new Map<string, ObservedRunStepCache>());
  const mounted = useRef(true);
  const disposeRunStream = useRef<(() => void) | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  useEffect(() => {
    if (!isRunActive || !runTiming) return;
    const timer = window.setInterval(() => {
      setRunTiming((current) => current
        ? { ...current, elapsedMs: Math.max(0, performance.now() - current.startedAt) }
        : current);
    }, 500);
    return () => window.clearInterval(timer);
  }, [isRunActive, runTiming?.runId]);
  const [oneOffResult, setOneOffResult] = useState<{
    runId: string;
    scope: string;
    outcome: OneOffRunOutcome | null;
  } | null>(null);
  const [runStatus, setRunStatus] = useState("Idle");
  const [runCheckpoints, setRunCheckpoints] = useState<Record<string, RunFileCheckpointInfo[]>>({});
  const [runUndoState, setRunUndoState] = useState<Record<string, RunUndoState>>({});
  const fetchedCheckpointRuns = useRef<Set<string>>(new Set());
  const [stopRequest, setStopRequest] = useState<StopRequest | null>(null);
  const latestStopRequest = useRef<StopRequest | null>(null);
  const [pendingApproval, setPendingApproval] = useState<{ tool: string; arguments: Record<string, unknown>; node_name?: string } | null>(null);
  const [previewSrc, setPreviewSrc] = useState<string | null>(null);
  const browserPreviewRef = useRef<HTMLImageElement | null>(null);
  const [computerPanel, setComputerPanel] = useState<"browser" | "desktop" | "files">("browser");
  const [computerCapabilities, setComputerCapabilities] = useState<string[]>([]);
  const [computerCapabilityStatus, setComputerCapabilityStatus] = useState<{ target: string; available: boolean; capabilities: string[]; message: string | null } | null>(null);
  const [computerDiscoveryMessage, setComputerDiscoveryMessage] = useState<string | null>(null);
  const [desktopPreviewSrc, setDesktopPreviewSrc] = useState<string | null>(null);
  const desktopPreviewRef = useRef<HTMLImageElement | null>(null);
  const [aiDesktopPointer, setAiDesktopPointer] = useState<{ xPct: number; yPct: number; label: string; id: number } | null>(null);
  const [desktopLoading, setDesktopLoading] = useState(false);
  const [desktopError, setDesktopError] = useState<string | null>(null);
  const [desktopTypeText, setDesktopTypeText] = useState("");
  const [filesQuery, setFilesQuery] = useState("");
  const [filesSearchPath, setFilesSearchPath] = useState(".");
  const [filesReadPath, setFilesReadPath] = useState("");
  const [filesResult, setFilesResult] = useState<{ matches?: Array<{ path: string; line: number; text: string }>; content?: string; total_lines?: number; path?: string } | null>(null);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState<string | null>(null);
  const [browserUrl, setBrowserUrl] = useState("");
  const [browserTypeText, setBrowserTypeText] = useState("");
  const [browserLoading, setBrowserLoading] = useState(false);
  const [viewportCursor, setViewportCursor] = useState<{ xPct: number; yPct: number } | null>(null);
  const [aiBrowserPointer, setAiBrowserPointer] = useState<{ xPct: number; yPct: number; id: number } | null>(null);
  const [browserActionLog, setBrowserActionLog] = useState<string[]>([]);
  const logBrowserAction = (entry: string) => setBrowserActionLog((prev) => [entry, ...prev].slice(0, 5));
  const [browserError, setBrowserError] = useState<string | null>(null);
  const [liveStream, setLiveStream] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [activeAgent, setActiveAgent] = useState<string | null>(null);
  const [liveModels, setLiveModels] = useState<Record<string, string>>({});
  const [runContext, setRunContext] = useState<RunContextSample | null>(null);
  const [modelContextLimits, setModelContextLimits] = useState<Map<string, number>>(new Map());
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string>(() => {
    const match = window.location.pathname.match(/^\/(?:chat|workspace\/session)\/([^/]+)/);
    return match ? decodeURIComponent(match[1]) : "";
  });
  const [sessionFilter, setSessionFilter] = useState<string>("");
  const [showArchivedSessions, setShowArchivedSessions] = useState(false);
  const [expandedSessionGroups, setExpandedSessionGroups] = useState<Set<string>>(new Set());
  const [newConversationOpen, setNewConversationOpen] = useState(false);
  const [newConversationName, setNewConversationName] = useState("");
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [sessionTranscript, setSessionTranscript] = useState<{ sessionId: string; messages: SessionMessage[] } | null>(null);
  // Accepted prompts are not yet in the store and must not be tied to whichever transcript is selected.
  const [acceptedPrompts, setAcceptedPrompts] = useState<AcceptedConversationPrompt[]>([]);
  const nextPromptDisplayId = useRef(-1);
  const sessionRead = useRef({ sessionId: "", generation: 0 });
  const [subagents, setSubagents] = useState<Record<string, SubagentCard>>({});
  const [workspaceModel, setWorkspaceModel] = useState<string>("");
  const [cloudSandboxes, setCloudSandboxes] = useState<Array<{ sandbox_id: string; project_id: string; repo_url?: string; branch?: string; status: string }>>([]);
  const [reviewSource, setReviewSource] = useState<ReviewSource | null>(null);
  const [githubConnector, setGithubConnector] = useState<{ connected: boolean; username: string | null; repos: Array<{ full_name: string; html_url: string; default_branch: string; private: boolean }> }>({ connected: false, username: null, repos: [] });
  const [githubTokenInput, setGithubTokenInput] = useState("");
  const [githubError, setGithubError] = useState("");
  const [githubRepoFilter, setGithubRepoFilter] = useState("");
  const refreshGithubConnector = async () => {
    try {
      const res = await fetch(`${API_BASE}/api/connectors/github`);
      if (res.ok) {
        const data = (await res.json()) as typeof githubConnector;
        setGithubConnector({ connected: Boolean(data.connected), username: data.username ?? null, repos: data.repos ?? [] });
      }
    } catch {
      // ignore
    }
  };
  const [sandboxRepoInput, setSandboxRepoInput] = useState("");
  const [cloudSandboxError, setCloudSandboxError] = useState("");
  const [cloudSandboxLoading, setCloudSandboxLoading] = useState(false);
  const [sandboxBranchInput, setSandboxBranchInput] = useState("main");
  const requestCloudSandboxes = async (path: string, init?: RequestInit) => {
    const res = await fetch(`${API_BASE}/api/sandboxes${path}`, init);
    const data = await res.json().catch(() => null) as { detail?: string; sandboxes?: typeof cloudSandboxes } | null;
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        throw new Error(data?.detail || "Sign in or check access to view hosted sandboxes.");
      }
      throw new Error(data?.detail || `Could not access the hosted sandbox service (${res.status}).`);
    }
    if (!data) {
      throw new Error("The hosted sandbox service returned an unexpected response.");
    }
    return data;
  };
  const refreshCloudSandboxes = async () => {
    setCloudSandboxLoading(true);
    setCloudSandboxError("");
    try {
      const data = await requestCloudSandboxes("");
      setCloudSandboxes(data.sandboxes ?? []);
    } catch (error) {
      setCloudSandboxes([]);
      setCloudSandboxError(error instanceof Error ? error.message : "Could not load hosted sandboxes.");
    } finally {
      setCloudSandboxLoading(false);
    }
  };
  const [executionTargets, setExecutionTargets] = useState<Record<string, Target>>(() => {
    try {
      const saved = JSON.parse(window.localStorage.getItem("trussium_execution_targets") || "{}");
      return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
    } catch {
      return {};
    }
  });
  const [executionMode, setExecutionMode] = useState<ExecutionMode>(() => {
    const saved = window.localStorage.getItem("trussium_execution_mode");
    return saved === "local" || saved === "cloud" ? saved : "auto";
  });
  const [modelSearch, setModelSearch] = useState("");
  const [modelCapabilityFilter, setModelCapabilityFilter] = useState<"all" | "chat" | "image" | "vision" | "local">("all");
  const [openModelGroups, setOpenModelGroups] = useState<Record<string, boolean>>({ Google: true, Cloudflare: false, Local: false, Other: false });

  useEffect(() => {
    if (enabledModels && enabledModels.length > 0 && workspaceModel && workspaceModel !== "auto" && !enabledModels.includes(workspaceModel)) {
      setWorkspaceModel("");
    }
  }, [enabledModels, workspaceModel]);
  const [reasoningEffort, setReasoningEffort] = useState<"auto" | "low" | "medium" | "high" | "xhigh">("auto");
  const [showLeftSidebar, setShowLeftSidebar] = useState(
    () => typeof window === "undefined" || !window.matchMedia("(max-width: 960px)").matches,
  );
  const [showRightBrowser, setShowRightBrowser] = useState<boolean>(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [update, setUpdate] = useState<Update | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateMessage, setUpdateMessage] = useState("");
  const [updatesEnabled, setUpdatesEnabled] = useState(() => window.localStorage.getItem("trussium_updates_enabled") !== "false");
  const [automaticUpdates, setAutomaticUpdates] = useState(() => window.localStorage.getItem("trussium_updates_automatic") !== "false");
  const [settingsSection, setSettingsSection] = useState<"general" | "providers" | "models" | "runtime" | "fleet" | "account">(() => {
    const section = window.location.pathname.split("/")[2];
    return section === "providers" || section === "models" || section === "runtime" || section === "fleet" || section === "account" ? section : "general";
  });
  const [setupVerifyBusy, setSetupVerifyBusy] = useState(false);
  const [setupVerifyResult, setSetupVerifyResult] = useState<SetupVerifyResult | null>(null);
  const [setupVerifyError, setSetupVerifyError] = useState<string | null>(null);
  const [skills, setSkills] = useState<SkillTrustRecord[]>([]);
  const [skillsBusy, setSkillsBusy] = useState(false);
  const [skillsError, setSkillsError] = useState<string | null>(null);
  const [sessionSyncBusy, setSessionSyncBusy] = useState(false);
  const [sessionSyncVersions, setSessionSyncVersions] = useState<Record<string, number>>({});
  const [sessionSyncNotice, setSessionSyncNotice] = useState<{
    type: "synced" | "conflict" | "error";
    message: string;
    currentVersion?: number;
  } | null>(null);
  const [fleetNodes, setFleetNodes] = useState<FleetNode[]>([]);
  const [fleetUpdateStatuses, setFleetUpdateStatuses] = useState<Record<string, FleetUpdateStatus>>({});
  const [fleetUpdatePolicyDrafts, setFleetUpdatePolicyDrafts] = useState<Record<string, FleetUpdatePolicy>>({});
  const [fleetUpdateBusy, setFleetUpdateBusy] = useState<Record<string, boolean>>({});
  const [selectedFleetNodeId, setSelectedFleetNodeId] = useState("");
  const [fleetNodeIdInput, setFleetNodeIdInput] = useState("");
  const [fleetMcpUrlInput, setFleetMcpUrlInput] = useState("");
  const [fleetMcpTokenInput, setFleetMcpTokenInput] = useState("");
  const [fleetApprovalSecretInput, setFleetApprovalSecretInput] = useState("");
  const [fleetTagsInput, setFleetTagsInput] = useState("");
  const [fleetMessage, setFleetMessage] = useState("");
  const [fleetDiscoveryEnabled, setFleetDiscoveryEnabled] = useState(() => window.localStorage.getItem("trussium_fleet_discovery_enabled") !== "false");
  const [discoveredFleetNodes, setDiscoveredFleetNodes] = useState<DiscoveredFleetNode[]>([]);
  const [fleetDiscoveryBusy, setFleetDiscoveryBusy] = useState(false);
  const [fleetDiscoveryMessage, setFleetDiscoveryMessage] = useState("");
  const [fleetConnectCandidate, setFleetConnectCandidate] = useState<string | null>(null);
  const [fleetConnectHostname, setFleetConnectHostname] = useState<string | null>(null);
  const [fleetPairingCode, setFleetPairingCode] = useState("");
  const [fleetPairingBusy, setFleetPairingBusy] = useState(false);
  const [fleetAllowInsecureHttp, setFleetAllowInsecureHttp] = useState(false);
  const refreshFleetNodes = async () => {
    try {
      const res = await fetch(`${API_BASE}/api/nodes/health`);
      if (res.ok) {
        const data = (await res.json()) as { nodes?: FleetNode[] };
        setFleetNodes(data.nodes ?? []);
      }
    } catch {
      // ignore
    }
  };
  const refreshDiscoveredFleetNodes = async () => {
    if (!fleetDiscoveryEnabled) return;
    setFleetDiscoveryBusy(true);
    setFleetDiscoveryMessage("Scanning this local network…");
    try {
      const query = new URLSearchParams({ timeout_seconds: "1.5" });
      const res = await fetch(`${API_BASE}/api/nodes/discovered?${query.toString()}`);
      const data = await res.json().catch(() => ({})) as { nodes?: DiscoveredFleetNode[]; detail?: string };
      if (!res.ok) throw new Error(data.detail || "Local network discovery is unavailable.");
      setDiscoveredFleetNodes(data.nodes ?? []);
      setFleetDiscoveryMessage(data.nodes?.length ? `Found ${data.nodes.length} unverified Sandbox ${data.nodes.length === 1 ? "advertisement" : "advertisements"}. Discovery does not authenticate or connect nodes; choose one and verify its credentials before use.` : "No Sandbox computers found. Check that both devices share this Wi-Fi, the Rust Sandbox has SANDBOX_NODE_ID and a node bearer token configured, and UDP 5353 is allowed. Wi-Fi client isolation or multicast filtering can block discovery; a local hostname can be entered below if needed.");
    } catch (error) {
      setFleetDiscoveryMessage(error instanceof Error ? `${error.message} Check local multicast access, UDP 5353, and Wi-Fi client isolation. A local hostname can be entered below if needed.` : "Local network discovery is unavailable. Check local multicast access, UDP 5353, and Wi-Fi client isolation. A local hostname can be entered below if needed.");
      setDiscoveredFleetNodes([]);
    } finally {
      setFleetDiscoveryBusy(false);
    }
  };
  useEffect(() => { void refreshFleetNodes(); }, []);
  useEffect(() => {
    let current = true;
    const nodeQuery = selectedFleetNodeId ? `?node_id=${encodeURIComponent(selectedFleetNodeId)}` : "";
    setComputerCapabilities([]);
    setComputerCapabilityStatus({ target: selectedFleetNodeId, available: false, capabilities: [], message: "Checking this computer’s Sandbox capabilities…" });
    void fetch(`${API_BASE}/api/computer/capabilities${nodeQuery}`)
      .then(async (response) => {
        const data = (await response.json().catch(() => ({}))) as { capabilities?: string[]; available?: boolean; message?: string | null; detail?: string };
        if (!response.ok) {
          return { capabilities: [], available: false, message: typeof data.detail === "string" ? data.detail : `Could not read Sandbox capabilities (HTTP ${response.status}).` };
        }
        return data;
      })
      .then((data) => { if (current) { const capabilities = data.capabilities ?? []; const message = data.message ?? null; setComputerCapabilities(capabilities); setComputerDiscoveryMessage(message); setComputerCapabilityStatus({ target: selectedFleetNodeId, available: data.available === true, capabilities, message }); } })
      .catch(() => { if (current) { const message = "Could not contact the configured MCP Sandbox."; setComputerCapabilities([]); setComputerDiscoveryMessage(message); setComputerCapabilityStatus({ target: selectedFleetNodeId, available: false, capabilities: [], message }); } });
    return () => { current = false; };
  }, [selectedFleetNodeId, fleetNodes]);
  useEffect(() => {
    if (!settingsOpen || settingsSection !== "fleet") return;
    const timer = window.setInterval(() => { void refreshFleetNodes(); }, 30000);
    return () => window.clearInterval(timer);
  }, [settingsOpen, settingsSection]);
  useEffect(() => {
    if (!settingsOpen || settingsSection !== "fleet" || !fleetDiscoveryEnabled) return;
    // Keep local discovery fresh while the Fleet panel is open. Each API scan
    // is bounded to 1.5 seconds and replaces the previous untrusted hint list,
    // so nodes whose advertisements disappear are removed on the next scan.
    // Discovery starts by default and never connects or selects a node.
    let inFlight = false;
    const scan = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        await refreshDiscoveredFleetNodes();
      } finally {
        inFlight = false;
      }
    };
    void scan();
    const timer = window.setInterval(() => { void scan(); }, 30000);
    return () => window.clearInterval(timer);
  }, [settingsOpen, settingsSection, fleetDiscoveryEnabled]);
  const checkForUpdates = async () => {
    if (!isTauri || !updatesEnabled) return;
    setUpdateMessage("");
    try {
      setUpdate(await check());
      setUpdateMessage("No newer stable version is available.");
    } catch {
      setUpdateMessage("Update checks are unavailable right now.");
    }
  };
  useEffect(() => {
    if (!isTauri || !updatesEnabled || !automaticUpdates) return;
    void checkForUpdates();
    const timer = window.setInterval(() => void checkForUpdates(), 24 * 60 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, [updatesEnabled, automaticUpdates]);
  const routeHydrated = useRef(false);
  useEffect(() => {
    if (settings && window.location.pathname.startsWith("/settings")) setSettingsOpen(true);
  }, [settings]);
  useEffect(() => {
    if (!routeHydrated.current) { routeHydrated.current = true; return; }
    const url = new URL(window.location.href);
    if (settingsOpen) {
      url.pathname = `/settings/${settingsSection}`;
      url.search = "";
    } else if (tab === "projects") {
      url.pathname = "/projects";
      url.search = "";
    } else if (activeSessionId) {
      url.pathname = `/chat/${encodeURIComponent(activeSessionId)}`;
      url.search = "";
    } else {
      url.pathname = "/";
      url.search = "";
    }
    window.history.replaceState(null, "", url);
  }, [tab, settingsOpen, settingsSection, activeSessionId]);
  const [settingsWidth, setSettingsWidth] = useState(480);
  const [spaceOpen, setSpaceOpen] = useState(false);
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [composerPlusOpen, setComposerPlusOpen] = useState(false);
  const [voiceListening, setVoiceListening] = useState(false);
  const [serviceIssues, setServiceIssues] = useState<Array<{ service: string; severity: string; message: string }>>([]);
  const [serviceAlertDismissed, setServiceAlertDismissed] = useState(false);
  useEffect(() => {
    let active = true;
    const checkServices = async () => {
      try {
        const res = await fetch(`${API_BASE}/api/services/health`);
        if (res.ok && active) {
          const data = (await res.json()) as { issues?: Array<{ service: string; severity: string; message: string }> };
          setServiceIssues(data.issues ?? []);
        }
      } catch {
        // ignore
      }
    };
    void checkServices();
    const timer = window.setInterval(() => void checkServices(), 30000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);
  const [voiceTranscribing, setVoiceTranscribing] = useState(false);
  const [voiceMessage, setVoiceMessage] = useState("");
  const voiceStreamRef = useRef<MediaStream | null>(null);
  const voiceAudioContextRef = useRef<AudioContext | null>(null);
  const voiceSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const voiceProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const voiceSamplesRef = useRef<Float32Array[]>([]);
  const voiceSampleRateRef = useRef(0);
  const voiceBaseGoalRef = useRef("");
  const voiceTranscriptRef = useRef("");
  const voiceQueueRef = useRef<Promise<void>>(Promise.resolve());
  const voiceIntervalRef = useRef<number | null>(null);
  const voiceHadErrorRef = useRef(false);
  useEffect(() => () => {
    if (voiceIntervalRef.current !== null) window.clearInterval(voiceIntervalRef.current);
    voiceProcessorRef.current?.disconnect();
    voiceSourceRef.current?.disconnect();
    voiceStreamRef.current?.getTracks().forEach((track) => track.stop());
    const context = voiceAudioContextRef.current;
    if (context && context.state !== "closed") void context.close();
  }, []);
  const lastEscRef = useRef<number>(0);
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const now = Date.now();
      if (now - lastEscRef.current < 600 && runId) {
        lastEscRef.current = 0;
        void fetch(`${API_BASE}/api/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" });
      } else {
        lastEscRef.current = now;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [runId]);
  const [spaceTab, setSpaceTab] = useState<"artifacts" | "brain">("artifacts");
  const [spaceFilter, setSpaceFilter] = useState<"all" | "star" | "shared">("all");
  const [spaceSearch, setSpaceSearch] = useState("");
  const [spaceAddMenuOpen, setSpaceAddMenuOpen] = useState(false);
  const [spaceItems, setSpaceItems] = useState<Array<{ id: string; name: string; kind: string; url?: string | null; starred: boolean; shared: boolean }>>([]);
  const [surfaceInstructions, setSurfaceInstructions] = useState("");
  const [surfaceGuardrails, setSurfaceGuardrails] = useState("");
  const [surfaceLessons, setSurfaceLessons] = useState("");
  const [surfaceSaving, setSurfaceSaving] = useState(false);
  const [surfaceStatus, setSurfaceStatus] = useState("");
  const [leftSidebarWidth, setLeftSidebarWidth] = useState(300);
  const [rightSidebarWidth, setRightSidebarWidth] = useState(340);
  const leftDrag = useRef<{ startX: number; startWidth: number } | null>(null);
  const rightDrag = useRef<{ startX: number; startWidth: number } | null>(null);
  const settingsDrag = useRef<{ startX: number; startWidth: number } | null>(null);
  const settingsTrigger = useRef<HTMLButtonElement>(null);
  const settingsClose = useRef<HTMLButtonElement>(null);
  const browserToggle = useRef<HTMLButtonElement>(null);
  const moveBrowserFocus = useRef(false);
  const [queuedMessages, setQueuedMessages] = useState<Array<{ scope: string; text: string }>>([]);
  const composerScope = JSON.stringify([activeProjectId, activeSessionId]);
  const persistedMessages = sessionTranscript?.sessionId === activeSessionId ? sessionTranscript.messages : [];
  const pendingMessages = acceptedPrompts.filter((prompt) => prompt.scope === composerScope
    && prompt.session_id === activeSessionId
    && !persistedMessages.some((message) => isPersistedPrompt(message, prompt)));
  const sessionMessages = pendingMessages.length ? [...persistedMessages, ...pendingMessages] : persistedMessages;
  const visibleComposerScope = useRef(composerScope);
  const visibleLiveSteps = liveRunSteps?.scope === composerScope ? liveRunSteps : null;
  const visibleCachedSteps = cachedRunSteps?.scope === composerScope ? cachedRunSteps.runs : null;
  const events = visibleLiveSteps?.events ?? [];
  const visibleRunActive = isRunActive && visibleLiveSteps?.runId === runId;
  const scopeDisclosure = useRef<HTMLDetailsElement>(null);
  const runOptionsMenu = useRef<HTMLDetailsElement>(null);
  const reasoningMenu = useRef<HTMLDetailsElement>(null);
  const defaultWorkspaceControl = useRef<HTMLButtonElement>(null);
  const selectedProjectControl = useRef<HTMLButtonElement>(null);
  const conversationControl = useRef<HTMLInputElement>(null);
  const requestedScopeFocus = useRef<"workspace" | "conversation" | null>(null);
  const restoreScopeAfterSidebar = useRef(false);
  const scopeOpenedSidebar = useRef(false);
  const queuedHere = queuedMessages.filter((message) => message.scope === composerScope).length;

  useEffect(() => {
    for (const message of sessionMessages) {
      if (message.role === "user" || !message.run_id) continue;
      if (isRunActive && message.run_id === runId) continue;
      if (fetchedCheckpointRuns.current.has(message.run_id)) continue;
      fetchedCheckpointRuns.current.add(message.run_id);
      void fetchRunCheckpoints(message.run_id);
    }
  }, [sessionMessages, isRunActive, runId]);

  useEffect(() => {
    const closeRunOptionsOnOutsidePointer = (event: PointerEvent) => {
      for (const menu of [runOptionsMenu.current, reasoningMenu.current]) {
        if (menu?.open && event.target instanceof Node && !menu.contains(event.target)) menu.open = false;
      }
    };
    document.addEventListener("pointerdown", closeRunOptionsOnOutsidePointer);
    return () => document.removeEventListener("pointerdown", closeRunOptionsOnOutsidePointer);
  }, []);

  useLayoutEffect(() => {
    visibleComposerScope.current = composerScope;
  }, [composerScope]);

  useLayoutEffect(() => {
    sessionRead.current = { sessionId: activeSessionId, generation: sessionRead.current.generation + 1 };
    setSessionTranscript((current) => current?.sessionId === activeSessionId ? current : null);
  }, [activeSessionId]);

  function focusScopeTarget(target: "workspace" | "conversation") {
    const control = target === "workspace"
      ? selectedProjectControl.current ?? defaultWorkspaceControl.current
      : conversationControl.current;
    control?.focus();
  }

  useLayoutEffect(() => {
    const target = requestedScopeFocus.current;
    if (!target || !showLeftSidebar || (target === "workspace" && tab !== "workspace")) return;
    requestedScopeFocus.current = null;
    focusScopeTarget(target);
  }, [showLeftSidebar, tab]);

  function revealScopeTarget(target: "workspace" | "conversation") {
    if (scopeDisclosure.current) scopeDisclosure.current.open = false;
    restoreScopeAfterSidebar.current = true;
    scopeOpenedSidebar.current = !showLeftSidebar;
    if (showLeftSidebar && (target === "conversation" || tab === "workspace")) {
      focusScopeTarget(target);
      return;
    }
    requestedScopeFocus.current = target;
    if (target === "workspace") setTab("workspace");
    setShowLeftSidebar(true);
  }

  function selectExecutionTarget(target: Target) {
    const next = { ...executionTargets, [composerScope]: target };
    setExecutionTargets(next);
    try { window.localStorage.setItem("trussium_execution_targets", JSON.stringify(next)); } catch { /* Runs still use the selected target for this page. */ }
    if (scopeDisclosure.current) scopeDisclosure.current.open = false;
  }

  function changeExecutionMode(mode: ExecutionMode) {
    setExecutionMode(mode);
    try { window.localStorage.setItem("trussium_execution_mode", mode); } catch { /* The in-memory choice still applies for this session. */ }
  }

  function restoreScopeFocus() {
    restoreScopeAfterSidebar.current = false;
    scopeOpenedSidebar.current = false;
    scopeDisclosure.current?.querySelector("summary")?.focus({ preventScroll: true });
  }

  function closeLeftSidebar() {
    setShowLeftSidebar(false);
    if (restoreScopeAfterSidebar.current) restoreScopeFocus();
  }

  useLayoutEffect(() => {
    if (!moveBrowserFocus.current) return;
    moveBrowserFocus.current = false;
    browserToggle.current?.focus({ preventScroll: true });
  }, [showRightBrowser]);

  function transitionBrowserPanel(open: boolean) {
    moveBrowserFocus.current = true;
    setShowRightBrowser(open);
  }

  function handleBrowserEscape(event: React.KeyboardEvent) {
    if (!showRightBrowser || event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    transitionBrowserPanel(false);
  }

  function updateGoal(text: string) {
    latestGoal.current = text;
    setGoal(text);
  }

  function queueVoiceChunk() {
    const samples = voiceSamplesRef.current.splice(0);
    const sampleRate = voiceSampleRateRef.current;
    if (!sampleRate || samples.reduce((total, chunk) => total + chunk.length, 0) < sampleRate / 2) return;
    const blob = encodePcmWav(samples, sampleRate);
    voiceQueueRef.current = voiceQueueRef.current.then(async () => {
      const form = new FormData();
      form.append("file", blob, "voice.wav");
      try {
        const res = await fetch(`${API_BASE}/api/audio/transcribe`, { method: "POST", body: form });
        const data = (await res.json().catch(() => ({}))) as { text?: string; detail?: string; provider?: string };
        if (!res.ok) throw new Error(data.detail || `Transcription failed (${res.status}).`);
        const transcript = (data.text || "").trim();
        if (!transcript) return;
        voiceTranscriptRef.current = [voiceTranscriptRef.current, transcript].filter(Boolean).join(" ");
        const base = voiceBaseGoalRef.current;
        updateGoal(`${base}${base && voiceTranscriptRef.current ? " " : ""}${voiceTranscriptRef.current}`);
        setVoiceMessage(data.provider === "faster-whisper"
          ? "Listening · live transcript from local Whisper."
          : `Listening · live transcript via ${data.provider || "speech recognition"}; audio is sent to that provider.`);
      } catch (error) {
        voiceHadErrorRef.current = true;
        const message = error instanceof Error ? error.message : "Transcription failed. Please try again.";
        setVoiceMessage(message);
      }
    });
  }

  async function stopVoiceInput() {
    if (voiceIntervalRef.current !== null) {
      window.clearInterval(voiceIntervalRef.current);
      voiceIntervalRef.current = null;
    }
    voiceProcessorRef.current?.disconnect();
    voiceSourceRef.current?.disconnect();
    voiceProcessorRef.current = null;
    voiceSourceRef.current = null;
    voiceStreamRef.current?.getTracks().forEach((track) => track.stop());
    voiceStreamRef.current = null;
    setVoiceListening(false);
    queueVoiceChunk();
    setVoiceTranscribing(true);
    setVoiceMessage("Finishing the last transcription…");
    await voiceQueueRef.current;
    const context = voiceAudioContextRef.current;
    voiceAudioContextRef.current = null;
    if (context && context.state !== "closed") await context.close().catch(() => undefined);
    setVoiceTranscribing(false);
    if (!voiceTranscriptRef.current && !voiceHadErrorRef.current) {
      setVoiceMessage("No speech was recognized. Try speaking closer to the microphone.");
    }
  }

  async function startVoiceInput() {
    if (!navigator.mediaDevices?.getUserMedia || typeof AudioContext === "undefined") {
      setVoiceMessage("Voice input is unavailable in this browser. Try the desktop app or a modern browser over HTTPS/localhost.");
      return;
    }
    let stream: MediaStream | null = null;
    let context: AudioContext | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      context = new AudioContext();
      if (context.state === "suspended") await context.resume();
      if (!context.createScriptProcessor) throw new Error("Audio capture is unavailable in this browser.");
      const source = context.createMediaStreamSource(stream);
      const processor = context.createScriptProcessor(4096, 1, 1);
      voiceBaseGoalRef.current = latestGoal.current.trimEnd();
      voiceTranscriptRef.current = "";
      voiceHadErrorRef.current = false;
      voiceSamplesRef.current = [];
      voiceQueueRef.current = Promise.resolve();
      voiceSampleRateRef.current = context.sampleRate;
      processor.onaudioprocess = (event) => {
        const input = event.inputBuffer.getChannelData(0);
        voiceSamplesRef.current.push(new Float32Array(input));
        event.outputBuffer.getChannelData(0).fill(0);
      };
      source.connect(processor);
      processor.connect(context.destination);
      voiceStreamRef.current = stream;
      voiceAudioContextRef.current = context;
      voiceSourceRef.current = source;
      voiceProcessorRef.current = processor;
      voiceIntervalRef.current = window.setInterval(queueVoiceChunk, 5000);
      setVoiceMessage("Listening · transcript appears here as you speak. Audio is sent in short segments for transcription.");
      setVoiceListening(true);
    } catch (error) {
      stream?.getTracks().forEach((track) => track.stop());
      voiceStreamRef.current = null;
      if (context && context.state !== "closed") await context.close().catch(() => undefined);
      voiceAudioContextRef.current = null;
      const name = error instanceof DOMException ? error.name : "";
      setVoiceMessage(name === "NotAllowedError" || name === "SecurityError"
        ? "Microphone access was blocked. Allow microphone access for Trussium in your browser or system settings."
        : error instanceof Error ? error.message : "Could not start the microphone. Check that a microphone is connected and try again.");
    }
  }

  useEffect(() => {
    // Queued text returns as a draft in its original scope, never as an
    // automatic run or a replacement for text the user is still typing.
    if (submissionPhase.current !== "idle" || latestGoal.current.trim()) return;
    const next = queuedMessages.find((message) => message.scope === composerScope);
    if (!next) return;
    setQueuedMessages((messages) => messages.filter((message) => message !== next));
    updateGoal(next.text);
  }, [composerScope, goal, isRunActive, isSubmitting, queuedMessages]);

  const [authStatus, setAuthStatus] = useState<{ signed_in: boolean; email: string | null; plan: string | null; cloud_url: string; auth_error?: string; credential_storage?: string }>({
    signed_in: false,
    email: null,
    plan: null,
    cloud_url: "https://trussiumhq.com",
  });
  const [cloudTokenInput, setCloudTokenInput] = useState("");
  const [cloudEmailInput, setCloudEmailInput] = useState("");

  useEffect(() => {
    void fetch(`${API_BASE}/api/auth/status`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d) setAuthStatus(d);
      })
      .catch(() => {});
  }, []);
  useEffect(() => {
    if (settingsOpen && settingsSection === "fleet") {
      void refreshFleetNodes();
      if (authStatus.signed_in) {
        void refreshCloudSandboxes();
      } else {
        setCloudSandboxes([]);
        setCloudSandboxError("");
      }
      void refreshGithubConnector();
    } else if (settingsOpen && settingsSection === "providers") {
      void refreshGithubConnector();
    }
  }, [settingsOpen, settingsSection, authStatus.signed_in]);

  const [showTelemetryPopover, setShowTelemetryPopover] = useState(false);
  const [telemetry, setTelemetry] = useState<ProviderTelemetry | null>(null);

  useEffect(() => {
    let cancelled = false;
    const loadTelemetry = async () => {
      try {
        const res = await fetch(`${API_BASE}/api/telemetry/providers`);
        if (res.ok && !cancelled) {
          const data: unknown = await res.json();
          if (!cancelled) setTelemetry(decodeProviderTelemetry(data));
        }
      } catch {
        // ignore transient polling errors
      }
    };
    void loadTelemetry();
    const id = setInterval(() => void loadTelemetry(), 10000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      disposeRunStream.current?.();
    };
  }, []);

  useEffect(() => {
    if (!activeSessionId) {
      setCachedRunSteps(null);
      return;
    }
    const cache = observedRunStepCache.current;
    const saved = readObservedRunStepCache(activeSessionId, cache.get(activeSessionId));
    rememberObservedRunStepCache(cache, activeSessionId, saved);
    setCachedRunSteps({ scope: composerScope, runs: saved.runs });
  }, [activeSessionId, composerScope]);

  const [themeMode, setThemeMode] = useState<"system" | "light" | "dark">(() => {
    const saved = typeof window !== "undefined" ? localStorage.getItem("trussium_theme_mode") : null;
    return saved === "light" || saved === "dark" ? saved : "system";
  });
  const [systemIsLight, setSystemIsLight] = useState<boolean>(() =>
    typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: light)").matches
  );
  const isLight = themeMode === "system" ? systemIsLight : themeMode === "light";
  const fleetMutedText = isLight ? "#475569" : "#94a3b8";

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const onChange = (e: MediaQueryListEvent) => setSystemIsLight(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [modelCapabilities, setModelCapabilities] = useState<Record<string, { chat?: boolean; code?: boolean; vision?: boolean; image_generation?: boolean; audio_stt?: boolean }>>({});
  const [savedNotice, setSavedNotice] = useState(false);

  const [newName, setNewName] = useState("");
  const [newPath, setNewPath] = useState("");
  const [newFolders, setNewFolders] = useState<string[]>([]);
  const [newTarget, setNewTarget] = useState<Target>("local");
  const [newCodingModel, setNewCodingModel] = useState<string>("");
  const [newVisionModel, setNewVisionModel] = useState<string>("");

  useEffect(() => {
    void refreshData();
  }, []);

  useEffect(() => {
    if (activeSessionId) void fetchSessionMessages(activeSessionId);
  }, [activeSessionId]);

  useEffect(() => {
    if (!liveStream) return;
    const wsBase = API_BASE
      ? API_BASE.replace(/^http/, "ws")
      : `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}`;
    const nodeQuery = selectedFleetNodeId ? `?node_id=${encodeURIComponent(selectedFleetNodeId)}` : "";
    const ws = new WebSocket(`${wsBase}/api/browser/stream${nodeQuery}`);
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
  }, [liveStream, selectedFleetNodeId]);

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
      const modData = (await modRes.json()) as { models?: string[]; model_context_limits?: Record<string, unknown>; model_capabilities?: Record<string, { chat?: boolean; code?: boolean; vision?: boolean; image_generation?: boolean; audio_stt?: boolean }> };
      setAvailableModels(modData.models ?? []);
      setModelCapabilities(modData.model_capabilities ?? {});
      // Provider discovery can add models after the local model allow-list was
      // saved. Keep newly discovered Cloudflare models selectable instead of
      // silently hiding them behind that stale allow-list.
      const discoveredCloudflare = (modData.models ?? []).filter((model) => model.startsWith("@cf/"));
      if (discoveredCloudflare.length > 0) {
        setEnabledModels((current) => {
          if (!current) return current;
          const next = Array.from(new Set([...current, ...discoveredCloudflare]));
          if (next.length !== current.length) localStorage.setItem("trussium_enabled_models", JSON.stringify(next));
          return next;
        });
      }
      const limits = new Map<string, number>();
      for (const [model, value] of Object.entries(modData.model_context_limits ?? {})) {
        const limit = tokenCount(value);
        if (limit !== undefined) limits.set(model, limit);
      }
      setModelContextLimits(limits);
    }
    if (sessRes.ok) {
      const sessData = (await sessRes.json()) as SessionRecord[];
      setSessions(sessData);
      const routedSession = sessData.find((session) => session.id === activeSessionId);
      if (routedSession?.project_id) setActiveProjectId(routedSession.project_id);
      if (sessData.length > 0 && !activeSessionId) {
        setActiveSessionId(sessData[0].id);
      }
    }
    setProjects(projData);
    setSettings(setData);
    setPendingSecretClears([]);
    if (projData.length > 0 && !activeProjectId) {
      setActiveProjectId(projData[0].id);
    }
  }

  async function fetchSessionMessages(sessionId: string) {
    if (sessionRead.current.sessionId !== sessionId) return;
    const generation = sessionRead.current.generation + 1;
    sessionRead.current = { sessionId, generation };
    try {
      const res = await fetch(`${API_BASE}/api/sessions/${encodeURIComponent(sessionId)}/messages`);
      if (!res.ok) return;
      const messages: unknown = await res.json();
      // The same conversation can be selected again while its older read is still pending.
      if (!mounted.current || sessionRead.current.sessionId !== sessionId || sessionRead.current.generation !== generation) return;
      if (Array.isArray(messages)) {
        const scopedMessages: SessionMessage[] = messages.filter((message) => message?.session_id === sessionId);
        setSessionTranscript({ sessionId, messages: scopedMessages });
        setAcceptedPrompts((current) => {
          const unpersisted = current.filter((prompt) => !scopedMessages.some((message) => isPersistedPrompt(message, prompt)));
          return unpersisted.length === current.length ? current : unpersisted;
        });
      }
    } catch {
      // A failed refresh must not clear the conversation's most recent transcript.
    }
  }

  async function createSession(titleOverride?: string) {
    const title = (titleOverride ?? newConversationName).trim();
    if (!title) return;
    const res = await fetch(`${API_BASE}/api/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        project_id: activeProjectId || null,
        title,
      }),
    });
    if (res.ok) {
      const created = (await res.json()) as SessionRecord;
      setSessions((prev) => [created, ...prev]);
      setActiveSessionId(created.id);
      setNewConversationName("");
      setNewConversationOpen(false);
    }
  }

  async function renameActiveSession(sessionId = activeSessionId) {
    if (!sessionId) return;
    const current = sessions.find((s) => s.id === sessionId);
    const nextTitle = window.prompt("Rename conversation:", current?.title || "");
    if (!nextTitle || !nextTitle.trim()) return;
    const res = await fetch(`${API_BASE}/api/sessions/${sessionId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: nextTitle.trim() }),
    });
    if (res.ok) {
      const updated = (await res.json()) as SessionRecord;
      setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    }
  }

  async function updateSessionArchive(sessionId: string, archived: boolean) {
    const session = sessions.find((item) => item.id === sessionId);
    if (!session) return;
    const res = await fetch(`${API_BASE}/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ archived }),
    });
    if (!res.ok) return;
    const updated = (await res.json()) as SessionRecord;
    setSessions((prev) => prev.map((item) => item.id === updated.id ? updated : item));
    if (archived && activeSessionId === sessionId) setActiveSessionId("");
  }

  async function deleteSession(sessionId: string) {
    const session = sessions.find((item) => item.id === sessionId);
    if (!session || !window.confirm(`Permanently delete “${session.title}” and its messages?`)) return;
    const res = await fetch(`${API_BASE}/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
    if (!res.ok) return;
    setSessions((prev) => prev.filter((item) => item.id !== sessionId));
    if (activeSessionId === sessionId) setActiveSessionId("");
  }

  async function exportActiveSession() {
    if (!activeSessionId) return;
    const res = await fetch(`${API_BASE}/api/sessions/${activeSessionId}/export?format=markdown`);
    if (!res.ok) return;
    const data = (await res.json()) as { title: string; markdown: string };
    const blob = new Blob([data.markdown], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${data.title.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "session"}.md`;
    a.click();
    URL.revokeObjectURL(url);
  }

  useEffect(() => {
    setSessionSyncNotice(null);
  }, [activeSessionId]);

  useEffect(() => {
    if (settingsOpen && settingsSection === "general") {
      void refreshSkills();
    }
  }, [settingsOpen, settingsSection, activeProjectId]);

  async function refreshSkills(projectId = activeProjectId) {
    setSkillsBusy(true);
    setSkillsError(null);
    try {
      const qs = projectId ? `?project_id=${encodeURIComponent(projectId)}` : "";
      const res = await fetch(`${API_BASE}/api/skills${qs}`);
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          setSkillsError("Sign in or check access to view skills.");
        } else {
          setSkillsError(`Failed to load skills (${res.status})`);
        }
        return;
      }
      const data = (await res.json()) as { skills?: SkillTrustRecord[] };
      setSkills(Array.isArray(data.skills) ? data.skills : []);
    } catch (err) {
      setSkillsError(err instanceof Error ? err.message : "Failed to load skills");
    } finally {
      setSkillsBusy(false);
    }
  }

  async function trustSkill(skill: SkillTrustRecord) {
    setSkillsError(null);
    try {
      const res = await fetch(`${API_BASE}/api/skills/${encodeURIComponent(skill.name)}/trust`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sha256: skill.sha256,
          project_id: activeProjectId || null,
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { detail?: string };
        setSkillsError(body.detail || `Failed to trust skill (${res.status})`);
        return;
      }
      await refreshSkills();
    } catch (err) {
      setSkillsError(err instanceof Error ? err.message : "Failed to trust skill");
    }
  }

  async function revokeSkillTrust(name: string) {
    setSkillsError(null);
    try {
      const res = await fetch(`${API_BASE}/api/skills/${encodeURIComponent(name)}/trust`, {
        method: "DELETE",
      });
      if (!res.ok) {
        setSkillsError(`Failed to revoke skill trust (${res.status})`);
        return;
      }
      await refreshSkills();
    } catch (err) {
      setSkillsError(err instanceof Error ? err.message : "Failed to revoke skill trust");
    }
  }

  async function syncActiveSession(overrideVersion?: number) {
    if (!activeSessionId) return;
    setSessionSyncBusy(true);
    setSessionSyncNotice(null);
    const versionToSend = overrideVersion ?? (sessionSyncVersions[activeSessionId] ?? 0);
    try {
      const res = await fetch(
        `${API_BASE}/api/cloud/sessions/${encodeURIComponent(activeSessionId)}/sync`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            opt_in: true,
            version: versionToSend,
            workspace_id: activeProjectId || null,
          }),
        },
      );
      const body = (await res.json().catch(() => ({}))) as {
        detail?: string;
        current_version?: number;
        session?: { version?: number };
      };
      if (res.status === 409) {
        const serverVer = typeof body.current_version === "number" ? body.current_version : undefined;
        setSessionSyncNotice({
          type: "conflict",
          message: `Sync conflict (409)${serverVer !== undefined ? `: server at v${serverVer}` : ""}`,
          currentVersion: serverVer,
        });
        return;
      }
      if (!res.ok) {
        setSessionSyncNotice({
          type: "error",
          message: body.detail || `Sync failed (${res.status})`,
        });
        return;
      }
      const nextVersion =
        typeof body.session?.version === "number" ? body.session.version : versionToSend + 1;
      setSessionSyncVersions((prev) => ({ ...prev, [activeSessionId]: nextVersion }));
      setSessionSyncNotice({
        type: "synced",
        message: `Synced v${nextVersion}`,
      });
    } catch (err) {
      setSessionSyncNotice({
        type: "error",
        message: err instanceof Error ? err.message : "Sync failed",
      });
    } finally {
      setSessionSyncBusy(false);
    }
  }

  async function forkActiveSession() {
    if (!activeSessionId) return;
    const res = await fetch(`${API_BASE}/api/sessions/${activeSessionId}/fork`, {
      method: "POST",
    });
    if (!res.ok) return;
    const forked = (await res.json()) as (typeof sessions)[number];
    setSessions((prev) => [forked, ...prev]);
    setActiveSessionId(forked.id);
    setRunStatus("Idle");
  }

  async function browseFolder() {
    if (!isTauri) return;
    const selected = await openDialog({ directory: true, multiple: true, title: "Select Project Folders" });
    const picked = Array.isArray(selected) ? selected : typeof selected === "string" ? [selected] : [];
    const cleaned = picked.map((p) => p.trim()).filter(Boolean);
    if (cleaned.length > 0) {
      if (!newPath.trim()) {
        setNewPath(cleaned[0]);
      }
      setNewFolders((prev) => Array.from(new Set([...prev, ...cleaned])));
    }
  }

  async function createProject() {
    const primaryPath = newPath.trim() || newFolders[0] || "";
    if (!newName.trim() || !primaryPath) return;
    const extraFolders = newFolders.filter((f) => f !== primaryPath);
    const res = await fetch(`${API_BASE}/api/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: newName,
        folder_path: primaryPath,
        folders: extraFolders,
        target: newTarget,
        coding_model: newCodingModel || null,
        vision_model: newVisionModel || null,
      }),
    });
    if (res.ok) {
      setNewFolders([]);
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
    const payload = { ...settings, clear_secret_fields: pendingSecretClears };
    // Secret values are write-only. Empty inputs mean “keep the saved value”; a
    // deliberate clear is sent separately so a blank field cannot erase a key.
    for (const key of ["mcp_sandbox_token", "gemini_api_key", "openai_api_key", "anthropic_api_key", "cf_api_token"] as const) {
      if (!payload[key]) delete payload[key];
    }
    const res = await fetch(`${API_BASE}/api/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      setSettings((await res.json()) as Settings);
      setPendingSecretClears([]);
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 1800);
    }
  }

  function clearSecretSetting(key: string) {
    if (!settings) return;
    const clear = new Set(pendingSecretClears);
    clear.add(key);
    setSettings({ ...settings, [key]: "" });
    setPendingSecretClears([...clear]);
  }

  function setSecretSetting(key: string, value: string) {
    if (!settings) return;
    setSettings({ ...settings, [key]: value });
    setPendingSecretClears((current) => current.filter((field) => field !== key));
  }

  async function verifyModelSetup() {
    setSetupVerifyBusy(true);
    setSetupVerifyError(null);
    try {
      const res = await fetch(`${API_BASE}/api/setup/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: settings?.coding_model ?? undefined,
          runtime_url: settings?.trussium_url ?? undefined,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as Partial<SetupVerifyResult> & { detail?: string };
      if (!res.ok) {
        setSetupVerifyResult(null);
        setSetupVerifyError(data?.error || (typeof data?.detail === "string" ? data.detail : `Verification failed (HTTP ${res.status}).`));
        return;
      }
      setSetupVerifyResult(data as SetupVerifyResult);
    } catch (err) {
      setSetupVerifyResult(null);
      setSetupVerifyError(err instanceof Error ? err.message : "Failed to verify model setup.");
    } finally {
      setSetupVerifyBusy(false);
    }
  }

  async function fetchRunCheckpoints(targetRunId: string) {
    try {
      const res = await fetch(`${API_BASE}/api/runs/${encodeURIComponent(targetRunId)}/checkpoints`);
      if (!res.ok) return;
      const data: unknown = await res.json();
      if (!mounted.current || !Array.isArray(data)) return;
      setRunCheckpoints((prev) => ({ ...prev, [targetRunId]: data as RunFileCheckpointInfo[] }));
    } catch {
      // Ignore checkpoint lookup failures so transcript rendering stays resilient.
    }
  }

  async function undoRunEdits(targetRunId: string, force = false) {
    setRunUndoState((prev) => ({
      ...prev,
      [targetRunId]: {
        ...prev[targetRunId],
        busy: true,
        error: undefined,
      },
    }));
    try {
      const res = await fetch(`${API_BASE}/api/runs/${encodeURIComponent(targetRunId)}/undo`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(force ? { force: true } : {}),
      });
      const data = (await res.json().catch(() => ({}))) as {
        restored?: string[];
        deleted?: string[];
        detail?: string;
        conflicts?: string[];
      };
      if (res.status === 409) {
        const pendingPaths = (runCheckpoints[targetRunId] ?? [])
          .filter((cp) => !cp.undone_at)
          .map((cp) => cp.path);
        const conflictFiles = Array.isArray(data.conflicts) && data.conflicts.length > 0
          ? data.conflicts
          : pendingPaths;
        setRunUndoState((prev) => ({
          ...prev,
          [targetRunId]: { busy: false, conflictFiles },
        }));
        return;
      }
      if (!res.ok) {
        setRunUndoState((prev) => ({
          ...prev,
          [targetRunId]: {
            ...prev[targetRunId],
            busy: false,
            error: data.detail || `Undo failed (HTTP ${res.status}).`,
          },
        }));
        return;
      }
      const restoredCount = Array.isArray(data.restored) ? data.restored.length : 0;
      const deletedCount = Array.isArray(data.deleted) ? data.deleted.length : 0;
      const parts: string[] = [];
      if (restoredCount > 0) parts.push(`${restoredCount} ${restoredCount === 1 ? "file" : "files"} restored`);
      if (deletedCount > 0) parts.push(`${deletedCount} ${deletedCount === 1 ? "file" : "files"} deleted`);
      const undoneSummary = parts.length > 0 ? `Undone: ${parts.join(", ")}.` : "Edits undone.";
      const undoneAt = new Date().toISOString();
      setRunCheckpoints((prev) => ({
        ...prev,
        [targetRunId]: (prev[targetRunId] ?? []).map((cp) => ({ ...cp, undone_at: cp.undone_at ?? undoneAt })),
      }));
      setRunUndoState((prev) => ({
        ...prev,
        [targetRunId]: { busy: false, undoneSummary },
      }));
    } catch (err) {
      setRunUndoState((prev) => ({
        ...prev,
        [targetRunId]: {
          ...prev[targetRunId],
          busy: false,
          error: err instanceof Error ? err.message : "Failed to undo run edits.",
        },
      }));
    }
  }

  async function changeComposerApprovalMode(nextMode: string) {
    if (!settings || nextMode === settings.approval_mode) return;
    const previous = settings;
    const updated = { ...settings, approval_mode: nextMode };
    setSettings(updated);
    try {
      const res = await fetch(`${API_BASE}/api/settings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approval_mode: nextMode }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setSettings((await res.json()) as Settings);
      setSubmissionMessage(null);
    } catch {
      setSettings(previous);
      setSubmissionMessage("Could not save the approval mode. The previous setting was restored.");
    }
  }

  function submitComposer(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const draft = latestGoal.current;
    if (!draft.trim() || submissionPhase.current === "starting") return;
    if (submissionPhase.current === "active") {
      setQueuedMessages((messages) => [...messages, { scope: composerScope, text: draft }]);
      updateGoal("");
      return;
    }
    void startRun(draft, composerScope);
  }

  async function startRun(draft: string, scope: string) {
    // Acquire immediately, before React renders the disabled submit button.
    submissionPhase.current = "starting";
    setIsSubmitting(true);
    setSubmissionMessage(null);

    const submittedGoal = draft.trim();
    if (submittedGoal.toLowerCase().startsWith("/goal")) {
      const goalText = submittedGoal.slice(5).trim();
      if (goalText) {
        setActiveGoal({ text: goalText, status: "running", elapsedMs: 0 });
      }
      updateGoal("");
      if (!goalText) return;
    }
    const activeImageModel = workspaceModel || activeProject?.coding_model || settings?.coding_model || "";
    const isCloudflareImageModel = Boolean(
      activeImageModel.startsWith("@cf/")
      && (
        modelCapabilities[activeImageModel]?.image_generation
        || /flux|phoenix|lucid|stable-diffusion|image/i.test(activeImageModel)
      )
    );
    if (isCloudflareImageModel) {
      const acceptedRunId = `cf-img-${Date.now()}`;
      const runStartedAt = performance.now();
      submissionPhase.current = "active";
      setIsSubmitting(false);
      setIsRunActive(true);
      setRunTiming({ runId: acceptedRunId, startedAt: runStartedAt, elapsedMs: 0 });
      setLiveRunSteps({ scope, sessionId: activeSessionId, runId: acceptedRunId, events: [] });
      setRunStatus("Running...");
      setRunId(acceptedRunId);
      if (activeSessionId) {
        const optimistic: AcceptedConversationPrompt = {
          id: nextPromptDisplayId.current--,
          scope,
          session_id: activeSessionId,
          run_id: acceptedRunId,
          role: "user",
          content: submittedGoal,
          created_at: new Date().toISOString(),
        };
        setAcceptedPrompts((current) => [
          ...current.filter((prompt) => prompt.session_id !== activeSessionId || prompt.run_id !== acceptedRunId),
          optimistic,
        ].slice(-maxAcceptedConversationPrompts));
      }
      if (visibleComposerScope.current === scope && latestGoal.current === draft) {
        updateGoal("");
      }
      try {
        const imgRes = await fetch(`${API_BASE}/api/image/generate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            prompt: submittedGoal,
            model: activeImageModel,
            session_id: activeSessionId || null,
            project_id: activeProjectId || null,
          }),
        });
        if (!mounted.current) return;
        if (!imgRes.ok) {
          const errBody = await imgRes.json().catch(() => ({}));
          const detail = typeof errBody?.detail === "string" ? errBody.detail : `HTTP ${imgRes.status}`;
          setSubmissionMessage(`Image generation failed (${detail}).`);
          setRunStatus("Error");
          setIsRunActive(false);
          submissionPhase.current = "idle";
          return;
        }
        const imgData = (await imgRes.json()) as { session_id?: string };
        const targetSessionId = imgData.session_id || activeSessionId;
        if (targetSessionId && targetSessionId !== activeSessionId) {
          setActiveSessionId(targetSessionId);
        }
        if (targetSessionId) {
          const msgRes = await fetch(`${API_BASE}/api/sessions/${encodeURIComponent(targetSessionId)}/messages`);
          if (msgRes.ok) {
            const rows = (await msgRes.json()) as SessionMessage[];
            setSessionTranscript({ sessionId: targetSessionId, messages: rows });
          }
        }
        setRunStatus("Finished");
      } catch {
        if (mounted.current) {
          setSubmissionMessage("Image generation request failed. Check Cloudflare Workers AI credentials.");
          setRunStatus("Error");
        }
      } finally {
        if (mounted.current) {
          setIsRunActive(false);
          submissionPhase.current = "idle";
        }
      }
      return;
    }

    let acceptedRunId: string;
    try {
      const res = await fetch(`${API_BASE}/api/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          goal: submittedGoal,
          project_id: activeProjectId || null,
          target: selectedTarget,
          // Cloud mode is a matched hosted Runtime + hosted MCP pair. A
          // selected LAN worker is only an execution target for Local mode.
          node_id: selectedTarget === "local" ? (selectedFleetNodeId || null) : null,
          session_id: activeSessionId || null,
          coding_model: workspaceModel || null,
          vision_model: workspaceModel || null,
          max_steps: selectedTarget === "cloud" ? 12 : 50,
          reasoning_effort: reasoningSupported ? reasoningEffort : "auto",
        }),
      });
      if (!mounted.current) return;
      if (!res.ok) {
        setSubmissionMessage(
          res.status >= 500
            ? `Could not confirm whether the run started (HTTP ${res.status}). Check before retrying. Your draft was kept.`
            : `The run request was rejected (HTTP ${res.status}). Your draft was kept.`,
        );
        submissionPhase.current = "idle";
        return;
      }
      const run = (await res.json()) as { id?: unknown };
      if (typeof run.id !== "string" || !run.id) throw new Error("Missing run ID");
      acceptedRunId = run.id;
    } catch {
      if (mounted.current) {
        setSubmissionMessage("Could not confirm whether the run started. Check before retrying. Your draft was kept.");
        submissionPhase.current = "idle";
      }
      return;
    } finally {
      if (mounted.current) setIsSubmitting(false);
    }

    if (!mounted.current) return;
    submissionPhase.current = "active";
    setIsRunActive(true);
    const runStartedAt = performance.now();
    setRunTiming({ runId: acceptedRunId, startedAt: runStartedAt, elapsedMs: 0 });
    const acceptedOwner = { scope, sessionId: activeSessionId, runId: acceptedRunId };
    setLiveRunSteps({ ...acceptedOwner, events: [] });
    if (activeSessionId) {
      // Negative, UI-only IDs cannot collide with saved rows or another prompt accepted in the same clock tick.
      const optimistic: AcceptedConversationPrompt = {
        id: nextPromptDisplayId.current--,
        scope,
        session_id: activeSessionId,
        run_id: acceptedRunId,
        role: "user",
        content: submittedGoal,
        created_at: new Date().toISOString(),
      };
      setAcceptedPrompts((current) => [
        ...current.filter((prompt) => prompt.session_id !== activeSessionId || prompt.run_id !== acceptedRunId),
        optimistic,
      ].slice(-maxAcceptedConversationPrompts));
    }
    if (visibleComposerScope.current === scope) {
      if (latestGoal.current === draft) updateGoal("");
      // A read started before acceptance cannot include this optimistic prompt.
      // The post-run refresh starts a new generation after the server has saved it.
      const read = sessionRead.current;
      if (activeSessionId && read.sessionId === activeSessionId) {
        sessionRead.current = { sessionId: activeSessionId, generation: read.generation + 1 };
      }
      if (!activeSessionId) {
        setSessionTranscript((current) => ({
          sessionId: activeSessionId,
          messages: [
            ...(current?.sessionId === activeSessionId ? current.messages : []),
            {
              id: Date.now(),
              session_id: activeSessionId,
              role: "user",
              content: submittedGoal,
              created_at: new Date().toISOString(),
            },
          ],
        }));
      }
    }
    setPendingApproval(null);
    setPreviewSrc(null);
    setLiveModels({});
    setRunContext(null);
    setSubagents({});
    setIsPaused(false);
    setRunStatus("Running...");
    setRunId(acceptedRunId);
    setOneOffResult(activeSessionId ? null : { runId: acceptedRunId, scope, outcome: null });

    const es = new EventSource(`${API_BASE}/api/runs/${encodeURIComponent(acceptedRunId)}/events`);
    // Publish display events together rather than rendering and persisting
    // the full transcript for each incoming SSE message. Approval, preview,
    // and run-status handling below still happens on delivery.
    let bufferedEvents: Array<RunEvent & { _ts: number }> = [];
    let savedRunEvents: RunEvent[] = [];
    let displayFrame: number | null = null;
    let displayTimer: number | null = null;
    let streamOpen = true;
    let workerReportedCancellation = false;
    let updatesInterrupted = false;
    let interruptionToPublish = false;
    function flushDisplayEvents(publish: boolean) {
      if (displayFrame !== null) window.cancelAnimationFrame(displayFrame);
      if (displayTimer !== null) window.clearTimeout(displayTimer);
      displayFrame = null;
      displayTimer = null;
      if (bufferedEvents.length === 0 && !interruptionToPublish) return;
      if (bufferedEvents.length > 0) {
        savedRunEvents = [...savedRunEvents, ...bufferedEvents];
        bufferedEvents = [];
      }
      interruptionToPublish = false;
      // Write to the session that accepted the run, not the session
      // currently selected when a delayed frame publishes its events.
      if (acceptedOwner.sessionId) {
        const sessionId = acceptedOwner.sessionId;
        const cache = observedRunStepCache.current;
        const previous = readObservedRunStepCache(sessionId, cache.get(sessionId));
        const update = updateRunStepHistory(previous.runs, {
          ...acceptedOwner, events: savedRunEvents, updatesInterrupted,
        });
        if (update) {
          let raw = previous.raw;
          try {
            if (raw !== update.encoded) localStorage.setItem(`trussium_steps_${sessionId}`, update.encoded);
            raw = update.encoded;
          } catch {
            // Quota and browser storage policy do not prevent on-screen updates.
          }
          rememberObservedRunStepCache(cache, sessionId, { raw, runs: update.runs });
          if (publish && mounted.current && visibleComposerScope.current === scope) {
            setCachedRunSteps({ scope, runs: update.runs });
          }
        }
      }
      if (publish && mounted.current) {
        const observed = savedRunEvents;
        const interrupted = updatesInterrupted;
        setLiveRunSteps((current) => current?.runId === acceptedOwner.runId && current.scope === scope
          ? { ...acceptedOwner, events: observed, updatesInterrupted: interrupted }
          : current);
      }
    }
    function queueDisplayEvent(ev: RunEvent) {
      bufferedEvents.push({ ...ev, _ts: Date.now() });
      if (displayFrame !== null || displayTimer !== null) return;
      displayFrame = window.requestAnimationFrame(() => flushDisplayEvents(true));
      // A timer also allows progress when a background tab is not painting.
      displayTimer = window.setTimeout(() => flushDisplayEvents(true), 50);
    }
    function closeDisplayStream(publish: boolean) {
      if (!streamOpen) return;
      streamOpen = false;
      es.close();
      flushDisplayEvents(publish);
      window.removeEventListener("pagehide", handlePageHide);
      if (disposeRunStream.current === disposeStream) disposeRunStream.current = null;
    }
    const disposeStream = () => closeDisplayStream(false);
    function handlePageHide(event: PageTransitionEvent) {
      if (event.persisted) flushDisplayEvents(true);
      else disposeStream();
    }
    disposeRunStream.current = disposeStream;
    window.addEventListener("pagehide", handlePageHide);
    es.onopen = () => { if (streamOpen) setSubmissionMessage(null); };
    es.onerror = () => {
      if (!streamOpen) return;
      setSubmissionMessage("Run updates disconnected. The run may still be active.");
      // A connection can reopen without recovering steps published during the gap.
      if (!updatesInterrupted) {
        updatesInterrupted = true;
        interruptionToPublish = true;
        flushDisplayEvents(true);
      }
    };
    es.onmessage = (msg) => {
      if (!streamOpen) return;
      const ev = JSON.parse(msg.data) as RunEvent;
      if (!activeSessionId && ev.type !== "cancelled") {
        const outcome = outcomeFromRunEvent(ev);
        if (outcome) {
          setOneOffResult((current) =>
            current?.runId === acceptedRunId && !current.outcome ? { ...current, outcome } : current,
          );
        }
      }
      queueDisplayEvent(ev);
      if (ev.subagent_id && ev.type !== "model_attempt") {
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
      if (ev.agent && !ev.subagent_id && ev.type !== "model_attempt") {
        setActiveAgent(ev.agent);
        const model = ev.model;
        if (typeof model === "string" && model.trim()) {
          setLiveModels((prev) => ({ ...prev, [ev.agent as string]: model }));
          if (ev.type === "model_context") {
            setRunContext({
              scope, model,
              contextLimit: tokenCount(ev.context_limit),
              inputTokens: tokenCount(ev.input_tokens, 0),
            });
          } else if (ev.type === "step_started" || ev.type === "model_switched") {
            // A newly selected model invalidates the previous sample.
            // Tool and outcome events may still carry a request alias,
            // so those events must not overwrite a completed-call sample.
            setRunContext((prev) =>
              prev?.scope === scope && prev.model === model ? prev : { scope, model },
            );
          }
        } else if (ev.type === "model_context") {
          // The latest completed call did not identify its model. Do not
          // present the previous call's count as a sample for this one.
          setRunContext(null);
        }
      }
      if (ev.type === "approval_required" && ev.tool) {
        setPendingApproval({ tool: ev.tool, arguments: ev.arguments ?? {}, node_name: typeof ev.node_name === "string" ? ev.node_name : undefined });
        setRunStatus("Waiting for approval");
      } else if (ev.type === "tool_executed") {
        const args = ev.arguments ?? {};
        const x = typeof args.x === "number" ? args.x : null;
        const y = typeof args.y === "number" ? args.y : null;
        if (ev.tool === "browser_click_at" && x !== null && y !== null) {
          const image = browserPreviewRef.current;
          const width = image?.naturalWidth || 1280;
          const height = image?.naturalHeight || 800;
          setAiBrowserPointer({ xPct: Math.max(0, Math.min(100, x / width * 100)), yPct: Math.max(0, Math.min(100, y / height * 100)), id: Date.now() });
          logBrowserAction(`AI clicked at (${Math.round(x)}, ${Math.round(y)})`);
        } else if (ev.tool === "browser_click") {
          logBrowserAction(`AI clicked ${typeof args.selector === "string" ? args.selector : "an element"}`);
        }
        if (ev.tool === "desktop_click" && x !== null && y !== null) {
          const image = desktopPreviewRef.current;
          const width = image?.naturalWidth || 1280;
          const height = image?.naturalHeight || 800;
          setAiDesktopPointer({ xPct: Math.max(0, Math.min(100, x / width * 100)), yPct: Math.max(0, Math.min(100, y / height * 100)), label: "AI clicked", id: Date.now() });
        }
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
      } else if (ev.type === "cancelled" && !ev.subagent_id) {
        // Neither acknowledgement nor a worker exit report means the stream is done.
        workerReportedCancellation ||= workerReportedStop(ev);
        updateStopRequest({ runId: acceptedRunId, phase: "acknowledged" });
        setPendingApproval(null);
      } else if (ev.type === "max_steps_reached" && !ev.subagent_id) {
        setRunStatus("Step limit reached");
      } else if (ev.type === "error" && !ev.subagent_id) {
        setRunStatus("Error");
      }
    };
    es.addEventListener("done", () => {
      if (!streamOpen) return;
      closeDisplayStream(true);
      const stopWasRequested = latestStopRequest.current?.runId === acceptedRunId;
      updateStopRequest(null);
      if (!activeSessionId) {
        setOneOffResult((current) =>
          current?.runId === acceptedRunId && !current.outcome
            ? { ...current, outcome: { kind: workerReportedCancellation ? "cancelled" : "unavailable" } }
            : current,
        );
      }
      submissionPhase.current = "idle";
      setRunTiming((current) => current?.runId === acceptedRunId
        ? { ...current, elapsedMs: Math.max(0, performance.now() - current.startedAt) }
        : current);
      setIsRunActive(false);
      setSubmissionMessage(null);
      setPendingApproval(null);
      setIsPaused(false);
      setActiveAgent(null);
      setRunStatus((prev) => {
        if (prev === "Completed" || prev === "Step limit reached" || prev === "Error") return prev;
        if (workerReportedCancellation) return "Cancelled";
        if (stopWasRequested) return "Result unavailable";
        return prev === "Running..." ? (activeSessionId ? "Finished" : "Result unavailable") : prev;
      });
      if (activeSessionId && visibleComposerScope.current === scope) {
        void fetchSessionMessages(activeSessionId);
      }
    });
  }

  function updateStopRequest(request: StopRequest | null) {
    latestStopRequest.current = request;
    setStopRequest(request);
  }

  async function requestStop() {
    if (!runId || submissionPhase.current !== "active") return;
    const previous = latestStopRequest.current;
    if (previous?.runId === runId && previous.phase !== "failed") return;
    const request: StopRequest = { runId, phase: "sending" };
    updateStopRequest(request);
    let failureMessage = "Could not confirm the stop request. The run may still be active.";
    try {
      const res = await fetch(`${API_BASE}/api/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" });
      if (res.ok && (await res.json())?.cancelled === true) {
        if (mounted.current && latestStopRequest.current === request) {
          updateStopRequest({ runId, phase: "acknowledged" });
        }
        return;
      }
      if (res.status >= 400 && res.status < 500) {
        failureMessage = `Stop request was rejected (HTTP ${res.status}).`;
      }
    } catch {
      // A lost response is not evidence that the worker did or did not stop.
    }
    if (mounted.current && latestStopRequest.current === request) {
      updateStopRequest({ runId, phase: "failed", message: failureMessage });
    }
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
    if (browserLoading || !browserAvailableOnTarget) return;
    const img = e.currentTarget;
    const rect = img.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const scaleX = (img.naturalWidth || rect.width) / rect.width;
    const scaleY = (img.naturalHeight || rect.height) / rect.height;
    const x = Math.max(0, Math.round((e.clientX - rect.left) * scaleX));
    const y = Math.max(0, Math.round((e.clientY - rect.top) * scaleY));
    setViewportCursor({
      xPct: Math.max(0, Math.min(100, ((e.clientX - rect.left) / rect.width) * 100)),
      yPct: Math.max(0, Math.min(100, ((e.clientY - rect.top) / rect.height) * 100)),
    });
    void callBrowserApi("/api/browser/click", { x, y });
  }

  async function callBrowserApi(path: string, body?: Record<string, unknown>) {
    setBrowserLoading(true);
    setBrowserError(null);
    try {
      const res = await fetch(`${API_BASE}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...(body ?? {}), node_id: selectedFleetNodeId || null, run_id: isRunActive ? runId : null }),
      });
      const text = await res.text();
      let data: { url?: string; image_data?: string; image_media_type?: string; detail?: string } = {};
      try {
        data = text ? (JSON.parse(text) as typeof data) : {};
      } catch {
        data = { detail: res.ok ? "Invalid JSON response" : `Browser service error (${res.status})` };
      }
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

  async function callComputerApi(path: string, body: Record<string, unknown>, onResult?: (data: Record<string, unknown>) => void) {
    setDesktopLoading(true);
    setDesktopError(null);
    try {
      const res = await fetch(`${API_BASE}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, node_id: selectedFleetNodeId || null, run_id: isRunActive ? runId : null }),
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        setDesktopError(typeof data.detail === "string" ? data.detail : `Computer action failed (${res.status})`);
        return;
      }
      onResult?.(data);
    } catch (err) {
      setDesktopError(err instanceof Error ? err.message : "Computer action failed");
    } finally {
      setDesktopLoading(false);
    }
  }

  async function refreshDesktop() {
    await callComputerApi("/api/desktop/screenshot", { max_dim: 1600 }, (data) => {
      if (typeof data.data === "string" && typeof data.media_type === "string") {
        setDesktopPreviewSrc(`data:${data.media_type};base64,${data.data}`);
      }
    });
  }

  async function searchRemoteFiles() {
    if (!filesQuery.trim()) return;
    setFilesLoading(true);
    setFilesError(null);
    setFilesResult(null);
    try {
      const res = await fetch(`${API_BASE}/api/files/search`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: filesQuery, path: filesSearchPath || ".", node_id: selectedFleetNodeId || null, run_id: isRunActive ? runId : null }),
      });
      const data = (await res.json().catch(() => ({}))) as { detail?: string; matches?: Array<{ path: string; line: number; text: string }> };
      if (!res.ok) {
        setFilesError(typeof data.detail === "string" ? data.detail : `File search failed (${res.status})`);
        return;
      }
      setFilesResult(data);
    } catch (err) {
      setFilesError(err instanceof Error ? err.message : "File search failed");
    } finally {
      setFilesLoading(false);
    }
  }

  async function readRemoteFile(path = filesReadPath) {
    if (!path.trim()) return;
    setFilesLoading(true);
    setFilesError(null);
    setFilesResult(null);
    try {
      const res = await fetch(`${API_BASE}/api/files/read`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path, start_line: 1, end_line: 500, node_id: selectedFleetNodeId || null, run_id: isRunActive ? runId : null }),
      });
      const data = (await res.json().catch(() => ({}))) as { detail?: string; path?: string; content?: string; total_lines?: number };
      if (!res.ok) {
        setFilesError(typeof data.detail === "string" ? data.detail : `File read failed (${res.status})`);
        return;
      }
      setFilesReadPath(path);
      setFilesResult(data);
    } catch (err) {
      setFilesError(err instanceof Error ? err.message : "File read failed");
    } finally {
      setFilesLoading(false);
    }
  }

  function handleDesktopViewportClick(e: React.MouseEvent<HTMLImageElement>) {
    if (desktopLoading || !desktopAvailableOnTarget) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const scaleX = (e.currentTarget.naturalWidth || rect.width) / rect.width;
    const scaleY = (e.currentTarget.naturalHeight || rect.height) / rect.height;
    const pointX = Math.max(0, Math.round((e.clientX - rect.left) * scaleX));
    const pointY = Math.max(0, Math.round((e.clientY - rect.top) * scaleY));
    setAiDesktopPointer({ xPct: Math.max(0, Math.min(100, (e.clientX - rect.left) / rect.width * 100)), yPct: Math.max(0, Math.min(100, (e.clientY - rect.top) / rect.height * 100)), label: "You clicked", id: Date.now() });
    void callComputerApi("/api/desktop/click", {
      x: pointX,
      y: pointY,
    }, (data) => {
      if (typeof data.data === "string" && typeof data.media_type === "string") setDesktopPreviewSrc(`data:${data.media_type};base64,${data.data}`);
    });
  }

  const currentStop = stopRequest?.runId === runId ? stopRequest : null;
  const selectedFleetNode = fleetNodes.find((node) => node.node_id === selectedFleetNodeId) ?? null;
  const currentComputerCapabilityStatus = computerCapabilityStatus?.target === selectedFleetNodeId ? computerCapabilityStatus : null;
  const browserAvailableOnTarget = computerCapabilities.includes("browser");
  const desktopAvailableOnTarget = computerCapabilities.includes("desktop");
  const filesAvailableOnTarget = computerCapabilities.includes("files");
  const stopPending = currentStop?.phase === "sending" || currentStop?.phase === "acknowledged";
  const stopStatusLabel = currentStop?.phase === "sending"
    ? "Sending stop request…" : currentStop?.phase === "acknowledged" ? "Stopping…" : null;
  const activeProject = projects.find((p) => p.id === activeProjectId);
  const selectedModel = workspaceModel || activeProject?.coding_model || settings?.coding_model || "auto";
  const modelCapabilityLabel = (model: string) => {
    const caps = modelCapabilities[model];
    if (!caps) return "";
    return [caps.image_generation && "Image", caps.vision && "Vision", caps.chat && "Chat", caps.code && "Code", caps.audio_stt && "Speech"].filter(Boolean).join(" · ");
  };
  const modelCapabilityItems = (model: string) => modelCapabilityLabel(model).split(" · ").filter(Boolean);
  const modelCapabilityMatches = (model: string) => {
    const caps = modelCapabilities[model] ?? {};
    if (modelCapabilityFilter === "all") return true;
    if (modelCapabilityFilter === "local") return !model.startsWith("@") && !/^gemini|^gpt|^claude/i.test(model);
    if (modelCapabilityFilter === "image") return Boolean(caps.image_generation);
    if (modelCapabilityFilter === "vision") return Boolean(caps.vision);
    return Boolean(caps.chat);
  };
  const groupedModelOptions = (() => {
    const configured = enabledModels && enabledModels.length > 0 ? availableModels.filter((m) => enabledModels.includes(m)) : availableModels;
    const visible = configured.filter((m) => m && m !== "auto" && (!modelSearch.trim() || m.toLowerCase().includes(modelSearch.trim().toLowerCase())) && modelCapabilityMatches(m));
    const groups: Record<string, string[]> = { Google: [], Cloudflare: [], Local: [], Other: [] };
    visible.forEach((model) => {
      const group = model.startsWith("@cf/") ? "Cloudflare" : /^gemini/i.test(model) ? "Google" : /^qwen/i.test(model) || (!model.includes("/") && !/^hf\.co\//i.test(model)) ? "Local" : "Other";
      groups[group].push(model);
    });
    return groups;
  })();
  const reasoningSupported = /^(gpt-6|gpt-5|o3|o4|gemini-4-neon|gemini-4-carbon|gemini-3\.5-(flash-lite|pro)|claude-sonnet-5|claude-opus-4)/i.test(selectedModel);
  useEffect(() => {
    if (!reasoningSupported && reasoningEffort !== "auto") setReasoningEffort("auto");
  }, [reasoningSupported, reasoningEffort]);
  const visibleRunContext = isRunActive && runContext?.scope === composerScope ? runContext : null;
  const displayedModel = visibleRunContext?.model ?? selectedModel;
  const contextLimit = visibleRunContext?.contextLimit ?? modelContextLimits.get(displayedModel);
  const runtimeTotals = telemetry?.totals;
  const activeSession = sessions.find((session) => session.id === activeSessionId);
  function selectProject(projectId: string) {
    setActiveProjectId(projectId);
    const projectSession = sessions.find((session) => (session.project_id || "") === projectId);
    setActiveSessionId(projectSession?.id || "");
  }
  const visibleSessions = sessions
    .filter((session) => Boolean(session.archived) === showArchivedSessions)
    .filter((session) => session.title.toLowerCase().includes(sessionFilter.trim().toLowerCase()))
    .slice(0, 12);
  const sessionGroups = Array.from((() => {
    const groups = new Map<string, { key: string; label: string; target?: string; sessions: SessionRecord[] }>();
    for (const project of projects) {
      groups.set(project.id, { key: project.id, label: project.name, target: project.target, sessions: [] });
    }
    for (const session of visibleSessions) {
      const key = session.project_id || "__default__";
      const project = session.project_id ? projects.find((p) => p.id === session.project_id) : undefined;
      const label = session.project_id ? (project?.name || "Unlinked project") : "Default workspace";
      const current = groups.get(key) || { key, label, target: project?.target, sessions: [] as SessionRecord[] };
      current.sessions.push(session);
      groups.set(key, current);
    }
    return groups;
  })().values());
  const workspaceName = activeProject?.name ?? "Default workspace";
  const conversationName = activeSessionId ? activeSession?.title ?? "Selected conversation" : "One-off";
  const savedTarget = executionTargets[composerScope];
  const selectedTarget: Target = savedTarget === "local" || savedTarget === "cloud" || savedTarget === "kubernetes"
    ? savedTarget : activeProject?.target || (executionMode === "auto" ? (authStatus.signed_in ? "cloud" : "local") : executionMode);
  const configuredTarget = selectedTarget === "kubernetes" ? "Kubernetes" : selectedTarget === "cloud" ? "Trussium Cloud" : "Local";
  const usingLocalWhileSignedOut = selectedTarget === "local" && !authStatus.signed_in;
  const cloudNeedsSignIn = selectedTarget === "cloud" && !authStatus.signed_in;
  const approvalMode = approvalModeLabel(settings?.approval_mode);
  const modelName = displayedModel === "auto" ? "Auto (chosen at run time)" : displayedModel;
  const showEmptyWorkbench = events.length === 0 && sessionMessages.length === 0 && !visibleRunActive
    && !(oneOffResult?.scope === composerScope && oneOffResult.outcome);

  useEffect(() => {
    if (settingsOpen) settingsClose.current?.focus();
  }, [settingsOpen]);

  return (
    <div
      className="workbench-shell"
      onClick={(event) => {
        const target = event.target as HTMLElement;
        if (!target.closest(".run-option-menu")) {
          runOptionsMenu.current?.removeAttribute("open");
          reasoningMenu.current?.removeAttribute("open");
        }
        if (!target.closest(".composer-attachment-control")) setComposerPlusOpen(false);
        if (!target.closest(".space-add-control")) setSpaceAddMenuOpen(false);
      }}
      data-scope-sidebar={showLeftSidebar ? "open" : "closed"}
      data-browser-open={showRightBrowser ? "true" : "false"}
      data-settings-open={settingsOpen ? "true" : "false"}
      data-theme={isLight ? "light" : "dark"}
      style={{
        fontFamily: "system-ui, -apple-system, sans-serif",
        background: isLight ? "#f8fafc" : "#141416",
        color: isLight ? "#0f172a" : "#e4e4e7",
        width: "100vw",
        height: "100vh",
        overflow: "hidden",
        display: "grid",
        gridTemplateColumns: `${showLeftSidebar ? `${leftSidebarWidth}px ` : ""}minmax(0, 1fr)${showRightBrowser && !settingsOpen ? ` ${rightSidebarWidth}px` : ""}`,
        gap: 0,
        padding: 0,
        boxSizing: "border-box",
      }}
    >
      {isTauri && update && (
        <div role="status" style={{ position: "fixed", top: 14, right: 18, zIndex: 30, maxWidth: 360, padding: "12px 14px", borderRadius: 12, border: "1px solid #60a5fa", background: isLight ? "#eff6ff" : "#172554", color: isLight ? "#1e3a8a" : "#dbeafe", boxShadow: "0 10px 30px rgba(15,23,42,.25)" }}>
          <strong>Update available: v{update.version}</strong>
          <p style={{ margin: "5px 0 10px", fontSize: 12 }}>A signed update is ready to install.</p>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" disabled={updateBusy} onClick={async () => { setUpdateBusy(true); setUpdateMessage(""); try { await update.downloadAndInstall(); window.location.reload(); } catch { setUpdateMessage("The update could not be installed."); } finally { setUpdateBusy(false); } }} style={{ border: 0, borderRadius: 8, padding: "7px 10px", background: "#2563eb", color: "white", fontWeight: 700, cursor: "pointer" }}>{updateBusy ? "Installing…" : "Install and restart"}</button>
            <button type="button" onClick={() => setUpdate(null)} style={{ border: "1px solid currentColor", borderRadius: 8, padding: "7px 10px", background: "transparent", color: "inherit", cursor: "pointer" }}>Later</button>
          </div>
          {updateMessage && <small style={{ display: "block", marginTop: 8 }}>{updateMessage}</small>}
        </div>
      )}
      <style>{`
        @keyframes working-pulse {
          0%, 100% { opacity: 1; text-shadow: 0 0 7px rgba(59,130,246,.75), 0 0 18px rgba(59,130,246,.4); }
          50% { opacity: .72; text-shadow: 0 0 12px rgba(96,165,250,1), 0 0 28px rgba(59,130,246,.7); }
        }
        [data-theme="dark"] .workbench-composer {
          --details-text: #e2e8f0;
          --details-muted: #cbd5e1;
          --details-border: #475569;
          --details-surface: #18181b;
          --scope-badge-surface: #2a2d36;
          --scope-action-text: #f1f5f9;
          --scope-action-surface: #303849;
          --scope-action-hover: #3c485e;
          --scope-action-border: #697a98;
          --scope-focus: #93c5fd;
        }
        [data-theme="light"] .workbench-composer {
          --details-text: #0f172a;
          --details-muted: #475569;
          --details-border: #cbd5e1;
          --details-surface: #ffffff;
          --scope-badge-surface: #f1f5f9;
          --scope-action-text: #182a45;
          --scope-action-surface: #e8eff8;
          --scope-action-hover: #d7e4f3;
          --scope-action-border: #7288a7;
          --scope-focus: #1d4ed8;
        }
        .workbench-shell {
          position: relative;
          --browser-toggle-size: 40px;
          --browser-toggle-inset: 12px;
          --browser-toggle-space: calc(var(--browser-toggle-size) + 6px);
          --browser-header-height: calc(var(--browser-toggle-size) + var(--browser-toggle-inset) * 2);
          --browser-header-surface: #111113;
          --browser-toggle-text: #e2e8f0;
          --browser-toggle-bg: #252c38;
          --browser-toggle-active: #344560;
          --browser-toggle-border: #64748b;
          --browser-toggle-focus: #93c5fd;
        }
        .workbench-shell[data-theme="light"] {
          --browser-header-surface: #f1f5f9;
          --browser-toggle-text: #172943;
          --browser-toggle-bg: #e8eff8;
          --browser-toggle-active: #d6e4f5;
          --browser-toggle-border: #7288a7;
          --browser-toggle-focus: #1d4ed8;
        }
        .workbench-drawer--left { min-width: 0; }
        .workbench-drawer--left { gap: 14px !important; }
        .mobile-sidebar-backdrop { display: none; }
        [data-theme="light"] .workbench-drawer--left { background: #f8fafc !important; border-right: 1px solid #dbe5f1 !important; }
        [data-theme="dark"] .workbench-drawer--left { background: #0f172a !important; border-right: 1px solid #263852 !important; }
        .workbench-drawer--left > div:not(.workbench-icon-rail), .workbench-drawer--left > button:not(.workbench-icon-rail-button) { min-width: 0; }
        .workbench-drawer--left input, .workbench-drawer--left select { border-color: #cbd8e8 !important; }
        [data-theme="dark"] select { color-scheme: light; }
        [data-theme="dark"] select option, [data-theme="dark"] select optgroup { background: #ffffff; color: #0f172a; }
        [data-theme="light"] select option, [data-theme="light"] select optgroup { background: #ffffff; color: #0f172a; }
        [data-theme="light"] .workbench-icon-rail { border-right-color: #dbe5f1 !important; background: #f1f6fb; }
        [data-theme="dark"] .workbench-icon-rail { border-right-color: #263852 !important; background: #0b1220; }
        .workbench-icon-rail-button { border-color: transparent !important; }
        .workbench-icon-rail-button--active { border-color: #93c5fd !important; box-shadow: 0 2px 8px rgba(37,99,235,.12); }
        .workbench-icon-rail-button:hover { color: #1d4ed8 !important; background: #e8f1ff !important; border-color: #93c5fd !important; }
        [data-theme="dark"] .workbench-icon-rail-button { color: #94a3b8 !important; }
        [data-theme="dark"] .workbench-icon-rail-button--active { color: #60a5fa !important; background: rgba(37,99,235,.22) !important; }
        [data-theme="dark"] .workbench-icon-rail-button:hover { color: #bfdbfe !important; background: #1e3a63 !important; border-color: #60a5fa !important; }
        .workbench-drawer--right { min-width: 0; }
        .workbench-main { min-width: 0; }
        .workbench-main { border-inline: 1px solid ${isLight ? "#e2eaf4" : "#1e293b"}; }
        .task-progress--active { animation: progress-card-in 240ms ease-out; }
        .working-stepper { margin-top: 10px; padding: 12px 14px 10px; border: 1px solid ${isLight ? "#bfdbfe" : "#315d9b"}; border-radius: 12px; background: ${isLight ? "linear-gradient(180deg,#eaf4ff,#f7fbff)" : "linear-gradient(180deg,rgba(30,64,175,.30),rgba(15,23,42,.68))"}; }
        .working-stepper__meta { display: flex; align-items: center; gap: 10px; color: ${isLight ? "#1d4ed8" : "#93c5fd"}; }
        .working-stepper__meta span:nth-child(2) { margin-left: auto; color: ${isLight ? "#475569" : "#cbd5e1"}; font-size: 11px; white-space: nowrap; }
        .working-stepper__bar { width: 100px; height: 7px; border-radius: 999px; overflow: hidden; background: ${isLight ? "#bfdbfe" : "#334155"}; }
        .working-stepper__bar i { display: block; height: 100%; border-radius: inherit; background: #2563eb; transition: width .3s ease; }
        .working-stepper ol { display: grid; grid-template-columns: repeat(4,minmax(0,1fr)); gap: 8px; padding: 10px 0 0; margin: 0; list-style: none; }
        .working-stepper li { display: flex; align-items: flex-start; gap: 7px; min-width: 0; color: ${isLight ? "#334155" : "#cbd5e1"}; font-size: 11px; }
        .working-stepper li strong, .working-stepper li small { display: block; }
        .working-stepper li small { margin-top: 2px; color: ${isLight ? "#64748b" : "#94a3b8"}; }
        .working-stepper__dot { flex: 0 0 17px; width: 17px; height: 17px; border-radius: 50%; border: 2px solid ${isLight ? "#94a3b8" : "#64748b"}; box-sizing: border-box; display: grid; place-items: center; font-size: 10px; }
        .working-stepper li.is-done .working-stepper__dot { border-color: #2563eb; background: #2563eb; color: #fff; }
        .working-stepper li.is-current .working-stepper__dot { border-color: #2563eb; box-shadow: 0 0 0 4px rgba(37,99,235,.14); animation: working-pulse 1.8s ease-in-out infinite; }
        .run-model-actions > label { display: inline-flex; align-items: center; gap: 5px; color: ${isLight ? "#475569" : "#cbd5e1"}; font-size: 11px; font-weight: 700; }
        .run-model-actions > label > span { white-space: nowrap; }
        .run-model-actions > label > select { min-height: 34px; }
        .run-option-menu { position: relative; }
        .run-option-trigger { display: inline-flex; align-items: center; gap: 7px; min-height: 34px; padding: 6px 10px; border: 1px solid ${isLight ? "#cbd5e1" : "#334155"}; border-radius: 9px; background: ${isLight ? "#fff" : "#111827"}; color: ${isLight ? "#0f172a" : "#e2e8f0"}; cursor: pointer; list-style: none; font-size: 12px; }
        .run-option-trigger::-webkit-details-marker { display: none; }
        .run-option-trigger strong { font-weight: 600; }
        .run-option-divider { width: 1px; height: 18px; background: ${isLight ? "#cbd5e1" : "#475569"}; margin: 0 2px; }
        .run-option-section-title { padding: 7px 9px 4px; color: ${isLight ? "#0f172a" : "#e2e8f0"}; font-size: 11px; font-weight: 800; }
        .run-option-separator { height: 1px; margin: 5px 4px; background: ${isLight ? "#e2e8f0" : "#334155"}; }
        .run-option-popover { position: absolute; z-index: 20; bottom: calc(100% + 5px); top: auto; left: 0; width: min(760px, calc(100vw - 32px)); max-height: min(680px, calc(100vh - 48px)); overflow-y: auto; box-sizing: border-box; padding: 8px; border: 1px solid ${isLight ? "#cbd5e1" : "#334155"}; border-radius: 14px; background: ${isLight ? "#fff" : "#111827"}; box-shadow: 0 14px 34px rgba(15,23,42,.18); }
        .run-option-popover button { width: 100%; display: flex; align-items: center; gap: 8px; padding: 7px 9px; margin: 1px 0; border: 0; border-radius: 9px; background: ${isLight ? "#f1f1f1" : "#172033"}; color: ${isLight ? "#0f172a" : "#e2e8f0"}; cursor: pointer; text-align: left; font-size: 12px; }
        .run-option-popover button:hover { background: ${isLight ? "#e6eefb" : "#223b61"}; }
        .run-option-popover button.is-selected { background: ${isLight ? "#dbeafe" : "rgba(59,130,246,.28)"}; color: ${isLight ? "#1d4ed8" : "#bfdbfe"}; }
        .run-option-popover button strong { margin-left: auto; color: ${isLight ? "#2563eb" : "#93c5fd"}; }
        .run-option-model-label { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
        .run-option-model-row .run-option-model-label { flex-direction: row; align-items: center; gap: 14px; width: 100%; }
        .run-option-model-row .run-option-capabilities { margin-top: 0; flex: 0 0 auto; }
        .run-option-model-row .run-option-model-label > span:first-child { font-size: 13px; font-weight: 700; white-space: nowrap; }
        .run-option-model-row { background: transparent !important; border-radius: 0 !important; border-bottom: 1px solid ${isLight ? "#dbe5f1" : "#334155"} !important; padding: 8px 10px !important; }
        .run-option-model-row:last-child { border-bottom: 0 !important; }
        .run-option-model-row:hover { background: ${isLight ? "#eef6ff" : "#1e3a63"} !important; }
        .run-option-model-row.is-selected { background: ${isLight ? "#d5e8fc" : "rgba(59,130,246,.28)"} !important; }
        .run-option-model-label small { color: ${isLight ? "#64748b" : "#94a3b8"}; font-size: 10px; font-weight: 500; }
        .run-option-capabilities { display: inline-flex; align-items: center; gap: 6px; margin-top: 3px; }
        .run-option-capabilities small { display: inline-flex; align-items: center; padding: 3px 12px; border-radius: 999px; background: ${isLight ? "#dbeafe" : "#1e3a63"}; color: ${isLight ? "#1e3a8a" : "#bfdbfe"}; font-size: 10px; line-height: 1; }
        .run-option-model-row.is-selected .run-option-capabilities small { padding: 4px 13px; border: 1px solid ${isLight ? "#ffffff" : "#60a5fa"}; background: transparent; color: ${isLight ? "#1e3a8a" : "#bfdbfe"}; }
        .run-option-check { display: inline-block; width: auto; height: auto; margin-left: auto; border-radius: 0; background: transparent; color: #1677e8 !important; font-size: 22px; line-height: 1; }
        @media (max-width: 680px) { .run-option-popover { width: calc(100vw - 24px); } .run-option-model-row .run-option-model-label { flex-wrap: wrap; gap: 6px; } .run-option-model-row .run-option-model-label > span:first-child { white-space: normal; } }
        .run-option-search { width: 100%; box-sizing: border-box; padding: 7px 9px; border: 1px solid ${isLight ? "#93c5fd" : "#334155"}; border-radius: 8px; background: ${isLight ? "#f8fbff" : "#172033"}; color: ${isLight ? "#0f172a" : "#e2e8f0"}; font-size: 11px; margin-bottom: 5px; outline: none; }
        .run-option-search:focus { border-color: ${isLight ? "#60a5fa" : "#3b82f6"}; box-shadow: 0 0 0 3px ${isLight ? "rgba(59,130,246,.14)" : "rgba(59,130,246,.2)"}; }
        .run-option-filters { display: flex; gap: 4px; flex-wrap: wrap; margin: 0 0 7px; }
        .run-option-filters button { width: auto; padding: 4px 8px; font-size: 10px; border: 1px solid ${isLight ? "#bfdbfe" : "#334155"}; background: transparent; }
        .run-option-filters button.is-active { background: ${isLight ? "#dbeafe" : "rgba(59,130,246,.25)"}; color: ${isLight ? "#1d4ed8" : "#bfdbfe"}; }
        .run-option-model-group { border-top: 1px solid ${isLight ? "#e2e8f0" : "#334155"}; margin-top: 5px; padding-top: 4px; }
        .run-option-model-group .run-option-group-header { font-weight: 700; padding: 8px 9px; }
        .run-option-model-group .run-option-group-header > span:first-child { width: 18px; text-align: center; font-size: 15px; font-weight: 800; color: ${isLight ? "#2563eb" : "#93c5fd"}; }
        .run-option-model-group:nth-of-type(2) .run-option-group-header > span:first-child { color: ${isLight ? "#f97316" : "#fb923c"}; }
        .run-option-model-group:nth-of-type(3) .run-option-group-header > span:first-child { color: ${isLight ? "#1e3a8a" : "#93c5fd"}; }
        .run-option-group-header span:last-child { margin-left: auto; }
        .run-option-popover button:disabled { opacity: .45; cursor: not-allowed; }
        .run-option-disabled-note { padding: 5px 9px 7px; color: ${isLight ? "#64748b" : "#94a3b8"}; font-size: 11px; }
        @keyframes progress-card-in { from { transform: translateY(4px); opacity: .7; } to { transform: translateY(0); opacity: 1; } }
        .settings-fields > label { padding: 12px; border: 1px solid ${isLight ? "#dbe4f0" : "#334155"}; border-radius: 12px; background: ${isLight ? "#ffffff" : "#172033"}; }
        .settings-fields > label input, .settings-fields > label select { margin-top: 2px; }
        .settings-section-title { letter-spacing: .01em; }
        .run-model-actions > select { min-height: 34px; }
        .workbench-composer textarea::placeholder { color: ${isLight ? "#64748b" : "#94a3b8"}; opacity: 1; }
        .workbench-composer:focus-within { border-color: ${isLight ? "#60a5fa" : "#3b82f6"} !important; box-shadow: 0 0 0 3px ${isLight ? "rgba(59,130,246,.12)" : "rgba(59,130,246,.16)"}; }
        .workbench-composer { box-shadow: 0 8px 24px ${isLight ? "rgba(30,64,175,.06)" : "rgba(2,6,23,.28)"}; }
        @media (min-width: 961px) and (max-width: 1440px) {
          .workbench-shell[data-browser-open="true"] .empty-workbench-cards { grid-template-columns: 1fr !important; max-width: 360px; margin-inline: auto; }
          .workbench-shell[data-browser-open="true"] .workbench-composer { width: calc(100% - 28px) !important; }
          .workbench-shell[data-browser-open="true"] .composer-toolbar { grid-template-columns: minmax(0, 1fr) auto !important; gap: 8px; }
          .workbench-shell[data-browser-open="true"] .composer-toolbar .composer-quick-actions { grid-column: 1; grid-row: 1; }
          .workbench-shell[data-browser-open="true"] .composer-toolbar .run-model-menu { grid-column: 1 / 3; grid-row: 2; width: 100%; }
          .workbench-shell[data-browser-open="true"] .composer-toolbar .run-reasoning-menu { grid-column: 1 / 3; grid-row: 3; width: 100%; }
          .workbench-shell[data-browser-open="true"] .composer-toolbar .run-option-trigger { width: 100%; max-width: 100%; min-width: 0; box-sizing: border-box; }
          .workbench-shell[data-browser-open="true"] .composer-toolbar .run-details-control { grid-column: 1; grid-row: 4; justify-self: start; }
          .workbench-shell[data-browser-open="true"] .composer-toolbar .composer-submit-button,
          .workbench-shell[data-browser-open="true"] .composer-toolbar .composer-stop-button { grid-column: 2; grid-row: 4; }
        }
        .workbench-header {
          padding: 12px 0 10px;
          box-sizing: border-box;
          flex-wrap: wrap;
        }
        .workbench-shell[data-browser-open="false"] .workbench-header {
          padding-inline-end: var(--browser-toggle-space);
          min-block-size: var(--browser-header-height);
        }
        .workbench-header-summary, .workbench-header-agents {
          min-inline-size: 0;
          max-inline-size: 100%;
          flex-wrap: wrap;
          white-space: normal;
          overflow-wrap: anywhere;
        }
        .workbench-header-agents { display: flex; align-items: center; gap: 6px; }
        .workbench-shell[data-theme] button.workbench-browser-toggle {
          position: absolute;
          inset-block-start: var(--browser-toggle-inset);
          inset-inline-end: var(--browser-toggle-inset);
          z-index: 45;
          display: grid;
          place-items: center;
          box-sizing: border-box;
          inline-size: var(--browser-toggle-size);
          block-size: var(--browser-toggle-size);
          padding: 0;
          border-radius: 8px;
          border: 1px solid var(--browser-toggle-border) !important;
          background-color: var(--browser-toggle-bg) !important;
          color: var(--browser-toggle-text) !important;
          cursor: pointer;
          backdrop-filter: none;
        }
        .workbench-shell[data-theme] button.workbench-browser-toggle:hover,
        .workbench-shell[data-theme] button.workbench-browser-toggle[aria-expanded="true"] {
          background-color: var(--browser-toggle-active) !important;
        }
        .workbench-browser-toggle:focus-visible {
          outline: 2px solid var(--browser-toggle-focus);
          outline-offset: 2px;
        }
        @media (forced-colors: active) {
          .workbench-browser-toggle:focus-visible { outline-color: Highlight; }
        }
        /* Keep a header underneath the fixed corner control when this pane scrolls. */
        .workbench-browser-header {
          position: sticky;
          inset-block-start: 0;
          z-index: 1;
          display: flex;
          flex-wrap: wrap;
          justify-content: space-between;
          align-items: center;
          gap: 6px;
          min-block-size: var(--browser-header-height);
          padding: 8px var(--browser-toggle-space) 8px 0;
          margin-block-end: 8px;
          box-sizing: border-box;
          background-color: var(--browser-header-surface);
        }
        .ui-build-info {
          --build-text: #e2e8f0;
          --build-muted: #cbd5e1;
          --build-surface: #1e293b;
          --build-hover: #334155;
          --build-border: #64748b;
          --build-focus: #93c5fd;
          display: grid;
          justify-items: start;
          gap: 6px;
          min-width: 0;
          padding: 10px;
          border: 1px solid var(--build-border);
          border-radius: 8px;
          color: var(--build-text);
          font-size: 0.75rem;
        }
        [data-theme="light"] .ui-build-info {
          --build-text: #0f172a;
          --build-muted: #475569;
          --build-surface: #e8eff8;
          --build-hover: #d7e4f3;
          --build-border: #64748b;
          --build-focus: #1d4ed8;
        }
        .ui-build-info-label { font-weight: 650; }
        .ui-build-info-value {
          box-sizing: border-box;
          width: 100%;
          min-width: 0;
          padding: 4px;
          border: 1px solid var(--build-border);
          border-radius: 4px;
          background: var(--build-surface);
          color: var(--build-text);
          font: 0.75rem ui-monospace, monospace;
          user-select: text;
        }
        .ui-build-info-status { color: var(--build-muted); }
        .ui-build-info button {
          max-width: 100%;
          min-height: 28px;
          padding: 4px 8px;
          border: 1px solid var(--build-border);
          border-radius: 6px;
          background: var(--build-surface);
          color: var(--build-text);
          font: inherit;
          cursor: pointer;
        }
        .ui-build-info button:hover { background: var(--build-hover); }
        .ui-build-info :is(button, input):focus-visible { outline: 2px solid var(--build-focus); outline-offset: 2px; }
        @media (forced-colors: active) {
          .ui-build-info :is(button, input):focus-visible { outline-color: Highlight; }
        }
        .workbench-browser-header strong { overflow-wrap: anywhere; }
        .workbench-browser-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
        .workbench-capabilities > summary {
          cursor: pointer;
          border: 1px solid;
          border-radius: 999px;
          padding: 2px 8px;
          font-size: 11px;
          white-space: nowrap;
        }
        .workbench-capabilities:not([open]) > .workbench-capability-panel { display: none; }
        [data-theme="dark"] .workbench-capability-panel { color-scheme: dark; }
        .workbench-capability-panel {
          position: absolute;
          top: calc(100% + 6px);
          right: 0;
          width: min(100%, 350px);
          max-height: min(40vh, 300px);
          z-index: 30;
          box-sizing: border-box;
          overflow: auto;
          overflow-wrap: anywhere;
          white-space: normal;
          box-shadow: 0 8px 24px rgba(0,0,0,.25);
        }
        .run-scope-summary, .run-details-control > summary {
          color: var(--details-text);
          cursor: pointer;
          font-size: 12px;
        }
        .run-scope { position: relative; margin-block-end: 8px; }
        .run-scope-summary {
          display: flex;
          align-items: center;
          gap: 6px;
          box-sizing: border-box;
          inline-size: fit-content;
          max-inline-size: 100%;
          min-block-size: 28px;
          min-inline-size: 0;
          padding: 3px 7px;
          border: 1px solid var(--details-border);
          border-radius: 8px;
          list-style: none;
        }
        [data-scope-sidebar="closed"] .run-scope-summary { inline-size: 100%; }
        [data-scope-sidebar="open"] .run-scope-intent { display: none; }
        .run-scope-summary::-webkit-details-marker { display: none; }
        .run-scope-summary::after { content: ""; width: 6px; height: 6px; border-right: 1px solid; border-bottom: 1px solid; flex: none; transform: rotate(45deg); margin: 0 2px 3px 1px; }
        .run-scope[open] > summary::after { transform: rotate(225deg); margin: 3px 2px 0 1px; }
        .run-scope-summary-content {
          display: flex;
          align-items: center;
          flex: 1 1 auto;
          flex-wrap: wrap;
          gap: 4px 8px;
          min-inline-size: 0;
        }
        .run-scope-intent {
          min-inline-size: 0;
          max-inline-size: 100%;
          overflow-wrap: anywhere;
          line-height: 1.35;
        }
        .run-scope-indicators { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; min-inline-size: 0; max-inline-size: 100%; }
        .run-scope-indicators > span {
          min-inline-size: 0;
          overflow-wrap: anywhere;
          padding: 2px 5px;
          border-radius: 4px;
          background-color: var(--scope-badge-surface);
          color: var(--details-text);
          font-size: .92em;
          line-height: 1.25;
        }
        .run-scope-panel, .run-details-panel { color: var(--details-text); background: var(--details-surface); border: 1px solid var(--details-border); border-radius: 8px; padding: 10px; box-sizing: border-box; overflow: auto; }
        .run-scope:not([open]) > .run-scope-panel, .run-details-control:not([open]) > .run-details-panel { display: none; }
        .run-scope-panel {
          position: absolute;
          inset-inline-start: 0;
          bottom: calc(100% + 6px);
          z-index: 24;
          display: flex;
          flex-wrap: wrap;
          gap: 6px;
          inline-size: max-content;
          max-inline-size: 100%;
          max-block-size: min(33vh, 220px);
          padding: 6px;
          box-shadow: 0 8px 24px rgba(0,0,0,.22);
        }
        /* Do not place the scope actions over a pending approval. */
        .run-scope[data-approval-required="true"] .run-scope-panel {
          position: static;
          margin-block-start: 4px;
          box-shadow: none;
        }
        .workbench-composer .run-scope-panel .run-scope-action {
          appearance: none;
          min-inline-size: 0;
          max-inline-size: 100%;
          min-block-size: 34px;
          padding: 5px 9px;
          border: 1px solid var(--scope-action-border) !important;
          border-radius: 6px;
          background-color: var(--scope-action-surface) !important;
          color: var(--scope-action-text) !important;
          backdrop-filter: none;
          cursor: pointer;
          font: inherit;
          font-size: .875em;
          font-weight: 600;
          text-align: start;
          overflow-wrap: anywhere;
        }
        .workbench-composer .run-scope-panel .run-scope-action:hover {
          background-color: var(--scope-action-hover) !important;
        }
        .run-scope-summary:focus-visible, .run-scope-action:focus-visible {
          outline: 2px solid var(--scope-focus);
          outline-offset: 2px;
        }
        @media (forced-colors: active) {
          .run-scope-summary:focus-visible, .run-scope-action:focus-visible { outline-color: Highlight; }
        }
        .run-details-control > summary { border: 1px solid var(--details-border); border-radius: 8px; padding: 5px 7px; white-space: nowrap; }
        .run-details-panel { position: absolute; right: 0; bottom: calc(100% + 8px); width: min(100%, 350px); max-height: min(40vh, 300px); z-index: 25; box-shadow: 0 8px 24px rgba(0,0,0,.25); }
        .run-detail-list { display: grid; grid-template-columns: minmax(90px, auto) minmax(0, 1fr); gap: 6px 10px; margin: 0; font-size: 12px; }
        .run-detail-list dt { font-weight: 600; }
        .run-detail-list dd { margin: 0; overflow-wrap: anywhere; color: var(--details-muted); }
        .settings-overlay { position: fixed; inset: 0; z-index: 60; display: flex; justify-content: flex-end; background: rgba(2, 6, 23, .34); }
        .settings-overlay.settings-inline { position: absolute; inset: 0 0 0 260px; z-index: 60; background: ${isLight ? "#f8fafc" : "#111827"}; }
        .workbench-shell[data-browser-open="true"] .settings-overlay.settings-inline { right: 340px; }
        .workbench-shell[data-settings-open="true"] .workbench-drawer--left,
        .workbench-shell[data-settings-open="true"] .workbench-drawer--right,
        .workbench-shell[data-settings-open="true"] .workbench-main { visibility: hidden; pointer-events: none; }
        .workbench-shell[data-settings-open="true"] .workbench-browser-toggle { visibility: hidden; pointer-events: none; }
        .workbench-shell[data-settings-open="true"] .settings-overlay.settings-inline { inset: 0; right: 0; }
        .settings-inline .settings-panel { width: 100%; min-width: 0; border-left: 0; box-shadow: none; }
        .settings-panel { position: relative; display: grid; grid-template-columns: 154px minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr) auto; width: min(var(--settings-width), calc(100vw - 250px)); min-width: 520px; height: 100%; background: ${isLight ? "#f8fafc" : "#111827"}; border-left: 1px solid ${isLight ? "#cbd5e1" : "#334155"}; box-shadow: -18px 0 48px rgba(0,0,0,.32); }
        .settings-header { grid-column: 1 / -1; }
        .settings-resize { position: absolute; inset: 0 auto 0 -5px; width: 10px; cursor: col-resize; touch-action: none; display: grid; place-items: center; z-index: 2; }
        .settings-resize::after { content: ""; width: 3px; height: 48px; border-radius: 9px; background: #3b82f6; opacity: .65; }
        .settings-tabs { grid-column: 1; grid-row: 2 / 4; display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; border-right: 1px solid ${isLight ? "#dbe5f1" : "#334155"}; border-bottom: 0; }
        .settings-tabs button { display: flex; align-items: center; gap: 9px; border: 0 !important; border-radius: 9px !important; padding: 10px 12px !important; background: transparent !important; color: ${isLight ? "#1e293b" : "#cbd5e1"} !important; text-align: left; font-size: 13px !important; }
        .settings-tabs button[aria-current="page"] { background: ${isLight ? "#dbeafe" : "#1e3a63"} !important; color: ${isLight ? "#1d4ed8" : "#bfdbfe"} !important; font-weight: 700; }
        .settings-tabs button:hover { background: ${isLight ? "#e8f1ff" : "#243b5e"} !important; }
        .settings-content { grid-column: 2; grid-row: 2; overflow-y: auto; padding: 16px 20px 90px; }
        .settings-fields { display: flex; flex-direction: column; gap: 12px; }
        .settings-fields[data-settings-section="fleet"] { width: 100%; max-width: 100%; min-width: 0; box-sizing: border-box; }
        .settings-fields[data-settings-section] > * { display: none !important; }
        .settings-fields[data-settings-section="general"] > :nth-child(-n+3),
        .settings-fields[data-settings-section="providers"] > :nth-child(n+4):nth-child(-n+7),
        .settings-fields[data-settings-section="models"] > :nth-child(n+8):nth-child(-n+10),
        .settings-fields[data-settings-section="runtime"] > :nth-child(n+11):nth-child(-n+12),
        .settings-fields[data-settings-section="general"] > :nth-child(-n+3),
        .settings-fields[data-settings-section="providers"] > :nth-child(n+4):nth-child(-n+7),
        .settings-fields[data-settings-section="models"] > :nth-child(n+8):nth-child(-n+10),
        .settings-fields[data-settings-section="runtime"] > :nth-child(n+11):nth-child(-n+12) { display: grid !important; }
        .settings-fields .settings-section-intro { display: grid !important; gap: 4px !important; margin-bottom: 2px; }
        .settings-fields .settings-section-intro h3 { margin: 0; color: ${isLight ? "#0f172a" : "#f8fafc"}; font-size: 18px; }
        .settings-fields .settings-section-intro p { margin: 0; color: ${isLight ? "#64748b" : "#94a3b8"}; font-size: 12px; }
        .settings-fields[data-settings-section="account"] > :nth-child(n+15):nth-child(-n+17) { display: flex !important; }
        .settings-fields[data-settings-section="general"] > :nth-child(n+2):nth-child(-n+4),
        .settings-fields[data-settings-section="providers"] > :nth-child(n+5):nth-child(-n+9),
        .settings-fields[data-settings-section="models"] > :nth-child(n+10):nth-child(-n+12),
        .settings-fields[data-settings-section="runtime"] > :nth-child(n+13):nth-child(-n+14) { display: grid !important; }
        .settings-fields[data-settings-section="models"] > :nth-child(8),
        .settings-fields[data-settings-section="models"] > :nth-child(9) { display: none !important; }
        .settings-fields[data-settings-section="runtime"] > :nth-child(11),
        .settings-fields[data-settings-section="runtime"] > :nth-child(12) { display: none !important; }
        .settings-fields[data-settings-section="fleet"] > .settings-fleet-content { display: grid !important; }
        .settings-fields[data-settings-section="models"] > .settings-setup-verify { display: grid !important; }
        .settings-fields[data-settings-section="general"] > .settings-skills-trust { display: grid !important; }
        .settings-fields[data-settings-section="runtime"] .settings-model-field,
        .settings-fields[data-settings-section="providers"] .settings-model-field,
        .settings-fields[data-settings-section="general"] .settings-model-field { display: none !important; }
        .settings-fields[data-settings-section="models"] > label:nth-of-type(-n+6),
        .settings-fields[data-settings-section="runtime"] > label:not(:last-of-type),
        .settings-fields[data-settings-section="general"] > label:nth-of-type(n+3),
        .settings-fields[data-settings-section="providers"] > label:nth-of-type(n+7) { display: none !important; }
        .settings-fields[data-settings-section="models"] .settings-provider-field,
        .settings-fields[data-settings-section="models"] .settings-general-field,
        .settings-fields[data-settings-section="runtime"] .settings-provider-field,
        .settings-fields[data-settings-section="runtime"] .settings-general-field { display: none !important; }
        .settings-fields[data-settings-section="general"] #settings-account,
        .settings-fields[data-settings-section="providers"] #settings-account,
        .settings-fields[data-settings-section="models"] #settings-account,
        .settings-fields[data-settings-section="runtime"] #settings-account { display: none !important; }
        .settings-fields label { display: grid; gap: 5px; color: ${isLight ? "#334155" : "#cbd5e1"}; font-size: 12px !important; }
        .settings-fields input, .settings-fields select { min-height: 42px; padding: 8px 10px !important; box-sizing: border-box; font-size: 14px !important; background: ${isLight ? "#ffffff" : "#0b1220"} !important; color: ${isLight ? "#0f172a" : "#f8fafc"} !important; border: 1px solid ${isLight ? "#cbd5e1" : "#475569"} !important; }
        .settings-account-card { display: grid; gap: 8px; padding: 14px; border: 1px solid ${isLight ? "#dbe5f1" : "#334155"}; border-radius: 12px; background: ${isLight ? "#ffffff" : "#172033"}; color: ${isLight ? "#334155" : "#cbd5e1"}; }
        .settings-account-card h4 { margin: 0; color: ${isLight ? "#0f172a" : "#f8fafc"}; font-size: 14px; }
        .settings-account-card > div { display: flex; justify-content: space-between; gap: 10px; border-top: 1px solid ${isLight ? "#e2e8f0" : "#334155"}; padding-top: 7px; font-size: 12px; }
        .settings-status-good { color: ${isLight ? "#15803d" : "#86efac"}; font-weight: 700; }
        .settings-provider-cards { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; margin-top: 12px; }
        .settings-provider-card { display: grid; gap: 8px; min-height: 132px; padding: 16px; border: 1px solid ${isLight ? "#dbe5f1" : "#334155"}; border-radius: 12px; background: ${isLight ? "#ffffff" : "#172033"}; color: ${isLight ? "#0f172a" : "#e2e8f0"}; }
        .settings-provider-card.is-disabled { opacity: .55; }
        .settings-provider-config { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; width: 100%; min-width: 0; margin-top: 8px; font-size: 11px; box-sizing: border-box; }
        .settings-provider-config label { display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; min-width: 0; }
        .settings-provider-config input { display: block; width: 100%; max-width: 100%; min-width: 0; min-height: 36px; padding: 7px 9px; box-sizing: border-box; }
        .settings-secret-status { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 5px; color: ${isLight ? "#475569" : "#94a3b8"}; font-size: 11px; }
        .settings-secret-status button, .settings-provider-config > button { justify-self: start; padding: 5px 8px; border: 1px solid ${isLight ? "#cbd5e1" : "#475569"}; border-radius: 6px; background: transparent; color: ${isLight ? "#334155" : "#cbd5e1"}; cursor: pointer; font-size: 11px; }
        .settings-account-page { display: grid; gap: 16px; max-width: 960px; }
        .settings-account-hero { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 18px; border: 1px solid #bfdbfe; border-radius: 14px; background: linear-gradient(135deg, #eff6ff, #ffffff); }
        .settings-account-hero h3 { margin: 0 0 4px; color: #0f172a; font-size: 18px; }
        .settings-account-hero p, .settings-muted { margin: 0; color: #64748b; font-size: 12px; }
        .settings-account-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
        .settings-account-card { display: grid; gap: 10px; padding: 16px; border: 1px solid #dbe5f1; border-radius: 12px; background: #fff; }
        .settings-account-card h4 { margin: 0; color: #0f172a; }
        [data-theme="dark"] .settings-account-hero { background: linear-gradient(135deg, #172554, #0f172a); border-color: #1e3a8a; }
        [data-theme="dark"] .settings-account-hero h3, [data-theme="dark"] .settings-account-card h4 { color: #f8fafc; }
        [data-theme="dark"] .settings-account-hero p, [data-theme="dark"] .settings-muted { color: #94a3b8; }
        [data-theme="dark"] .settings-account-card { background: #0f172a; border-color: #1e293b; }
        .settings-account-card button { justify-self: start; border: 1px solid #93c5fd; color: #1d4ed8; background: #eff6ff; border-radius: 8px; padding: 7px 10px; cursor: pointer; }
        .settings-provider-card > div { display: flex; justify-content: space-between; align-items: center; }
        .settings-provider-card p { min-height: 34px; margin: 8px 0; color: ${isLight ? "#64748b" : "#94a3b8"}; font-size: 11px; }
        .settings-provider-card button { border: 1px solid ${isLight ? "#93c5fd" : "#475569"}; border-radius: 7px; padding: 6px 9px; background: transparent; color: ${isLight ? "#1d4ed8" : "#bfdbfe"}; cursor: pointer; font-size: 11px; }
        .settings-runtime-cards { display: grid; gap: 10px; margin-top: 12px; }
        .settings-runtime-card { display: grid; gap: 4px; padding: 16px; border: 1px solid ${isLight ? "#dbe5f1" : "#334155"}; border-radius: 12px; background: ${isLight ? "#ffffff" : "#172033"}; color: ${isLight ? "#0f172a" : "#e2e8f0"}; }
        .settings-runtime-card.is-selected { border-color: #2563eb; box-shadow: 0 0 0 2px rgba(37,99,235,.12); }
        .settings-runtime-card__header { display: flex; justify-content: space-between; color: ${isLight ? "#0f172a" : "#f8fafc"}; }
        .settings-runtime-card__header span { color: ${isLight ? "#15803d" : "#86efac"}; font-size: 11px; font-weight: 700; }
        .settings-runtime-card p { margin: 5px 0 8px; color: ${isLight ? "#64748b" : "#94a3b8"}; font-size: 12px; }
        .settings-runtime-card input, .settings-runtime-card select, .settings-runtime-options input, .settings-runtime-options select { width: 100%; box-sizing: border-box; min-height: 36px; padding: 7px 9px; border: 1px solid ${isLight ? "#cbd5e1" : "#475569"}; border-radius: 8px; background: ${isLight ? "#fff" : "#0b1220"}; color: ${isLight ? "#0f172a" : "#f8fafc"}; }
        .settings-runtime-options { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
        .settings-runtime-options label { display: grid; gap: 5px; font-size: 12px; color: ${isLight ? "#475569" : "#cbd5e1"}; }
        .settings-models-list { margin-top: 12px; border: 1px solid ${isLight ? "#dbe5f1" : "#334155"}; border-radius: 12px; overflow: hidden; background: ${isLight ? "#fff" : "#172033"}; }
        .settings-models-list__header { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 13px; border-bottom: 1px solid ${isLight ? "#dbe5f1" : "#334155"}; }
        .settings-models-list__header h4 { margin: 0; color: ${isLight ? "#0f172a" : "#f8fafc"}; font-size: 14px; }
        .settings-models-list__header p { margin: 3px 0 0; color: ${isLight ? "#64748b" : "#94a3b8"}; font-size: 11px; }
        .settings-models-list__header button { border: 1px solid #60a5fa; border-radius: 7px; padding: 7px 9px; background: transparent; color: ${isLight ? "#1d4ed8" : "#bfdbfe"}; cursor: pointer; font-size: 11px; }
        .settings-model-row { display: grid; grid-template-columns: 18px minmax(150px,1.3fr) minmax(100px,1fr) minmax(110px,1fr) auto 24px; align-items: center; gap: 8px; padding: 10px 12px; border-top: 1px solid ${isLight ? "#e2e8f0" : "#334155"}; color: ${isLight ? "#1e293b" : "#e2e8f0"}; font-size: 11px; }
        .settings-model-grip { color: ${isLight ? "#64748b" : "#94a3b8"}; font-size: 16px; }
        .settings-model-provider, .settings-model-capability { color: ${isLight ? "#64748b" : "#94a3b8"}; }
        .settings-model-row button { border: 0; background: transparent; color: ${isLight ? "#475569" : "#cbd5e1"}; cursor: pointer; }
        .settings-model-row.is-disabled { opacity: .58; }
        .settings-model-toggle { color: ${isLight ? "#15803d" : "#86efac"} !important; font-weight: 700; }
        .settings-general-cards { display: grid; gap: 12px; margin-top: 12px; }
        .settings-general-card { position: relative; display: grid; grid-template-columns: minmax(0,1fr) minmax(220px,1.2fr); align-items: center; gap: 12px; padding: 14px; border: 1px solid ${isLight ? "#dbe5f1" : "#334155"}; border-radius: 12px; background: ${isLight ? "#fff" : "#172033"}; }
        .settings-general-card > div:first-child { display: grid; gap: 4px; }
        .settings-general-card strong { color: ${isLight ? "#0f172a" : "#f8fafc"}; font-size: 14px; }
        .settings-general-card span { color: ${isLight ? "#64748b" : "#94a3b8"}; font-size: 11px; }
        .settings-general-card input { width: 100%; box-sizing: border-box; min-height: 38px; padding: 8px 10px; border: 1px solid ${isLight ? "#cbd5e1" : "#475569"}; border-radius: 8px; background: ${isLight ? "#fff" : "#0b1220"}; color: ${isLight ? "#0f172a" : "#f8fafc"}; }
        .settings-card-status { grid-column: 2; color: ${isLight ? "#15803d" : "#86efac"} !important; font-weight: 700; }
        .settings-section-title { margin: 18px 0 4px; font-size: 13px; color: ${isLight ? "#1d4ed8" : "#93c5fd"}; }
        .settings-footer { grid-column: 2; grid-row: 3; display: flex; align-items: center; gap: 12px; padding: 12px 20px; border-top: 1px solid #334155; background: ${isLight ? "#f8fafc" : "#111827"}; }
        .settings-footer .settings-save { background-color: #2563eb !important; color: #ffffff !important; border-color: #2563eb !important; }
        .settings-fleet-content { width: 100%; max-width: 100%; min-width: 0; }
        .settings-fleet-content > section { width: 100%; max-width: 100%; min-width: 0; box-sizing: border-box; }
        .settings-fleet-content > section[aria-label="Cloud Sandboxes"] input,
        .settings-fleet-content > section[aria-label="Cloud Sandboxes"] select { width: 100%; max-width: 100%; min-width: 0; box-sizing: border-box; }
        .fleet-cloud-repo-picker { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.5fr); gap: 8px; min-width: 0; }
        .fleet-cloud-provision-row { display: grid; grid-template-columns: minmax(0, 1fr) minmax(90px, .35fr) auto; gap: 8px; min-width: 0; }
        .fleet-cloud-sandbox-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; min-width: 0; }
        .fleet-cloud-sandbox-row > span { min-width: 0; overflow-wrap: anywhere; }
        .fleet-cloud-sandbox-actions { display: flex; gap: 6px; flex-wrap: wrap; min-width: 0; }
        .fleet-refresh-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }
        .fleet-refresh-row > p { min-width: 0; overflow-wrap: anywhere; }
        .fleet-discovered-node { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 12px; align-items: center; min-width: 0; }
        .fleet-add-computer-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 230px), 1fr)); gap: 8px; width: 100%; max-width: 100%; min-width: 0; }
        .fleet-add-computer-fields > label, .fleet-add-computer-fields input, .fleet-node-card, .fleet-node-card > div, .fleet-node-actions { min-width: 0; max-width: 100%; box-sizing: border-box; }
        .fleet-add-computer-fields input { width: 100%; }
        .fleet-node-card { width: 100%; }
        @media (max-width: 960px) {
          .workbench-shell { grid-template-columns: minmax(0, 1fr) !important; }
          .workbench-drawer--left, .workbench-drawer--right { position: fixed !important; top: 0; bottom: 0; z-index: 40 !important; height: 100% !important; box-shadow: 0 0 32px rgba(15,23,42,.22); }
          .workbench-drawer--left { left: 0; width: min(300px, 88vw); }
          .workbench-drawer--right { right: 0; width: min(560px, 94vw); }
          .workbench-shell[data-scope-sidebar="open"] .workbench-browser-toggle { visibility: hidden; }
        }
        @media (max-width: 700px) {
          .run-scope-summary { gap: 4px; }
          .run-model-actions { column-gap: 6px !important; }
          .run-model-actions > select { max-width: min(42vw, 146px) !important; padding-inline: 4px !important; font-size: 11px !important; }
          .run-details-control > summary { font-size: 11px; }
          .workbench-shell {
            height: 100dvh !important;
            grid-template-columns: minmax(0, 1fr) !important;
          }
          .workbench-main { height: 100% !important; min-width: 0; }
          .workbench-drawer { position: absolute; top: 0; bottom: 0; z-index: 40; height: 100% !important; }
          .workbench-drawer--left { position: absolute !important; width: min(300px, 88vw); }
          .workbench-drawer--right { position: absolute !important; width: 100%; }
          .mobile-sidebar-backdrop { display: block; position: absolute; inset: 0; z-index: 35; width: 100%; height: 100%; padding: 0; border: 0 !important; border-radius: 0; background: rgba(15,23,42,.28) !important; cursor: pointer; }
          .workbench-drawer--left { z-index: 40; }
          .workbench-drawer--right { z-index: 40; }
          .settings-overlay { background: ${isLight ? "#f8fafc" : "#111827"}; }
          .settings-overlay.settings-inline { inset: 0; }
          .workbench-shell[data-browser-open="true"] .settings-overlay.settings-inline { right: 0; }
          .settings-panel { display: flex; flex-direction: column; width: 100%; min-width: 0; max-width: none; border: 0; box-shadow: none; }
          .settings-header { flex: 0 0 auto; width: 100%; box-sizing: border-box; }
          .settings-resize { display: none; }
          .settings-content { flex: 1 1 auto; min-width: 0; width: 100%; box-sizing: border-box; padding: 14px 16px calc(96px + env(safe-area-inset-bottom)); }
          .settings-content { overflow-x: hidden; }
          .settings-footer { flex: 0 0 auto; width: 100%; box-sizing: border-box; padding-bottom: calc(12px + env(safe-area-inset-bottom)); }
          .fleet-node-card { grid-template-columns: minmax(0, 1fr) !important; }
          .fleet-node-actions { justify-content: stretch !important; width: 100%; }
          .fleet-node-actions > button { flex: 1 1 120px; min-width: 0; max-width: 100%; }
          .fleet-add-computer-fields { grid-template-columns: minmax(0, 1fr); }
          .fleet-cloud-repo-picker { grid-template-columns: minmax(0, 1fr); }
          .fleet-cloud-provision-row { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
          .fleet-cloud-provision-row > input:first-child, .fleet-cloud-provision-row > button { grid-column: 1 / -1; }
          .fleet-cloud-sandbox-actions { width: 100%; }
          .fleet-cloud-sandbox-actions > button { flex: 1 1 110px; }
          .fleet-refresh-row { align-items: stretch; flex-direction: column; }
          .fleet-refresh-row > button { align-self: flex-start; }
          .fleet-discovered-node { grid-template-columns: minmax(0, 1fr); }
          .fleet-discovered-node > button { justify-self: start; }
          .workbench-header { height: auto !important; min-height: 50px; padding-block: 8px !important; }
          .workbench-header-summary { flex-wrap: wrap !important; white-space: normal !important; overflow: visible !important; overflow-wrap: anywhere; padding-right: var(--browser-toggle-space); }
          .workbench-header-summary > strong { flex-basis: 100%; line-height: 1.25; }
          .workbench-header-summary > div { max-width: 100%; }
          .workbench-composer { width: calc(100% - 12px) !important; }
          .workbench-header { padding-inline: 14px !important; }
          .workbench-header-summary { font-size: 18px !important; }
          .run-model-actions { width: 100%; }
          .run-model-actions > select, .run-details-control { flex: 1 1 0; min-width: 0; }
          .run-model-actions > select { max-width: none !important; font-size: 12px !important; }
          .settings-tabs { flex: 0 0 auto; flex-direction: row; flex-wrap: wrap; min-width: 0; max-width: 100%; overflow: visible; box-sizing: border-box; padding: 10px 16px; border-right: 0; border-bottom: 1px solid #334155; }
          .settings-tabs button { flex: 0 0 auto; }
          .settings-tabs button:hover { border-color: #60a5fa !important; background: #eff6ff !important; color: #1d4ed8 !important; }
        .workbench-working-pill { display: inline-flex; align-items: center; gap: 5px; padding: 4px 10px; border: 1px solid #93c5fd; border-radius: 999px; background: #dbeafe; color: #1d4ed8; font-size: 11px; font-weight: 700; animation: working-pulse 1.8s ease-in-out infinite; }
        .workbench-worked-pill { display: inline-flex; align-items: center; padding: 4px 10px; border: 1px solid #cbd5e1; border-radius: 999px; background: #f1f5f9; color: #64748b; font-size: 11px; font-weight: 600; }
        .session-row > button:first-child { transition: background-color .15s ease, border-color .15s ease, transform .15s ease; }
        .session-row > button:first-child:hover { background: #eff6ff !important; border-color: #93c5fd !important; transform: translateX(1px); }
        .session-row > button:last-child:hover { background: #dbeafe !important; border-color: #60a5fa !important; color: #1d4ed8 !important; }
        .session-row .session-row-action { display: none !important; }
        .session-row:hover .session-row-action, .session-row:focus-within .session-row-action { display: inline-flex !important; align-items: center; justify-content: center; }
        .project-scope-button { transition: background-color .15s ease, border-color .15s ease, transform .15s ease; }
        .project-scope-button:hover { background: #eff6ff !important; border-color: #93c5fd !important; color: #1d4ed8 !important; transform: translateX(1px); }
          .empty-workbench-cards { grid-template-columns: 1fr !important; margin-top: 20px !important; }
          .settings-account-grid { grid-template-columns: 1fr; }
          .settings-account-hero { align-items: flex-start; flex-direction: column; }
          .settings-provider-cards { grid-template-columns: 1fr; }
          .settings-runtime-options { grid-template-columns: 1fr; }
        }
        [data-theme="dark"] select,
        [data-theme="dark"] option {
          background-color: #18181b;
          color: #e4e4e7;
        }
        [data-theme="light"] select,
        [data-theme="light"] option {
          background-color: #ffffff !important;
          color: #0f172a !important;
        }
        [data-theme="dark"] button:not(.account-signin-btn) {
          background-color: rgba(255, 255, 255, 0.08) !important;
          color: #f8fafc !important;
          backdrop-filter: blur(8px);
          transition: background-color 0.15s ease, border-color 0.15s ease;
        }
        [data-theme="dark"] * {
          scrollbar-width: thin;
          scrollbar-color: rgba(148, 163, 184, 0.3) transparent;
        }
        [data-theme="dark"] *::-webkit-scrollbar {
          width: 8px;
          height: 8px;
        }
        [data-theme="dark"] *::-webkit-scrollbar-track {
          background: transparent;
        }
        [data-theme="dark"] *::-webkit-scrollbar-thumb {
          background: rgba(148, 163, 184, 0.28);
          border-radius: 999px;
          border: 2px solid transparent;
          background-clip: content-box;
        }
        [data-theme="dark"] *::-webkit-scrollbar-thumb:hover {
          background: rgba(148, 163, 184, 0.48);
          border: 2px solid transparent;
          background-clip: content-box;
        }
        [data-theme="dark"] button:not(.account-signin-btn, .code-review button):hover:not(:disabled) {
          background-color: rgba(255, 255, 255, 0.14) !important;
        }
        .account-signin-btn {
          background-color: #2563eb !important;
          color: #ffffff !important;
        }
        .account-signin-btn:hover:not(:disabled) {
          background-color: #1d4ed8 !important;
        }
        [data-theme="light"] button:not(.code-review button) {
          background-color: rgba(15, 23, 42, 0.06) !important;
          color: #0f172a !important;
          border-color: rgba(15, 23, 42, 0.14) !important;
          backdrop-filter: blur(8px);
          transition: background-color 0.15s ease, border-color 0.15s ease;
        }
        [data-theme="light"] button:hover:not(:disabled, .code-review button) {
          background-color: rgba(15, 23, 42, 0.12) !important;
        }
        [data-theme="light"] aside {
          background: #f1f5f9 !important;
          border-color: #e2e8f0 !important;
          color: #0f172a !important;
        }
        [data-theme="light"] textarea,
        [data-theme="light"] input,
        [data-theme="light"] select {
          background-color: #ffffff !important;
          color: #0f172a !important;
          border-color: #cbd5e1 !important;
        }
        .primary-nav { padding: 5px; border-radius: 12px; background: ${isLight ? "#eef3f9" : "#17243a"}; }
        .workbench-shell[data-theme] .primary-nav-button { min-height: 36px; padding: 8px 10px !important; font-size: 12px !important; font-weight: 600; }
        .workbench-shell[data-theme="light"] .primary-nav-button { background: transparent !important; color: #334155 !important; }
        .workbench-shell[data-theme="light"] .primary-nav-button:hover { background: #e0ebfb !important; }
        .workbench-shell[data-theme="light"] .primary-nav-button[aria-current="page"] { background: #dbeafe !important; color: #1d4ed8 !important; }
        .workbench-shell[data-theme="dark"] .primary-nav-button { background: transparent !important; color: #cbd5e1 !important; }
        .workbench-shell[data-theme="dark"] .primary-nav-button[aria-current="page"] { background: #1d3b66 !important; color: #bfdbfe !important; }
        .sidebar-session-search { display: flex; align-items: center; gap: 7px; padding: 0 10px; border: 1px solid ${isLight ? "#cbd8e8" : "#405470"}; border-radius: 9px; background: ${isLight ? "#fff" : "#17243a"}; color: ${isLight ? "#64748b" : "#94a3b8"}; }
        .sidebar-session-search:focus-within { border-color: #3b82f6; box-shadow: 0 0 0 3px rgba(59,130,246,.12); }
        .sidebar-session-search input { width: 100%; min-width: 0; height: 34px; padding: 0 !important; border: 0 !important; outline: 0; background: transparent !important; font-size: 12px; }
        .browser-panel-intro { margin: -1px 0 12px; color: ${isLight ? "#64748b" : "#a5b4c8"}; font-size: 12px; line-height: 1.45; }
        .browser-panel-section { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 11px 0 8px; padding-top: 12px; border-top: 1px solid ${isLight ? "#dbe5f1" : "#334155"}; }
        .browser-panel-section strong { font-size: 12px; }
        .browser-panel-status { font-size: 11px; color: ${isLight ? "#475569" : "#a5b4c8"}; }
        .browser-panel-empty { padding: 20px 16px; border: 1px dashed ${isLight ? "#a9c5e8" : "#49658a"}; border-radius: 12px; background: ${isLight ? "#f4f8ff" : "#14243d"}; }
        .browser-panel-empty strong { display: block; margin-bottom: 6px; color: ${isLight ? "#172b4d" : "#e2e8f0"}; font-size: 14px; }
        .browser-panel-empty p { margin: 0; color: ${isLight ? "#526780" : "#a5b4c8"}; font-size: 12px; line-height: 1.5; }
        .browser-panel-empty p + p { margin-top: 9px; }
        .workbench-shell .attachment-menu { border: 1px solid ${isLight ? "#bfd2ea" : "#405470"} !important; background: ${isLight ? "#fff" : "#142238"} !important; box-shadow: 0 16px 36px rgba(15,23,42,.18) !important; }
        .workbench-shell[data-theme="light"] .attachment-menu button { background: transparent !important; color: #1e293b !important; }
        .workbench-shell[data-theme="light"] .attachment-menu button:hover { background: #e8f1ff !important; color: #1d4ed8 !important; }
        .workbench-shell[data-theme="dark"] .attachment-menu button { background: transparent !important; color: #e2e8f0 !important; }
        .workbench-shell[data-theme="dark"] .attachment-menu button:hover { background: #203b60 !important; }
        .sidebar-section-heading { display: flex; align-items: center; justify-content: space-between; min-height: 30px; padding: 0 5px; color: ${isLight ? "#526780" : "#a5b4c8"}; font-size: 12px; font-weight: 700; }
        .sidebar-section-heading--recents { margin-top: 18px; padding-top: 15px; border-top: 1px solid ${isLight ? "#dbe5f1" : "#334155"}; }
        .workbench-shell[data-theme] .sidebar-add-button { width: 28px !important; height: 28px !important; border: 1px solid transparent !important; border-radius: 8px !important; background: transparent !important; color: ${isLight ? "#526780" : "#a5b4c8"} !important; font-size: 18px !important; }
        .workbench-shell[data-theme] .sidebar-add-button:hover { border-color: #93c5fd !important; background: ${isLight ? "#e8f1ff" : "#1d3b66"} !important; color: ${isLight ? "#1d4ed8" : "#bfdbfe"} !important; }
        .sidebar-project-row { min-height: 38px; border-radius: 9px; }
        .workbench-shell[data-theme="light"] .sidebar-project-button { background: transparent !important; color: #24344d !important; }
        .workbench-shell[data-theme="dark"] .sidebar-project-button { background: transparent !important; color: #dbeafe !important; }
        .workbench-shell[data-theme] .sidebar-project-button:hover, .workbench-shell[data-theme] .sidebar-project-button[aria-current="page"] { background: ${isLight ? "#e8f1ff" : "#1d3b66"} !important; }
        .sidebar-project-chevron { flex: none; width: 12px; color: ${isLight ? "#64748b" : "#a5b4c8"}; font-size: 12px; }
        .session-row { min-height: 36px; border-radius: 8px; }
        .session-row--nested { margin-left: 18px; padding-left: 4px !important; }
        .workbench-shell[data-theme] .session-row-select { min-height: 34px; border-radius: 7px !important; background: transparent !important; color: ${isLight ? "#334155" : "#d2def0"} !important; }
        .workbench-shell[data-theme="light"] .session-row-select:hover { background: #eef5ff !important; }
        .workbench-shell[data-theme="light"] .session-row-select[aria-current="page"] { background: #dbeafe !important; color: #173c7e !important; border-left-color: #2563eb !important; font-weight: 700; }
        .workbench-shell[data-theme="dark"] .session-row-select[aria-current="page"] { background: #1d3b66 !important; color: #eff6ff !important; border-left-color: #60a5fa !important; font-weight: 700; }
        .workbench-composer { padding: 14px 16px 16px !important; border-radius: 16px !important; }
        .workbench-composer .run-scope { margin-bottom: 12px; }
        .workbench-composer .run-scope-summary { min-height: 34px; padding: 4px 9px; border-radius: 10px; }
        .workbench-composer .run-scope-indicators { gap: 6px; }
        .workbench-composer .composer-goal-input { display: block; min-height: 100px; padding: 12px 14px !important; border: 1px solid ${isLight ? "#cbd8e8" : "#405470"} !important; border-radius: 10px; background: ${isLight ? "#fff" : "#172033"} !important; color: ${isLight ? "#0f172a" : "#f8fafc"} !important; line-height: 1.5; }
        .workbench-composer .composer-goal-input:focus { outline: none; border-color: #3b82f6 !important; box-shadow: 0 0 0 3px rgba(59,130,246,.14); }
        .composer-toolbar { align-items: center; margin-top: 12px !important; }
        .workbench-shell[data-theme] .composer-icon-button { width: 34px !important; height: 34px !important; border: 1px solid ${isLight ? "#cbd8e8" : "#405470"} !important; background: ${isLight ? "#f5f8fc" : "#17243a"} !important; color: ${isLight ? "#1e293b" : "#dbeafe"} !important; }
        .workbench-shell[data-theme] .composer-icon-button:hover { border-color: #93c5fd !important; background: ${isLight ? "#e8f1ff" : "#1d3b66"} !important; }
        .workbench-shell[data-theme] .composer-submit-button:not(:disabled) { min-height: 36px !important; padding: 7px 16px !important; border-radius: 9px !important; border-color: #2563eb !important; background: #2563eb !important; color: #fff !important; }
        .workbench-shell[data-theme] .composer-submit-button:hover:not(:disabled) { background: #1d4ed8 !important; }
        .workbench-composer .run-option-trigger { min-height: 36px; }
        .composer-scope-controls { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 12px; }
        .composer-scope-controls .run-scope { margin: 0; }
        .composer-scope-controls .run-scope-intent { display: none !important; }
        .composer-scope-controls .run-scope-summary { min-height: 36px; padding: 6px 11px; border: 1px solid ${isLight ? "#cbd8e8" : "#405470"}; background: ${isLight ? "#fff" : "#172033"}; }
        .composer-scope-controls .run-scope-indicators > span { padding: 0; background: transparent; font-size: 12px; }
        .composer-scope-controls .run-scope-panel { inline-size: 270px; max-inline-size: min(86vw, 300px); }
        .composer-target-options { display: grid; gap: 3px; flex: 1 0 100%; min-width: 0; margin: 0; padding: 0 0 7px; border: 0; border-bottom: 1px solid var(--details-border); }
        .composer-target-options legend { padding: 0 0 6px; color: var(--details-text); font-size: 11px; font-weight: 700; }
        .workbench-shell[data-theme] .composer-target-options button { padding: 7px 9px; border: 0 !important; border-radius: 7px; background: transparent !important; color: var(--details-text) !important; font-size: 12px; text-align: left; cursor: pointer; }
        .workbench-shell[data-theme] .composer-target-options button:hover, .workbench-shell[data-theme] .composer-target-options button[aria-pressed="true"] { background: ${isLight ? "#dbeafe" : "#1e3a63"} !important; color: ${isLight ? "#1d4ed8" : "#bfdbfe"} !important; }
        .composer-approval-control { position: relative; display: inline-flex; align-items: center; gap: 12px; min-height: 36px; padding: 6px 11px; box-sizing: border-box; border: 1px solid ${isLight ? "#cbd8e8" : "#405470"}; border-radius: 10px; background: ${isLight ? "#fff" : "#172033"}; color: ${isLight ? "#0f172a" : "#f8fafc"}; font-size: 12px; cursor: pointer; }
        .composer-approval-control::after { content: ""; width: 6px; height: 6px; border-right: 1px solid; border-bottom: 1px solid; transform: rotate(45deg); margin: -3px 2px 0 0; }
        .composer-approval-control:focus-within { outline: 2px solid #3b82f6; outline-offset: 2px; }
        .composer-approval-control select { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
        .composer-approval-control select:disabled { cursor: default; }
        .composer-toolbar { display: grid !important; grid-template-columns: auto auto auto minmax(0, 1fr) auto auto; justify-content: stretch !important; }
        .composer-toolbar .run-model-actions { display: contents !important; }
        .composer-toolbar .run-model-menu { grid-column: 2; justify-self: start; min-width: 0; }
        .composer-toolbar .run-reasoning-menu { grid-column: 3; justify-self: start; min-width: 0; }
        .composer-toolbar .run-reasoning-menu .run-option-popover { width: min(230px, calc(100vw - 32px)); left: auto; right: 0; }
        .composer-toolbar .run-details-control { grid-column: 5; justify-self: end; }
        .composer-toolbar .composer-submit-button, .composer-toolbar .composer-stop-button { grid-column: 6; justify-self: end; }
        @media (max-width: 700px) {
          .workbench-composer { padding: 10px 12px 12px !important; }
          .workbench-composer .composer-goal-input { min-height: 84px; }
          .composer-toolbar { grid-template-columns: minmax(0, 1fr) auto; align-items: stretch; }
          .composer-toolbar .composer-quick-actions { grid-column: 1; grid-row: 1; }
          .composer-toolbar .run-model-menu { grid-column: 1 / 3; grid-row: 2; width: 100%; }
          .composer-toolbar .run-model-menu .run-option-popover { left: auto; right: 0; max-height: min(680px, calc(100dvh - 240px)); overflow-x: hidden; }
          .composer-toolbar .run-model-menu .run-option-model-label > span:first-child { overflow-wrap: anywhere; }
          .composer-toolbar .run-model-menu .run-option-capabilities { flex-wrap: wrap; }
          .composer-toolbar .run-reasoning-menu { grid-column: 1 / 3; grid-row: 3; width: 100%; }
          .composer-toolbar .run-reasoning-menu .run-option-popover { left: 0; right: auto; }
          .composer-toolbar .run-option-trigger { width: 100%; max-width: 100%; min-width: 0; box-sizing: border-box; }
          .composer-toolbar .run-option-trigger strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
          .composer-toolbar .run-details-control { grid-column: 1; grid-row: 4; justify-self: start; }
          .composer-toolbar .composer-submit-button, .composer-toolbar .composer-stop-button { grid-column: 2; grid-row: 4; }
          .composer-toolbar .run-details-control > summary { white-space: nowrap; }
        }
        .workbench-shell[data-theme] .session-row-action { display: inline-flex !important; align-items: center; justify-content: center; width: 28px !important; height: 28px !important; border-radius: 7px !important; border-color: ${isLight ? "#cbd8e8" : "#405470"} !important; background: ${isLight ? "#fff" : "#17243a"} !important; opacity: 0; pointer-events: none; }
        .session-row:hover .session-row-action, .session-row:focus-within .session-row-action { opacity: 1; pointer-events: auto; }
        @media (hover: none) { .workbench-shell[data-theme] .session-row-action { opacity: 1; pointer-events: auto; } }
        .space-items-scroll { align-content: start; }
        .space-empty-state { width: min(100%, 560px); min-height: 220px; justify-self: center; align-self: start; margin-top: clamp(24px, 8vh, 80px); box-sizing: border-box; border: 1px dashed ${isLight ? "#9bbbe3" : "#49658a"} !important; background: ${isLight ? "#f8fbff" : "#14243d"}; }
        .space-empty-state strong { color: ${isLight ? "#16294a" : "#f8fafc"}; font-size: 16px; }
        .space-empty-state p { max-width: 380px; margin: 0; color: ${isLight ? "#526780" : "#a5b4c8"}; font-size: 12px; line-height: 1.5; }
        .space-empty-state-icon { display: grid; place-items: center; width: 44px; height: 44px; border-radius: 12px; background: ${isLight ? "#e5f0ff" : "#1d3b66"}; color: ${isLight ? "#2563eb" : "#93c5fd"}; font-size: 22px; }
        .workbench-shell[data-theme="light"] .space-filter-button[aria-pressed="true"] { background: #dbeafe !important; color: #1d4ed8 !important; }
        .workbench-shell[data-theme="dark"] .space-filter-button[aria-pressed="true"] { background: #1d3b66 !important; color: #bfdbfe !important; }
      `}</style>
      {/* LEFT SIDEBAR: New Conversation, Local/Cloud, Projects, Settings */}
      {showLeftSidebar && <aside
        className="workbench-drawer workbench-drawer--left"
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.defaultPrevented || !restoreScopeAfterSidebar.current) return;
          event.preventDefault();
          if (scopeOpenedSidebar.current) closeLeftSidebar();
          else restoreScopeFocus();
        }}
        style={{ background: "#111113", borderRight: "1px solid #27272a", padding: "12px", display: "flex", flexDirection: "column", gap: 10, height: "100vh", boxSizing: "border-box", overflowY: "auto", position: "relative" }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button
              type="button"
              aria-label="Toggle left sidebar"
              title="Minimize left sidebar"
              onClick={closeLeftSidebar}
              style={{ padding: 4, borderRadius: 6, border: "1px solid #334155", background: "#1e293b", color: "#cbd5e1", cursor: "pointer", display: "inline-flex", alignItems: "center" }}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
                <rect x="1.5" y="2.5" width="13" height="11" rx="2" />
                <line x1="5.5" y1="2.5" x2="5.5" y2="13.5" />
              </svg>
            </button>
            <strong style={{ fontSize: 14 }}>Trussium</strong>
          </div>
          <span style={{ fontSize: 11, color: "#94a3b8" }}>{isTauri ? "Desktop" : "Web"}</span>
        </div>

        <nav className="primary-nav" aria-label="Primary navigation" style={{ display: "grid", gap: 2 }}>
          <button
            className="primary-nav-button"
            type="button"
            aria-label="+ New Conversation"
            onClick={() => { setNewConversationName(""); setNewConversationOpen(true); }}
            style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 8px", border: 0, borderRadius: 7, background: "transparent", color: isLight ? "#1e293b" : "#e2e8f0", cursor: "pointer", fontSize: 12, fontWeight: 500, textAlign: "left" }}
          >
            <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/></svg>
            <span>New run</span>
          </button>
          <button
            className="primary-nav-button"
            aria-current={spaceOpen ? "page" : undefined}
            type="button"
            onClick={async () => {
              setSpaceOpen(true);
              setSurfaceStatus("");
              const itemsRes = await fetch(`${API_BASE}/api/space/items${activeProjectId ? `?project_id=${encodeURIComponent(activeProjectId)}` : ""}`);
              if (itemsRes.ok) {
                setSpaceItems((await itemsRes.json()) as Array<{ id: string; name: string; kind: string; url?: string | null; starred: boolean; shared: boolean }>);
              }
              if (activeProjectId) {
                const res = await fetch(`${API_BASE}/api/projects/${encodeURIComponent(activeProjectId)}/surface`);
                if (res.ok) {
                  const data = (await res.json()) as { instructions: string; guardrails: string; lessons: string };
                  setSurfaceInstructions(data.instructions || "");
                  setSurfaceGuardrails(data.guardrails || "");
                  setSurfaceLessons(data.lessons || "");
                }
              }
            }}
            style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 8px", border: 0, borderRadius: 7, background: spaceOpen ? "rgba(255,255,255,0.08)" : "transparent", color: isLight ? "#1e293b" : "#e2e8f0", cursor: "pointer", fontSize: 12, textAlign: "left" }}
          >
            <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>
            <span>Space</span>
          </button>
          <button className="primary-nav-button" type="button" aria-current={showRightBrowser ? "page" : undefined} onClick={() => transitionBrowserPanel(!showRightBrowser)} style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 8px", border: 0, borderRadius: 7, background: showRightBrowser ? "rgba(255,255,255,0.08)" : "transparent", color: isLight ? "#1e293b" : "#e2e8f0", cursor: "pointer", fontSize: 12, textAlign: "left" }}>
            <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M7 6.5h.01M10 6.5h.01"/></svg>
            <span>Browser tools</span>
          </button>
          <button className="primary-nav-button" type="button" aria-current={settingsOpen ? "page" : undefined} onClick={() => setSettingsOpen(true)} style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 8px", border: 0, borderRadius: 7, background: settingsOpen ? "rgba(255,255,255,0.08)" : "transparent", color: isLight ? "#1e293b" : "#e2e8f0", cursor: "pointer", fontSize: 12, textAlign: "left" }}>
            <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3"/><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2Z"/></svg>
            <span>Settings</span>
          </button>
        </nav>

        <label className="sidebar-session-search">
          <span aria-hidden="true">⌕</span>
          <input type="search" aria-label="Search conversations" placeholder="Search conversations" value={sessionFilter} onChange={(event) => setSessionFilter(event.target.value)} style={{ color: isLight ? "#0f172a" : "#f8fafc" }} />
        </label>

        <div>
          <div className="sidebar-section-heading">
            <span>Projects</span>
            <button className="sidebar-add-button" type="button" aria-label="New project" title="New project" onClick={() => setNewProjectOpen(true)} style={{ padding: 0, cursor: "pointer", lineHeight: 1 }}>+</button>
          </div>
          <div className="session-preview-list" aria-label="Projects and conversations" style={{ display: "grid", gap: 4 }}>
            {projects.map((project) => {
              const projectSessions = visibleSessions.filter((s) => s.project_id === project.id);
              const expanded = sessionFilter.trim().length > 0 || expandedSessionGroups.has(project.id) || projectSessions.some((s) => s.id === activeSessionId);
              return (
                <section
                  key={project.id}
                  aria-label={`${project.name} sessions`}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={async (e) => {
                    e.preventDefault();
                    const draggedId = e.dataTransfer.getData("text/plain");
                    if (!draggedId) return;
                    const res = await fetch(`${API_BASE}/api/sessions/${encodeURIComponent(draggedId)}`, {
                      method: "PATCH",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ project_id: project.id }),
                    });
                    if (res.ok) {
                      const updated = (await res.json()) as SessionRecord;
                      setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
                      if (activeSessionId === updated.id) setActiveProjectId(project.id);
                    }
                  }}
                  style={{ display: "grid", gap: 2 }}
                >
                  <div className="sidebar-project-row" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 4, minWidth: 0, width: "100%" }}>
                    <button className="sidebar-project-button" type="button" aria-expanded={expanded} aria-current={activeProjectId === project.id ? "page" : undefined} onClick={() => { setActiveProjectId(project.id); setExpandedSessionGroups((current) => { const next = new Set(current); if (next.has(project.id)) next.delete(project.id); else next.add(project.id); return next; }); }} style={{ display: "flex", alignItems: "center", gap: 7, flex: 1, minWidth: 0, overflow: "hidden", padding: "8px", border: 0, borderRadius: 8, cursor: "pointer", fontSize: 12, fontWeight: 600, textAlign: "left" }}>
                      <span className="sidebar-project-chevron" aria-hidden="true">{expanded ? "⌄" : "›"}</span>
                      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{ flex: "none", opacity: 0.8 }}><path d="M3.5 6.5h6l1.7 2h9.3v8.7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V6.5Z"/><path d="M3.5 6.5v-1a2 2 0 0 1 2-2h3l1.7 2"/></svg>
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>{project.name}</span>
                    </button>
                    <button className="sidebar-add-button" type="button" aria-label={`New chat in ${project.name}`} title="New chat" onClick={() => { setActiveProjectId(project.id); setNewConversationName(""); setNewConversationOpen(true); }} style={{ padding: 0, cursor: "pointer", lineHeight: 1, flex: "none" }}>+</button>
                  </div>
                  {expanded && projectSessions.map((session) => (
                    <div key={session.id} className="session-row session-row--nested" draggable onDragStart={(e) => e.dataTransfer.setData("text/plain", session.id)} style={{ display: "flex", alignItems: "center", gap: 4 }}>
                      {renamingSessionId === session.id ? (
                        <input
                          autoFocus
                          value={renameDraft}
                          onChange={(e) => setRenameDraft(e.target.value)}
                          onKeyDown={async (e) => {
                            if (e.key === "Escape") { setRenamingSessionId(null); return; }
                            if (e.key === "Enter") {
                              const nextTitle = renameDraft.trim();
                              setRenamingSessionId(null);
                              if (!nextTitle || nextTitle === session.title) return;
                              const res = await fetch(`${API_BASE}/api/sessions/${encodeURIComponent(session.id)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: nextTitle }) });
                              if (res.ok) { const u = (await res.json()) as SessionRecord; setSessions((p) => p.map((s) => (s.id === u.id ? u : s))); }
                            }
                          }}
                          onBlur={async () => {
                            const nextTitle = renameDraft.trim();
                            setRenamingSessionId(null);
                            if (!nextTitle || nextTitle === session.title) return;
                            const res = await fetch(`${API_BASE}/api/sessions/${encodeURIComponent(session.id)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: nextTitle }) });
                            if (res.ok) { const u = (await res.json()) as SessionRecord; setSessions((p) => p.map((s) => (s.id === u.id ? u : s))); }
                          }}
                          style={{ ...inputStyle, flex: 1, minWidth: 0, fontSize: 12, padding: "4px 8px" }}
                        />
                      ) : (
                        <button className="session-row-select" type="button" aria-current={activeSessionId === session.id ? "page" : undefined} onClick={() => { setActiveSessionId(session.id); setActiveProjectId(session.project_id || ""); }} style={{ display: "flex", alignItems: "center", gap: 6, flex: 1, minWidth: 0, padding: "7px 8px", border: 0, borderLeft: activeSessionId === session.id ? "3px solid #3b82f6" : "3px solid transparent", textAlign: "left", fontSize: 12, cursor: "pointer" }}>
                          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{session.title}</span>
                        </button>
                      )}
                      <button type="button" className="session-row-action" aria-label={`Rename ${session.title}`} title="Rename session" onClick={() => { setRenamingSessionId(session.id); setRenameDraft(session.title); }} style={{ width: 24, height: 24, padding: 0, borderRadius: 6, border: "1px solid #cbd8e8", background: "transparent", color: isLight ? "#475569" : "#cbd5e1", cursor: "pointer", flex: "none" }}><SessionActionIcon kind="rename" /></button>
                      <button type="button" className="session-row-action" aria-label={`${showArchivedSessions ? "Restore" : "Archive"} ${session.title}`} title={showArchivedSessions ? "Restore session" : "Archive session"} onClick={() => void updateSessionArchive(session.id, !showArchivedSessions)} style={{ width: 24, height: 24, padding: 0, borderRadius: 6, border: "1px solid #cbd8e8", background: "transparent", color: isLight ? "#475569" : "#cbd5e1", cursor: "pointer", flex: "none" }}><SessionActionIcon kind={showArchivedSessions ? "restore" : "archive"} /></button>
                      {showArchivedSessions && <button type="button" className="session-row-action" aria-label={`Delete ${session.title}`} title="Delete permanently" onClick={() => void deleteSession(session.id)} style={{ width: 24, height: 24, padding: 0, borderRadius: 6, border: "1px solid #fca5a5", background: "transparent", color: "#dc2626", cursor: "pointer", flex: "none" }}>×</button>}
                    </div>
                  ))}
                </section>
              );
            })}
          </div>
          <div className="sidebar-section-heading sidebar-section-heading--recents">Recents</div>
          {(() => {
            const recentSessions = visibleSessions.filter((s) => !s.project_id);
            if (recentSessions.length === 0) {
              return <div style={{ padding: "4px 8px", color: "#64748b", fontSize: 12 }}>No chats</div>;
            }
            return (
              <div style={{ display: "grid", gap: 2 }}>
                {recentSessions.map((session) => (
                  <div key={session.id} className="session-row" draggable onDragStart={(e) => e.dataTransfer.setData("text/plain", session.id)} style={{ display: "flex", alignItems: "center", gap: 4 }}>
                    <button className="session-row-select" type="button" aria-current={activeSessionId === session.id ? "page" : undefined} onClick={() => { setActiveSessionId(session.id); setActiveProjectId(""); }} style={{ display: "flex", alignItems: "center", gap: 6, flex: 1, minWidth: 0, padding: "7px 8px", border: 0, borderLeft: activeSessionId === session.id ? "3px solid #3b82f6" : "3px solid transparent", textAlign: "left", fontSize: 12, cursor: "pointer" }}>
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{session.title}</span>
                    </button>
                    <button type="button" className="session-row-action" aria-label={`Rename ${session.title}`} title="Rename session" onClick={() => { setActiveSessionId(session.id); void renameActiveSession(session.id); }} style={{ width: 24, height: 24, padding: 0, borderRadius: 6, border: "1px solid #cbd8e8", background: "transparent", color: isLight ? "#475569" : "#cbd5e1", cursor: "pointer", flex: "none" }}><SessionActionIcon kind="rename" /></button>
                    <button type="button" className="session-row-action" aria-label={`${showArchivedSessions ? "Restore" : "Archive"} ${session.title}`} title={showArchivedSessions ? "Restore session" : "Archive session"} onClick={() => void updateSessionArchive(session.id, !showArchivedSessions)} style={{ width: 24, height: 24, padding: 0, borderRadius: 6, border: "1px solid #cbd8e8", background: "transparent", color: isLight ? "#475569" : "#cbd5e1", cursor: "pointer", flex: "none" }}><SessionActionIcon kind={showArchivedSessions ? "restore" : "archive"} /></button>
                  </div>
                ))}
              </div>
            );
          })()}
        </div>

        {newProjectOpen && (
          <div className="settings-overlay" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setNewProjectOpen(false); }}>
            <section role="dialog" aria-modal="true" aria-labelledby="new-project-heading" style={{ width: "min(460px, calc(100vw - 32px))", padding: 24, borderRadius: 16, background: isLight ? "#ffffff" : "#111827", border: `1px solid ${isLight ? "#bfdbfe" : "#334155"}`, boxShadow: "0 24px 60px rgba(15,23,42,.24)" }}>
              <h2 id="new-project-heading" style={{ margin: 0, fontSize: 21 }}>New project</h2><p style={{ margin: "6px 0 18px", color: isLight ? "#64748b" : "#94a3b8", fontSize: 13 }}>Link a workspace folder and runtime settings.</p>
              <div style={{ display: "grid", gap: 10 }}>
                <label style={{ display: "grid", gap: 5, fontSize: 12 }}>Project name<input autoFocus placeholder="e.g. Cloud API" value={newName} onChange={(e) => setNewName(e.target.value)} style={{ ...inputStyle, fontSize: 14 }} /></label>
                <label style={{ display: "grid", gap: 5, fontSize: 12 }}>Folder path
                  <div style={{ display: "flex", gap: 6 }}>
                    <input placeholder="/workspace/project" value={newPath} onChange={(e) => setNewPath(e.target.value)} style={{ ...inputStyle, flex: 1, fontSize: 13 }} />
                    <button type="button" onClick={() => { const p = newPath.trim(); if (p) { setNewFolders((prev) => (prev.includes(p) ? prev : [...prev, p])); setNewPath(""); } }} style={{ padding: "6px 8px", borderRadius: 7, cursor: "pointer" }}>+ Add</button>
                    <button
                      type="button"
                      onClick={async () => {
                        const res = await fetch(`${API_BASE}/api/system/pick-folders`, { method: "POST" });
                        if (res.ok) {
                          const data = (await res.json()) as { folders?: string[] };
                          const picked = data.folders || [];
                          if (picked.length > 0) {
                            setNewFolders((prev) => Array.from(new Set([...prev, ...picked])));
                          }
                        }
                      }}
                      style={{ padding: "6px 8px", borderRadius: 7, cursor: "pointer" }}
                    >
                      Browse...
                    </button>
                  </div>
                </label>
                {newFolders.length > 0 && (
                  <div style={{ display: "grid", gap: 4 }}>
                    {newFolders.map((folder) => (
                      <div key={folder} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, padding: "4px 8px", borderRadius: 6, background: isLight ? "#f1f5f9" : "#1e293b", fontSize: 11 }}>
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{folder}</span>
                        <button type="button" aria-label={`Remove ${folder}`} onClick={() => setNewFolders((prev) => prev.filter((f) => f !== folder))} style={{ border: 0, background: "transparent", color: "#94a3b8", cursor: "pointer", fontSize: 13, padding: "0 4px" }}>×</button>
                      </div>
                    ))}
                  </div>
                )}
                <select value={newTarget} onChange={(e) => setNewTarget(e.target.value as Target)} style={{ ...inputStyle, fontSize: 13 }}><option value="local">Local Host</option><option value="cloud">Trussium Cloud</option><option value="kubernetes">Kubernetes</option></select>
                <select value={newCodingModel} onChange={(e) => setNewCodingModel(e.target.value)} style={{ ...inputStyle, fontSize: 13 }}><option value="">Coding: Inherit Settings</option><option value="auto">Coding: auto</option>{availableModels.map((m) => <option key={m} value={m}>{m}</option>)}</select>
                <select value={newVisionModel} onChange={(e) => setNewVisionModel(e.target.value)} style={{ ...inputStyle, fontSize: 13 }}><option value="">Vision: Inherit Settings</option><option value="auto">Vision: auto</option>{availableModels.map((m) => <option key={m} value={m}>{m}</option>)}</select>
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 20 }}><button type="button" onClick={() => setNewProjectOpen(false)} style={{ padding: "9px 14px", borderRadius: 8, cursor: "pointer" }}>Cancel</button><button type="button" disabled={!newName.trim()} onClick={async () => { await createProject(); setNewProjectOpen(false); }} style={{ padding: "9px 16px", borderRadius: 8, border: 0, background: "#2563eb", color: "#fff", cursor: newName.trim() ? "pointer" : "default", opacity: newName.trim() ? 1 : .5, fontWeight: 700 }}>Create project</button></div>
            </section>
          </div>
        )}


        <div style={{ marginTop: "auto", paddingTop: 10, borderTop: isLight ? "1px solid #e2e8f0" : "1px solid #1e293b", display: "grid", gap: 6 }}>
          <button type="button" onClick={() => { setSettingsSection("account"); setSettingsOpen(true); }} aria-label="Account status" style={{ display: "flex", alignItems: "center", gap: 10, padding: "6px 6px", border: 0, borderRadius: 8, background: "transparent", cursor: "pointer", textAlign: "left", width: "100%" }}>
            <span aria-hidden="true" style={{ position: "relative", width: 32, height: 32, borderRadius: "50%", background: isLight ? "#e2e8f0" : "#1e293b", color: isLight ? "#0f172a" : "#f8fafc", display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: 12, fontWeight: 700, flex: "none" }}>
              {(authStatus.email || "T").slice(0, 1).toUpperCase()}
              <span style={{ position: "absolute", right: 0, bottom: 0, width: 9, height: 9, borderRadius: "50%", border: `2px solid ${isLight ? "#ffffff" : "#0f172a"}`, background: authStatus.signed_in ? "#22c55e" : authStatus.auth_error === "expired" ? "#f59e0b" : "#94a3b8" }} />
            </span>
            <span style={{ display: "grid", minWidth: 0 }}>
              <span style={{ fontSize: 13, fontWeight: 600, color: isLight ? "#0f172a" : "#f8fafc", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {authStatus.email || "Trussium Account"}
              </span>
              <span style={{ fontSize: 11, color: "#94a3b8" }}>
                {authStatus.signed_in ? "Connected" : authStatus.auth_error === "expired" ? "Session expired · Sign in" : "Not signed in · Sign in"}
              </span>
            </span>
          </button>
        </div>
        <div
          role="separator"
          aria-label="Resize left sidebar"
          aria-orientation="vertical"
          onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); leftDrag.current = { startX: e.clientX, startWidth: leftSidebarWidth }; }}
          onPointerMove={(e) => { if (leftDrag.current) setLeftSidebarWidth(Math.max(220, Math.min(520, leftDrag.current.startWidth + e.clientX - leftDrag.current.startX))); }}
          onPointerUp={() => { leftDrag.current = null; }}
          style={{ position: "absolute", top: 0, right: 0, bottom: 0, width: 5, cursor: "col-resize", zIndex: 5 }}
        />
      </aside>}

      {showLeftSidebar && <button
        type="button"
        aria-label="Close sidebar"
        className="mobile-sidebar-backdrop"
        onClick={closeLeftSidebar}
      />}

      {/* CENTER: Chat-like Conversation & Compact Dropdowns */}
      <main className="workbench-main" style={{ background: isLight ? "#f8fafc" : "#18181b", display: "flex", flexDirection: "column", height: "100vh", overflow: "hidden", boxSizing: "border-box" }}>
        <div style={{ flex: 1, overflowY: "auto", padding: "0 18px 12px" }}>
          <div className="workbench-header" style={{ position: "sticky", top: 0, zIndex: 20, background: isLight ? "#f8fafc" : "#141416", height: 50, minHeight: 50, boxSizing: "border-box", padding: 0, borderBottom: isLight ? "1px solid #e2e8f0" : "1px solid #27272a", display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10, gap: 12 }}>
            <div className="workbench-header-summary" style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, overflow: "hidden", flexWrap: "nowrap", whiteSpace: "nowrap" }}>
              {!showLeftSidebar && (
                <button
                  type="button"
                  aria-label="Toggle left sidebar"
                  title="Expand left sidebar"
                  onClick={() => setShowLeftSidebar(true)}
                  style={{ padding: 4, borderRadius: 6, border: "1px solid #334155", background: "#0f172a", color: "#cbd5e1", cursor: "pointer", display: "inline-flex", alignItems: "center" }}
                >
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
                    <rect x="1.5" y="2.5" width="13" height="11" rx="2" />
                    <line x1="5.5" y1="2.5" x2="5.5" y2="13.5" />
                  </svg>
                </button>
              )}
              <strong>{activeProject ? activeProject.name : "Default Workspace"}</strong>
              <span role="status" style={{ fontSize: 11, color: "#94a3b8" }}>Status: {stopStatusLabel ?? runStatus}</span>
              {visibleRunActive && <span className="workbench-working-pill" role="status"><span aria-hidden="true">◌</span> Working</span>}
              {!visibleRunActive && runTiming && runTiming.runId === visibleLiveSteps?.runId && <span className="workbench-worked-pill" role="status">Worked for {Math.max(0, Math.round(runTiming.elapsedMs / 1000))}s</span>}
              <div
                style={{ position: "relative" }}
                onMouseEnter={() => setShowTelemetryPopover(true)}
                onMouseLeave={() => setShowTelemetryPopover(false)}
              >
                <button
                  type="button"
                  onClick={() => setShowTelemetryPopover((v) => !v)}
                  title={runtimeTotals ? `Runtime total: ${runtimeTotals.total_tokens.toLocaleString()} tokens · est. $${runtimeTotals.estimated_cost_usd.toFixed(4)}` : "Aggregate runtime token and cost utilization"}
                  aria-expanded={showTelemetryPopover}
                  style={{ fontSize: 12, padding: "3px 8px", borderRadius: 999, border: "1px solid transparent", background: "transparent", color: isLight ? "#475569" : "#94a3b8", cursor: "pointer", display: "inline-flex", alignItems: "center", gap: 6 }}
                >
                  {(() => {
                    const tokens = runtimeTotals?.total_tokens ?? 0;
                    const limit = 128000;
                    const pct = Math.min(1, Math.max(0.02, tokens / Math.max(1, limit)));
                    const r = 7;
                    const c = 2 * Math.PI * r;
                    const label = tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : `${tokens}`;
                    return (
                      <>
                        <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true" style={{ transform: "rotate(-90deg)" }}>
                          <circle cx="9" cy="9" r={r} fill="none" stroke={isLight ? "#cbd5e1" : "#3f3f46"} strokeWidth="2.4" />
                          <circle cx="9" cy="9" r={r} fill="none" stroke={isLight ? "#334155" : "#e4e4e7"} strokeWidth="2.4" strokeDasharray={c} strokeDashoffset={c * (1 - pct)} strokeLinecap="round" />
                        </svg>
                        <span style={{ fontVariantNumeric: "tabular-nums" }}>{runtimeTotals ? label : "—"}</span>
                      </>
                    );
                  })()}
                </button>
                {showTelemetryPopover && (
                  <div style={{ position: "absolute", top: "120%", left: 0, zIndex: 30, minWidth: 220, padding: 10, borderRadius: 10, background: isLight ? "#ffffff" : "#18181b", border: "1px solid #334155", boxShadow: "0 8px 24px rgba(0,0,0,0.35)", fontSize: 11, color: isLight ? "#0f172a" : "#e2e8f0" }}>
                    <div style={{ fontWeight: 700, marginBottom: 6 }}>Runtime totals</div>
                    <div style={{ marginBottom: 6 }}>Aggregate requests, not the next call’s context.</div>
                    {runtimeTotals ? (
                      <>
                        <div>Requests: {runtimeTotals.requests} · Fallbacks: {runtimeTotals.fallbacks}</div>
                        <div>Cloud: {runtimeTotals.cloud_tokens.toLocaleString()} tokens</div>
                        <div>Local: {runtimeTotals.local_tokens.toLocaleString()} tokens</div>
                        <div>Estimated cost: ${runtimeTotals.estimated_cost_usd.toFixed(4)}</div>
                      </>
                    ) : <div>Usage totals not reported.</div>}
                    {telemetry && telemetry.dailyHistory.length > 0 && (
                      <div style={{ marginTop: 8, paddingTop: 6, borderTop: "1px solid #334155" }}>
                        <div style={{ fontWeight: 600, marginBottom: 4 }}>Daily Usage (Time Series)</div>
                        <div style={{ display: "flex", alignItems: "flex-end", gap: 3, height: 36 }}>
                          {(() => {
                            const days = telemetry.dailyHistory;
                            const maxTok = Math.max(1, ...days.map((d) => d.total_tokens));
                            return days.map((d) => {
                              const h = Math.max(4, Math.round((d.total_tokens / maxTok) * 32));
                              return (
                                <div
                                  key={d.date}
                                  title={`${d.date} · ${d.total_tokens.toLocaleString()} tok · $${d.estimated_cost_usd.toFixed(4)}`}
                                  style={{ width: 10, height: h, borderRadius: 2, background: "#3b82f6" }}
                                />
                              );
                            });
                          })()}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
            <div className="workbench-header-agents">
              {activeProject?.folder_path && <button type="button" className="primary-nav-button"
                onClick={() => setReviewSource({ kind: "projects", id: activeProject.id, label: activeProject.name })}
                style={{ border: "1px solid #567095", borderRadius: 7, color: "inherit", cursor: "pointer" }}>
                Changes
              </button>}
              {activeSessionId && (
                <div className="session-sync-controls" style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    disabled={sessionSyncBusy}
                    onClick={() => void syncActiveSession()}
                    style={{
                      padding: "4px 9px",
                      borderRadius: 7,
                      border: "1px solid #334155",
                      background: isLight ? "#ffffff" : "#0f172a",
                      color: isLight ? "#0f172a" : "#e2e8f0",
                      fontSize: 11,
                      fontWeight: 600,
                      cursor: sessionSyncBusy ? "wait" : "pointer",
                    }}
                  >
                    {sessionSyncBusy ? "Syncing…" : "Sync session"}
                  </button>
                  {typeof sessionSyncVersions[activeSessionId] === "number" && (
                    <span
                      role="status"
                      style={{
                        fontSize: 11,
                        padding: "2px 7px",
                        borderRadius: 999,
                        border: "1px solid #10b981",
                        color: "#10b981",
                      }}
                    >
                      Synced v{sessionSyncVersions[activeSessionId]}
                    </span>
                  )}
                  {sessionSyncNotice?.type === "conflict" && (
                    <span
                      role="alert"
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 6,
                        fontSize: 11,
                        padding: "2px 8px",
                        borderRadius: 7,
                        border: "1px solid #f59e0b",
                        background: isLight ? "#fffbeb" : "rgba(245,158,11,0.14)",
                        color: isLight ? "#92400e" : "#fcd34d",
                      }}
                    >
                      <span>{sessionSyncNotice.message}</span>
                      {typeof sessionSyncNotice.currentVersion === "number" && (
                        <button
                          type="button"
                          onClick={() => void syncActiveSession(sessionSyncNotice.currentVersion)}
                          style={{
                            padding: "1px 6px",
                            borderRadius: 5,
                            border: "1px solid #f59e0b",
                            background: "transparent",
                            color: "inherit",
                            fontSize: 10,
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          Sync on v{sessionSyncNotice.currentVersion}
                        </button>
                      )}
                    </span>
                  )}
                  {sessionSyncNotice?.type === "error" && (
                    <span
                      role="alert"
                      style={{
                        fontSize: 11,
                        padding: "2px 8px",
                        borderRadius: 7,
                        border: "1px solid #ef4444",
                        color: "#fca5a5",
                      }}
                    >
                      {sessionSyncNotice.message}
                    </span>
                  )}
                </div>
              )}
              {Object.values(subagents).map((sub) => (
                  <span
                    key={sub.id}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      fontSize: 11,
                      padding: "2px 7px",
                      borderRadius: 999,
                      border: `1px solid ${sub.status === "running" ? "#10b981" : "#475569"}`,
                      background: sub.status === "running" ? "#065f46" : "#0f172a",
                      color: "#e2e8f0",
                    }}
                  >
                    <span>
                      <strong>{sub.id}</strong> ({sub.role}): <code>{sub.model}</code>
                    </span>
                    {sub.status === "running" && runId && (
                      <button
                        type="button"
                        title={`Cancel subagent ${sub.id}`}
                        aria-label={`Cancel subagent ${sub.id}`}
                        onClick={() => {
                          void fetch(`${API_BASE}/api/runs/${encodeURIComponent(runId)}/subagents/${encodeURIComponent(sub.id)}/cancel`, {
                            method: "POST",
                          });
                        }}
                        style={{
                          background: "transparent",
                          border: "none",
                          color: "#fca5a5",
                          cursor: "pointer",
                          padding: 0,
                          fontSize: 13,
                          lineHeight: 1,
                        }}
                      >
                        ×
                      </button>
                    )}
                  </span>
                ))}
            </div>
          </div>

          {sessionMessages.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6, maxWidth: 960, width: "100%", margin: "0 auto 12px auto", padding: "0 24px", boxSizing: "border-box" }}>
              {sessionMessages.map((m, messageIndex) => {
                const isUser = m.role === "user";
                const nextMessage = sessionMessages[messageIndex + 1];
                const cachedProgress = isUser && nextMessage?.run_id && visibleCachedSteps
                  ? visibleCachedSteps.find((snapshot) => snapshot.runId === nextMessage.run_id)
                  : undefined;
                // While a run is starting there is no assistant message yet.
                // Associate the newest submitted user message with its run so
                // the loading card is visible immediately, before the first
                // streamed event arrives.
                const pendingRunId = isUser && !nextMessage
                  ? acceptedPrompts.find((prompt) => prompt.content === m.content && prompt.run_id === runId)?.run_id
                  : undefined;
                const messageRunId = nextMessage?.run_id ?? pendingRunId;
                const isCurrentRun = Boolean(
                  isUser
                  && messageRunId
                  && messageRunId === runId
                  && isRunActive,
                );
                const showProgressAfterMessage = isUser && (
                  isCurrentRun
                  || cachedProgress
                );
                const activeRunModel = visibleRunContext?.model ?? selectedModel;
                const isImageGenerationRun = Boolean(
                  modelCapabilities[activeRunModel]?.image_generation
                  || modelCapabilities[selectedModel]?.image_generation,
                );
                return (
                  <Fragment key={m.id}>
                    <div
                      style={{
                        alignSelf: isUser ? "flex-end" : "flex-start",
                        maxWidth: isUser ? "75%" : "85%",
                        padding: isUser ? "10px 14px" : "4px 0",
                        borderRadius: isUser ? 16 : 0,
                        background: isUser
                          ? (isLight ? "#dbeafe" : "rgba(37, 99, 235, 0.22)")
                          : "transparent",
                        border: isUser
                          ? (isLight ? "1px solid #bfdbfe" : "1px solid rgba(59, 130, 246, 0.35)")
                          : "none",
                        color: isLight ? "#0f172a" : "#e4e4e7",
                        fontSize: 14,
                        lineHeight: 1.55,
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-word",
                      }}
                    >
                      {renderMessageContent(m.content, isLight)}
                    </div>
                    {!isUser && m.run_id && !(isRunActive && m.run_id === runId) && (() => {
                      const targetRunId = m.run_id;
                      const checkpoints = runCheckpoints[targetRunId] ?? [];
                      if (checkpoints.length === 0) return null;
                      const pendingCount = checkpoints.filter((cp) => !cp.undone_at).length;
                      const undoState = runUndoState[targetRunId];
                      return (
                        <div
                          className="run-checkpoint-actions"
                          data-run-id={targetRunId}
                          style={{
                            alignSelf: "flex-start",
                            display: "flex",
                            flexDirection: "column",
                            gap: 6,
                            marginTop: -2,
                            marginBottom: 4,
                            maxWidth: "85%",
                            fontSize: 12,
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                            {pendingCount > 0 ? (
                              <button
                                type="button"
                                disabled={Boolean(undoState?.busy)}
                                onClick={() => void undoRunEdits(targetRunId, false)}
                                style={{
                                  padding: "4px 10px",
                                  borderRadius: 7,
                                  border: `1px solid ${isLight ? "#cbd5e1" : "#334155"}`,
                                  background: isLight ? "#f8fafc" : "#0f172a",
                                  color: isLight ? "#334155" : "#cbd5e1",
                                  fontSize: 11,
                                  fontWeight: 600,
                                  cursor: undoState?.busy ? "wait" : "pointer",
                                }}
                              >
                                {undoState?.busy
                                  ? "Undoing…"
                                  : `Undo edits (${pendingCount} ${pendingCount === 1 ? "file" : "files"})`}
                              </button>
                            ) : (
                              <span
                                role="status"
                                style={{
                                  fontSize: 11,
                                  color: isLight ? "#166534" : "#86efac",
                                  fontWeight: 600,
                                }}
                              >
                                {undoState?.undoneSummary ?? "Edits undone."}
                              </span>
                            )}
                          </div>
                          {undoState?.conflictFiles && undoState.conflictFiles.length > 0 && (
                            <div
                              role="alert"
                              style={{
                                padding: "8px 10px",
                                borderRadius: 8,
                                border: "1px solid rgba(245, 158, 11, 0.55)",
                                background: isLight ? "#fffbeb" : "rgba(245, 158, 11, 0.12)",
                                color: isLight ? "#92400e" : "#fde68a",
                                display: "grid",
                                gap: 6,
                              }}
                            >
                              <div>
                                <strong>Conflict:</strong>{" "}
                                {undoState.conflictFiles.length === 1
                                  ? "This file was modified after the run:"
                                  : "These files were modified after the run:"}
                              </div>
                              <ul style={{ margin: 0, paddingLeft: 18, fontFamily: "monospace", fontSize: 11 }}>
                                {undoState.conflictFiles.map((filePath) => (
                                  <li key={filePath}>{filePath}</li>
                                ))}
                              </ul>
                              <div>
                                <button
                                  type="button"
                                  disabled={Boolean(undoState.busy)}
                                  onClick={() => void undoRunEdits(targetRunId, true)}
                                  style={{
                                    padding: "4px 10px",
                                    borderRadius: 6,
                                    border: "1px solid #d97706",
                                    background: "#d97706",
                                    color: "#fff",
                                    fontSize: 11,
                                    fontWeight: 700,
                                    cursor: undoState.busy ? "wait" : "pointer",
                                  }}
                                >
                                  Force undo
                                </button>
                              </div>
                            </div>
                          )}
                          {undoState?.error && (
                            <div role="alert" style={{ fontSize: 11, color: isLight ? "#b91c1c" : "#fca5a5" }}>
                              {undoState.error}
                            </div>
                          )}
                        </div>
                      );
                    })()}
                    {showProgressAfterMessage && (
                      isCurrentRun && visibleRunActive && isImageGenerationRun ? (
                        <ImageGenerationLoader
                          elapsedMs={runTiming?.elapsedMs ?? 0}
                          isLight={isLight}
                        />
                      ) : (
                        <TaskProgress
                          maxSteps={selectedTarget === "cloud" ? 12 : 50}
                          events={cachedProgress?.events ?? (isCurrentRun ? events : [])}
                          elapsedMs={cachedProgress ? Math.max(0, ((cachedProgress.events.at(-1)?._ts ?? 0) - (cachedProgress.events[0]?._ts ?? 0))) : (isCurrentRun ? runTiming?.elapsedMs ?? 0 : 0)}
                          isActive={isCurrentRun && visibleRunActive}
                          isLight={isLight}
                          updatesInterrupted={visibleLiveSteps?.updatesInterrupted}
                        />
                      )
                    )}
                  </Fragment>
                );
              })}
            </div>
          )}

          {!activeSessionId && oneOffResult?.scope === composerScope && oneOffResult.outcome && (
            <OneOffRunResult outcome={oneOffResult.outcome} isLight={isLight} />
          )}

          {showEmptyWorkbench ? (
            <section aria-labelledby="workbench-heading" style={{ maxWidth: 760, margin: "clamp(28px, 10vh, 72px) auto 18px", padding: "0 12px", textAlign: "center" }}>
              <h1 id="workbench-heading" style={{ fontSize: "clamp(22px, 5vw, 32px)", lineHeight: 1.2, margin: "0 0 10px" }}>What should the agent do?</h1>
              <p id="workbench-goal-guidance" style={{ fontSize: 14, lineHeight: 1.5, color: isLight ? "#475569" : "#cbd5e1", margin: 0 }}>
                Describe the outcome you want and anything the agent should leave unchanged.
              </p>
              <div className="empty-workbench-cards" aria-label="Suggested workflows" style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 10, marginTop: 28, textAlign: "left" }}>
                {[['Analyze a project', 'Review files, dependencies, and risks'], ['Build a browser workflow', 'Navigate, inspect, and capture evidence'], ['Plan a change', 'Turn an outcome into an actionable plan']].map(([title, description]) => (
                  <button key={title} type="button" onClick={() => updateGoal(`${title}: `)} style={{ minHeight: 96, padding: "14px", borderRadius: 12, border: `1px solid ${isLight ? "#bfdbfe" : "#3b5d8d"}`, background: isLight ? "#f4f8ff" : "#172a46", color: isLight ? "#0f172a" : "#e2e8f0", textAlign: "left", cursor: "pointer", boxShadow: isLight ? "0 5px 14px rgba(37,99,235,.06)" : "0 5px 14px rgba(2,6,23,.22)" }}>
                    <strong style={{ display: "block", color: isLight ? "#1d4ed8" : "#93c5fd", marginBottom: 6 }}>{title}</strong>
                    <span style={{ fontSize: 12, lineHeight: 1.4, color: isLight ? "#475569" : "#94a3b8" }}>{description}</span>
                  </button>
                ))}
              </div>
            </section>
          ) : null}
        </div>

        {!serviceAlertDismissed && serviceIssues.length > 0 && (
          <div role="status" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, padding: "8px 12px", marginBottom: 8, borderRadius: 10, border: "1px solid rgba(245,158,11,0.45)", background: "rgba(245,158,11,0.12)", fontSize: 12 }}>
            <span><strong>Service Alert:</strong> {serviceIssues.map((i) => i.message).join(" · ")}</span>
            <button type="button" onClick={() => setServiceAlertDismissed(true)} style={{ border: 0, background: "transparent", color: "inherit", cursor: "pointer", fontSize: 12, opacity: 0.75 }}>Dismiss</button>
          </div>
        )}
        {pendingApproval && (
          <div style={{ ...cardStyle, borderColor: "#f59e0b", position: "relative", zIndex: 26 }}>
            <div style={{ fontSize: 12, color: "#fbbf24", fontWeight: 700, marginBottom: 6, display: "flex", alignItems: "center", gap: 8 }}>
              <span>APPROVAL REQUIRED</span>
              {/delete|rm|remove|drop|purchase|buy|send|transfer/i.test(pendingApproval.tool) && (
                <span style={{ padding: "2px 7px", borderRadius: 999, background: "rgba(239,68,68,0.18)", color: "#ef4444", fontSize: 11 }}>CRITICAL ACTION</span>
              )}
            </div>
            <div style={{ fontSize: 13, marginBottom: 10 }}>
              {pendingApproval.node_name && <span>On <strong>{pendingApproval.node_name}</strong>, </span>}
              approve <code>{pendingApproval.tool}</code> with <code>{JSON.stringify(pendingApproval.arguments)}</code>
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

          {activeGoal && (
            <div
              style={{
                padding: "8px 14px",
                marginBottom: -2,
                borderTopLeftRadius: 12,
                borderTopRightRadius: 12,
                background: "#0f172a",
                border: `1px solid ${activeGoal.status === "running" ? "#3b82f6" : "#334155"}`,
                borderBottom: "none",
                fontSize: 12,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <span style={{ color: activeGoal.status === "running" ? "#60a5fa" : "#94a3b8" }}>◎</span>
                <strong style={{ color: activeGoal.status === "running" ? "#60a5fa" : "#94a3b8", animation: activeGoal.status === "running" ? "working-pulse 1.8s ease-in-out infinite" : undefined }}>
                  {activeGoal.status === "running" ? "Working" : "Paused"}
                </strong>
                <span style={{ color: "#94a3b8", flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  Goal: {activeGoal.text}
                </span>
                <span style={{ color: "#64748b", fontFamily: "monospace", fontSize: 11 }}>
                  {Math.floor(activeGoal.elapsedMs / 60000)}m {Math.floor((activeGoal.elapsedMs % 60000) / 1000)}s
                </span>
                <button
                  type="button"
                  aria-label={activeGoal.status === "running" ? "Pause goal" : "Play goal"}
                  onClick={() => {
                    if (!activeGoal) return;
                    if (activeGoal.status === "running") {
                      setActiveGoal({ ...activeGoal, status: "paused" });
                      return;
                    }
                    setActiveGoal({ ...activeGoal, status: "running" });
                    void startRun(activeGoal.text, composerScope);
                  }}
                  style={{ background: "transparent", border: "1px solid #334155", borderRadius: 6, color: "#f8fafc", padding: "3px 8px", cursor: "pointer", fontSize: 11 }}
                >
                  {activeGoal.status === "running" ? "⏸ Pause" : "▶ Play"}
                </button>
                <button
                  type="button"
                  aria-label={goalExpanded ? "Collapse goal" : "Expand goal"}
                  onClick={() => setGoalExpanded((v) => !v)}
                  style={{ background: "transparent", border: "1px solid #334155", borderRadius: 6, color: "#cbd5e1", padding: "3px 8px", cursor: "pointer", fontSize: 11 }}
                >
                  {goalExpanded ? "⤡ Collapse" : "⤢ Expand"}
                </button>
                <button
                  type="button"
                  aria-label="Clear goal"
                  onClick={() => {
                    setActiveGoal(null);
                    setGoalExpanded(false);
                  }}
                  style={{ background: "transparent", border: "none", color: "#94a3b8", cursor: "pointer", fontSize: 12 }}
                >
                  🗑
                </button>
              </div>
              {goalExpanded && (
                <div style={{ display: "grid", gap: 10, marginTop: 10 }}>
                  <textarea
                    aria-label="Edit goal context"
                    rows={3}
                    value={activeGoal.text}
                    onChange={(e) => setActiveGoal((g) => (g ? { ...g, text: e.target.value } : null))}
                    style={{ width: "100%", boxSizing: "border-box", padding: "8px 10px", borderRadius: 8, border: "1px solid #334155", background: "#090d16", color: "#f8fafc", fontSize: 12, resize: "vertical" }}
                  />
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 10 }} aria-label="Admin and customer dashboard mockups">
                    {[
                      { title: "Platform Admin", tag: "ADMIN", nav: ["Platform Overview", "Users", "Tenants & Workspaces", "Global Quotas"], cards: [["Active workspaces", "1,284"], ["Fleet health", "99.98%"], ["Compute", "74.2%"]] },
                      { title: "Customer Workspace", tag: "CUSTOMER", nav: ["Overview", "Workspaces", "Runtime Telemetry", "Quotas & Limits"], cards: [["Active agents", "14"], ["Monthly tokens", "48.2M"], ["Quota remaining", "51.8%"]] },
                    ].map((view) => (
                      <section key={view.tag} aria-label={`${view.title} mockup`} style={{ border: "1px solid #263c5a", borderRadius: 10, overflow: "hidden", background: "linear-gradient(145deg, #0b1424, #101d32)", color: "#dbeafe" }}>
                        <header style={{ display: "flex", alignItems: "center", gap: 8, padding: "9px 11px", borderBottom: "1px solid #233652", color: "#f8fafc", fontWeight: 700 }}>
                          <span>trussium<span style={{ color: "#60a5fa" }}>.</span></span>
                          <span style={{ color: "#60a5fa", background: "rgba(59,130,246,.16)", border: "1px solid #315d9b", borderRadius: 5, padding: "2px 6px", fontSize: 9 }}>{view.tag}</span>
                          <span style={{ marginLeft: "auto", fontSize: 11, color: "#93c5fd" }}>● Live</span>
                        </header>
                        <div style={{ display: "grid", gridTemplateColumns: "minmax(100px, .7fr) 2fr", minHeight: 145 }}>
                          <nav aria-label={`${view.title} navigation`} style={{ display: "grid", alignContent: "start", gap: 5, padding: 9, borderRight: "1px solid #233652", color: "#93a9c7", fontSize: 10 }}>
                            {view.nav.map((item, i) => <span key={item} style={{ padding: "5px 6px", borderRadius: 5, background: i === 0 ? "rgba(59,130,246,.18)" : "transparent", color: i === 0 ? "#60a5fa" : undefined }}>{item}</span>)}
                          </nav>
                          <div style={{ padding: 10 }}>
                            <div style={{ fontWeight: 700, fontSize: 12, marginBottom: 8 }}>{view.title}</div>
                            <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 6 }}>
                              {view.cards.map(([label, value]) => <div key={label} style={{ border: "1px solid #263c5a", borderRadius: 6, padding: 7, background: "rgba(15,31,54,.7)" }}><div style={{ color: "#9bb0cc", fontSize: 9, minHeight: 22 }}>{label}</div><strong style={{ color: "#eff6ff", fontSize: 13 }}>{value}</strong></div>)}
                            </div>
                            <div style={{ height: 24, marginTop: 8, borderRadius: 5, background: "linear-gradient(90deg, transparent 0 4%, rgba(59,130,246,.16) 4% 96%, transparent 96%), linear-gradient(165deg, transparent 38%, #60a5fa 39% 41%, transparent 42%)" }} aria-hidden="true" />
                          </div>
                        </div>
                      </section>
                    ))}
                  </div>
                </div>
              )}
              {authStatus.signed_in && (
                <>
                  <section className="settings-account-card" aria-label="Account plan">
                    <div><strong>Plan</strong><span>{authStatus.plan || "Free"}</span></div>
                    <div><strong>Workspace access</strong><span className="settings-status-good">● Active</span></div>
                  </section>
                  <section className="settings-account-card" aria-label="Token security">
                    <h4>Token security <span className="settings-status-good">✓ Secure</span></h4>
                    <div><strong>Access token</strong><span>Active · stored on this device</span></div>
                    <div><strong>Token storage</strong><span>{authStatus.credential_storage === "os_credential_store" ? "Operating system credential store" : "Protected local file fallback"}</span></div>
                  </section>
                </>
              )}
            </div>
          )}
        <form
          className="workbench-composer"
          aria-label="Run composer"
          onSubmit={submitComposer}
          style={{ position: "relative", maxWidth: 1120, width: "calc(100% - 32px)", margin: "0 auto 14px auto", boxSizing: "border-box", background: isLight ? "#ffffff" : "#202024", border: isLight ? "1px solid #cbd5e1" : "1px solid #27272a", borderRadius: 14, padding: "12px 14px" }}
        >
          <div className="composer-scope-controls">
          <details
            className="run-scope"
            data-approval-required={pendingApproval ? "true" : "false"}
            ref={scopeDisclosure}
            onKeyDown={closeDisclosureOnEscape}
          >
            <summary
              className="run-scope-summary"
              aria-label={`Execution: ${configuredTarget}. Choose an execution target, workspace, or conversation. This is not the model location.`}
            >
              <span className="run-scope-summary-content" aria-hidden="true">
                <span className="run-scope-intent">
                  <span className="run-scope-name">{workspaceName}</span>
                  {"\u00a0· "}
                  <span className="run-scope-name">{conversationName}</span>
                </span>
                <span className="run-scope-indicators">
                  <span className="run-scope-target" title="Configured execution target, not the model’s location">Execution: <strong>{configuredTarget}</strong></span>
                </span>
              </span>
            </summary>
            <div className="run-scope-panel" role="group" aria-label="Change run scope">
              <fieldset className="composer-target-options">
                <legend>Execution target for this run</legend>
                {([['local', 'Local'], ['cloud', 'Trussium Cloud'], ['kubernetes', 'Kubernetes']] as const).map(([target, label]) => (
                  <button key={target} type="button" aria-pressed={selectedTarget === target} onClick={() => selectExecutionTarget(target)}>{label}{selectedTarget === target ? ' ✓' : ''}</button>
                ))}
              </fieldset>
              {activeSession && (
                <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11, color: isLight ? "#334155" : "#cbd5e1", marginBottom: 8 }}>
                  <span>Project</span>
                  <select
                    value={activeSession.project_id || ""}
                    onChange={async (e) => {
                      const nextProjectId = e.target.value || null;
                      const res = await fetch(`${API_BASE}/api/sessions/${encodeURIComponent(activeSession.id)}`, {
                        method: "PATCH",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ project_id: nextProjectId }),
                      });
                      if (res.ok) {
                        const updated = (await res.json()) as SessionRecord;
                        setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
                        setActiveProjectId(updated.project_id || "");
                      }
                    }}
                    style={{ ...inputStyle, fontSize: 11, padding: "3px 6px" }}
                  >
                    <option value="">None (Recent)</option>
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>{p.name}</option>
                    ))}
                  </select>
                </label>
              )}
              <button className="run-scope-action" type="button" onClick={() => revealScopeTarget("workspace")}>Change workspace</button>
              <button className="run-scope-action" type="button" onClick={() => revealScopeTarget("conversation")}>Change conversation</button>
            </div>
          </details>
          {usingLocalWhileSignedOut && (
            <div role="status" aria-label="Local execution status" style={{ display: "flex", alignItems: "center", gap: 7, margin: "6px 2px 0", color: isLight ? "#475569" : "#cbd5e1", fontSize: 11, lineHeight: 1.4 }}>
              <span aria-hidden="true" style={{ color: "#16a34a" }}>●</span>
              <span><strong>Using Local</strong> · You’re signed out, so runs stay on this device.</span>
            </div>
          )}
          {cloudNeedsSignIn && (
            <div role="status" aria-label="Cloud sign-in required" style={{ display: "flex", alignItems: "center", gap: 7, margin: "6px 2px 0", color: isLight ? "#92400e" : "#fcd34d", fontSize: 11, lineHeight: 1.4 }}>
              <span aria-hidden="true">●</span>
              <span><strong>Trussium Cloud selected</strong> · Sign in to run hosted agents. No local fallback will be used.</span>
            </div>
          )}
          {selectedTarget === "cloud" && authStatus.signed_in && (
            <div role="status" aria-label="Cloud services selected" style={{ display: "flex", alignItems: "center", gap: 7, margin: "6px 2px 0", color: isLight ? "#475569" : "#cbd5e1", fontSize: 11, lineHeight: 1.4 }}>
              <span aria-hidden="true" style={{ color: "#16a34a" }}>●</span>
              <span><strong>Using Trussium Cloud</strong> · Hosted Runtime and MCP Sandbox. Local services and LAN workers are not used for this run.</span>
            </div>
          )}
          <label className="composer-approval-control" title="Approval mode for agent runs">
            <span>Approval: <strong>{approvalMode}</strong></span>
            <select aria-label="Approval mode" value={settings?.approval_mode || "prompt"} disabled={!settings} onChange={(event) => void changeComposerApprovalMode(event.target.value)}>
              <option value="prompt">Ask first</option>
              <option value="auto">Automatic</option>
              <option value="deny_side_effects">Deny side effects</option>
            </select>
          </label>
          </div>
          {goal.startsWith("/") && !goal.includes(" ") && (
            <div
              role="listbox"
              aria-label="Slash commands"
              style={{
                background: "#0f172a",
                border: "1px solid #334155",
                borderRadius: 10,
                padding: 6,
                marginBottom: 8,
                display: "grid",
                gap: 2,
              }}
            >
              {[
                { name: "goal", desc: "Set a continuous goal to keep pursuing until achieved." },
                { name: "plan", desc: "Run a planning-only turn without editing files." },
                { name: "compact", desc: "Summarize conversation history to free context tokens." },
                { name: "review", desc: "Review current git diff using the reviewer agent." },
                { name: "help", desc: "List available commands, skills, and agents." },
              ]
                .filter((c) => c.name.startsWith(goal.slice(1).toLowerCase()))
                .map((c) => (
                  <button
                    key={c.name}
                    type="button"
                    onClick={() => updateGoal(`/${c.name} `)}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 10,
                      textAlign: "left",
                      padding: "6px 10px",
                      borderRadius: 6,
                      border: "none",
                      background: "transparent",
                      color: "#f8fafc",
                      cursor: "pointer",
                      fontSize: 12,
                    }}
                  >
                    <strong style={{ color: "#60a5fa", minWidth: 72 }}>/{c.name}</strong>
                    <span style={{ color: "#94a3b8" }}>{c.desc}</span>
                  </button>
                ))}
            </div>
          )}
          <textarea
            className="composer-goal-input"
            aria-label="Agent goal"
            aria-describedby={showEmptyWorkbench ? "workbench-goal-guidance" : undefined}
            rows={2}
            value={goal}
            onChange={(e) => updateGoal(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
                e.preventDefault();
                if (!e.repeat) e.currentTarget.form?.requestSubmit();
              }
            }}
            placeholder={voiceListening ? "Listening… your transcript will appear here." : voiceTranscribing ? "Finishing transcription…" : "Describe the outcome you want…"}
            style={{
              width: "100%",
              boxSizing: "border-box",
              background: "transparent",
              color: "#e2e8f0",
              border: "none",
              resize: "none",
              fontSize: 14,
              fontFamily: "inherit",
            }}
          />
          <div className="composer-toolbar" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 8, gap: 10, flexWrap: "wrap" }}>
            <div className="composer-quick-actions" style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <div className="composer-attachment-control" style={{ position: "relative" }}>
                <button
                  className="composer-icon-button"
                  type="button"
                  title="Add context"
                  aria-label="Add context"
                  onClick={() => setComposerPlusOpen((v) => !v)}
                  style={{ width: 28, height: 28, borderRadius: 999, border: "1px solid #334155", background: "#0f172a", color: "#cbd5e1", cursor: "pointer", fontSize: 15, display: "inline-flex", alignItems: "center", justifyContent: "center" }}
                >
                  +
                </button>
                <button
                  type="button"
                  aria-label={voiceListening ? "Stop voice input" : "Voice input"}
                  title={voiceListening ? "Stop recording" : "Voice input"}
                  disabled={voiceTranscribing}
                  onClick={() => {
                    if (voiceListening) void stopVoiceInput();
                    else void startVoiceInput();
                  }}
                  style={{ height: 32, padding: voiceListening ? "0 10px" : "0 8px", minWidth: 32, borderRadius: 999, border: "1px solid rgba(148,163,184,0.35)", background: voiceListening ? "rgba(239,68,68,0.18)" : "transparent", color: voiceListening ? "#ef4444" : "inherit", cursor: voiceTranscribing ? "wait" : "pointer", display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 4, fontSize: 12, fontWeight: 600 }}
                >
                  {voiceListening ? "⏹ Stop" : voiceTranscribing ? "Transcribing…" : "🎙"}
                </button>
                {voiceMessage && <span className="voice-input-status" role="status" aria-live="polite" style={{ flexBasis: "100%", maxWidth: "min(520px, 90vw)", padding: "2px 4px", color: voiceMessage.startsWith("Microphone") || voiceMessage.startsWith("Could not") || voiceMessage.startsWith("Local Whisper") ? "#fca5a5" : "#94a3b8", fontSize: 11, lineHeight: 1.4, overflowWrap: "anywhere" }}>{voiceMessage}</span>}
                {composerPlusOpen && (
                  <div className="attachment-menu" style={{ position: "absolute", bottom: "100%", left: 0, marginBottom: 8, width: 210, borderRadius: 10, border: "1px solid #334155", background: "#111827", boxShadow: "0 16px 36px rgba(0,0,0,0.45)", zIndex: 30, display: "grid", padding: 6, gap: 2 }}>
                    <button type="button" onClick={() => { setComposerPlusOpen(false); document.getElementById("space-file-input")?.click(); }} style={{ display: "flex", alignItems: "center", gap: 8, padding: "7px 10px", border: 0, borderRadius: 7, background: "transparent", textAlign: "left", fontSize: 12, cursor: "pointer" }}>
                      <span>Add files or photos</span>
                    </button>
                    <button type="button" onClick={async () => { setComposerPlusOpen(false); setSpaceOpen(true); const r = await fetch(`${API_BASE}/api/space/items${activeProjectId ? `?project_id=${encodeURIComponent(activeProjectId)}` : ""}`); if (r.ok) setSpaceItems(await r.json()); }} style={{ display: "flex", alignItems: "center", gap: 8, padding: "7px 10px", border: 0, borderRadius: 7, background: "transparent", textAlign: "left", fontSize: 12, cursor: "pointer" }}>
                      <span>Add files from Space</span>
                    </button>
                    <button type="button" onClick={() => { setComposerPlusOpen(false); setNewProjectOpen(true); }} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "7px 10px", border: 0, borderRadius: 7, background: "transparent", textAlign: "left", fontSize: 12, cursor: "pointer" }}>
                      <span>Add to project</span><span aria-hidden="true">›</span>
                    </button>
                    <button type="button" onClick={() => { setComposerPlusOpen(false); setSettingsSection("general"); setSettingsOpen(true); }} style={{ display: "flex", alignItems: "center", gap: 8, padding: "7px 10px", border: 0, borderRadius: 7, background: "transparent", textAlign: "left", fontSize: 12, cursor: "pointer" }}>
                      <span>Environment variables</span>
                    </button>
                  </div>
                )}
              </div>
              <button
                className="composer-icon-button"
                type="button"
                title="Capture browser screenshot"
                onClick={() => void callBrowserApi("/api/browser/screenshot", { full_page: false })}
                style={{ width: 28, height: 28, borderRadius: 999, border: "1px solid #334155", background: "#0f172a", color: "#cbd5e1", cursor: "pointer", fontSize: 12, display: "inline-flex", alignItems: "center", justifyContent: "center" }}
              >
                ⌖
              </button>
            </div>
            <div className="run-model-actions" style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0 }}>
              <label className="run-option-trigger" style={{ display: "inline-flex", alignItems: "center", gap: 7, minHeight: 32, padding: "4px 9px", borderRadius: 8, fontSize: 12 }}>
                <span aria-hidden="true">⌖</span><span>Run on</span>
                <select aria-label="Run on computer" disabled={isRunActive || isSubmitting} value={selectedFleetNodeId} onChange={(event) => setSelectedFleetNodeId(event.target.value)} style={{ maxWidth: 150, border: 0, background: "transparent", color: "inherit", font: "inherit", outline: "none" }}>
                  <option value="">This computer</option>
                  {fleetNodes.map((node) => <option key={node.node_id} value={node.node_id} disabled={!node.online}>{node.node_id}{node.online ? "" : " · Offline"}</option>)}
                </select>
              </label>
              {currentComputerCapabilityStatus && <div role="status" aria-live="polite" style={{ display: "inline-flex", alignItems: "center", flexWrap: "wrap", gap: 5, minHeight: 28, fontSize: 11, color: currentComputerCapabilityStatus.available ? "#94a3b8" : "#fbbf24" }}>
                {currentComputerCapabilityStatus.available ? <>
                  <span>Can do:</span>
                  {(["browser", "desktop", "files"] as const).map((capability) => {
                    const supported = currentComputerCapabilityStatus.capabilities.includes(capability);
                    return <span key={capability} title={supported ? `${capability} is supported on this target` : `${capability} is not supported on this target`} style={{ padding: "2px 6px", borderRadius: 999, background: supported ? "rgba(34,197,94,.14)" : "rgba(148,163,184,.12)", color: supported ? "#86efac" : "#94a3b8", textTransform: "capitalize" }}>{capability}: {supported ? "ready" : "unavailable"}</span>;
                  })}
                </> : <span>{currentComputerCapabilityStatus.message ?? "Checking this computer’s Sandbox capabilities…"}</span>}
              </div>}
              <details ref={runOptionsMenu} className="run-option-menu run-model-menu" title="Model settings" onKeyDown={closeDisclosureOnEscape}>
                <summary aria-label="Model settings" className="run-option-trigger" onClick={() => reasoningMenu.current?.removeAttribute("open")}><span aria-hidden="true">▱</span><span>Model</span><strong>{selectedModel}</strong><span aria-hidden="true">⌄</span></summary>
                <div className="run-option-popover">
                  <div className="run-option-section-title">Model</div>
                  <input className="run-option-search" value={modelSearch} onChange={(event) => setModelSearch(event.target.value)} placeholder="Search models…" aria-label="Search models" />
                  <div className="run-option-filters">{([['all', 'All'], ['chat', 'Chat'], ['image', 'Image'], ['vision', 'Vision'], ['local', 'Local']] as const).map(([value, label]) => <button key={value} type="button" className={modelCapabilityFilter === value ? "is-active" : ""} onClick={() => setModelCapabilityFilter(value)}>{label}</button>)}</div>
                  <button type="button" className={workspaceModel === "" ? "is-selected" : ""} onClick={() => setWorkspaceModel("")}><span aria-hidden="true">▱</span><span className="run-option-model-label"><span>Default model</span><small>{activeProject?.coding_model || settings?.coding_model || "auto"}</small></span>{workspaceModel === "" && <strong aria-label="Selected">✓</strong>}</button>
                  <button type="button" className={workspaceModel === "auto" ? "is-selected" : ""} onClick={() => setWorkspaceModel("auto")}><span aria-hidden="true">▱</span><span>Auto (by role)</span>{workspaceModel === "auto" && <strong aria-label="Selected">✓</strong>}</button>
                  {Object.entries(groupedModelOptions).filter(([, models]) => models.length > 0).map(([group, models]) => <div className="run-option-model-group" key={group}>
                    <button type="button" className="run-option-group-header" onClick={() => setOpenModelGroups((current) => ({ ...current, [group]: !current[group] }))}><span>{group === "Cloudflare" ? "☁" : group === "Local" ? "⌂" : group === "Google" ? "G" : "▱"}</span><span>{group === "Cloudflare" ? "Cloudflare Workers AI" : group === "Google" ? "Google Gemini" : group}{` (${models.length})`}</span><span>{openModelGroups[group] ? "⌃" : "⌄"}</span></button>
                    {openModelGroups[group] && models.map((model) => <button key={model} type="button" className={`run-option-model-row${workspaceModel === model ? " is-selected" : ""}`} onClick={() => setWorkspaceModel(model)}><span aria-hidden="true">▱</span><span className="run-option-model-label"><span>{model}</span><span className="run-option-capabilities">{modelCapabilityItems(model).map((capability) => <small key={capability}>{capability}</small>)}</span></span>{workspaceModel === model && <strong className="run-option-check" aria-label="Selected">✓</strong>}</button>)}
                  </div>)}
                </div>
              </details>
              <details ref={reasoningMenu} className="run-option-menu run-reasoning-menu" title="Reasoning settings" onKeyDown={closeDisclosureOnEscape}>
                <summary aria-label="Reasoning settings" className="run-option-trigger" onClick={() => runOptionsMenu.current?.removeAttribute("open")}><span aria-hidden="true">◉</span><span>Reasoning</span><strong>{reasoningSupported ? (reasoningEffort === "auto" ? "Auto" : reasoningEffort[0].toUpperCase() + reasoningEffort.slice(1)) : "Not available"}</strong><span aria-hidden="true">⌄</span></summary>
                <div className="run-option-popover">
                  <div className="run-option-section-title">Reasoning</div>
                  {!reasoningSupported && <div className="run-option-disabled-note">Not supported by {selectedModel}</div>}
                  {(["auto", "low", "medium", "high", "xhigh"] as const).map((value) => (
                    <button key={value} type="button" disabled={!reasoningSupported} className={reasoningEffort === value ? "is-selected" : ""} onClick={() => { setReasoningEffort(value); }}><span aria-hidden="true">◉</span><span>{value === "auto" ? "Auto" : value[0].toUpperCase() + value.slice(1)}</span>{reasoningEffort === value && <strong aria-label="Selected">✓</strong>}</button>
                  ))}
                </div>
              </details>
              <details className="run-details-control" onKeyDown={closeDisclosureOnEscape}>
                <summary>Run details</summary>
                <div className="run-details-panel">
                  <dl className="run-detail-list" role="group" aria-label="Context and model">
                    <dt>{visibleRunContext ? "Reported run model:" : "Selected model:"}</dt>{" "}<dd>{modelName}</dd>
                    <dt>Configured fallback:</dt>{" "}<dd>{settings?.fallback_model || (settings ? "None specified" : "Not reported")}</dd>
                    <dt>Auto backup:</dt>{" "}<dd>Auto may select it for the initial call, not to retry a failed call.</dd>
                    <dt>Transport retry:</dt>{" "}<dd>Once only if the request did not reach the runtime. An uncertain timeout is not resent by the Harness.</dd>
                    {contextLimit !== undefined && (
                      <><dt>Reported model window:</dt>{" "}<dd>{contextLimit.toLocaleString()} tokens</dd></>
                    )}
                    {visibleRunContext?.inputTokens !== undefined && (
                      <><dt>Last completed call input:</dt>{" "}<dd>{visibleRunContext.inputTokens.toLocaleString()} tokens</dd></>
                    )}
                    <dt>Next-call context:</dt>{" "}<dd>unavailable</dd>
                  </dl>
                  <dl className="run-detail-list" role="group" aria-label="Aggregate runtime usage" style={{ marginTop: 8, paddingTop: 8, borderTop: "1px solid var(--details-border)" }}>
                    <dt>Runtime total:</dt>{" "}<dd>{runtimeTotals ? `${runtimeTotals.total_tokens.toLocaleString()} tokens · est. $${runtimeTotals.estimated_cost_usd.toFixed(4)}` : "not reported"}</dd>
                  </dl>
                </div>
              </details>
              {isRunActive && !goal.trim() ? (
                <button
                  className="composer-stop-button"
                  type="button"
                  aria-label={currentStop?.phase === "sending" ? "Sending stop request" : stopPending ? "Stopping" : "Stop Agent"}
                  aria-disabled={stopPending}
                  title={stopStatusLabel ?? "Stop"}
                  onClick={() => void requestStop()}
                  style={{ width: 32, height: 32, borderRadius: 999, border: "1px solid #ef4444", background: "rgba(239, 68, 68, 0.2)", color: "#fca5a5", cursor: stopPending ? "default" : "pointer", opacity: stopPending ? 0.6 : 1, fontWeight: 700, fontSize: 12, display: "inline-flex", alignItems: "center", justifyContent: "center" }}
                >
                  ■
                </button>
              ) : (
                <button
                  className="composer-submit-button"
                  type="submit"
                  aria-label={isSubmitting ? "Starting run" : isRunActive ? "Queue message" : "Run Agent"}
                  title={isSubmitting ? "Waiting for the run request" : isRunActive ? "Queue message" : "Send"}
                  disabled={isSubmitting || !goal.trim()}
                  style={{ minHeight: 32, padding: "5px 12px", borderRadius: 8, border: "none", background: goal.trim() ? "#2563eb" : "#334155", color: "#fff", cursor: isSubmitting || !goal.trim() ? "default" : "pointer", fontWeight: 700, fontSize: 12, display: "inline-flex", alignItems: "center", justifyContent: "center" }}
                >
                  {isSubmitting ? "Starting…" : isRunActive ? "Queue message" : "Run agent"}
                </button>
              )}
            </div>
          </div>
          {submissionMessage && <p role="alert" style={{ fontSize: 12, color: "#fca5a5" }}>{submissionMessage}</p>}
          {currentStop?.phase === "failed" && <p role="alert" style={{ fontSize: 12, color: "#fca5a5" }}>{currentStop.message}</p>}
          {queuedHere > 0 && <p role="status" style={{ fontSize: 12, color: "#cbd5e1" }}>
            {queuedHere} {queuedHere === 1 ? "message" : "messages"} queued as drafts. Not sent.
          </p>}
        </form>
      </main>

      {/* The same control occupies the reserved top-right slot in both layouts. */}
      {!settingsOpen && activeProjectId && events.length > 0 && !visibleRunActive && (
        <button
          type="button"
          title="Propose and save a lesson from this run"
          onClick={async () => {
            const r = await fetch(`${API_BASE}/api/trace/refine`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                status: runStatus === "Error" ? "failed" : "finished",
                steps: events.filter((e) => e.type === "step_started").length || 1,
                final_answer: "",
                events,
              }),
            });
            if (!r.ok) return;
            const data = (await r.json()) as { proposal?: { lesson: string } | null };
            if (data.proposal?.lesson) {
              await fetch(`${API_BASE}/api/projects/${encodeURIComponent(activeProjectId)}/lessons`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ lesson: data.proposal.lesson }),
              });
            }
          }}
          style={{ position: "fixed", top: 12, right: 48, zIndex: 25, padding: "4px 9px", borderRadius: 7, fontSize: 11, cursor: "pointer" }}
        >
          Save lesson
        </button>
      )}
      {!settingsOpen && <button
        type="button"
        className="workbench-browser-toggle"
        ref={browserToggle}
        aria-label={showRightBrowser ? "Close browser panel" : "Open browser panel"}
        aria-expanded={showRightBrowser}
        aria-controls={showRightBrowser ? "workbench-browser-panel" : undefined}
        title={showRightBrowser ? "Close browser panel" : "Open browser panel"}
        onClick={() => transitionBrowserPanel(!showRightBrowser)}
        onKeyDown={handleBrowserEscape}
        style={{ width: 26, height: 26, padding: 0, borderRadius: 7, display: "inline-flex", alignItems: "center", justifyContent: "center" }}
      >
        <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
          <rect x="1.5" y="2.5" width="13" height="11" rx="2" />
          <line x1="10.5" y1="2.5" x2="10.5" y2="13.5" />
        </svg>
      </button>}

      {newConversationOpen && (
        <div className="settings-overlay" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setNewConversationOpen(false); }}>
          <section role="dialog" aria-modal="true" aria-labelledby="new-conversation-heading" style={{ width: "min(460px, calc(100vw - 32px))", padding: 24, borderRadius: 16, background: isLight ? "#ffffff" : "#111827", border: `1px solid ${isLight ? "#bfdbfe" : "#334155"}`, boxShadow: "0 24px 60px rgba(15,23,42,.24)" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "start", gap: 12 }}>
              <div><h2 id="new-conversation-heading" style={{ margin: 0, fontSize: 22 }}>New conversation</h2><p style={{ margin: "6px 0 18px", color: isLight ? "#64748b" : "#94a3b8", fontSize: 13 }}>Choose a name and execution target.</p></div>
              <button type="button" aria-label="Close new conversation" onClick={() => setNewConversationOpen(false)} style={{ fontSize: 20, padding: "2px 9px", borderRadius: 8, cursor: "pointer" }}>×</button>
            </div>
            <label style={{ display: "grid", gap: 6, fontSize: 12, color: isLight ? "#334155" : "#cbd5e1" }}>Conversation name<input autoFocus value={newConversationName} onChange={(event) => setNewConversationName(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") void createSession(); }} placeholder="e.g. Investigate API timeouts" style={{ ...inputStyle, fontSize: 14 }} /></label>
            <div style={{ display: "grid", gap: 10, marginTop: 14, padding: 12, borderRadius: 10, background: isLight ? "#eff6ff" : "#172a46", border: `1px solid ${isLight ? "#bfdbfe" : "#3b5d8d"}`, fontSize: 12, color: isLight ? "#334155" : "#cbd5e1" }}>
              <label style={{ display: "grid", gap: 4 }}>
                <strong>Execution</strong>
                <select
                  value={activeProject?.target || "local"}
                  onChange={(e) => {
                    const nextTarget = e.target.value as "local" | "cloud" | "kubernetes";
                    if (activeProject) {
                      setProjects((prev) => prev.map((p) => (p.id === activeProject.id ? { ...p, target: nextTarget } : p)));
                    }
                  }}
                  style={{ ...inputStyle, fontSize: 12 }}
                >
                  <option value="local">Local</option>
                  <option value="cloud">Trussium Cloud</option>
                  <option value="kubernetes">Kubernetes</option>
                </select>
              </label>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 20 }}><button type="button" onClick={() => setNewConversationOpen(false)} style={{ padding: "9px 14px", borderRadius: 8, cursor: "pointer" }}>Cancel</button><button type="button" disabled={!newConversationName.trim()} onClick={() => void createSession()} style={{ padding: "9px 16px", borderRadius: 8, border: 0, background: "#2563eb", color: "#fff", cursor: newConversationName.trim() ? "pointer" : "default", opacity: newConversationName.trim() ? 1 : .5, fontWeight: 700 }}>Create conversation</button></div>
          </section>
        </div>
      )}

      <input
        id="space-file-input"
        type="file"
        multiple
        style={{ display: "none" }}
        onChange={async (e) => {
          const files = Array.from(e.target.files || []);
          for (const file of files) {
            const buf = await file.arrayBuffer();
            const b64 = btoa(String.fromCharCode(...new Uint8Array(buf)));
            const res = await fetch(`${API_BASE}/api/space/items`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ project_id: activeProjectId || null, name: file.name, kind: "file", content_b64: b64 }) });
            if (res.ok) { const item = await res.json(); setSpaceItems((p) => [item, ...p]); }
          }
          e.target.value = "";
        }}
      />

      {spaceOpen && (
        <div className="settings-overlay settings-inline" onMouseDown={(e) => { if (e.target === e.currentTarget) setSpaceOpen(false); }}>
          <aside className="settings-panel" role="dialog" aria-modal="true" aria-labelledby="space-heading" style={{ "--settings-width": `${settingsWidth}px`, display: "flex", flexDirection: "column" } as React.CSSProperties}>
            <header className="settings-header" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "16px 20px 10px" }}>
              <h2 id="space-heading" style={{ margin: 0, fontSize: 18 }}>Space</h2>
              <div style={{ display: "flex", alignItems: "center", gap: 6, position: "relative" }}>
                <input
                  value={spaceSearch}
                  onChange={(e) => setSpaceSearch(e.target.value)}
                  placeholder="Search files"
                  style={{ ...inputStyle, width: 130, fontSize: 11, padding: "5px 8px" }}
                />
                <button
                  type="button"
                  className="account-signin-btn space-add-control"
                  onClick={() => setSpaceAddMenuOpen((v) => !v)}
                  style={{ padding: "5px 10px", borderRadius: 7, border: 0, fontSize: 11, fontWeight: 600, cursor: "pointer" }}
                >
                  + Add files ⌄
                </button>
                {spaceAddMenuOpen && (
                  <div className="attachment-menu space-add-control" style={{ position: "absolute", top: "100%", right: 32, marginTop: 4, width: 150, borderRadius: 8, border: "1px solid #334155", background: "#111827", boxShadow: "0 12px 30px rgba(0,0,0,0.4)", zIndex: 20, display: "grid", padding: 4 }}>
                    <button type="button" onClick={async () => {
                      setSpaceAddMenuOpen(false);
                      const name = window.prompt("Folder name");
                      if (!name?.trim()) return;
                      const res = await fetch(`${API_BASE}/api/space/items`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ project_id: activeProjectId || null, name: name.trim(), kind: "folder" }) });
                      if (res.ok) { const item = await res.json(); setSpaceItems((p) => [item, ...p]); }
                    }} style={{ padding: "6px 8px", border: 0, background: "transparent", textAlign: "left", fontSize: 12, cursor: "pointer", borderRadius: 5 }}>New folder</button>
                    <button type="button" onClick={() => {
                      setSpaceAddMenuOpen(false);
                      document.getElementById("space-file-input")?.click();
                    }} style={{ padding: "6px 8px", border: 0, background: "transparent", textAlign: "left", fontSize: 12, cursor: "pointer", borderRadius: 5 }}>Upload files</button>
                    <button type="button" onClick={async () => {
                      setSpaceAddMenuOpen(false);
                      const url = window.prompt("Link URL (https://...)");
                      if (!url?.trim()) return;
                      const res = await fetch(`${API_BASE}/api/space/items`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ project_id: activeProjectId || null, name: url.trim(), kind: "link", url: url.trim() }) });
                      if (res.ok) { const item = await res.json(); setSpaceItems((p) => [item, ...p]); }
                    }} style={{ padding: "6px 8px", border: 0, background: "transparent", textAlign: "left", fontSize: 12, cursor: "pointer", borderRadius: 5 }}>Add link</button>
                  </div>
                )}
                <button type="button" aria-label="Close Space" onClick={() => setSpaceOpen(false)} style={{ fontSize: 18, padding: "2px 8px", borderRadius: 8, cursor: "pointer" }}>×</button>
              </div>
            </header>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, padding: "0 20px 10px" }}>
              <div style={{ display: "flex", gap: 4 }}>
                {(["all", "star", "shared"] as const).map((f) => (
                  <button key={f} className="space-filter-button" type="button" aria-pressed={spaceTab === "artifacts" && spaceFilter === f} onClick={() => { setSpaceTab("artifacts"); setSpaceFilter(f); }} style={{ padding: "4px 10px", borderRadius: 6, border: 0, background: spaceTab === "artifacts" && spaceFilter === f ? "rgba(255,255,255,0.12)" : "transparent", fontSize: 12, cursor: "pointer", textTransform: "capitalize" }}>{f}</button>
                ))}
              </div>
              <button type="button" onClick={() => setSpaceTab(spaceTab === "brain" ? "artifacts" : "brain")} style={{ padding: "4px 10px", borderRadius: 6, border: "1px solid #334155", background: spaceTab === "brain" ? "#2563eb" : "transparent", fontSize: 11, cursor: "pointer", whiteSpace: "nowrap", flex: "none" }}>Shared Brain</button>
            </div>
            <div className="space-items-scroll" style={{ padding: "0 20px 20px", display: "grid", gap: 14, overflowY: "auto", flex: 1 }}>
              {spaceTab === "artifacts" ? (() => {
                const filtered = spaceItems
                  .filter((i) => (spaceFilter === "star" ? i.starred : spaceFilter === "shared" ? i.shared : true))
                  .filter((i) => !spaceSearch.trim() || i.name.toLowerCase().includes(spaceSearch.trim().toLowerCase()));
                if (filtered.length === 0) {
                  return (
                    <div
                      className="space-empty-state"
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={async (e) => {
                        e.preventDefault();
                        for (const file of Array.from(e.dataTransfer.files || [])) {
                          const buf = await file.arrayBuffer();
                          const b64 = btoa(String.fromCharCode(...new Uint8Array(buf)));
                          const res = await fetch(`${API_BASE}/api/space/items`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ project_id: activeProjectId || null, name: file.name, kind: "file", content_b64: b64 }) });
                          if (res.ok) { const item = await res.json(); setSpaceItems((p) => [item, ...p]); }
                        }
                      }}
                      style={{ minHeight: 220, borderRadius: 12, border: "1px dashed #334155", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 8, padding: 24, textAlign: "center" }}
                    >
                      <span className="space-empty-state-icon" aria-hidden="true">▤</span>
                      <strong>{spaceSearch.trim() || spaceFilter !== "all" ? "No matching files" : "Keep files close to your runs"}</strong>
                      <p>{spaceSearch.trim() || spaceFilter !== "all" ? "Try another search or filter to find a file in this Space." : "Upload files for this workspace, or drag them here to add them to Space."}</p>
                      {spaceSearch.trim() || spaceFilter !== "all" ? <button type="button" onClick={() => { setSpaceSearch(""); setSpaceFilter("all"); }} style={{ marginTop: 4, padding: "6px 12px", borderRadius: 7, fontSize: 12, cursor: "pointer" }}>Show all files</button> : <button type="button" onClick={() => document.getElementById("space-file-input")?.click()} style={{ marginTop: 4, padding: "6px 12px", borderRadius: 7, border: "1px solid #334155", fontSize: 12, cursor: "pointer" }}>+ Upload files</button>}
                    </div>
                  );
                }
                return (
                  <div style={{ display: "grid", gap: 6 }}>
                    {filtered.map((item) => (
                      <div key={item.id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "8px 10px", borderRadius: 8, border: "1px solid #334155", background: "rgba(255,255,255,0.03)", fontSize: 12 }}>
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{item.kind === "folder" ? "📁 " : item.kind === "link" ? "🔗 " : "📄 "}{item.name}</span>
                        <div style={{ display: "flex", gap: 4, flex: "none" }}>
                          <button type="button" title="Star" onClick={async () => {
                            const res = await fetch(`${API_BASE}/api/space/items/${encodeURIComponent(item.id)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ project_id: activeProjectId || null, starred: !item.starred }) });
                            if (res.ok) { const u = await res.json(); setSpaceItems((p) => p.map((x) => (x.id === u.id ? u : x))); }
                          }} style={{ padding: "2px 6px", border: 0, borderRadius: 5, cursor: "pointer", fontSize: 12 }}>{item.starred ? "★" : "☆"}</button>
                          <button type="button" title="Delete" onClick={async () => {
                            const res = await fetch(`${API_BASE}/api/space/items/${encodeURIComponent(item.id)}${activeProjectId ? `?project_id=${encodeURIComponent(activeProjectId)}` : ""}`, { method: "DELETE" });
                            if (res.ok) setSpaceItems((p) => p.filter((x) => x.id !== item.id));
                          }} style={{ padding: "2px 6px", border: 0, borderRadius: 5, cursor: "pointer", fontSize: 12 }}>×</button>
                        </div>
                      </div>
                    ))}
                  </div>
                );
              })() : !activeProjectId ? (
                <div style={{ padding: 14, borderRadius: 10, border: "1px dashed #334155", color: "#94a3b8", fontSize: 12 }}>
                  Open or select a Project in the sidebar to view and edit its `.trussium/instructions.md`, `guardrails.md`, and `lessons.md`.
                </div>
              ) : (
                <>
                  <label style={{ display: "grid", gap: 6, fontSize: 12, color: isLight ? "#334155" : "#cbd5e1" }}>
                    <strong>Instructions (.trussium/instructions.md)</strong>
                    <textarea rows={5} value={surfaceInstructions} onChange={(e) => setSurfaceInstructions(e.target.value)} placeholder="Project conventions, commands, and workflows..." style={{ ...inputStyle, fontSize: 12, fontFamily: "monospace" }} />
                  </label>
                  <label style={{ display: "grid", gap: 6, fontSize: 12, color: isLight ? "#334155" : "#cbd5e1" }}>
                    <strong>Guardrails (.trussium/guardrails.md)</strong>
                    <textarea rows={4} value={surfaceGuardrails} onChange={(e) => setSurfaceGuardrails(e.target.value)} placeholder="Safety rules and constraints..." style={{ ...inputStyle, fontSize: 12, fontFamily: "monospace" }} />
                  </label>
                  <label style={{ display: "grid", gap: 6, fontSize: 12, color: isLight ? "#334155" : "#cbd5e1" }}>
                    <strong>Lessons Learned (.trussium/lessons.md)</strong>
                    <textarea rows={4} value={surfaceLessons} onChange={(e) => setSurfaceLessons(e.target.value)} placeholder="Lessons captured from past runs..." style={{ ...inputStyle, fontSize: 12, fontFamily: "monospace" }} />
                  </label>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                    <span style={{ fontSize: 12, color: "#94a3b8" }}>{surfaceStatus}</span>
                    <button
                      type="button"
                      className="account-signin-btn"
                      disabled={surfaceSaving}
                      onClick={async () => {
                        setSurfaceSaving(true);
                        setSurfaceStatus("");
                        const res = await fetch(`${API_BASE}/api/projects/${encodeURIComponent(activeProjectId)}/surface`, {
                          method: "PUT",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({
                            instructions: surfaceInstructions,
                            guardrails: surfaceGuardrails,
                            lessons: surfaceLessons,
                          }),
                        });
                        setSurfaceSaving(false);
                        setSurfaceStatus(res.ok ? "Saved" : "Save failed");
                      }}
                      style={{ padding: "8px 14px", borderRadius: 8, border: 0, cursor: "pointer", fontSize: 12, fontWeight: 600 }}
                    >
                      {surfaceSaving ? "Saving..." : "Save Space"}
                    </button>
                  </div>
                </>
              )}
            </div>
          </aside>
        </div>
      )}

      {reviewSource && <CodeReview key={`${reviewSource.kind}:${reviewSource.id}`} source={reviewSource}
        api={API_BASE} close={() => setReviewSource(null)} />}

      {settingsOpen && (
        <div className="settings-overlay settings-inline" onMouseDown={(event) => { if (event.target === event.currentTarget) setSettingsOpen(false); }}>
          <aside className="settings-panel" role="dialog" aria-modal="true" aria-labelledby="settings-heading" onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); setSettingsOpen(false); settingsTrigger.current?.focus(); } }} style={{ "--settings-width": `${settingsWidth}px` } as React.CSSProperties}>
            <div className="settings-resize" role="separator" aria-label="Resize settings panel" aria-orientation="vertical" aria-valuemin={360} aria-valuemax={800} aria-valuenow={settingsWidth} tabIndex={0}
              onPointerDown={(event) => { event.currentTarget.setPointerCapture(event.pointerId); settingsDrag.current = { startX: event.clientX, startWidth: settingsWidth }; }}
              onPointerMove={(event) => { const drag = settingsDrag.current; if (drag) setSettingsWidth(Math.max(360, Math.min(800, drag.startWidth + drag.startX - event.clientX))); }}
              onPointerUp={() => { settingsDrag.current = null; }}
              onKeyDown={(event) => { if (event.key === "ArrowLeft" || event.key === "ArrowRight") { event.preventDefault(); setSettingsWidth((width) => Math.max(360, Math.min(800, width + (event.key === "ArrowLeft" ? 16 : -16)))); } }} />
            <header className="settings-header" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "20px 20px 12px" }}>
              <div><h2 id="settings-heading" style={{ margin: 0, fontSize: 20 }}>Settings</h2><p style={{ margin: "4px 0 0", color: "#94a3b8", fontSize: 12 }}>Workspace, models, runtime and account</p></div>
              <button ref={settingsClose} type="button" aria-label="Close settings" onClick={() => { setSettingsOpen(false); settingsTrigger.current?.focus(); }} style={{ fontSize: 20, border: "1px solid #475569", borderRadius: 8, padding: "4px 10px", color: "#cbd5e1", cursor: "pointer" }}>×</button>
            </header>
            <nav className="settings-tabs" aria-label="Settings sections">
              {[["settings-general", "General", "⚙"], ["settings-providers", "Providers", "♆"], ["settings-models", "Models", "▱"], ["settings-runtime", "Runtime", "▷"], ["settings-fleet", "Fleet", "⊞"], ["settings-account", "Account", "♙"]].map(([id, label, icon]) => <button key={id} type="button" aria-current={settingsSection === label.toLowerCase() ? "page" : undefined} onClick={() => { setSettingsSection(label.toLowerCase() as typeof settingsSection); document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" }); }} style={{ flex: "0 0 auto", display: "inline-flex", alignItems: "center", gap: 6, border: `1px solid ${settingsSection === label.toLowerCase() ? "#93c5fd" : "#cbd5e1"}`, borderRadius: 999, padding: "7px 12px", background: settingsSection === label.toLowerCase() ? "#dbeafe" : "#eef2f7", color: settingsSection === label.toLowerCase() ? "#1d4ed8" : "#334155", cursor: "pointer", fontSize: 12, transition: "background .15s ease, border-color .15s ease, color .15s ease" }}><span aria-hidden="true" style={{ fontSize: 14, lineHeight: 1 }}>{icon}</span>{label}</button>)}
            </nav>
            <div className="settings-content">{settingsSection === "general" && <UiBuildInfo build={uiBuild} />}
        {settings && (
          <div className="settings-fields" data-settings-section={settingsSection}>
            <div className="settings-section-intro">
              <h3>{settingsSection === "general" ? "General" : settingsSection === "providers" ? "Providers" : settingsSection === "models" ? "Models" : settingsSection === "runtime" ? "Runtime" : settingsSection === "fleet" ? "Fleet" : "Account"}</h3>
              <p>{settingsSection === "general" ? "Configure how the Agent Harness works for your workspace." : settingsSection === "providers" ? "Connect and manage AI providers and MCP access for your agent harness." : settingsSection === "models" ? "Choose defaults for different tasks and manage enabled models." : settingsSection === "runtime" ? "Configure where agents execute, including timeouts and approval behavior." : settingsSection === "fleet" ? "Register and manage the computers connected to this Harness." : "Manage your Trussium account, plan, and security settings."}</p>
            </div>
            {settingsSection === "fleet" && (
              <div className="settings-fleet-content" style={{ display: "grid", gap: 14 }}>
                <section aria-label="Cloud Sandboxes" style={{ display: "grid", gap: 10, padding: 14, border: "1px solid rgba(148,163,184,0.28)", borderRadius: 12 }}>
                  <strong style={{ fontSize: 13 }}>Cloud Sandboxes (Hosted Environments)</strong>
                  {githubConnector.repos.length > 0 && (
                    <div className="fleet-cloud-repo-picker">
                      <input type="text" aria-label="Filter GitHub repositories" placeholder="Filter repos…" value={githubRepoFilter} onChange={(e) => setGithubRepoFilter(e.target.value)} style={{ padding: "7px 10px", borderRadius: 8, border: "1px solid rgba(148,163,184,0.35)", background: "transparent", color: "inherit", fontSize: 12 }} />
                      <select
                        aria-label="Select GitHub repository"
                        defaultValue=""
                        onChange={(e) => {
                          const selected = githubConnector.repos.find((r) => r.html_url === e.target.value);
                          if (selected) {
                            setSandboxRepoInput(selected.html_url);
                            setSandboxBranchInput(selected.default_branch || "main");
                          }
                        }}
                        style={{ padding: "7px 10px", borderRadius: 8, border: "1px solid rgba(148,163,184,0.35)", background: isLight ? "#ffffff" : "#18181b", color: "inherit", fontSize: 12 }}
                      >
                        <option value="">Pick a GitHub repository…</option>
                        {githubConnector.repos
                          .filter((r) => !githubRepoFilter.trim() || r.full_name.toLowerCase().includes(githubRepoFilter.trim().toLowerCase()))
                          .map((r) => (
                            <option key={r.full_name} value={r.html_url}>{r.full_name}{r.private ? " (private)" : ""}</option>
                          ))}
                      </select>
                    </div>
                  )}
                  <div className="fleet-cloud-provision-row">
                    <input type="text" placeholder="Git repo URL (e.g. https://github.com/org/repo)" value={sandboxRepoInput} onChange={(e) => setSandboxRepoInput(e.target.value)} style={{ padding: "7px 10px", borderRadius: 8, border: "1px solid rgba(148,163,184,0.35)", background: "transparent", color: "inherit", fontSize: 12 }} />
                    <input type="text" placeholder="Branch" value={sandboxBranchInput} onChange={(e) => setSandboxBranchInput(e.target.value)} style={{ padding: "7px 10px", borderRadius: 8, border: "1px solid rgba(148,163,184,0.35)", background: "transparent", color: "inherit", fontSize: 12 }} />
                    <button type="button" onClick={async () => {
                      setCloudSandboxError("");
                      try {
                        await requestCloudSandboxes("", {
                          method: "POST",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({ project_id: activeProjectId || "default", repo_url: sandboxRepoInput.trim(), branch: sandboxBranchInput.trim() || "main" }),
                        });
                        setSandboxRepoInput("");
                        await refreshCloudSandboxes();
                      } catch (error) {
                        setCloudSandboxError(error instanceof Error ? error.message : "Could not provision the sandbox.");
                      }
                    }} style={{ padding: "7px 14px", borderRadius: 8, border: 0, background: "#2563eb", color: "white", fontWeight: 600, fontSize: 12, cursor: "pointer" }}>Provision sandbox</button>
                  </div>
                  {cloudSandboxLoading && <div role="status">Loading hosted sandboxes…</div>}
                  {!authStatus.signed_in && !cloudSandboxError && !cloudSandboxLoading && <div role="status" style={{ fontSize: 12, color: fleetMutedText }}>Sign in to provision and manage hosted sandboxes.</div>}
                  {cloudSandboxError && <div role="alert">{cloudSandboxError} <button type="button" onClick={() => void refreshCloudSandboxes()}>Retry</button></div>}
                  {cloudSandboxes.map((s) => (
                    <div key={s.sandbox_id} className="fleet-cloud-sandbox-row" style={{ fontSize: 12, paddingTop: 4 }}>
                      <span><strong>{s.sandbox_id}</strong> · {s.status}{s.repo_url ? ` · ${s.repo_url} (${s.branch ?? "main"})` : ""}</span>
                      <div className="fleet-cloud-sandbox-actions">
                        <button type="button" onClick={() => setReviewSource({
                          kind: "sandboxes", id: s.sandbox_id, label: s.sandbox_id, branch: s.branch,
                        })} style={{ padding: "4px 9px", borderRadius: 6, border: "1px solid rgba(148,163,184,0.4)", background: "transparent", color: "inherit", cursor: "pointer" }}>Review changes</button>
                        <button type="button" onClick={async () => {
                          setCloudSandboxError("");
                          try {
                            await requestCloudSandboxes(`/${encodeURIComponent(s.sandbox_id)}`, { method: "DELETE" });
                            await refreshCloudSandboxes();
                          } catch (error) {
                            setCloudSandboxError(error instanceof Error ? error.message : "Could not terminate the sandbox.");
                          }
                        }} style={{ padding: "4px 9px", borderRadius: 6, border: "1px solid rgba(239,68,68,0.4)", background: "transparent", color: "#ef4444", cursor: "pointer" }}>Terminate</button>
                      </div>
                    </div>
                  ))}
                </section>
                <section aria-label="Local network discovery" style={{ display: "grid", gap: 12, padding: 14, border: "1px solid rgba(59,130,246,0.34)", borderRadius: 12, background: "rgba(37,99,235,0.06)" }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                      <span aria-hidden="true" style={{ display: "grid", placeItems: "center", width: 38, height: 38, borderRadius: 10, background: "rgba(59,130,246,0.15)", color: "#93c5fd", fontSize: 20 }}>◉</span>
                      <div><strong style={{ fontSize: 14 }}>Local network discovery</strong><div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 3, color: fleetDiscoveryBusy ? "#93c5fd" : "#94a3b8", fontSize: 11 }}><span aria-hidden="true" style={{ width: 7, height: 7, borderRadius: "50%", background: fleetDiscoveryBusy ? "#3b82f6" : fleetDiscoveryEnabled ? "#64748b" : "#64748b" }} />{fleetDiscoveryBusy ? "Scanning this network…" : fleetDiscoveryEnabled ? "Discovery enabled · refreshes every 30 seconds while open" : "Discovery off"}</div></div>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11, color: "#cbd5e1" }}><input type="checkbox" checked={fleetDiscoveryEnabled} onChange={(event) => { const enabled = event.target.checked; setFleetDiscoveryEnabled(enabled); window.localStorage.setItem("trussium_fleet_discovery_enabled", String(enabled)); if (!enabled) { setDiscoveredFleetNodes([]); setFleetDiscoveryMessage("Discovery is off."); } }} />Discover computers automatically</label>
                      <button type="button" disabled={!fleetDiscoveryEnabled || fleetDiscoveryBusy} onClick={() => { void refreshDiscoveredFleetNodes(); }} style={{ padding: "7px 12px", borderRadius: 8, border: "1px solid rgba(148,163,184,0.45)", background: "transparent", color: "inherit", fontSize: 12, cursor: fleetDiscoveryEnabled && !fleetDiscoveryBusy ? "pointer" : "not-allowed", opacity: fleetDiscoveryEnabled ? 1 : 0.55 }}>{fleetDiscoveryBusy ? "Scanning…" : "Scan again"}</button>
                    </div>
                  </div>
                  <div style={{ display: "flex", alignItems: "flex-start", gap: 7, paddingTop: 10, borderTop: "1px solid rgba(148,163,184,0.22)", color: "#94a3b8", fontSize: 11 }}><span aria-hidden="true">ⓘ</span><span>Computers are found by their local mDNS names; no IP address needs to be entered or shared. Discovery does not connect a computer or grant access. Verify each node before use. Internet access is not required.</span></div>
                  {fleetDiscoveryMessage && <div role="status" aria-label="LAN discovery status" aria-live="polite" style={{ color: fleetDiscoveryMessage.startsWith("No Sandbox") ? "#fbbf24" : "#93c5fd", fontSize: 11 }}>{fleetDiscoveryMessage}</div>}
                  {discoveredFleetNodes.map((node) => {
                    const registeredNode = fleetNodes.find((registered) => registered.node_id === node.node_id);
                    const alreadyConnected = registeredNode?.online === true;
                    const registrationStatus = !registeredNode
                      ? { label: "Not authenticated · Not connected", color: "#fbbf24" }
                      : alreadyConnected
                        ? { label: "Advertisement unverified · registered node connected", color: "#4ade80" }
                        : registeredNode.connection_state === "authentication_failed"
                          ? { label: "Authentication failed · not connected", color: "#fca5a5" }
                          : registeredNode.connection_state === "identity_mismatch"
                            ? { label: "Identity mismatch · not connected", color: "#fca5a5" }
                            : registeredNode.connection_state === "disconnected"
                              ? { label: "Disconnected · not connected", color: "#94a3b8" }
                              : { label: "Registered node offline · advertisement unverified", color: "#fbbf24" };
                    return <article key={`${node.node_id}:${node.hostname}`} style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) auto", gap: 12, alignItems: "center", padding: 12, border: "1px solid rgba(148,163,184,0.28)", borderRadius: 10, background: "rgba(15,23,42,0.2)" }}>
                      <div style={{ minWidth: 0 }}>
                        <strong style={{ fontSize: 13, overflowWrap: "anywhere" }}>{node.hostname}</strong>
                        <div style={{ color: "#94a3b8", fontSize: 11, marginTop: 3, overflowWrap: "anywhere" }}>ID: {node.node_id} · Endpoint: {node.endpoint_hostname}:{node.port} · resolved by mDNS</div>
                        <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap", marginTop: 6 }}>
                          <span style={{ fontSize: 10, color: "#94a3b8" }}>Advertised capabilities</span>
                          {node.capabilities.length ? node.capabilities.map((cap) => <span key={cap} style={{ fontSize: 10, padding: "3px 7px", borderRadius: 999, background: "rgba(59,130,246,0.14)", color: "#93c5fd" }}>{cap}</span>) : <span style={{ fontSize: 10, color: "#94a3b8" }}>Not reported</span>}
                          <span role="status" style={{ fontSize: 10, color: registrationStatus.color }}>{registrationStatus.label}</span>
                        </div>
                      </div>
                      <button type="button" disabled={alreadyConnected} onClick={() => { setFleetNodeIdInput(node.node_id); setFleetMcpUrlInput(node.endpoint); setFleetConnectCandidate(node.node_id); setFleetConnectHostname(node.hostname); setFleetAllowInsecureHttp(false); setFleetMcpTokenInput(""); setFleetApprovalSecretInput(""); setFleetPairingCode(""); setFleetMessage(node.endpoint.startsWith("https://") ? `Enter the short-lived code shown locally on ${node.hostname}. Pairing requires a system-trusted TLS certificate valid for the discovered endpoint and verifies the stable node identity.` : `${registeredNode ? "Re-enter" : "Enter"} this node’s credentials. Secure one-time pairing requires HTTPS; HTTP remains a manual trusted-LAN path.`); document.getElementById("fleet-add-computer")?.scrollIntoView({ behavior: "smooth", block: "nearest" }); }} style={{ padding: "8px 12px", borderRadius: 8, border: 0, background: alreadyConnected ? "rgba(148,163,184,0.16)" : "#2563eb", color: alreadyConnected ? "#94a3b8" : "white", fontWeight: 650, fontSize: 11, cursor: alreadyConnected ? "not-allowed" : "pointer" }}>{alreadyConnected ? "Connected" : node.endpoint.toLowerCase().startsWith("https://") ? "Pair securely" : registeredNode ? "Reconnect manually" : "Connect manually"}</button>
                    </article>;
                  })}
                </section>
                <div className="fleet-refresh-row">
                  <p style={{ margin: 0, color: "#94a3b8", fontSize: 12 }}>Use unique <code>MCP_SANDBOX_TOKEN</code> and <code>SANDBOX_FLEET_APPROVAL_SECRET</code> values for each node, and connect over a trusted private network. This hub stores both credentials locally and never returns them from its API.</p>
                  <button type="button" onClick={() => { void refreshFleetNodes(); }} style={{ padding: "7px 12px", borderRadius: 8, border: "1px solid rgba(148,163,184,0.35)", background: "transparent", color: "inherit", fontSize: 12, cursor: "pointer", flex: "none" }}>Refresh</button>
                </div>
                <section id="fleet-add-computer" aria-label="Add a computer" style={{ display: "grid", gap: 9, padding: 14, border: "1px solid rgba(59,130,246,0.34)", borderRadius: 12, background: "rgba(37,99,235,0.06)" }}>
                  <div><strong style={{ fontSize: 14 }}>{fleetConnectCandidate && fleetMcpUrlInput.toLowerCase().startsWith("https://") ? "Pair a discovered computer" : "Add a computer"}</strong><p style={{ margin: "4px 0 0", color: "#94a3b8", fontSize: 12 }}>{fleetConnectCandidate && fleetMcpUrlInput.toLowerCase().startsWith("https://") ? <>Enter the one-time code printed locally by the Sandbox. It expires in 5 minutes and can be claimed once. Pairing requires a trusted TLS certificate with a name matching the discovered endpoint. For a private CA or self-signed certificate, configure it on the worker with <code>manage-worker.sh set-tls</code> / <code>manage-worker.ps1 set-tls</code>, generate a pairing code with <code>pair-code</code>, and trust the CA on this Harness with <code>TRUSSIUM_WORKER_CA_BUNDLE</code>. The Harness checks the stable node ID before saving credentials.</> : <>Set <code>SANDBOX_NODE_ID</code>, <code>MCP_SANDBOX_TOKEN</code>, and <code>SANDBOX_FLEET_APPROVAL_SECRET</code> on the Sandbox host. Use a unique 32+ byte approval secret per node and enter the same value here. Manual HTTP connection is unencrypted and intended only for a trusted private LAN.</>}</p></div>
                  {fleetConnectCandidate && fleetMcpUrlInput.toLowerCase().startsWith("https://") ? <>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 230px), 1fr))", gap: 8 }}>
                      <label style={{ display: "grid", gap: 4, fontSize: 11 }}>Selected node<input aria-label="Pairing node ID" value={`${fleetNodeIdInput} · ${fleetConnectHostname ?? ""}`} readOnly style={{ padding: "9px 10px", borderRadius: 8, border: "1px solid rgba(148,163,184,0.35)", background: "transparent", color: "inherit", fontSize: 12 }} /></label>
                      <label style={{ display: "grid", gap: 4, fontSize: 11 }}>One-time pairing code<input aria-label="One-time pairing code" type="text" autoComplete="one-time-code" placeholder="ABCD-EFGH-JKMN-PQRS" value={fleetPairingCode} maxLength={19} onChange={(event) => setFleetPairingCode(event.target.value.toUpperCase())} style={{ padding: "9px 10px", borderRadius: 8, border: "1px solid rgba(148,163,184,0.35)", background: "transparent", color: "inherit", fontSize: 12, letterSpacing: "0.08em" }} /></label>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                      <button type="button" disabled={fleetPairingBusy || fleetPairingCode.replace(/[-\s]/g, "").length !== 16} onClick={async () => {
                        setFleetPairingBusy(true);
                        setFleetMessage("");
                        try {
                          const res = await fetch(`${API_BASE}/api/nodes/discovered/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ node_id: fleetNodeIdInput.trim(), hostname: fleetConnectHostname, mcp_url: fleetMcpUrlInput.trim(), code: fleetPairingCode, tags: fleetTagsInput.split(",").map((tag) => tag.trim()).filter(Boolean) }) });
                          const data = await res.json().catch(() => ({}));
                          if (!res.ok) { setFleetMessage(typeof data.detail === "string" ? data.detail : "Secure pairing failed. Request a fresh code from the Sandbox."); return; }
                          setFleetNodeIdInput(""); setFleetMcpUrlInput(""); setFleetPairingCode(""); setFleetTagsInput(""); setFleetConnectCandidate(null); setFleetConnectHostname(null);
                          await refreshFleetNodes();
                          setFleetMessage("Node paired and connected. It was not selected for a run.");
                        } catch {
                          setFleetMessage("Secure pairing could not reach the Sandbox. Check its trusted TLS certificate and request a fresh code if needed.");
                        } finally {
                          setFleetPairingBusy(false);
                        }
                      }} style={{ padding: "8px 14px", borderRadius: 8, border: 0, background: "#2563eb", color: "white", fontWeight: 650, fontSize: 12, cursor: "pointer" }}>{fleetPairingBusy ? "Pairing…" : "Pair and connect"}</button>
                      <button type="button" disabled={fleetPairingBusy} onClick={() => { setFleetConnectCandidate(null); setFleetConnectHostname(null); setFleetNodeIdInput(""); setFleetMcpUrlInput(""); setFleetPairingCode(""); setFleetMessage(""); }} style={{ padding: "8px 12px", borderRadius: 8, border: "1px solid rgba(148,163,184,0.35)", background: "transparent", color: "inherit", fontSize: 12 }}>Cancel</button>
                    </div>
                    {fleetMessage && <div role="status" style={{ fontSize: 12, color: "#93c5fd" }}>{fleetMessage}</div>}
                  </> : <>
                  <div className="fleet-add-computer-fields" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 230px), 1fr))", gap: 8 }}>
                    <label style={{ display: "grid", gap: 4, fontSize: 11 }}>Node ID<input aria-label="Node ID" type="text" placeholder="Must match SANDBOX_NODE_ID" value={fleetNodeIdInput} onChange={(e) => { setFleetNodeIdInput(e.target.value); setFleetConnectCandidate(null); }} style={{ padding: "9px 10px", borderRadius: 8, border: "1px solid rgba(148,163,184,0.35)", background: "transparent", color: "inherit", fontSize: 12 }} /></label>
                    <label style={{ display: "grid", gap: 4, fontSize: 11 }}>MCP endpoint<input aria-label="MCP endpoint" type="url" placeholder="http://sandbox-host.local:8080/v1/mcp" value={fleetMcpUrlInput} onChange={(e) => { setFleetMcpUrlInput(e.target.value); setFleetConnectCandidate(null); }} style={{ padding: "9px 10px", borderRadius: 8, border: "1px solid rgba(148,163,184,0.35)", background: "transparent", color: "inherit", fontSize: 12 }} /></label>
                    <label style={{ display: "grid", gap: 4, fontSize: 11 }}>Node bearer token<input aria-label="Node bearer token" type="password" autoComplete="new-password" placeholder="Paste the node token" value={fleetMcpTokenInput} onChange={(e) => setFleetMcpTokenInput(e.target.value)} style={{ padding: "9px 10px", borderRadius: 8, border: "1px solid rgba(148,163,184,0.35)", background: "transparent", color: "inherit", fontSize: 12 }} /></label>
                    <label style={{ display: "grid", gap: 4, fontSize: 11 }}>Fleet approval secret<input aria-label="Fleet approval secret" type="password" autoComplete="new-password" placeholder="At least 32 random bytes" value={fleetApprovalSecretInput} onChange={(e) => setFleetApprovalSecretInput(e.target.value)} style={{ padding: "9px 10px", borderRadius: 8, border: "1px solid rgba(148,163,184,0.35)", background: "transparent", color: "inherit", fontSize: 12 }} /></label>
                  </div>
                  {fleetMcpUrlInput.trim().toLowerCase().startsWith("http://") && <div role="alert" style={{ display: "grid", gap: 8, padding: "8px 10px", borderRadius: 8, background: "rgba(245,158,11,0.1)", border: "1px solid rgba(245,158,11,0.35)", color: "#fbbf24", fontSize: 11 }}><span>This node uses unencrypted HTTP. A spoofed local advertisement could capture the bearer token before identity verification, and tool traffic is visible on the LAN. HTTPS with a trusted certificate is strongly preferred.</span><label style={{ display: "flex", alignItems: "flex-start", gap: 7 }}><input type="checkbox" checked={fleetAllowInsecureHttp} onChange={(event) => setFleetAllowInsecureHttp(event.target.checked)} /><span>I understand the credential exposure risk and want to continue on this trusted private network.</span></label></div>}
                  <label style={{ display: "grid", gap: 4, fontSize: 11, maxWidth: 420 }}>Labels (optional)<input type="text" placeholder="e.g. linux, gpu" value={fleetTagsInput} onChange={(e) => setFleetTagsInput(e.target.value)} style={{ padding: "9px 10px", borderRadius: 8, border: "1px solid rgba(148,163,184,0.35)", background: "transparent", color: "inherit", fontSize: 12 }} /></label>
                  <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                    <button type="button" disabled={!fleetNodeIdInput.trim() || !fleetMcpUrlInput.trim() || !fleetMcpTokenInput.trim() || fleetApprovalSecretInput.trim().length < 32 || Boolean(fleetMcpUrlInput.trim().toLowerCase().startsWith("http://") && !fleetAllowInsecureHttp)} onClick={async () => {
                      setFleetMessage("");
                      const connectPath = fleetConnectCandidate ? "/api/nodes/discovered/connect" : "/api/nodes/connect";
                      const res = await fetch(`${API_BASE}${connectPath}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ node_id: fleetNodeIdInput.trim(), ...(fleetConnectCandidate && fleetConnectHostname ? { hostname: fleetConnectHostname } : {}), mcp_url: fleetMcpUrlInput.trim(), mcp_token: fleetMcpTokenInput, approval_secret: fleetApprovalSecretInput.trim(), allow_insecure_http: fleetAllowInsecureHttp, confirm_insecure_http: fleetAllowInsecureHttp, tags: fleetTagsInput.split(",").map((t) => t.trim()).filter(Boolean) }) });
                      const data = await res.json().catch(() => ({}));
                      if (!res.ok) { setFleetMessage(typeof data.detail === "string" ? data.detail : "Could not add this computer."); return; }
                      setFleetNodeIdInput(""); setFleetMcpUrlInput(""); setFleetMcpTokenInput(""); setFleetApprovalSecretInput(""); setFleetTagsInput(""); setFleetConnectCandidate(null); setFleetConnectHostname(null);
                      await refreshFleetNodes();
                      setFleetMessage(fleetConnectCandidate ? "Node authenticated and connected. It was not selected for a run." : "Computer authenticated and connected. It was not selected for a run.");
                    }} style={{ padding: "8px 14px", borderRadius: 8, border: 0, background: "#2563eb", color: "white", fontWeight: 650, fontSize: 12, cursor: "pointer" }}>{fleetConnectCandidate ? "Verify and connect" : "Connect computer"}</button>
                    <span style={{ color: "#94a3b8", fontSize: 11 }}>Mutating actions require Harness approval and a matching Sandbox approval secret. Disconnecting removes this hub’s saved credentials; rotate both Sandbox credentials to revoke other holders.</span>
                  </div>
                  {fleetMessage && <div role="status" style={{ fontSize: 12, color: "#93c5fd" }}>{fleetMessage}</div>}
                  </>}
                </section>
                <div style={{ display: "grid", gap: 8 }}>
                  {fleetNodes.length === 0 ? <div style={{ padding: 16, border: "1px dashed rgba(148,163,184,0.35)", borderRadius: 10, color: "#94a3b8", fontSize: 12 }}>No computers connected yet. Add one above to make it available as an explicit run target. <span style={{ display: "block", marginTop: 6, fontSize: 11 }}>Select a discovered HTTPS computer above to pair with a one-time code; worker update policies appear on each connected computer card.</span></div> : fleetNodes.map((n) => (
                    <article key={n.node_id} className="fleet-node-card" style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) auto", gap: 12, alignItems: "center", padding: 12, border: `1px solid ${isLight ? "#cbd5e1" : "rgba(148,163,184,0.36)"}`, borderRadius: 10, background: isLight ? "#ffffff" : "rgba(15,23,42,0.45)", color: isLight ? "#0f172a" : "#f8fafc" }}>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontWeight: 650, fontSize: 13 }}><span>{n.node_id}</span><span aria-label={n.connection_state ?? (n.online ? "connected" : "offline")} style={{ fontSize: 10, padding: "3px 8px", borderRadius: 999, background: n.online ? "rgba(34,197,94,0.13)" : n.connection_state === "authentication_failed" || n.connection_state === "identity_mismatch" ? "rgba(239,68,68,0.14)" : "rgba(148,163,184,0.15)", color: n.online ? "#4ade80" : n.connection_state === "authentication_failed" || n.connection_state === "identity_mismatch" ? "#fca5a5" : "#94a3b8" }}>{n.online ? "Connected" : n.connection_state === "authentication_failed" ? "Authentication failed" : n.connection_state === "identity_mismatch" ? "Identity mismatch" : "Offline"}</span></div>
                        <div style={{ fontSize: 11, color: fleetMutedText, marginTop: 4, overflowWrap: "anywhere" }}>{n.hostname && <span>{n.hostname} · </span>}{n.info ? `${n.info.os ?? ""} ${n.info.arch ?? ""} · ${n.info.cpu_count ?? "?"} CPU${n.info.version ? ` · Sandbox v${n.info.version}` : ""}${n.info.gpu_name ? ` · ${n.info.gpu_name}` : ""}` : n.mcp_url}</div>
                        <div style={{ display: "flex", gap: 5, flexWrap: "wrap", marginTop: 7 }}>{(n.capabilities ?? []).map((cap) => <span key={cap} style={{ fontSize: 10, padding: "3px 7px", borderRadius: 999, background: isLight ? "#dbeafe" : "rgba(59,130,246,0.14)", color: isLight ? "#1d4ed8" : "#93c5fd" }}>{cap}</span>)}<span style={{ fontSize: 10, padding: "3px 7px", borderRadius: 999, background: n.approval_configured ? (isLight ? "#dcfce7" : "rgba(34,197,94,0.13)") : (isLight ? "#fef3c7" : "rgba(245,158,11,0.12)"), color: n.approval_configured ? (isLight ? "#166534" : "#4ade80") : (isLight ? "#92400e" : "#fbbf24") }}>{n.approval_configured ? "Approval secret configured" : "Mutations disabled: configure approval secret"}</span>{n.last_seen && <span style={{ fontSize: 10, color: fleetMutedText, padding: "3px 0" }}>Last seen {new Date(n.last_seen).toLocaleString()}</span>}</div>
                        <div role="group" aria-label={`Sandbox permissions for ${n.node_id}`} style={{ display: "grid", gap: 5, marginTop: 9 }}>
                          <span style={{ fontSize: 10, color: fleetMutedText, fontWeight: 650 }}>Allowed tools</span>
                          <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                            {!n.online ? <span style={{ fontSize: 10, color: fleetMutedText }}>Unavailable while offline</span>
                              : !Array.isArray(n.info?.allowed_tools) ? <span style={{ fontSize: 10, color: "#fbbf24" }}>Not reported by Sandbox</span>
                                : n.info.allowed_tools.includes("all") ? <span style={{ fontSize: 10, padding: "3px 7px", borderRadius: 999, background: "rgba(245,158,11,0.15)", color: "#fbbf24" }}>All tools allowed by Sandbox</span>
                                  : n.info.allowed_tools.length === 0 ? <span style={{ fontSize: 10, color: "#94a3b8" }}>No tools allowed</span>
                                    : n.info.allowed_tools.map((tool) => <span key={tool} style={{ fontSize: 10, padding: "3px 7px", borderRadius: 999, background: isLight ? "#e2e8f0" : "rgba(148,163,184,0.13)", color: isLight ? "#334155" : "#cbd5e1", overflowWrap: "anywhere" }}>{tool}</span>)}
                          </div>
                          {n.online && (n.capabilities ?? []).includes("browser") && Array.isArray(n.info?.allowed_tools) && !n.info.allowed_tools.includes("all") && !n.info.allowed_tools.some((tool) => tool.startsWith("browser_")) && <span role="status" style={{ fontSize: 10, lineHeight: 1.45, color: isLight ? "#92400e" : "#fbbf24" }}>Browser backend is available, but this Sandbox policy blocks browser actions. Add the desired browser tools to SANDBOX_ALLOWED_TOOLS and restart the node.</span>}
                        </div>
                        {(() => {
                          const policy = fleetUpdatePolicyDrafts[n.node_id] ?? n.update_policy ?? { mode: "manual" as const, timezone: null, start: null, end: null };
                          const updatePolicyDraft = (patch: Partial<FleetUpdatePolicy>) => setFleetUpdatePolicyDrafts((current) => ({ ...current, [n.node_id]: { ...policy, ...patch } }));
                          const savePolicy = async () => {
                            setFleetUpdateBusy((current) => ({ ...current, [n.node_id]: true }));
                            try {
                              const response = await fetch(`${API_BASE}/api/nodes/${encodeURIComponent(n.node_id)}/updates/policy`, {
                                method: "PUT",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify(policy),
                              });
                              const data = await response.json().catch(() => ({}));
                              if (!response.ok) {
                                setFleetMessage(typeof data.detail === "string" ? data.detail : "Could not save worker update policy.");
                                return;
                              }
                              setFleetUpdatePolicyDrafts((current) => { const next = { ...current }; delete next[n.node_id]; return next; });
                              setFleetMessage(`Update policy saved for ${n.node_id}.`);
                              await refreshFleetNodes();
                            } catch {
                              setFleetMessage(`Could not save update policy for ${n.node_id}.`);
                            } finally {
                              setFleetUpdateBusy((current) => ({ ...current, [n.node_id]: false }));
                            }
                          };
                          return <div aria-label={`Update policy for ${n.node_id}`} style={{ display: "grid", gap: 6, marginTop: 9, padding: 8, borderRadius: 8, border: "1px solid rgba(148,163,184,0.25)", background: isLight ? "#f8fafc" : "rgba(2,6,23,0.25)" }}>
                            <label style={{ display: "flex", alignItems: "center", gap: 8, color: fleetMutedText, fontSize: 10 }}>
                              Signed worker updates
                              <select aria-label={`Update policy for ${n.node_id}`} value={policy.mode} onChange={(event) => updatePolicyDraft({ mode: event.target.value as FleetUpdatePolicy["mode"] })} style={{ padding: "5px 7px", borderRadius: 6, border: "1px solid rgba(148,163,184,.4)", background: isLight ? "white" : "#0f172a", color: isLight ? "#0f172a" : "#e2e8f0" }}>
                                <option value="manual">Manual (default)</option>
                                <option value="automatic">Automatic</option>
                                <option value="maintenance_window">Maintenance window</option>
                              </select>
                            </label>
                            {policy.mode === "maintenance_window" && <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                              <input aria-label={`Timezone for ${n.node_id}`} value={policy.timezone ?? "UTC"} onChange={(event) => updatePolicyDraft({ timezone: event.target.value })} placeholder="IANA timezone (e.g. Europe/London)" style={{ minWidth: 180, flex: 1, padding: "5px 7px", borderRadius: 6, border: "1px solid rgba(148,163,184,.4)", background: isLight ? "white" : "#0f172a", color: isLight ? "#0f172a" : "#e2e8f0" }} />
                              <input aria-label={`Window start for ${n.node_id}`} type="time" value={policy.start ?? "01:00"} onChange={(event) => updatePolicyDraft({ start: event.target.value })} style={{ padding: "5px 7px", borderRadius: 6, border: "1px solid rgba(148,163,184,.4)", background: isLight ? "white" : "#0f172a", color: isLight ? "#0f172a" : "#e2e8f0" }} />
                              <input aria-label={`Window end for ${n.node_id}`} type="time" value={policy.end ?? "05:00"} onChange={(event) => updatePolicyDraft({ end: event.target.value })} style={{ padding: "5px 7px", borderRadius: 6, border: "1px solid rgba(148,163,184,.4)", background: isLight ? "white" : "#0f172a", color: isLight ? "#0f172a" : "#e2e8f0" }} />
                            </div>}
                            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                              <button type="button" onClick={() => void savePolicy()} disabled={fleetUpdateBusy[n.node_id]} style={{ padding: "5px 8px", borderRadius: 6, border: "1px solid rgba(59,130,246,.5)", background: "transparent", color: isLight ? "#1d4ed8" : "#93c5fd", fontSize: 10, cursor: "pointer" }}>Save policy</button>
                              <span style={{ color: fleetMutedText, fontSize: 10 }}>Automatic updates require verified HTTPS and signed worker artifacts. A worker may restart briefly.</span>
                              {n.update_attempt && <span role="status" style={{ color: n.update_attempt.state === "failed" ? "#dc2626" : fleetMutedText, fontSize: 10 }}>Last automatic update: {n.update_attempt.state}{n.update_attempt.message ? ` · ${n.update_attempt.message}` : ""}</span>}
                            </div>
                          </div>;
                        })()}
                        {fleetUpdateStatuses[n.node_id] && (() => { const update = fleetUpdateStatuses[n.node_id]; return <div role="status" aria-label={`Worker update status for ${n.node_id}`} style={{ marginTop: 9, padding: "8px 10px", borderRadius: 8, border: "1px solid rgba(148,163,184,0.25)", background: isLight ? "#f8fafc" : "rgba(2,6,23,0.35)", color: fleetMutedText, fontSize: 10 }}>Sandbox {update.version} · {update.target} · update policy: {update.policy} · {update.state}{update.update ? ` · ${update.update.version ?? "Update"}: ${update.update.state ?? "in progress"}${typeof update.update.progress === "number" ? ` (${update.update.progress}%)` : ""}` : " · no update in progress"}{update.remote_activation !== "available" && <div style={{ marginTop: 3, color: isLight ? "#92400e" : "#fbbf24" }}>Remote activation is not available on this worker yet; no update was started.</div>}{update.remote_activation === "available" && <button type="button" onClick={async () => { if (!window.confirm(`Download and install the latest signed Sandbox update on ${n.node_id}? The worker service will restart briefly.`)) return; setFleetUpdateBusy((current) => ({ ...current, [n.node_id]: true })); try { const res = await fetch(`${API_BASE}/api/nodes/${encodeURIComponent(n.node_id)}/updates`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ confirm: true }) }); const data = await res.json().catch(() => ({})); if (!res.ok) { setFleetMessage(typeof data.detail === "string" ? data.detail : "Worker update could not be started."); return; } setFleetMessage(`Update ${data.version} queued for ${n.node_id}.`); } catch { setFleetMessage(`Could not start an update for ${n.node_id}.`); } finally { setFleetUpdateBusy((current) => ({ ...current, [n.node_id]: false })); } }} disabled={fleetUpdateBusy[n.node_id]} style={{ marginTop: 7, padding: "5px 9px", borderRadius: 6, border: "1px solid rgba(59,130,246,0.5)", background: "transparent", color: "#93c5fd", cursor: fleetUpdateBusy[n.node_id] ? "wait" : "pointer" }}>Install latest signed update</button>}</div>; })()}
                      </div>
                      <div className="fleet-node-actions" style={{ display: "flex", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
                        <button type="button" onClick={async () => { const res = await fetch(`${API_BASE}/api/nodes/${encodeURIComponent(n.node_id)}/test`, { method: "POST" }); if (!res.ok) setFleetMessage("Connection test failed. Check the node URL, token, and network."); await refreshFleetNodes(); }} style={{ padding: "6px 9px", borderRadius: 7, border: "1px solid rgba(59,130,246,0.5)", background: "transparent", color: "#93c5fd", fontSize: 11, cursor: "pointer" }}>Test connection</button>
                        <button type="button" disabled={fleetUpdateBusy[n.node_id] || !n.mcp_url.startsWith("https://")} title={n.mcp_url.startsWith("https://") ? "Read authenticated worker update status" : "Worker update status requires verified HTTPS"} onClick={async () => { setFleetUpdateBusy((current) => ({ ...current, [n.node_id]: true })); try { const res = await fetch(`${API_BASE}/api/nodes/${encodeURIComponent(n.node_id)}/updates/status`); const data = await res.json().catch(() => ({})); if (!res.ok) { setFleetMessage(typeof data.detail === "string" ? data.detail : "Could not read worker update status."); return; } setFleetUpdateStatuses((current) => ({ ...current, [n.node_id]: data as FleetUpdateStatus })); setFleetMessage(`Read update status from ${n.node_id}.`); } catch { setFleetMessage(`Could not reach ${n.node_id} to read update status.`); } finally { setFleetUpdateBusy((current) => ({ ...current, [n.node_id]: false })); } }} style={{ padding: "6px 9px", borderRadius: 7, border: "1px solid rgba(148,163,184,0.35)", background: "transparent", color: isLight ? "#334155" : "#cbd5e1", fontSize: 11, cursor: fleetUpdateBusy[n.node_id] ? "wait" : "pointer" }}>{fleetUpdateBusy[n.node_id] ? "Checking updates…" : "Worker updates"}</button>
                        <button type="button" onClick={async () => { await fetch(`${API_BASE}/api/nodes/${encodeURIComponent(n.node_id)}`, { method: "DELETE" }); if (selectedFleetNodeId === n.node_id) setSelectedFleetNodeId(""); await refreshFleetNodes(); }} style={{ padding: "6px 9px", borderRadius: 7, border: "1px solid rgba(239,68,68,0.4)", background: "transparent", color: "#fca5a5", fontSize: 11, cursor: "pointer" }}>Disconnect</button>
                      </div>
                    </article>
                  ))}
                </div>
              </div>
            )}
            {settingsSection === "general" && <>
            <h3 className="settings-section-title">Appearance</h3>
            <div className="settings-row">
              <div><strong>Theme</strong><p>Choose System, Light, or Dark mode.</p></div>
              <div style={{ display: "flex", gap: 6 }}>
                {(["system", "light", "dark"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    className={themeMode === mode ? "account-signin-btn" : undefined}
                    onClick={() => { setThemeMode(mode); localStorage.setItem("trussium_theme_mode", mode); }}
                    style={{ padding: "6px 12px", borderRadius: 7, border: `1px solid ${themeMode === mode ? "#3b82f6" : "#334155"}`, background: themeMode === mode ? "#2563eb" : "transparent", cursor: "pointer", fontSize: 12, textTransform: "capitalize" }}
                  >
                    {mode}
                  </button>
                ))}
              </div>
            </div>
            <h3 className="settings-section-title">Updates</h3>
            <div className="settings-row">
              <div><strong>Allow updates</strong><p>Allow the signed desktop updater to download releases.</p></div>
              <input type="checkbox" checked={updatesEnabled} onChange={(e) => { setUpdatesEnabled(e.target.checked); localStorage.setItem("trussium_updates_enabled", String(e.target.checked)); }} />
            </div>
            <div className="settings-row">
              <div><strong>Check automatically</strong><p>Check once on launch and then daily.</p></div>
              <input type="checkbox" checked={automaticUpdates} disabled={!updatesEnabled} onChange={(e) => { setAutomaticUpdates(e.target.checked); localStorage.setItem("trussium_updates_automatic", String(e.target.checked)); }} />
            </div>
            <div className="settings-row">
              <button type="button" className="account-signin-btn" disabled={!isTauri || !updatesEnabled || updateBusy} onClick={() => void checkForUpdates()}>{updateBusy ? "Checking…" : "Check for updates"}</button>
              {updateMessage && <span style={{ color: "#64748b", fontSize: 12 }}>{updateMessage}</span>}
            </div>
            <h3 id="settings-general" className="settings-section-title">Workspace & connections</h3>
            <label className="settings-general-field">TRUSSIUM_URL<input value={settings.trussium_url} onChange={(e) => setSettings({ ...settings, trussium_url: e.target.value })} style={{ ...inputStyle, fontSize: 12 }} /></label>
            <label className="settings-general-field" style={{ fontSize: 11 }}>MCP_SANDBOX_URL<input value={settings.mcp_sandbox_url} onChange={(e) => setSettings({ ...settings, mcp_sandbox_url: e.target.value })} style={{ ...inputStyle, fontSize: 12 }} /></label>
            </>}
            {settingsSection === "providers" && <>
            <h3 id="settings-providers" className="settings-section-title">Provider credentials</h3>
            <label className="settings-provider-field">MCP_SANDBOX_TOKEN<input type="password" value={settings.mcp_sandbox_token || ""} placeholder={settings.mcp_sandbox_token_configured ? "Saved token is configured" : "Paste node bearer token"} onChange={(e) => setSecretSetting("mcp_sandbox_token", e.target.value)} style={{ ...inputStyle, fontSize: 12 }} /></label>
            <div className="settings-secret-status" role="status">{settings.mcp_sandbox_token_configured ? "A node token is saved. Leave blank to keep it." : "No node token saved."}{settings.mcp_sandbox_token_configured && <button type="button" onClick={() => clearSecretSetting("mcp_sandbox_token")}>Clear saved token</button>}</div>
            </>}
            {settingsSection === "models" && <>
            <label className="settings-model-field" style={{ fontSize: 11 }}>
              <span className="settings-section-title">Model selection</span>
              coding_model
              <select value={settings.coding_model} onChange={(e) => setSettings({ ...settings, coding_model: e.target.value })} style={{ ...inputStyle, fontSize: 12 }}>
                <option value="auto">auto (by role)</option>
                {Array.from(new Set([...availableModels, settings.coding_model].filter((m) => m && m !== "auto"))).map((m) => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </select>
            </label>
            <label className="settings-model-field" style={{ fontSize: 11 }}>
              vision_model
              <select value={settings.vision_model} onChange={(e) => setSettings({ ...settings, vision_model: e.target.value })} style={{ ...inputStyle, fontSize: 12 }}>
                <option value="auto">auto (by role)</option>
                {Array.from(new Set([...availableModels, settings.vision_model].filter((m) => m && m !== "auto"))).map((m) => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </select>
            </label>
            <label className="settings-model-field" style={{ fontSize: 11 }}>
              fallback_model
              <select value={settings.fallback_model} onChange={(e) => setSettings({ ...settings, fallback_model: e.target.value })} style={{ ...inputStyle, fontSize: 12 }}>
                <option value="">None (auto-pick next available)</option>
                {Array.from(new Set([...availableModels, settings.fallback_model].filter((m) => m && m !== "auto"))).map((m) => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </select>
            </label>
            <div className="settings-setup-verify" style={{ display: "grid", gap: 8, marginTop: 8, paddingTop: 10, borderTop: "1px solid rgba(148,163,184,0.22)" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                <div style={{ fontSize: 12 }}>
                  <strong>Setup verification</strong>
                  <div style={{ fontSize: 11, color: "#94a3b8" }}>Test model readiness and runtime connectivity.</div>
                </div>
                <button
                  type="button"
                  disabled={setupVerifyBusy}
                  onClick={() => void verifyModelSetup()}
                  style={{
                    padding: "7px 12px",
                    borderRadius: 8,
                    border: "1px solid #3b82f6",
                    background: "#1d4ed8",
                    color: "#fff",
                    fontSize: 12,
                    fontWeight: 600,
                    cursor: setupVerifyBusy ? "wait" : "pointer",
                  }}
                >
                  {setupVerifyBusy ? "Verifying…" : "Verify model setup"}
                </button>
              </div>
              {setupVerifyResult && (
                <div
                  role={setupVerifyResult.ok ? "status" : "alert"}
                  style={{
                    padding: "10px 12px",
                    borderRadius: 8,
                    border: `1px solid ${setupVerifyResult.ok ? "rgba(16,185,129,0.5)" : "rgba(239,68,68,0.5)"}`,
                    background: setupVerifyResult.ok
                      ? (isLight ? "#ecfdf5" : "rgba(16,185,129,0.12)")
                      : (isLight ? "#fef2f2" : "rgba(239,68,68,0.12)"),
                    color: setupVerifyResult.ok
                      ? (isLight ? "#065f46" : "#a7f3d0")
                      : (isLight ? "#991b1b" : "#fecaca"),
                    fontSize: 12,
                    display: "grid",
                    gap: 4,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <strong>{setupVerifyResult.ok ? "Model setup ready" : "Model setup failed"}</strong>
                    <span style={{ fontSize: 11, fontVariantNumeric: "tabular-nums" }}>
                      {setupVerifyResult.latency_ms} ms
                    </span>
                  </div>
                  <div style={{ fontSize: 11, display: "flex", gap: 12, flexWrap: "wrap" }}>
                    <span>Model: <code>{setupVerifyResult.model || "not set"}</code></span>
                    <span>MCP: {setupVerifyResult.mcp_optional ? "Optional" : "Required"}</span>
                  </div>
                  {!setupVerifyResult.ok && setupVerifyResult.error && (
                    <div style={{ fontSize: 11, marginTop: 2 }}>{setupVerifyResult.error}</div>
                  )}
                </div>
              )}
              {setupVerifyError && (
                <div role="alert" style={{ fontSize: 12, color: isLight ? "#b91c1c" : "#fca5a5" }}>
                  {setupVerifyError}
                </div>
              )}
            </div>
            </>}
            {settingsSection === "runtime" && <>
            <h3 id="settings-runtime" className="settings-section-title">Runtime behavior</h3>
            <label>approval_mode<select value={settings.approval_mode} onChange={(e) => setSettings({ ...settings, approval_mode: e.target.value })} style={{ ...inputStyle, fontSize: 12 }}><option value="prompt">prompt</option><option value="auto">auto</option><option value="deny_side_effects">deny_side_effects</option></select></label>
            </>}
            <div id="settings-account" style={{ marginTop: 10, paddingTop: 10, borderTop: "1px solid #334155", display: settingsSection === "account" ? "flex" : "none", flexDirection: "column", gap: 6 }}>
              <button
                type="button"
                onClick={() => {
                  const cb = `${window.location.origin}/api/auth/callback`;
                  window.open(`https://trussiumhq.com/?cli_callback=${encodeURIComponent(cb)}`, "_blank");
                }}
                style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid #3b82f6", background: "#1d4ed8", color: "#fff", cursor: "pointer", fontSize: 13, fontWeight: 600 }}
              >
                Sign in with Browser
              </button>
              <div style={{ fontSize: 11, fontWeight: 700, color: "#94a3b8" }}>TRUSSIUM CLOUD ACCOUNT</div>
              {authStatus.signed_in ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 12 }}>
                  <div>
                    <strong>{authStatus.email}</strong>{" "}
                    <span style={{ fontSize: 10, padding: "1px 6px", borderRadius: 999, border: "1px solid #10b981", color: "#10b981", textTransform: "uppercase" }}>
                      {authStatus.plan || "free"}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      const res = await fetch(`${API_BASE}/api/auth/logout`, { method: "POST" });
                      if (res.ok) setAuthStatus(await res.json());
                    }}
                    style={{ padding: "5px 8px", borderRadius: 6, border: "1px solid #475569", color: "#fca5a5", cursor: "pointer", fontSize: 11 }}
                  >
                    Sign out
                  </button>
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {authStatus.auth_error === "expired" && <div role="alert" style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid #f59e0b", background: isLight ? "#fffbeb" : "#422006", color: isLight ? "#92400e" : "#fcd34d", fontSize: 11 }}>Your cloud session expired. Sign in again to run hosted agents.</div>}
                  <input
                    type="email"
                    placeholder="Account email (optional)"
                    value={cloudEmailInput}
                    onChange={(e) => setCloudEmailInput(e.target.value)}
                    style={{ ...inputStyle, fontSize: 11 }}
                  />
                  <input
                    type="password"
                    placeholder="Paste Trussium Cloud token"
                    value={cloudTokenInput}
                    onChange={(e) => setCloudTokenInput(e.target.value)}
                    style={{ ...inputStyle, fontSize: 11 }}
                  />
                  <button
                    type="button"
                    onClick={async () => {
                      if (!cloudTokenInput.trim()) return;
                      const res = await fetch(`${API_BASE}/api/auth/login`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ token: cloudTokenInput.trim(), email: cloudEmailInput.trim() || undefined }),
                      });
                      if (res.ok) {
                        setAuthStatus(await res.json());
                        setCloudTokenInput("");
                      }
                    }}
                    style={{ padding: "6px 10px", borderRadius: 6, border: "none", background: "#10b981", color: "#fff", cursor: "pointer", fontSize: 11, fontWeight: 600 }}
                  >
                    Sign in to Trussium Cloud
                  </button>
                </div>
              )}
            </div>
            {settingsSection === "general" && (
              <section
                className="settings-skills-trust"
                aria-label="Skills & Trust"
                style={{
                  display: "grid",
                  gap: 10,
                  marginTop: 6,
                  padding: 12,
                  border: `1px solid ${isLight ? "#dbe4f0" : "#334155"}`,
                  borderRadius: 12,
                  background: isLight ? "#ffffff" : "#172033",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <div>
                    <strong style={{ fontSize: 13 }}>Skills &amp; Trust</strong>
                    <div style={{ fontSize: 11, color: "#94a3b8" }}>
                      Pin SHA-256 digests for discovered workspace and external skills.
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={skillsBusy}
                    onClick={() => void refreshSkills()}
                    style={{
                      padding: "5px 10px",
                      borderRadius: 7,
                      border: "1px solid rgba(148,163,184,0.4)",
                      background: "transparent",
                      color: "inherit",
                      fontSize: 11,
                      cursor: skillsBusy ? "wait" : "pointer",
                    }}
                  >
                    {skillsBusy ? "Refreshing…" : "Refresh"}
                  </button>
                </div>
                {skillsError && (
                  <div role="alert" style={{ fontSize: 11, color: "#fca5a5" }}>
                    {skillsError}
                  </div>
                )}
                {skills.length === 0 ? (
                  <div style={{ fontSize: 12, color: "#94a3b8" }}>
                    No skills discovered in this workspace.
                  </div>
                ) : (
                  <div style={{ display: "grid", gap: 8 }}>
                    {skills.map((skill) => (
                      <div
                        key={skill.name}
                        data-testid={`skill-row-${skill.name}`}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 10,
                          padding: "8px 10px",
                          borderRadius: 8,
                          border: "1px solid rgba(148,163,184,0.22)",
                          flexWrap: "wrap",
                        }}
                      >
                        <div style={{ display: "grid", gap: 3, minWidth: 0 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <strong style={{ fontSize: 12 }}>{skill.name}</strong>
                            <code style={{ fontSize: 10, color: "#94a3b8" }}>
                              {skill.sha256.slice(0, 12)}
                            </code>
                            <span
                              style={{
                                fontSize: 10,
                                padding: "1px 6px",
                                borderRadius: 999,
                                border: "1px solid rgba(148,163,184,0.35)",
                              }}
                            >
                              {skill.workspace_local ? "workspace-local" : skill.source}
                            </span>
                            <span
                              style={{
                                fontSize: 10,
                                padding: "1px 6px",
                                borderRadius: 999,
                                border: `1px solid ${
                                  skill.trust_status === "trusted"
                                    ? "#10b981"
                                    : skill.trust_status === "hash_mismatch"
                                      ? "#f59e0b"
                                      : "#64748b"
                                }`,
                                color:
                                  skill.trust_status === "trusted"
                                    ? "#10b981"
                                    : skill.trust_status === "hash_mismatch"
                                      ? "#f59e0b"
                                      : "#94a3b8",
                              }}
                            >
                              {skill.trust_status}
                            </span>
                          </div>
                          {skill.description && (
                            <div style={{ fontSize: 11, color: "#94a3b8" }}>{skill.description}</div>
                          )}
                        </div>
                        <div style={{ display: "flex", gap: 6 }}>
                          {skill.trust_status !== "trusted" && (
                            <button
                              type="button"
                              onClick={() => void trustSkill(skill)}
                              style={{
                                padding: "4px 10px",
                                borderRadius: 6,
                                border: "1px solid #3b82f6",
                                background: "#1d4ed8",
                                color: "#fff",
                                fontSize: 11,
                                fontWeight: 600,
                                cursor: "pointer",
                              }}
                            >
                              Trust
                            </button>
                          )}
                          {(skill.trust_status === "trusted" || skill.trust_status === "hash_mismatch") && (
                            <button
                              type="button"
                              onClick={() => void revokeSkillTrust(skill.name)}
                              style={{
                                padding: "4px 10px",
                                borderRadius: 6,
                                border: "1px solid rgba(239,68,68,0.45)",
                                background: "transparent",
                                color: "#ef4444",
                                fontSize: 11,
                                fontWeight: 600,
                                cursor: "pointer",
                              }}
                            >
                              Revoke
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}
          </div>
        )}
          {settingsSection === "providers" && <div className="settings-provider-cards" aria-label="AI providers">
            <article className="settings-provider-card" style={{ gridColumn: "1 / -1", display: "grid", gap: 10, padding: 12, border: "1px solid rgba(148,163,184,0.28)", borderRadius: 10 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                <div>
                  <strong style={{ fontSize: 13 }}>GitHub Connector</strong>
                  <div style={{ fontSize: 12, opacity: 0.75 }}>{githubConnector.connected ? `Connected${githubConnector.username ? ` as @${githubConnector.username}` : ""} · ${githubConnector.repos.length} repos` : "Not connected — grant repo access for Cloud Sandboxes & PRs"}</div>
                </div>
                {githubConnector.connected ? (
                  <button type="button" onClick={async () => {
                    await fetch(`${API_BASE}/api/connectors/github`, { method: "DELETE" });
                    await refreshGithubConnector();
                  }} style={{ padding: "6px 10px", borderRadius: 7, border: "1px solid rgba(239,68,68,0.4)", background: "transparent", color: "#ef4444", fontSize: 12, cursor: "pointer" }}>Disconnect</button>
                ) : (
                  <button type="button" onClick={async () => {
                    setGithubError("");
                    const res = await fetch(`${API_BASE}/api/connectors/github`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ use_gh_cli: true }) });
                    if (res.ok) {
                      await refreshGithubConnector();
                    } else {
                      const err = (await res.json().catch(() => ({}))) as { detail?: string };
                      setGithubError(err.detail || "Could not authenticate with local gh CLI.");
                    }
                  }} style={{ padding: "6px 10px", borderRadius: 7, border: "1px solid rgba(148,163,184,0.35)", background: "transparent", color: "inherit", fontSize: 12, cursor: "pointer" }}>Use local gh CLI</button>
                )}
              </div>
              {githubError && <div role="alert" style={{ fontSize: 12, color: "#ef4444" }}>{githubError}</div>}
              {!githubConnector.connected && (
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <input type="password" placeholder="GitHub token (ghp_...)" value={githubTokenInput} onChange={(e) => setGithubTokenInput(e.target.value)} style={{ flex: "1 1 200px", padding: "7px 10px", borderRadius: 8, border: "1px solid rgba(148,163,184,0.35)", background: "transparent", color: "inherit", fontSize: 12 }} />
                  <button type="button" onClick={async () => {
                    if (!githubTokenInput.trim()) return;
                    setGithubError("");
                    const res = await fetch(`${API_BASE}/api/connectors/github`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: githubTokenInput.trim() }) });
                    if (res.ok) {
                      setGithubTokenInput("");
                      await refreshGithubConnector();
                    } else {
                      const err = (await res.json().catch(() => ({}))) as { detail?: string };
                      setGithubError(err.detail || "Invalid GitHub token.");
                    }
                  }} style={{ padding: "7px 14px", borderRadius: 8, border: 0, background: "#2563eb", color: "white", fontWeight: 600, fontSize: 12, cursor: "pointer" }}>Connect GitHub</button>
                </div>
              )}
            </article>
            {[['Gemini', 'Google Gemini models for coding, chat, and vision.'], ['OpenAI', 'OpenAI GPT models for general and coding tasks.'], ['Anthropic', 'Claude models for analysis and long context.'], ['Cloudflare Workers AI', 'Cloudflare-hosted models for fast inference and image workflows.'], ['Ollama (Local)', 'Local models running on your machine via Ollama.']].map(([name, description]) => {
              const secretKey = name === "Gemini" ? "gemini_api_key" : name === "OpenAI" ? "openai_api_key" : name === "Anthropic" ? "anthropic_api_key" : name === "Cloudflare Workers AI" ? "cf_api_token" : null;
              const configuredKey = name === "Gemini" ? "gemini_api_key_configured" : name === "OpenAI" ? "openai_api_key_configured" : name === "Anthropic" ? "anthropic_api_key_configured" : name === "Cloudflare Workers AI" ? "cf_api_token_configured" : null;
              const isSecretConfigured = configuredKey ? Boolean((settings as unknown as Record<string, unknown> | null)?.[configuredKey]) : false;
              return <section key={name} className={`settings-provider-card${enabledProviders[name] ? "" : " is-disabled"}`}><div><strong>{name}</strong><input type="checkbox" checked={Boolean(enabledProviders[name])} onChange={(e) => { const next = { ...enabledProviders, [name]: e.target.checked }; setEnabledProviders(next); localStorage.setItem("trussium_enabled_providers", JSON.stringify(next)); }} aria-label={`Enable ${name}`} /></div><p>{description}</p><button type="button" onClick={() => setConfiguredProvider(configuredProvider === name ? null : name)} aria-expanded={configuredProvider === name}>Configure</button>{configuredProvider === name && (name === "Cloudflare Workers AI" ? <div className="settings-provider-config"><label>Account ID<input type="text" placeholder="32-char Account ID" value={settings?.cf_account_id || ""} onChange={(e) => settings && setSettings({ ...settings, cf_account_id: e.target.value })} /></label><label>API token<input type="password" placeholder={settings?.cf_api_token_configured ? "Saved token is configured" : "Cloudflare API token"} value={settings?.cf_api_token || ""} onChange={(e) => setSecretSetting("cf_api_token", e.target.value)} /></label>{settings?.cf_api_token_configured && <button type="button" onClick={() => clearSecretSetting("cf_api_token")}>Clear saved token</button>}</div> : name === "Ollama (Local)" ? <label className="settings-provider-config">Ollama Base URL<input type="text" placeholder="http://127.0.0.1:11434/v1" defaultValue="http://127.0.0.1:11434/v1" /></label> : secretKey && configuredKey ? <div className="settings-provider-config"><label>{name} API key<input type="password" placeholder={isSecretConfigured ? "Saved key is configured" : `${name} API key`} value={(settings?.[secretKey] as string | undefined) || ""} onChange={(e) => setSecretSetting(secretKey, e.target.value)} /></label>{isSecretConfigured && <button type="button" onClick={() => clearSecretSetting(secretKey)}>Clear saved key</button>}</div> : null)}</section>;
            })}
          </div>}
          {settingsSection === "runtime" && (() => {
            const hasRuntimeIssue = serviceIssues.some((i) => /runtime/i.test(i.service) || /runtime/i.test(i.message));
            const hasMcpIssue = serviceIssues.some((i) => /mcp|sandbox/i.test(i.service) || /mcp|sandbox/i.test(i.message));
            return <div className="settings-runtime-cards" aria-label="Execution targets">
            {[['Local', 'Run the agent harness on this machine.', hasRuntimeIssue ? 'Offline' : 'Ready'], ['Cloud API', 'Execute agents through the hosted Trussium API.', authStatus.signed_in ? 'Signed in' : 'Sign in required'], ['Hosted MCP', 'Use the protected hosted Model Context Protocol service.', hasMcpIssue ? 'Unavailable' : 'Available']].map(([name, description, status], index) => <section key={name} className={`settings-runtime-card${index === 0 ? ' is-selected' : ''}`}><div className="settings-runtime-card__header"><strong>{name}</strong><span>{status}</span></div><p>{description}</p>{index > 0 && <input aria-label={`${name} endpoint`} value={index === 1 ? settings!.trussium_url : settings!.mcp_sandbox_url} onChange={(e) => setSettings({ ...settings!, ...(index === 1 ? { trussium_url: e.target.value } : { mcp_sandbox_url: e.target.value }) })} />}</section>)}
            <section className="settings-runtime-card" aria-label="Default execution mode">
              <div className="settings-runtime-card__header"><strong>Default execution mode</strong><span>{executionMode === "auto" ? "Automatic" : executionMode === "cloud" ? "Cloud" : "Local"}</span></div>
              <p>Automatic uses Trussium Cloud while you’re signed in and Local while signed out. Project and per-run choices take precedence; Cloud will not silently fall back to Local.</p>
              <label style={{ display: "grid", gap: 5, maxWidth: 420, fontSize: 12, color: isLight ? "#475569" : "#cbd5e1" }}>
                <span>Use by default</span>
                <select aria-label="Default execution mode" value={executionMode} onChange={(e) => changeExecutionMode(e.target.value as ExecutionMode)}>
                  <option value="auto">Automatic</option><option value="local">Local</option><option value="cloud">Trussium Cloud</option>
                </select>
              </label>
            </section>
            <div className="settings-runtime-options"><label>Execution timeout<input type="number" defaultValue={300} min={1} /></label><label>Approval mode<select value={settings!.approval_mode} onChange={(e) => setSettings({ ...settings!, approval_mode: e.target.value })}><option value="prompt">Ask before running</option><option value="auto">Automatic</option><option value="deny_side_effects">Deny side effects</option></select></label></div>
          </div>;
          })()}
          {settingsSection === "models" && <section className="settings-models-list" aria-label="Enabled models">
            <div className="settings-models-list__header"><div><h4>Enabled models</h4><p>Models available to the harness, in priority order.</p></div><button type="button">＋ Enable model</button></div>
            {availableModels.filter((model) => model && model !== "auto").slice(0, 6).map((model) => { const isEnabled = enabledModels ? enabledModels.includes(model) : true; return <div className={`settings-model-row${isEnabled ? "" : " is-disabled"}`} key={model}><span className="settings-model-grip">⠿</span><strong>{model}</strong><span className="settings-model-provider">Trussium provider</span><span className="settings-model-capability">Chat · Code · Vision</span><button type="button" onClick={() => { const current = enabledModels || availableModels.filter((candidate) => candidate && candidate !== "auto"); const next = isEnabled ? current.filter((candidate) => candidate !== model) : [...current, model]; setEnabledModels(next); localStorage.setItem("trussium_enabled_models", JSON.stringify(next)); }} className="settings-model-toggle">{isEnabled ? "✓ Enabled" : "Enable"}</button><button type="button" aria-label={`More actions for ${model}`}>•••</button></div>; })}
          </section>}
          {settingsSection === "general" && (() => {
            const hasRuntimeIssue = serviceIssues.some((i) => /runtime/i.test(i.service) || /runtime/i.test(i.message));
            const hasMcpIssue = serviceIssues.some((i) => /mcp|sandbox/i.test(i.service) || /mcp|sandbox/i.test(i.message));
            return <section className="settings-general-cards" aria-label="General workspace settings">
            <div className="settings-general-card"><div><strong>Workspace</strong><span>Active harness workspace</span></div><input value={activeProject?.name || "Default workspace"} readOnly /></div>
            <div className="settings-general-card"><div><strong>MCP connection</strong><span>Connect to an external Model Context Protocol server.</span></div><input value={settings!.mcp_sandbox_url} onChange={(e) => setSettings({ ...settings!, mcp_sandbox_url: e.target.value })} aria-label="MCP URL" /><div className="settings-card-status" style={hasMcpIssue ? { color: "#f59e0b" } : undefined}>● {hasMcpIssue ? "Unreachable" : "Connected"}</div></div>
            <div className="settings-general-card"><div><strong>Local runtime</strong><span>Run agents on your local runtime environment.</span></div><input value="/usr/local/trussium-runtime" readOnly aria-label="Runtime path" /><div className="settings-card-status" style={hasRuntimeIssue ? { color: "#f59e0b" } : undefined}>● {hasRuntimeIssue ? "Offline" : "Ready"}</div></div>
          </section>;
          })()}
          {settingsSection === "account" && <section className="settings-account-page" aria-label="Account settings">
            <div className="settings-account-hero"><div><h3>Trussium Cloud account</h3><p>Manage identity, plan access, and local session security.</p></div>{authStatus.signed_in ? <span className="settings-status-good">● Signed in</span> : <div style={{ display: "flex", alignItems: "center", gap: 10 }}><span style={{ color: "#b45309", fontWeight: 700 }}>● {authStatus.auth_error === "expired" ? "Session expired" : "Not signed in"}</span><button type="button" className="account-signin-btn" onClick={() => { const cb = `${window.location.origin}/api/auth/callback`; window.open(`https://trussiumhq.com/?cli_callback=${encodeURIComponent(cb)}`, "_blank"); }} style={{ padding: "7px 11px", borderRadius: 7, border: 0, background: "#2563eb", color: "#fff", cursor: "pointer", fontWeight: 700 }}>Sign in</button></div>}</div>
            <div className="settings-account-grid">
              <article className="settings-account-card"><h4>Profile</h4><p className="settings-muted">{authStatus.email || "No cloud account connected"}</p><button type="button">Manage profile</button></article>
              <article className="settings-account-card"><h4>Plan & usage</h4><p className="settings-muted">{authStatus.plan ? `${authStatus.plan} plan · Usage limits apply` : "Sign in to view plan usage"}</p><button type="button">View usage</button></article>
              <article className="settings-account-card"><h4>Session security</h4><p className="settings-muted">Local tokens are encrypted in browser storage.</p><button type="button">Sign out all sessions</button></article>
            </div>
            <div style={{ display: "flex", gap: 14, marginTop: 14, fontSize: 12, color: "#94a3b8" }}>
              <a href="https://trussiumhq.com/terms" target="_blank" rel="noreferrer" style={{ color: "#60a5fa", textDecoration: "none" }}>Terms of Service</a>
              <a href="https://trussiumhq.com/privacy" target="_blank" rel="noreferrer" style={{ color: "#60a5fa", textDecoration: "none" }}>Privacy Policy</a>
            </div>
          </section>}
            </div>
            <div className="settings-footer">
              <button className="settings-save" type="button" onClick={() => void saveSettings()} style={{ flex: 1, minHeight: 44, borderRadius: 8, border: "none", background: "#2563eb", color: "#fff", cursor: "pointer", fontSize: 14, fontWeight: 700 }}>Save Settings</button>
              {savedNotice && <span role="status" style={{ fontSize: 12, color: isLight ? "#166534" : "#86efac" }}>Settings saved</span>}
            </div>
          </aside>
        </div>
      )}

      {/* RIGHT PANE: Internal Browser */}
      {showRightBrowser && !settingsOpen && <aside
        id="workbench-browser-panel"
        className="workbench-drawer workbench-drawer--right"
        aria-label="Internal browser"
        onKeyDown={handleBrowserEscape}
        style={{ position: "relative", background: "#111113", borderLeft: "1px solid #27272a", padding: "0 12px 12px", height: "100vh", boxSizing: "border-box", overflowY: "auto" }}
      >
        <div
          role="separator"
          aria-label="Resize right sidebar"
          aria-orientation="vertical"
          onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); rightDrag.current = { startX: e.clientX, startWidth: rightSidebarWidth }; }}
          onPointerMove={(e) => { if (rightDrag.current) setRightSidebarWidth(Math.max(260, Math.min(640, rightDrag.current.startWidth + rightDrag.current.startX - e.clientX))); }}
          onPointerUp={() => { rightDrag.current = null; }}
          style={{ position: "absolute", top: 0, left: 0, bottom: 0, width: 5, cursor: "col-resize", zIndex: 5 }}
        />
        <div className="workbench-browser-header">
          <strong>Computer tools</strong>
          {selectedFleetNodeId && <span style={{ fontSize: 10, color: "#93c5fd", border: "1px solid rgba(59,130,246,.4)", borderRadius: 999, padding: "3px 7px" }}>On {selectedFleetNodeId}</span>}
          <div className="workbench-browser-actions">
            {(runStatus === "Running..." || isPaused || runStatus === "Waiting for approval") && runId && (
              <button
                onClick={() => void toggleTakeover()}
                style={{
                  padding: "4px 8px",
                  borderRadius: 6,
                  border: "1px solid #f59e0b",
                  background: isPaused ? "#f59e0b" : "transparent",
                  color: isPaused ? "#0f172a" : "#fbbf24",
                  cursor: "pointer",
                  fontSize: 11,
                  fontWeight: 600,
                }}
              >
                {isPaused ? "Resume" : "Take Control"}
              </button>
            )}
            <button
              onClick={() => setLiveStream((v) => !v)}
              style={{
                padding: "4px 8px",
                borderRadius: 6,
                border: "1px solid #475569",
                background: liveStream ? "#16a34a" : "#0f172a",
                color: "#fff",
                cursor: "pointer",
                fontSize: 11,
              }}
            >
              {liveStream ? "Live: On" : "Live: Off"}
            </button>
            <button onClick={() => void callBrowserApi("/api/browser/screenshot", { full_page: false })} style={{ padding: "4px 8px", borderRadius: 6, border: "1px solid #475569", background: "#0f172a", color: "#e2e8f0", cursor: "pointer", fontSize: 11 }}>
              Refresh
            </button>
          </div>
        </div>
        <div role="tablist" aria-label="Computer tools" style={{ display: "flex", gap: 5, margin: "8px 0 10px", borderBottom: "1px solid #334155", paddingBottom: 8 }}>
          {(["browser", "desktop", "files"] as const).map((panel) => {
            const available = panel === "browser" ? browserAvailableOnTarget : panel === "desktop" ? desktopAvailableOnTarget : filesAvailableOnTarget;
            return <button key={panel} type="button" role="tab" aria-selected={computerPanel === panel} data-unavailable={!available || undefined} title={available ? panel : `${panel} capability unavailable on this computer`} onClick={() => setComputerPanel(panel)} style={{ border: computerPanel === panel ? "1px solid #3b82f6" : "1px solid #334155", borderRadius: 7, padding: "6px 10px", background: computerPanel === panel ? "rgba(37,99,235,.2)" : "#18181b", color: available ? (computerPanel === panel ? "#bfdbfe" : "#cbd5e1") : "#64748b", fontSize: 11, cursor: "pointer", opacity: available ? 1 : .55, textTransform: "capitalize" }}>{panel}</button>;
          })}
        </div>
        {computerPanel === "browser" && <>
        <p className="browser-panel-intro">{selectedFleetNodeId ? `Browser actions are sent only to ${selectedFleetNodeId}.` : "See the page an agent is using, inspect its result, or take control when a run pauses."}</p>
        {!browserAvailableOnTarget && <div role="status" style={{ marginBottom: 8, padding: 8, borderRadius: 8, background: "rgba(245,158,11,.12)", color: "#fbbf24", fontSize: 11 }}>{computerDiscoveryMessage ?? "Browser tools are not advertised by this computer’s Sandbox. Choose another target or enable the browser capability."}</div>}
        <div style={{ display: "flex", alignItems: "center", gap: 4, marginBottom: 8 }}>
          <button type="button" title="Back" aria-label="Browser back" onClick={() => void callBrowserApi("/api/browser/back", {})} disabled={browserLoading || !browserAvailableOnTarget} style={{ width: 26, height: 26, padding: 0, border: 0, borderRadius: "50%", background: "transparent", cursor: "pointer", fontSize: 13 }}>←</button>
          <button type="button" title="Forward" aria-label="Browser forward" onClick={() => void callBrowserApi("/api/browser/forward", {})} disabled={browserLoading || !browserAvailableOnTarget} style={{ width: 26, height: 26, padding: 0, border: 0, borderRadius: "50%", background: "transparent", cursor: "pointer", fontSize: 13 }}>→</button>
          <button type="button" title="Reload" aria-label="Browser reload" onClick={() => void callBrowserApi("/api/browser/navigate", { url: browserUrl })} disabled={browserLoading || !browserAvailableOnTarget || !browserUrl.trim()} style={{ width: 26, height: 26, padding: 0, border: 0, borderRadius: "50%", background: "transparent", cursor: "pointer", fontSize: 13 }}>↻</button>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flex: 1, minWidth: 0, padding: "4px 10px", borderRadius: 999, border: `1px solid ${isLight ? "#cbd5e1" : "#334155"}`, background: isLight ? "#f1f5f9" : "#18181b" }}>
            <span aria-hidden="true" style={{ fontSize: 12, color: "#94a3b8", flex: "none" }}>ⓘ</span>
            <input
              aria-label="Browser URL"
              disabled={!browserAvailableOnTarget}
              value={browserUrl}
              onChange={(e) => setBrowserUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void callBrowserApi("/api/browser/navigate", { url: browserUrl });
              }}
              placeholder="Enter a URL"
              style={{ flex: 1, minWidth: 0, border: 0, outline: "none", background: "transparent", color: isLight ? "#0f172a" : "#f8fafc", fontSize: 12 }}
            />
          </div>
          <button type="button" aria-label="Go to URL" onClick={() => void callBrowserApi("/api/browser/navigate", { url: browserUrl })} disabled={browserLoading || !browserAvailableOnTarget || !browserUrl.trim()} style={{ padding: "5px 9px", borderRadius: 7, border: "1px solid #3b82f6", background: "#2563eb", color: "#fff", fontSize: 11, fontWeight: 700, cursor: "pointer" }}>Go</button>
          <button type="button" title="Open in external browser" aria-label="Open in external browser" onClick={async () => { const u = browserUrl.trim(); if (!u) return; const res = await fetch(`${API_BASE}/api/system/open-external`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url: u }) }); if (!res.ok) window.open(u, "_blank", "noopener,noreferrer"); }} style={{ width: 26, height: 26, padding: 0, border: 0, borderRadius: "50%", background: "transparent", cursor: "pointer", display: "inline-flex", alignItems: "center", justifyContent: "center" }}><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg></button>
        </div>
        <div className="browser-panel-section"><strong>Current page</strong><span className="browser-panel-status" role="status">{browserLoading ? "Loading…" : previewSrc ? (liveStream ? "Live view" : "Last capture") : "No page loaded"}</span></div>
        {browserError && <div role="alert" style={{ fontSize: 11, color: isLight ? "#b91c1c" : "#fca5a5", marginBottom: 6 }}>{browserError}</div>}
        {previewSrc ? (
          <div>
            <div
              tabIndex={0}
              onKeyDown={(e) => {
                if (browserLoading) return;
                if (e.key === "Enter" || e.key === "Escape" || e.key === "Tab" || e.key === "Backspace") {
                  e.preventDefault();
                  logBrowserAction(`key(${e.key})`);
                  void callBrowserApi("/api/browser/key", { key: e.key });
                } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
                  e.preventDefault();
                  logBrowserAction(`type("${e.key}")`);
                  void callBrowserApi("/api/browser/type", { text: e.key });
                }
              }}
              style={{ position: "relative", outline: "none" }}
            >
              <img
                ref={browserPreviewRef}
                src={previewSrc}
                alt="Live agent viewport"
                onClick={(e) => void handleViewportClick(e)}
                onWheel={(e) => {
                  if (browserLoading) return;
                  void callBrowserApi("/api/browser/scroll", { delta_y: Math.round(e.deltaY) });
                }}
                title="Click, scroll, or press Enter/Tab/Escape on the viewport to interact with the browser"
                style={{ width: "100%", borderRadius: 8, border: "1px solid #334155", cursor: "crosshair", display: "block" }}
              />
              {(viewportCursor || aiBrowserPointer) && (
                <span
                  aria-hidden="true"
                  style={{
                    position: "absolute",
                    left: `${(aiBrowserPointer ?? viewportCursor)!.xPct}%`,
                    top: `${(aiBrowserPointer ?? viewportCursor)!.yPct}%`,
                    transform: "translate(-2px, -2px)",
                    transition: "left 160ms ease-out, top 160ms ease-out",
                    pointerEvents: "none",
                    filter: "drop-shadow(0 1px 3px rgba(0,0,0,0.45))",
                  }}
                >
                  <span style={{ position: "absolute", left: -6, top: -6, width: 16, height: 16, borderRadius: "50%", border: "2px solid rgba(37,99,235,0.55)", pointerEvents: "none" }} />
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
                    <path d="M5 3L19 12L12 13.5L9 20L5 3Z" fill="#2563eb" stroke="#ffffff" strokeWidth="1.6" strokeLinejoin="round" />
                  </svg>
                </span>
              )}
            </div>
            {browserActionLog.length > 0 && (
              <div aria-label="Recent browser actions" style={{ marginTop: 6, fontSize: 11, opacity: 0.78, display: "flex", flexWrap: "wrap", gap: 6 }}>
                {browserActionLog.map((item, idx) => (
                  <span key={`${idx}-${item}`} style={{ padding: "2px 6px", borderRadius: 6, border: "1px solid rgba(148,163,184,0.3)" }}>{item}</span>
                ))}
              </div>
            )}
            <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
              <input
                aria-label="Text to type in browser"
                disabled={!browserAvailableOnTarget}
                value={browserTypeText}
                onChange={(e) => setBrowserTypeText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void callBrowserApi("/api/browser/type", { text: browserTypeText });
                }}
                placeholder="Type text..."
                style={{ ...inputStyle, flex: 1, fontSize: 12 }}
              />
              <button disabled={!browserAvailableOnTarget} onClick={() => void callBrowserApi("/api/browser/type", { text: browserTypeText })} style={{ padding: "6px 10px", borderRadius: 8, border: "1px solid #475569", background: "#0f172a", color: "#e2e8f0", fontSize: 12, cursor: "pointer" }}>
                Send
              </button>
            </div>
          </div>
        ) : (
          <div className="browser-panel-empty">
            <strong>Give the agent a page to work with</strong>
            <p>Enter a URL above to open a page here. The agent’s browser view appears in this panel during browser tasks.</p>
            <p>When a run needs your input, use Take Control to interact with the page, then resume the run.</p>
          </div>
        )}
        </>}
        {computerPanel === "desktop" && <section aria-label="Desktop controls" style={{ display: "grid", gap: 9 }}>
          <div style={{ fontSize: 11, color: "#94a3b8" }}>{selectedFleetNodeId ? `Desktop actions are sent only to ${selectedFleetNodeId}.` : "Desktop actions are sent to This computer’s configured Sandbox."}</div>
          {!desktopAvailableOnTarget && <div role="status" style={{ padding: 9, borderRadius: 8, background: "rgba(245,158,11,.12)", color: "#fbbf24", fontSize: 11 }}>{computerDiscoveryMessage ?? "Desktop is unavailable on this computer. Enable and advertise the Sandbox desktop capability to use it."}</div>}
          {desktopError && <div role="alert" style={{ color: "#fca5a5", fontSize: 11 }}>{desktopError}</div>}
          {desktopPreviewSrc ? <div style={{ position: "relative" }}><img ref={desktopPreviewRef} src={desktopPreviewSrc} alt={`Desktop screenshot from ${selectedFleetNodeId || "This computer"}`} onClick={handleDesktopViewportClick} onWheel={(event) => { if (desktopAvailableOnTarget) void callComputerApi("/api/desktop/scroll", { delta_y: Math.round(event.deltaY) }, (data) => { if (typeof data.data === "string" && typeof data.media_type === "string") setDesktopPreviewSrc(`data:${data.media_type};base64,${data.data}`); }); }} style={{ width: "100%", display: "block", borderRadius: 8, border: "1px solid #334155", cursor: desktopAvailableOnTarget ? "crosshair" : "default" }} />{aiDesktopPointer && <span key={aiDesktopPointer.id} role="status" aria-label={`${aiDesktopPointer.label} at screen position`} style={{ position: "absolute", left: `${aiDesktopPointer.xPct}%`, top: `${aiDesktopPointer.yPct}%`, pointerEvents: "none", transform: "translate(-2px, -2px)", filter: "drop-shadow(0 1px 3px rgba(0,0,0,.65))" }}><span style={{ position: "absolute", width: 24, height: 24, left: -8, top: -8, borderRadius: "50%", border: "2px solid #38bdf8", background: "rgba(56,189,248,.2)" }} /><svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 3L19 12L12 13.5L9 20L5 3Z" fill="#2563eb" stroke="#fff" strokeWidth="1.6" strokeLinejoin="round" /></svg></span>}</div> : <div className="browser-panel-empty"><strong>No desktop capture yet</strong><p>Capture the selected computer’s screen to inspect its current state.</p></div>}
          <button type="button" disabled={!desktopAvailableOnTarget || desktopLoading} onClick={() => void refreshDesktop()} style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid #3b82f6", background: "rgba(37,99,235,.16)", color: "#bfdbfe", cursor: desktopAvailableOnTarget && !desktopLoading ? "pointer" : "not-allowed" }}>{desktopLoading ? "Working…" : "Capture desktop"}</button>
          <div style={{ display: "flex", gap: 6 }}><input aria-label="Text to type on desktop" disabled={!desktopAvailableOnTarget || desktopLoading} value={desktopTypeText} onChange={(event) => setDesktopTypeText(event.target.value)} placeholder="Type into the focused app" style={{ ...inputStyle, flex: 1, fontSize: 12 }} /><button type="button" disabled={!desktopAvailableOnTarget || desktopLoading || !desktopTypeText.trim()} onClick={() => void callComputerApi("/api/desktop/type", { text: desktopTypeText }, (data) => { if (typeof data.data === "string" && typeof data.media_type === "string") setDesktopPreviewSrc(`data:${data.media_type};base64,${data.data}`); })} style={{ padding: "6px 10px", borderRadius: 8, border: "1px solid #475569", background: "#0f172a", color: "#e2e8f0", cursor: "pointer" }}>Type</button></div>
        </section>}
        {computerPanel === "files" && <section aria-label="Sandbox workspace files" style={{ display: "grid", gap: 9 }}>
          <div style={{ fontSize: 11, color: "#94a3b8" }}>{selectedFleetNodeId ? `Read-only search and file reads on ${selectedFleetNodeId}’s configured workspace.` : "Read-only search and file reads in This computer’s configured Sandbox workspace."} No paths outside that workspace are exposed.</div>
          {!filesAvailableOnTarget && <div role="status" style={{ padding: 9, borderRadius: 8, background: "rgba(245,158,11,.12)", color: "#fbbf24", fontSize: 11 }}>{computerDiscoveryMessage ?? "Files are unavailable on this computer. Enable the Sandbox files capability to use it."}</div>}
          {filesError && <div role="alert" style={{ color: "#fca5a5", fontSize: 11 }}>{filesError}</div>}
          <label style={{ display: "grid", gap: 4, fontSize: 11, color: "#cbd5e1" }}>Search text<input aria-label="Search workspace files" disabled={!filesAvailableOnTarget || filesLoading} value={filesQuery} onChange={(event) => setFilesQuery(event.target.value)} placeholder="Text to find" style={{ ...inputStyle, fontSize: 12 }} /></label>
          <div style={{ display: "flex", gap: 6 }}><input aria-label="Search workspace path" disabled={!filesAvailableOnTarget || filesLoading} value={filesSearchPath} onChange={(event) => setFilesSearchPath(event.target.value)} placeholder="Workspace path (.)" style={{ ...inputStyle, flex: 1, fontSize: 12 }} /><button type="button" disabled={!filesAvailableOnTarget || filesLoading || !filesQuery.trim()} onClick={() => void searchRemoteFiles()} style={{ padding: "6px 10px", borderRadius: 8, border: "1px solid #3b82f6", background: "rgba(37,99,235,.16)", color: "#bfdbfe", cursor: "pointer" }}>{filesLoading ? "Searching…" : "Search"}</button></div>
          <div style={{ display: "flex", gap: 6 }}><input aria-label="Workspace file path" disabled={!filesAvailableOnTarget || filesLoading} value={filesReadPath} onChange={(event) => setFilesReadPath(event.target.value)} placeholder="Workspace-relative file path" style={{ ...inputStyle, flex: 1, fontSize: 12 }} /><button type="button" disabled={!filesAvailableOnTarget || filesLoading || !filesReadPath.trim()} onClick={() => void readRemoteFile()} style={{ padding: "6px 10px", borderRadius: 8, border: "1px solid #475569", background: "#0f172a", color: "#e2e8f0", cursor: "pointer" }}>Read</button></div>
          {filesResult?.matches && <div style={{ display: "grid", gap: 5 }}>{filesResult.matches.map((match, index) => <button key={`${match.path}:${match.line}:${index}`} type="button" onClick={() => { setFilesReadPath(match.path); void readRemoteFile(match.path); }} style={{ textAlign: "left", border: "1px solid #334155", borderRadius: 7, background: "#18181b", padding: 8, color: "#cbd5e1", cursor: "pointer" }}><strong style={{ color: "#93c5fd" }}>{match.path}:{match.line}</strong><span style={{ display: "block", marginTop: 3, overflowWrap: "anywhere" }}>{match.text}</span></button>)}</div>}
          {filesResult?.content !== undefined && <><div style={{ fontSize: 11, color: "#94a3b8" }}>{filesResult.path} · {filesResult.total_lines} lines</div><pre style={{ margin: 0, maxHeight: "45vh", overflow: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere", padding: 10, borderRadius: 8, background: "#09090b", color: "#e2e8f0", fontSize: 11 }}>{filesResult.content}</pre></>}
        </section>}
      </aside>}
    </div>
  );
}
