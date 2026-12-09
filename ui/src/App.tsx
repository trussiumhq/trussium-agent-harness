import { TaskProgress } from "./TaskProgress";
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { CapabilityCatalog } from "./CapabilityCatalog";
import { UiBuildInfo, type UiBuild } from "./UiBuildInfo";
import { OneOffRunResult, outcomeFromRunEvent, type OneOffRunOutcome } from "./OneOffRunResult";
import { decodeProviderTelemetry, type ProviderTelemetry } from "./ProviderTelemetry";
import { decodeRunStepHistory, updateRunStepHistory, type RunStepSnapshot } from "./RunStepSnapshot";
import { MarkdownMessage } from "./MarkdownMessage";

const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
const savedRuntimeUrl = typeof window !== "undefined" ? window.localStorage.getItem("trussium_runtime_url") : null;
const API_BASE = savedRuntimeUrl ?? (isTauri ? "http://127.0.0.1:8787" : "");

type Tab = "workspace" | "projects" | "settings";
type Target = "local" | "cloud" | "kubernetes";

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
  gemini_api_key?: string;
  openai_api_key?: string;
  anthropic_api_key?: string;
  hf_token?: string;
  cf_account_id?: string;
  cf_api_token?: string;
  desktop_backend: string;
  screenshot_max_dim: number;
  approval_mode: string;
}

interface UsageLimits {
  plan: string;
  model: string;
  max_steps: number;
  max_output_tokens: number;
  reset_window: string;
  provider_authoritative: boolean;
  image_generation_supported: boolean;
  image_credits_monthly: number;
  image_credits_used: number;
  image_credits_remaining: number;
  image_credit_cost: number;
  image_generation_routes: string[];
  image_reset_window: string;
  image_reset_at?: string;
}

interface RunAttachmentDraft {
  name: string;
  media_type: string;
  data: string;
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
  attachments?: RunAttachmentDraft[];
  created_at: string;
}

interface AcceptedConversationPrompt extends SessionMessage {
  scope: string;
  run_id: string;
  role: "user";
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
  const [tab, setTab] = useState<Tab>("workspace");
  const [activeGoal, setActiveGoal] = useState<{ text: string; status: "paused" | "running"; elapsedMs: number } | null>(null);
  const [goalExpanded, setGoalExpanded] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);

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
    try { return JSON.parse(localStorage.getItem("trussium_enabled_providers") || "null") || { Gemini: true, OpenAI: true, Anthropic: true }; } catch { return { Gemini: true, OpenAI: true, Anthropic: true }; }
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
  const [goal, setGoal] = useState("");
  const [attachments, setAttachments] = useState<RunAttachmentDraft[]>([]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [previewImage, setPreviewImage] = useState<string | null>(null);
  const attachmentInput = useRef<HTMLInputElement | null>(null);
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
  const [stopRequest, setStopRequest] = useState<StopRequest | null>(null);
  const latestStopRequest = useRef<StopRequest | null>(null);
  const [pendingApproval, setPendingApproval] = useState<{ tool: string; arguments: Record<string, unknown> } | null>(null);
  const [previewSrc, setPreviewSrc] = useState<string | null>(null);
  const [generatedImage, setGeneratedImage] = useState<{ src: string; mediaType: string; prompt?: string; model?: string } | null>(null);
  const [imageGenerationActive, setImageGenerationActive] = useState(false);
  const [imageGenerationError, setImageGenerationError] = useState<string | null>(null);
  const [browserUrl, setBrowserUrl] = useState("https://example.com");
  const [browserTypeText, setBrowserTypeText] = useState("");
  const [browserLoading, setBrowserLoading] = useState(false);
  const [browserError, setBrowserError] = useState<string | null>(null);
  const [liveStream, setLiveStream] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [activeAgent, setActiveAgent] = useState<string | null>(null);
  const [liveModels, setLiveModels] = useState<Record<string, string>>({});
  const [runContext, setRunContext] = useState<RunContextSample | null>(null);
  const [modelContextLimits, setModelContextLimits] = useState<Map<string, number>>(new Map());
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string>("");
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
  const [usageLimits, setUsageLimits] = useState<UsageLimits | null>(null);

  useEffect(() => {
    if (!activeSessionId) { setGeneratedImage(null); return; }
    try {
      const raw = window.localStorage.getItem(`trussium_generated_image_${activeSessionId}`);
      setGeneratedImage(raw ? JSON.parse(raw) as { src: string; mediaType: string } : null);
    } catch { setGeneratedImage(null); }
  }, [activeSessionId]);

  useEffect(() => {
    if (!activeSessionId || !generatedImage) return;
    try {
      // Keep persistence bounded; the server remains authoritative for future
      // artifact storage while this keeps a local harness session visible.
      if (generatedImage.src.length < 5_000_000) window.localStorage.setItem(`trussium_generated_image_${activeSessionId}`, JSON.stringify(generatedImage));
    } catch { /* storage may be unavailable or full */ }
  }, [activeSessionId, generatedImage]);

  useEffect(() => {
    if (enabledModels && enabledModels.length > 0 && workspaceModel && workspaceModel !== "auto" && !enabledModels.includes(workspaceModel)) {
      setWorkspaceModel("");
    }
  }, [enabledModels, workspaceModel]);
  const [reasoningEffort, setReasoningEffort] = useState<"auto" | "low" | "medium" | "high" | "xhigh">("auto");
  const [showLeftSidebar, setShowLeftSidebar] = useState(
    () => typeof window === "undefined" || !window.matchMedia("(max-width: 700px)").matches,
  );
  const [showRightBrowser, setShowRightBrowser] = useState<boolean>(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<"general" | "providers" | "models" | "runtime" | "account">("general");
  const [settingsWidth, setSettingsWidth] = useState(480);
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
  const defaultWorkspaceControl = useRef<HTMLButtonElement>(null);
  const selectedProjectControl = useRef<HTMLButtonElement>(null);
  const conversationControl = useRef<HTMLInputElement>(null);
  const requestedScopeFocus = useRef<"workspace" | "conversation" | null>(null);
  const restoreScopeAfterSidebar = useRef(false);
  const scopeOpenedSidebar = useRef(false);
  const queuedHere = queuedMessages.filter((message) => message.scope === composerScope).length;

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

  useEffect(() => {
    // Queued text returns as a draft in its original scope, never as an
    // automatic run or a replacement for text the user is still typing.
    if (submissionPhase.current !== "idle" || latestGoal.current.trim()) return;
    const next = queuedMessages.find((message) => message.scope === composerScope);
    if (!next) return;
    setQueuedMessages((messages) => messages.filter((message) => message !== next));
    updateGoal(next.text);
  }, [composerScope, goal, isRunActive, isSubmitting, queuedMessages]);

  const [authStatus, setAuthStatus] = useState<{ signed_in: boolean; email: string | null; plan: string | null; cloud_url: string; auth_error?: string }>({
    signed_in: false,
    email: null,
    plan: null,
    cloud_url: "https://trussium.cloud",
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

  const [isLight, setIsLight] = useState<boolean>(() =>
    typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: light)").matches
  );

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const onChange = (e: MediaQueryListEvent) => setIsLight(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [modelCapabilities, setModelCapabilities] = useState<Record<string, { chat?: boolean; code?: boolean; vision?: boolean; image_generation?: boolean; audio_stt?: boolean; provider?: string }>>({});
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
      const modData = (await modRes.json()) as { models?: string[]; model_capabilities?: Record<string, { chat?: boolean; code?: boolean; vision?: boolean; image_generation?: boolean; audio_stt?: boolean; provider?: string }>; model_context_limits?: Record<string, unknown> };
      setAvailableModels(modData.models ?? []);
      setModelCapabilities(modData.model_capabilities ?? {});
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
    const res = await fetch(`${API_BASE}/api/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(settings),
    });
    if (res.ok) {
      setSettings((await res.json()) as Settings);
      const [limitsRes, modRes] = await Promise.all([
        fetch(`${API_BASE}/api/usage/limits?model=${encodeURIComponent(selectedModel)}`).catch(() => null),
        fetch(`${API_BASE}/api/models`).catch(() => null),
      ]);
      if (limitsRes?.ok) setUsageLimits((await limitsRes.json()) as UsageLimits);
      if (modRes?.ok) {
        const modData = (await modRes.json()) as { models?: string[]; model_capabilities?: Record<string, { chat?: boolean; code?: boolean; vision?: boolean; image_generation?: boolean; audio_stt?: boolean; provider?: string }> };
        setAvailableModels(modData.models ?? []);
        setModelCapabilities(modData.model_capabilities ?? {});
      }
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 1800);
    }
  }

  async function addAttachments(files: FileList | null) {
    if (!files) return;
    setAttachmentError(null);
    const accepted = ["image/png", "image/jpeg", "image/webp", "image/gif", "application/pdf"];
    const next: RunAttachmentDraft[] = [];
    for (const file of Array.from(files)) {
      if (attachments.length + next.length >= 4) { setAttachmentError("You can attach up to 4 files per run."); break; }
      const mediaType = file.type || (file.name.toLowerCase().endsWith(".md") ? "text/markdown" : "text/plain");
      const isText = mediaType.startsWith("text/") || ["application/json", "application/javascript", "application/xml", "application/sql"].includes(mediaType);
      if (!isText && !accepted.includes(mediaType)) { setAttachmentError(`${file.name}: unsupported file type.`); continue; }
      if (file.size > 8 * 1024 * 1024) { setAttachmentError(`${file.name}: maximum size is 8 MB.`); continue; }
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error("read_failed"));
        reader.onload = () => resolve(String(reader.result || ""));
        reader.readAsDataURL(file);
      });
      next.push({ name: file.name, media_type: mediaType, data });
    }
    if (next.length) setAttachments((current) => [...current, ...next]);
  }

  async function generateHostedImage(promptOverride?: string) {
    const prompt = (promptOverride ?? goal).trim();
    if (!prompt || !usageLimits?.image_generation_supported || imageGenerationActive) return;
    setImageGenerationActive(true); setImageGenerationError(null); setGeneratedImage(null);
    try {
      const response = await fetch(`${API_BASE}/api/image/generate`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt, project_id: activeProjectId || null, session_id: activeSessionId || null, model: selectedModel || null }) });
      const payload = await response.json() as { session_id?: string; model?: string; image?: { image_data?: string; image_media_type?: string; data?: string; media_type?: string }; detail?: string };
      const image = payload.image;
      const data = image?.image_data || image?.data;
      const mediaType = image?.image_media_type || image?.media_type || "image/png";
      if (!response.ok || !data) {
        if (payload.detail === "cloud_auth_required") {
          throw new Error("Your Trussium Cloud session expired. Open Settings → Account and sign in again.");
        }
        if (response.status === 402 || String(payload.detail || "").includes("Purchase pre-paid credits")) {
          throw new Error("Hugging Face Inference credits are exhausted or not enabled on this token. Add Inference credits or subscribe to Hugging Face PRO.");
        }
        if (response.status === 429 || String(payload.detail || "").includes("image_provider_failed") && String(payload.detail || "").includes("429")) {
          throw new Error("Gemini image generation is temporarily unavailable because the provider quota is exhausted or not enabled for this key.");
        }
        throw new Error(payload.detail || "Image provider returned no image");
      }
      setGeneratedImage({ src: data.startsWith("data:") ? data : `data:${mediaType};base64,${data}`, mediaType, prompt, model: payload.model || selectedModel || undefined });
      const targetSessionId = payload.session_id || activeSessionId;
      if (targetSessionId) {
        if (!activeSessionId) setActiveSessionId(targetSessionId);
        const msgRes = await fetch(`${API_BASE}/api/sessions/${encodeURIComponent(targetSessionId)}/messages`);
        if (msgRes.ok) {
          const msgs: unknown = await msgRes.json();
          if (Array.isArray(msgs)) {
            setSessionTranscript({ sessionId: targetSessionId, messages: msgs.filter((m) => m?.session_id === targetSessionId) });
          }
        }
      }
    } catch (error) { setImageGenerationError(error instanceof Error ? error.message : "Image generation failed"); }
    finally { setImageGenerationActive(false); }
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
    const selectedCaps = selectedModel ? modelCapabilities[selectedModel] : undefined;
    if (selectedCaps?.image_generation && !selectedCaps?.chat && usageLimits?.image_generation_supported) {
      updateGoal("");
      submissionPhase.current = "idle";
      setIsSubmitting(false);
      await generateHostedImage(submittedGoal);
      return;
    }
    const submittedAttachments = [...attachments];
    const rawGenData = generatedImage?.src.includes(",") ? generatedImage.src.split(",", 2)[1] : (generatedImage?.src || "");
    if (generatedImage && rawGenData && !submittedAttachments.some((a) => a.data === rawGenData)) {
      submittedAttachments.push({
        name: `generated-image.${generatedImage.mediaType.split("/")[1] || "jpg"}`,
        media_type: generatedImage.mediaType,
        data: rawGenData,
      });
    }
    const contextualGoal = generatedImage?.prompt
      ? `[Context: A generated image (${generatedImage.model || "image model"}) from prompt "${generatedImage.prompt}" is attached.]\n${submittedGoal}`
      : submittedGoal;
    if (submittedGoal.toLowerCase().startsWith("/goal")) {
      const goalText = submittedGoal.slice(5).trim();
      if (goalText) {
        setActiveGoal({ text: goalText, status: "running", elapsedMs: 0 });
      }
      updateGoal("");
      if (!goalText) return;
    }
    let acceptedRunId: string;
    try {
      const res = await fetch(`${API_BASE}/api/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          goal: contextualGoal,
          project_id: activeProjectId || null,
          session_id: activeSessionId || null,
          coding_model: workspaceModel || null,
          vision_model: workspaceModel || null,
          reasoning_effort: reasoningSupported ? reasoningEffort : "auto",
          attachments: submittedAttachments,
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
    setAttachments([]);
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
        attachments: submittedAttachments,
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
    setGeneratedImage(null);
    setImageGenerationActive(false);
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
      if (ev.type === "image_generation_started") {
        setImageGenerationActive(true);
      } else if (ev.type === "image_generated" && ev.image_data && ev.image_media_type) {
        setGeneratedImage({ src: `data:${ev.image_media_type};base64,${ev.image_data}`, mediaType: ev.image_media_type });
        setImageGenerationActive(false);
      } else if (ev.type === "approval_required" && ev.tool) {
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
        setImageGenerationActive(false);
        setRunStatus("Completed");
      } else if (ev.type === "cancelled" && !ev.subagent_id) {
        // Neither acknowledgement nor a worker exit report means the stream is done.
        workerReportedCancellation ||= workerReportedStop(ev);
        updateStopRequest({ runId: acceptedRunId, phase: "acknowledged" });
        setPendingApproval(null);
      } else if (ev.type === "max_steps_reached" && !ev.subagent_id) {
        setRunStatus("Step limit reached");
      } else if (ev.type === "error" && !ev.subagent_id) {
        setImageGenerationActive(false);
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

  const currentStop = stopRequest?.runId === runId ? stopRequest : null;
  const stopPending = currentStop?.phase === "sending" || currentStop?.phase === "acknowledged";
  const stopStatusLabel = currentStop?.phase === "sending"
    ? "Sending stop request…" : currentStop?.phase === "acknowledged" ? "Stopping…" : null;
  const activeProject = projects.find((p) => p.id === activeProjectId);
  const selectedModel = workspaceModel || activeProject?.coding_model || settings?.coding_model || "auto";
  const reasoningSupported = /^(gpt-6|gpt-5|o3|o4|gemini-4-neon|gemini-4-carbon|gemini-3\.5-(flash-lite|pro)|claude-sonnet-5|claude-opus-4)/i.test(selectedModel);
  useEffect(() => {
    if (!reasoningSupported && reasoningEffort !== "auto") setReasoningEffort("auto");
  }, [reasoningSupported, reasoningEffort]);
  const visibleRunContext = isRunActive && runContext?.scope === composerScope ? runContext : null;
  const displayedModel = visibleRunContext?.model ?? selectedModel;
  const contextLimit = visibleRunContext?.contextLimit ?? modelContextLimits.get(displayedModel);
  const runtimeTotals = telemetry?.totals;
  useEffect(() => {
    const controller = new AbortController();
    fetch(`${API_BASE}/api/usage/limits?model=${encodeURIComponent(selectedModel)}`, { signal: controller.signal })
      .then((response) => response.ok ? response.json() as Promise<UsageLimits> : null)
      .then((limits) => { if (limits) setUsageLimits(limits); })
      .catch(() => undefined);
    return () => controller.abort();
  }, [selectedModel]);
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
  const sessionGroups = Array.from(visibleSessions.reduce((groups, session) => {
    const key = session.project_id || "__default__";
    const label = session.project_id ? (projects.find((project) => project.id === session.project_id)?.name || "Unlinked project") : "Default workspace";
    const current = groups.get(key) || { key, label, sessions: [] as SessionRecord[] };
    current.sessions.push(session);
    groups.set(key, current);
    return groups;
  }, new Map<string, { key: string; label: string; sessions: SessionRecord[] }>()).values());
  const workspaceName = activeProject?.name ?? "Default workspace";
  const conversationName = activeSessionId ? activeSession?.title ?? "Selected conversation" : "One-off";
  const configuredTarget = activeProject?.target === "kubernetes" ? "Kubernetes" : activeProject?.target === "cloud" ? "Trussium Cloud" : "Local";
  const approvalMode = approvalModeLabel(settings?.approval_mode);
  const modelName = displayedModel === "auto" ? "Auto (chosen at run time)" : displayedModel;
  const showEmptyWorkbench = events.length === 0 && sessionMessages.length === 0 && !visibleRunActive
    && !(oneOffResult?.scope === composerScope && oneOffResult.outcome);

  // A persisted session can outlive a project selection (or belong to a different
  // project after a refresh). Clear that stale pairing so the composer scope and
  // grouped session list always describe the same workspace.
  useEffect(() => {
    if (!activeProjectId || !activeSession) return;
    if ((activeSession.project_id || "") !== activeProjectId) setActiveSessionId("");
  }, [activeProjectId, activeSession]);

  useEffect(() => {
    if (settingsOpen) settingsClose.current?.focus();
  }, [settingsOpen]);

  return (
    <div
      className="workbench-shell"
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
        gridTemplateColumns: `${showLeftSidebar ? "320px " : ""}minmax(0, 1fr)${showRightBrowser && !settingsOpen ? " 340px" : ""}`,
        gap: 0,
        padding: 0,
        boxSizing: "border-box",
      }}
    >
      <style>{`
        html, body, #root {
          width: 100%;
          min-width: 0;
          max-width: 100%;
          margin: 0;
          padding: 0;
          overflow-x: hidden;
        }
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
          width: 100%;
          max-width: 100%;
          min-width: 0;
          overflow: hidden;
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
        .workbench-drawer--left { min-width: 0; position: relative; z-index: 45; isolation: isolate; }
        .workbench-drawer--left { gap: 14px !important; padding-left: 76px !important; }
        .mobile-sidebar-backdrop { display: none; }
        [data-theme="light"] .workbench-drawer--left { background: #f8fafc !important; border-right: 1px solid #dbe5f1 !important; }
        [data-theme="dark"] .workbench-drawer--left { background: #0f172a !important; border-right: 1px solid #263852 !important; }
        .workbench-drawer--left > div:not(.workbench-icon-rail), .workbench-drawer--left > button:not(.workbench-icon-rail-button) { min-width: 0; }
        .workbench-drawer--left input, .workbench-drawer--left select { border-color: #cbd8e8 !important; }
        [data-theme="dark"] select { color-scheme: light; }
        [data-theme="dark"] select option, [data-theme="dark"] select optgroup { background: #ffffff; color: #0f172a; }
        [data-theme="light"] select option, [data-theme="light"] select optgroup { background: #ffffff; color: #0f172a; }
        [data-theme="light"] .workbench-icon-rail { border-right-color: #dbe5f1 !important; background: #f1f6fb !important; }
        [data-theme="dark"] .workbench-icon-rail { border-right-color: #263852 !important; background: #0b1220 !important; }
        .workbench-icon-rail { z-index: 50; isolation: isolate; width: 64px !important; }
        .workbench-icon-rail-button { border-color: transparent !important; }
        .workbench-icon-rail-button--active { border-color: #93c5fd !important; box-shadow: 0 2px 8px rgba(37,99,235,.12); }
        .workbench-icon-rail-button:hover { color: #1d4ed8 !important; background: #e8f1ff !important; border-color: #93c5fd !important; }
        [data-theme="dark"] .workbench-icon-rail-button { color: #94a3b8 !important; }
        [data-theme="dark"] .workbench-icon-rail-button--active { color: #60a5fa !important; background: rgba(37,99,235,.22) !important; }
        [data-theme="dark"] .workbench-icon-rail-button:hover { color: #bfdbfe !important; background: #1e3a63 !important; border-color: #60a5fa !important; }
        .workbench-drawer--right { min-width: 0; }
        .workbench-main { min-width: 0; }
        .workbench-main { border-inline: 1px solid ${isLight ? "#e2eaf4" : "#1e293b"}; }
        .workbench-main > div:first-child { min-width: 0; max-width: 100%; overflow-x: hidden; }
        .workbench-header { width: 100%; box-sizing: border-box; }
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
        .markdown-message { line-height: 1.6; }
        .markdown-message p { margin: 0 0 10px; }
        .markdown-message p:last-child { margin-bottom: 0; }
        .markdown-message h1, .markdown-message h2, .markdown-message h3 { margin: 0 0 10px; line-height: 1.3; }
        .markdown-message h1 { font-size: 1.35em; } .markdown-message h2 { font-size: 1.18em; } .markdown-message h3 { font-size: 1.05em; }
        .markdown-message ul { margin: 0 0 10px; padding-left: 22px; }
        .markdown-message code { padding: 1px 4px; border-radius: 4px; background: ${isLight ? "#e2e8f0" : "#27272a"}; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .92em; }
        .markdown-message .markdown-code { margin: 10px 0; padding: 12px 14px; overflow-x: auto; border-radius: 9px; background: ${isLight ? "#0f172a" : "#09090b"}; color: #e2e8f0; }
        .markdown-message .markdown-code code { padding: 0; background: transparent; color: inherit; white-space: pre; }
        .markdown-code .syntax-comment { color: #64748b; font-style: italic; }
        .markdown-code .syntax-string { color: #86efac; }
        .markdown-code .syntax-number { color: #fbbf24; }
        .markdown-code .syntax-keyword { color: #c4b5fd; font-weight: 600; }
        .markdown-code .syntax-function { color: #67e8f9; }
        .image-generation-spinner { width: 15px; height: 15px; border: 2px solid ${isLight ? "#bfdbfe" : "#3b5d8d"}; border-top-color: #2563eb; border-radius: 50%; animation: working-pulse 900ms linear infinite; }
        .markdown-message a { color: ${isLight ? "#1d4ed8" : "#93c5fd"}; text-decoration: underline; }
        .markdown-spacer { height: 4px; }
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
        .run-option-popover { position: absolute; z-index: 20; bottom: calc(100% + 5px); top: auto; left: 0; min-width: 220px; padding: 6px; border: 1px solid ${isLight ? "#cbd5e1" : "#334155"}; border-radius: 12px; background: ${isLight ? "#fff" : "#111827"}; box-shadow: 0 14px 34px rgba(15,23,42,.18); }
        .run-option-popover button { width: 100%; display: flex; align-items: center; gap: 9px; padding: 8px 9px; border: 0; border-radius: 8px; background: transparent; color: ${isLight ? "#0f172a" : "#e2e8f0"}; cursor: pointer; text-align: left; font-size: 12px; }
        .run-option-popover button:hover, .run-option-popover button.is-selected { background: ${isLight ? "#dbeafe" : "rgba(59,130,246,.25)"}; color: ${isLight ? "#1d4ed8" : "#bfdbfe"}; }
        .run-option-popover button strong { margin-left: auto; color: ${isLight ? "#2563eb" : "#93c5fd"}; }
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
        @media (min-width: 961px) and (max-width: 1200px) {
          .workbench-shell[data-browser-open="true"] .empty-workbench-cards { grid-template-columns: 1fr !important; max-width: 360px; margin-inline: auto; }
          .workbench-shell[data-browser-open="true"] .workbench-composer { width: calc(100% - 28px) !important; }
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
          z-index: 120;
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
        .settings-provider-config { display: grid; gap: 5px; margin-top: 8px; font-size: 11px; }
        .settings-provider-config input { min-height: 36px; padding: 7px 9px; box-sizing: border-box; }
        .settings-account-page { display: grid; gap: 16px; max-width: 960px; }
        .settings-account-hero { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 18px; border: 1px solid #bfdbfe; border-radius: 14px; background: linear-gradient(135deg, #eff6ff, #ffffff); }
        .settings-account-hero h3 { margin: 0 0 4px; color: #0f172a; font-size: 18px; }
        .settings-account-hero p, .settings-muted { margin: 0; color: #64748b; font-size: 12px; }
        .settings-account-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
        .settings-account-card { display: grid; gap: 10px; padding: 16px; border: 1px solid #dbe5f1; border-radius: 12px; background: #fff; }
        .settings-account-card h4 { margin: 0; color: #0f172a; }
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
        .settings-runtime-card input, .settings-runtime-options input, .settings-runtime-options select { width: 100%; box-sizing: border-box; min-height: 36px; padding: 7px 9px; border: 1px solid ${isLight ? "#cbd5e1" : "#475569"}; border-radius: 8px; background: ${isLight ? "#fff" : "#0b1220"}; color: ${isLight ? "#0f172a" : "#f8fafc"}; }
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
        @media (max-width: 760px) {
          .workbench-shell { grid-template-columns: minmax(0, 1fr) !important; }
          .workbench-header { z-index: 20 !important; }
          .mobile-sidebar-backdrop { z-index: 45 !important; }
          .workbench-drawer--left, .workbench-drawer--right { position: absolute; top: 0; bottom: 0; z-index: 50; height: 100% !important; box-shadow: 0 0 32px rgba(15,23,42,.22); }
          .workbench-drawer--left { left: 0; width: min(300px, 88vw); padding-left: 60px !important; }
          .workbench-drawer--right { right: 0; width: min(560px, 94vw); }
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
          .mobile-sidebar-backdrop { display: block; position: absolute; inset: 0; z-index: 45; width: 100%; height: 100%; padding: 0; border: 0 !important; border-radius: 0; background: rgba(15,23,42,.28) !important; cursor: pointer; }
          .workbench-drawer--left { z-index: 50; }
          .workbench-drawer--right { z-index: 50; }
          .workbench-header { z-index: 20 !important; }
          .settings-overlay { background: ${isLight ? "#f8fafc" : "#111827"}; }
          .settings-overlay.settings-inline { inset: 0; }
          .workbench-shell[data-browser-open="true"] .settings-overlay.settings-inline { right: 0; }
          .settings-panel { display: flex; width: 100%; min-width: 0; max-width: none; border: 0; box-shadow: none; }
          .settings-header { flex: 0 0 auto; }
          .settings-resize { display: none; }
          .settings-content { padding: 14px 16px calc(96px + env(safe-area-inset-bottom)); }
          .settings-footer { padding-bottom: calc(12px + env(safe-area-inset-bottom)); }
          .workbench-header, .workbench-header-summary {
            flex-wrap: wrap;
            white-space: normal !important;
            overflow-wrap: anywhere;
          }
          .workbench-composer { width: calc(100% - 12px) !important; }
          .workbench-header { padding-inline: 14px !important; }
          .workbench-header-summary { font-size: 18px !important; }
          .run-model-actions { width: 100%; }
          .run-model-actions > select, .run-details-control { flex: 1 1 0; min-width: 0; }
          .run-model-actions > select { max-width: none !important; font-size: 12px !important; }
          .settings-tabs { flex-direction: row; overflow-x: auto; padding-inline: 16px; border-right: 0; border-bottom: 1px solid #334155; }
          .settings-tabs button { flex: 0 0 auto; }
          .settings-tabs button:hover { border-color: #60a5fa !important; background: #eff6ff !important; color: #1d4ed8 !important; }
        .workbench-working-pill { display: inline-flex; align-items: center; gap: 5px; padding: 4px 10px; border: 1px solid #93c5fd; border-radius: 999px; background: #dbeafe; color: #1d4ed8; font-size: 11px; font-weight: 700; animation: working-pulse 1.8s ease-in-out infinite; }
        .workbench-worked-pill { display: inline-flex; align-items: center; padding: 4px 10px; border: 1px solid #cbd5e1; border-radius: 999px; background: #f1f5f9; color: #64748b; font-size: 11px; font-weight: 600; }
        .session-row > button:first-child { transition: background-color .15s ease, border-color .15s ease, transform .15s ease; }
        .session-row > button:first-child:hover { background: #eff6ff !important; border-color: #93c5fd !important; transform: translateX(1px); }
        .session-row > button:last-child:hover { background: #dbeafe !important; border-color: #60a5fa !important; color: #1d4ed8 !important; }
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
        [data-theme="dark"] button {
          background-color: rgba(255, 255, 255, 0.08) !important;
          backdrop-filter: blur(8px);
          transition: background-color 0.15s ease, border-color 0.15s ease;
        }
        [data-theme="dark"] button:hover:not(:disabled) {
          background-color: rgba(255, 255, 255, 0.14) !important;
        }
        [data-theme="light"] button {
          background-color: rgba(15, 23, 42, 0.06) !important;
          color: #0f172a !important;
          border-color: rgba(15, 23, 42, 0.14) !important;
          backdrop-filter: blur(8px);
          transition: background-color 0.15s ease, border-color 0.15s ease;
        }
        [data-theme="light"] button:hover:not(:disabled) {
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
        style={{ background: "#111113", borderRight: "1px solid #27272a", padding: "12px 12px 12px 60px", display: "flex", flexDirection: "column", gap: 12, height: "100vh", boxSizing: "border-box", overflowY: "auto", position: "relative" }}
      >
        <nav aria-label="Primary navigation" className="workbench-icon-rail" style={{ position: "absolute", inset: "0 auto 0 0", width: 48, display: "flex", flexDirection: "column", alignItems: "center", gap: 8, padding: "14px 0", boxSizing: "border-box", borderRight: "1px solid #27272a" }}>
          {[
            { label: "Conversations", icon: "chat", active: tab === "workspace" && !activeSessionId, action: () => { setTab("workspace"); document.querySelector<HTMLInputElement>('input[placeholder="Search conversations..."]')?.focus(); } },
            { label: "Sessions", icon: "clock", active: Boolean(activeSessionId), action: () => { setTab("workspace"); document.querySelector<HTMLInputElement>('input[placeholder="Search conversations..."]')?.focus(); } },
            { label: "Projects", icon: "folder", active: tab === "projects", action: () => setTab("projects") },
            { label: "Run agent", icon: "spark", active: Boolean(goal.trim()) || isRunActive, action: () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Agent goal"]')?.focus() },
            { label: "Browser tools", icon: "browser", active: showRightBrowser, action: () => transitionBrowserPanel(true) },
            { label: "Settings", icon: "gear", active: settingsOpen, action: () => setSettingsOpen(true) },
          ].map((item) => (
            <button key={item.label} type="button" aria-label={item.label} aria-current={item.active ? "page" : undefined} title={item.label} onClick={item.action} className={item.active ? "workbench-icon-rail-button workbench-icon-rail-button--active" : "workbench-icon-rail-button"} style={{ width: 34, height: 34, padding: 0, borderRadius: 9, border: "1px solid transparent", display: "grid", placeItems: "center", cursor: "pointer", color: item.active ? "#2563eb" : "#64748b", background: item.active ? "#dbeafe" : "transparent" }}>
              <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                {item.icon === "chat" && <><path d="M20 11.5a7.5 7.5 0 0 1-8 7.5 8.7 8.7 0 0 1-3.2-.6L4 20l1.5-3.4A7.5 7.5 0 1 1 20 11.5Z" /><path d="M8 11h.01M12 11h.01M16 11h.01" /></>}
                {item.icon === "clock" && <><circle cx="12" cy="12" r="8" /><path d="M12 7v5l3 2" /></>}
                {item.icon === "folder" && <><path d="M3.5 6.5h6l1.7 2h9.3v8.7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V6.5Z" /><path d="M3.5 6.5v-1a2 2 0 0 1 2-2h3l1.7 2" /></>}
                {item.icon === "spark" && <><path d="m12 3 1.4 5.6L19 10l-5.6 1.4L12 17l-1.4-5.6L5 10l5.6-1.4L12 3Z" /><path d="m19 16 .6 2.4L22 19l-2.4.6L19 22l-.6-2.4L16 19l2.4-.6L19 16Z" /></>}
                {item.icon === "browser" && <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 9h18M7 6.5h.01M10 6.5h.01" /></>}
                {item.icon === "gear" && <><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-1.8 1.8-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5v.1h-2.6v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1-1.8-1.8.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H6.4v-2.6h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.9l-.1-.1 1.8-1.8.1.1a1.7 1.7 0 0 0 1.9.3 1.7 1.7 0 0 0 1-1.5V5.3H15v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1 1.8 1.8-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.5 1h.1v2.6h-.1a1.7 1.7 0 0 0-1.5 1Z" /></>}
              </svg>
            </button>
          ))}
        </nav>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <strong style={{ fontSize: 14 }}>Trussium</strong>
          </div>
          <span style={{ fontSize: 11, color: "#94a3b8" }}>{isTauri ? "Desktop" : "Web"}</span>
        </div>

        <button
          type="button"
          onClick={() => { setNewConversationName(""); setNewConversationOpen(true); }}
          style={{ width: "100%", padding: "8px 10px", borderRadius: 8, border: "none", background: "#2563eb", color: "#fff", cursor: "pointer", fontSize: 12, fontWeight: 600, textAlign: "left" }}
        >
          + New Conversation
        </button>

        <div style={{ display: "flex", gap: 6 }}>
          {(["workspace", "projects"] as Tab[]).map((t) => (
            <button
              key={t}
              onClick={() => setTab(t)}
              style={{
                flex: 1,
                padding: "5px 6px",
                borderRadius: 6,
                border: "1px solid #334155",
                background: tab === t ? "#1d4ed8" : "#0f172a",
                color: "#fff",
                cursor: "pointer",
                fontSize: 11,
                textTransform: "capitalize",
              }}
            >
              {t}
            </button>
          ))}
        </div>

        <div>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
            <span style={{ fontSize: 11, color: "#94a3b8" }}>Conversations</span>
            {activeSessionId && (
              <div style={{ display: "flex", gap: 4 }}>
                <button type="button" title="Rename conversation" onClick={() => void renameActiveSession()} style={{ padding: "2px 6px", borderRadius: 4, border: "1px solid #27272a", background: "#18181b", color: "#cbd5e1", cursor: "pointer", fontSize: 10 }}>
                  ✎
                </button>
                <button type="button" title="Fork session" onClick={() => void forkActiveSession()} style={{ padding: "2px 6px", borderRadius: 4, border: "1px solid #27272a", background: "#18181b", color: "#cbd5e1", cursor: "pointer", fontSize: 10 }}>
                  Fork
                </button>
                <button type="button" title="Export markdown" onClick={() => void exportActiveSession()} style={{ padding: "2px 6px", borderRadius: 4, border: "1px solid #27272a", background: "#18181b", color: "#cbd5e1", cursor: "pointer", fontSize: 10 }}>
                  ↓
                </button>
              </div>
            )}
          </div>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 11, color: "#94a3b8", margin: "12px 0 4px" }}>
            <span>Sessions</span>
            <button type="button" aria-label="New conversation" title="New conversation" onClick={() => { setNewConversationName(""); setNewConversationOpen(true); }} style={{ width: 22, height: 22, padding: 0, borderRadius: 6, border: "1px solid #93c5fd", background: "#e8f1ff", color: "#1d4ed8", cursor: "pointer", fontSize: 16, lineHeight: 1 }}>+</button>
          </div>
          <input
            ref={conversationControl}
            value={sessionFilter}
            onChange={(e) => setSessionFilter(e.target.value)}
            placeholder="Search conversations..."
            style={{ ...inputStyle, fontSize: 11, marginBottom: 6, padding: "5px 8px" }}
          />
          <button type="button" onClick={() => setShowArchivedSessions((value) => !value)} style={{ width: "100%", padding: "5px 8px", borderRadius: 6, border: "1px solid #cbd8e8", background: showArchivedSessions ? (isLight ? "#e8f1ff" : "#172a46") : "transparent", color: isLight ? "#475569" : "#cbd5e1", cursor: "pointer", fontSize: 10, textAlign: "left" }}>
            {showArchivedSessions ? "Showing archived sessions · Show active" : "Showing active sessions · Show archived"}
          </button>
          {sessionGroups.length > 0 ? (
            <div className="session-preview-list" aria-label="Sessions grouped by project" style={{ display: "grid", gap: 10, marginTop: 8 }}>
              {sessionGroups.map((group) => {
                const expanded = sessionFilter.trim().length > 0 || expandedSessionGroups.has(group.key) || group.sessions.some((session) => session.id === activeSessionId);
                return <section key={group.key} aria-label={`${group.label} sessions`} style={{ display: "grid", gap: 4 }}>
                  <button type="button" aria-expanded={expanded} onClick={() => setExpandedSessionGroups((current) => { const next = new Set(current); if (next.has(group.key)) next.delete(group.key); else next.add(group.key); return next; })} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", width: "100%", padding: "5px 6px", border: 0, borderRadius: 6, background: expanded ? (isLight ? "#eff6ff" : "#172a46") : "transparent", color: isLight ? "#64748b" : "#94a3b8", cursor: "pointer", fontSize: 10, fontWeight: 700, textTransform: "uppercase", letterSpacing: ".04em", textAlign: "left" }}><span><span aria-hidden="true" style={{ display: "inline-block", width: 13 }}>{expanded ? "⌄" : "›"}</span>{group.label}</span><span>{group.sessions.length}</span></button>
                  {expanded && group.sessions.map((session) => (
                    <div key={session.id} className="session-row" style={{ display: "flex", alignItems: "center", gap: 4 }}>
                      <button type="button" onClick={() => { setActiveSessionId(session.id); setActiveProjectId(session.project_id || ""); }} style={{ display: "flex", justifyContent: "space-between", gap: 8, flex: 1, minWidth: 0, padding: "7px 8px", borderRadius: 7, border: `1px solid ${activeSessionId === session.id ? "#93c5fd" : "#dbe5f1"}`, background: activeSessionId === session.id ? "#e8f1ff" : "transparent", color: isLight ? "#1e293b" : "#e2e8f0", textAlign: "left", fontSize: 11, cursor: "pointer" }}>
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{session.title}</span>
                        <span style={{ color: isLight ? "#64748b" : "#94a3b8", flex: "none", fontSize: 10 }}>{new Date(session.updated_at).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</span>
                      </button>
                      <button type="button" aria-label={`Rename ${session.title}`} title="Rename session" onClick={() => { setActiveSessionId(session.id); void renameActiveSession(session.id); }} style={{ width: 26, height: 26, padding: 0, borderRadius: 6, border: "1px solid #cbd8e8", background: "transparent", color: isLight ? "#475569" : "#cbd5e1", cursor: "pointer" }}>✎</button>
                      <button type="button" aria-label={`${showArchivedSessions ? "Restore" : "Archive"} ${session.title}`} title={showArchivedSessions ? "Restore session" : "Archive session"} onClick={() => void updateSessionArchive(session.id, !showArchivedSessions)} style={{ width: 26, height: 26, padding: 0, borderRadius: 6, border: "1px solid #cbd8e8", background: "transparent", color: isLight ? "#475569" : "#cbd5e1", cursor: "pointer" }}>{showArchivedSessions ? "↩" : "▱"}</button>
                      {showArchivedSessions && <button type="button" aria-label={`Delete ${session.title}`} title="Delete permanently" onClick={() => void deleteSession(session.id)} style={{ width: 26, height: 26, padding: 0, borderRadius: 6, border: "1px solid #fca5a5", background: "transparent", color: "#dc2626", cursor: "pointer" }}>×</button>}
                    </div>
                  ))}
                </section>;
              })}
            </div>
          ) : <div style={{ marginTop: 8, padding: "10px 8px", borderRadius: 8, border: "1px dashed #cbd8e8", color: "#64748b", fontSize: 11 }}>{sessionFilter.trim() ? "No conversations match this search." : "No conversations yet. Start a new one above."}</div>}
        </div>

        {tab === "workspace" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ fontSize: 11, color: "#94a3b8" }}>Projects</div>
            <button
              type="button"
              className="project-scope-button"
              ref={defaultWorkspaceControl}
              aria-pressed={activeProjectId === ""}
              onClick={() => selectProject("")}
              style={{
                textAlign: "left",
                padding: "6px 8px",
                borderRadius: 6,
                border: "1px solid #334155",
                background: activeProjectId === "" ? "#1e293b" : "#0f172a",
                color: "#e2e8f0",
                cursor: "pointer",
                fontSize: 12,
              }}
            >
              Default workspace
            </button>
            {projects.map((p) => (
              <button
                key={p.id}
                type="button"
                className="project-scope-button"
                ref={activeProjectId === p.id ? selectedProjectControl : undefined}
                aria-pressed={activeProjectId === p.id}
                onClick={() => selectProject(p.id)}
                style={{
                  textAlign: "left",
                  padding: "6px 8px",
                  borderRadius: 6,
                  border: `1px solid ${activeProjectId === p.id ? "#3b82f6" : "#334155"}`,
                  background: activeProjectId === p.id ? "#1d4ed8" : "#0f172a",
                  color: "#fff",
                  cursor: "pointer",
                  fontSize: 12,
                }}
              >
                {p.name} <span style={{ fontSize: 10, opacity: 0.8 }}>({p.target})</span>
              </button>
            ))}
          </div>
        )}

        {tab === "projects" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <div><div style={{ fontSize: 16, fontWeight: 700, color: isLight ? "#0f172a" : "#f8fafc" }}>Projects</div><div style={{ fontSize: 11, color: "#94a3b8", marginTop: 2 }}>Workspaces and linked runtimes</div></div>
              <button type="button" onClick={() => setNewProjectOpen(true)} style={{ padding: "7px 9px", borderRadius: 7, border: 0, background: "#2563eb", color: "#fff", cursor: "pointer", fontSize: 11, fontWeight: 700 }}>+ New project</button>
            </div>
            <div style={{ display: "grid", gap: 7, marginTop: 4 }}>
              {projects.length === 0 && <div style={{ padding: 12, borderRadius: 9, border: "1px dashed #64748b", color: "#94a3b8", fontSize: 11 }}>No projects yet. Create one to link a folder and runtime.</div>}
              {projects.map((p) => (
                <article key={p.id} style={{ padding: 10, borderRadius: 9, border: `1px solid ${activeProjectId === p.id ? "#60a5fa" : "#334155"}`, background: activeProjectId === p.id ? "#172a46" : "#0f172a", color: "#e2e8f0" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "start" }}><strong style={{ fontSize: 12 }}>{p.name}</strong><span style={{ fontSize: 10, color: "#93c5fd" }}>{activeProjectId === p.id ? "Active" : "Ready"}</span></div>
                  <div style={{ marginTop: 5, fontSize: 10, color: "#94a3b8" }}>{p.target} · {p.folder_path ? "1 linked folder" : "No linked folder"}</div>
                  <div style={{ display: "flex", gap: 5, marginTop: 8 }}><button type="button" onClick={() => { selectProject(p.id); setTab("workspace"); }} style={{ padding: "4px 7px", borderRadius: 5, border: "1px solid #3b82f6", background: "#1d4ed8", color: "#fff", cursor: "pointer", fontSize: 10 }}>Open</button><button type="button" onClick={() => void deleteProject(p.id)} style={{ padding: "4px 7px", borderRadius: 5, border: "1px solid #ef4444", background: "transparent", color: "#fca5a5", cursor: "pointer", fontSize: 10 }}>Remove</button></div>
                </article>
              ))}
            </div>
          </div>
        )}

        {tab === "workspace" && usageLimits && (
          <section aria-label="Usage limits" style={{ marginTop: 10, padding: 10, borderRadius: 10, border: "1px solid #bfdbfe", background: isLight ? "#eff6ff" : "#172a46", color: isLight ? "#1e3a8a" : "#dbeafe" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <strong style={{ fontSize: 12 }}>Per-run limits</strong>
              <span style={{ fontSize: 10, padding: "2px 6px", borderRadius: 999, background: "#dbeafe", color: "#1d4ed8", fontWeight: 700 }}>{usageLimits.plan} tier</span>
            </div>
            <div style={{ marginTop: 8, fontSize: 10, color: isLight ? "#475569" : "#bfdbfe" }}>Safety caps for {selectedModel}</div>
            <div style={{ marginTop: 6, display: "flex", justifyContent: "space-between", fontSize: 11 }}><span>Max steps per run</span><strong>{usageLimits.max_steps}</strong></div>
            <div style={{ marginTop: 7, display: "flex", justifyContent: "space-between", fontSize: 11 }}><span>Max output tokens per run</span><strong>{usageLimits.max_output_tokens.toLocaleString()}</strong></div>
            <div style={{ marginTop: 7, fontSize: 10, color: isLight ? "#64748b" : "#93c5fd" }}>Provider quotas remain authoritative.</div>
            <div style={{ marginTop: 10, paddingTop: 9, borderTop: `1px solid ${isLight ? "#bfdbfe" : "#315d9b"}` }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11 }}>
                <span>Image credits</span><strong>{usageLimits.image_credits_remaining} / {usageLimits.image_credits_monthly}</strong>
              </div>
              <div style={{ height: 6, marginTop: 5, borderRadius: 999, background: isLight ? "#dbeafe" : "#24446f", overflow: "hidden" }}>
                <div style={{ height: "100%", width: `${Math.min(100, Math.max(0, (usageLimits.image_credits_remaining / Math.max(1, usageLimits.image_credits_monthly)) * 100))}%`, background: "#2563eb", borderRadius: 999 }} />
              </div>
              <div style={{ marginTop: 5, fontSize: 10, color: isLight ? "#64748b" : "#93c5fd" }}>
                {usageLimits.image_generation_supported ? "Hosted generation available" : "Hosted generation unavailable in this runtime"} · resets {usageLimits.image_reset_at ? new Date(usageLimits.image_reset_at).toLocaleDateString() : "monthly"} · BYO/local supported
              </div>
            </div>
          </section>
        )}

        {newProjectOpen && (
          <div className="settings-overlay" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setNewProjectOpen(false); }}>
            <section role="dialog" aria-modal="true" aria-labelledby="new-project-heading" style={{ width: "min(460px, calc(100vw - 32px))", padding: 24, borderRadius: 16, background: isLight ? "#ffffff" : "#111827", border: `1px solid ${isLight ? "#bfdbfe" : "#334155"}`, boxShadow: "0 24px 60px rgba(15,23,42,.24)" }}>
              <h2 id="new-project-heading" style={{ margin: 0, fontSize: 21 }}>New project</h2><p style={{ margin: "6px 0 18px", color: isLight ? "#64748b" : "#94a3b8", fontSize: 13 }}>Link a workspace folder and runtime settings.</p>
              <div style={{ display: "grid", gap: 10 }}>
                <label style={{ display: "grid", gap: 5, fontSize: 12 }}>Project name<input autoFocus placeholder="e.g. Cloud API" value={newName} onChange={(e) => setNewName(e.target.value)} style={{ ...inputStyle, fontSize: 14 }} /></label>
                <label style={{ display: "grid", gap: 5, fontSize: 12 }}>Folder path<div style={{ display: "flex", gap: 6 }}><input placeholder="/workspace/project" value={newPath} onChange={(e) => setNewPath(e.target.value)} style={{ ...inputStyle, flex: 1, fontSize: 13 }} /><button type="button" onClick={() => { const p = newPath.trim(); if (p) { setNewFolders((prev) => (prev.includes(p) ? prev : [...prev, p])); setNewPath(""); } }} style={{ padding: "6px 8px", borderRadius: 7, cursor: "pointer" }}>+ Add</button></div></label>
                <select value={newTarget} onChange={(e) => setNewTarget(e.target.value as Target)} style={{ ...inputStyle, fontSize: 13 }}><option value="local">Local Host</option><option value="cloud">Trussium Cloud</option><option value="kubernetes">Kubernetes</option></select>
                <select value={newCodingModel} onChange={(e) => setNewCodingModel(e.target.value)} style={{ ...inputStyle, fontSize: 13 }}><option value="">Coding: Inherit Settings</option><option value="auto">Coding: auto</option>{availableModels.map((m) => { const c = modelCapabilities[m]; const tag = c?.image_generation && !c?.chat ? "Image" : c?.audio_stt && !c?.chat ? "Audio" : /video|veo|sora|runway/i.test(m) ? "Video" : c?.image_generation ? "Text · Image" : "Text"; return <option key={m} value={m}>{m} ({tag})</option>; })}</select>
                <select value={newVisionModel} onChange={(e) => setNewVisionModel(e.target.value)} style={{ ...inputStyle, fontSize: 13 }}><option value="">Vision: Inherit Settings</option><option value="auto">Vision: auto</option>{availableModels.map((m) => { const c = modelCapabilities[m]; const tag = c?.image_generation && !c?.chat ? "Image" : c?.audio_stt && !c?.chat ? "Audio" : /video|veo|sora|runway/i.test(m) ? "Video" : c?.image_generation ? "Text · Image" : "Text"; return <option key={m} value={m}>{m} ({tag})</option>; })}</select>
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 20 }}><button type="button" onClick={() => setNewProjectOpen(false)} style={{ padding: "9px 14px", borderRadius: 8, cursor: "pointer" }}>Cancel</button><button type="button" disabled={!newName.trim()} onClick={async () => { await createProject(); setNewProjectOpen(false); }} style={{ padding: "9px 16px", borderRadius: 8, border: 0, background: "#2563eb", color: "#fff", cursor: newName.trim() ? "pointer" : "default", opacity: newName.trim() ? 1 : .5, fontWeight: 700 }}>Create project</button></div>
            </section>
          </div>
        )}


        <div style={{ marginTop: "auto", paddingTop: 10, borderTop: isLight ? "1px solid #e2e8f0" : "1px solid #27272a", display: "flex", justifyContent: "flex-start" }}>
          <button
            type="button"
            title="Settings"
            aria-label="Settings"
            ref={settingsTrigger}
            onClick={() => setSettingsOpen((open) => !open)}
            style={{
              width: 32,
              height: 32,
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              borderRadius: 8,
              border: "none",
              background: settingsOpen ? (isLight ? "rgba(37, 99, 235, 0.15)" : "rgba(59, 130, 246, 0.25)") : "transparent",
              color: settingsOpen ? "#3b82f6" : (isLight ? "#475569" : "#94a3b8"),
              cursor: "pointer",
              fontSize: 16,
            }}
          >
            ⚙
          </button>
        </div>
      </aside>}

      {showLeftSidebar && <button
        type="button"
        aria-label="Close sidebar"
        className="mobile-sidebar-backdrop"
        onClick={closeLeftSidebar}
      />}

      {/* CENTER: Chat-like Conversation & Compact Dropdowns */}
      <main className="workbench-main" style={{ background: isLight ? "#f8fafc" : "#18181b", display: "flex", flexDirection: "column", height: "100vh", overflow: "hidden", boxSizing: "border-box" }}>
        <div style={{ flex: 1, overflowY: "auto", padding: "12px 18px" }}>
          <div className="workbench-header" style={{ position: "sticky", top: -12, zIndex: 100, background: isLight ? "#f8fafc" : "#141416", marginTop: -12, paddingTop: 12, borderBottom: isLight ? "1px solid #e2e8f0" : "1px solid #27272a", boxShadow: isLight ? "0 4px 10px rgba(148,163,184,.08)" : "0 4px 10px rgba(0,0,0,.18)", display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10, gap: 12 }}>
            <div className="workbench-header-summary" style={{ display: "flex", alignItems: "center", gap: 8 }}>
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
              <div style={{ position: "relative" }}>
                <button
                  type="button"
                  onClick={() => setShowTelemetryPopover((v) => !v)}
                  title="Aggregate runtime token and cost utilization"
                  aria-expanded={showTelemetryPopover}
                  style={{ fontSize: 11, padding: "2px 8px", borderRadius: 999, border: "1px solid #334155", color: "#cbd5e1", cursor: "pointer" }}
                >
                  {runtimeTotals
                    ? `Runtime total: ${runtimeTotals.total_tokens.toLocaleString()} tokens · est. $${runtimeTotals.estimated_cost_usd.toFixed(4)}`
                    : "Runtime usage unavailable"}
                </button>
                {authStatus.auth_error === "expired" && (
                  <button
                    type="button"
                    role="alert"
                    onClick={() => { setSettingsSection("account"); setSettingsOpen(true); }}
                    style={{ marginLeft: 8, fontSize: 11, fontWeight: 700, padding: "2px 9px", borderRadius: 999, border: "1px solid #f59e0b", background: isLight ? "#fffbeb" : "#422006", color: isLight ? "#92400e" : "#fcd34d", cursor: "pointer" }}
                    title="Your Trussium Cloud session expired. Click to sign in again."
                  >
                    Session expired · Sign in again
                  </button>
                )}
                {authStatus.signed_in && (
                  <button
                    type="button"
                    onClick={() => { setSettingsSection("account"); setSettingsOpen(true); }}
                    style={{ marginLeft: 8, fontSize: 11, fontWeight: 700, padding: "2px 9px", borderRadius: 999, border: "1px solid #86efac", background: isLight ? "#f0fdf4" : "#052e16", color: isLight ? "#166534" : "#86efac", cursor: "pointer" }}
                    title="Signed in to Trussium Cloud. Open account settings."
                  >
                    Signed in · {authStatus.email || "Cloud account"} · {authStatus.plan || "free"}
                  </button>
                )}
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
              <CapabilityCatalog isLight={isLight} />
            </div>
            <div className="workbench-header-agents">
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
                const showProgressAfterMessage = isUser && (
                  (runTiming && runTiming.runId === visibleLiveSteps?.runId && (events.length > 0 || visibleRunActive))
                  || cachedProgress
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
                      {m.role === "assistant" ? <MarkdownMessage content={m.content} isLight={isLight} /> : m.content}
                      {m.attachments?.length ? <div aria-label="Persisted attachments" style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8 }}>
                        {m.attachments.map((attachment) => attachment.media_type?.startsWith("image/") && attachment.data ? (
                          <button key={attachment.name} type="button" onClick={() => setPreviewImage(`data:${attachment.media_type};base64,${attachment.data}`)} title={`Open ${attachment.name}`} style={{ padding: 0, border: "1px solid #93c5fd", borderRadius: 8, overflow: "hidden", background: "transparent", cursor: "zoom-in" }}>
                            <img src={`data:${attachment.media_type};base64,${attachment.data}`} alt={attachment.name} style={{ display: "block", width: 72, height: 72, objectFit: "cover" }} />
                          </button>
                        ) : <span key={attachment.name} style={{ padding: "4px 8px", borderRadius: 6, background: isLight ? "#eff6ff" : "#172554", fontSize: 12 }}>{attachment.name}</span>)}
                      </div> : null}
                    </div>
                    {showProgressAfterMessage && (
                      <TaskProgress
                        events={cachedProgress?.events ?? events}
                        elapsedMs={cachedProgress ? Math.max(0, ((cachedProgress.events.at(-1)?._ts ?? 0) - (cachedProgress.events[0]?._ts ?? 0))) : runTiming?.elapsedMs ?? 0}
                        isActive={visibleRunActive}
                        isLight={isLight}
                        updatesInterrupted={visibleLiveSteps?.updatesInterrupted}
                        maxSteps={usageLimits?.max_steps ?? 12}
                        maxOutputTokens={usageLimits?.max_output_tokens ?? 4096}
                      />
                    )}
                  </Fragment>
                );
              })}
            </div>
          )}
          {previewImage && <div role="dialog" aria-label="Image preview" onClick={() => setPreviewImage(null)} style={{ position: "fixed", inset: 0, zIndex: 100, display: "grid", placeItems: "center", padding: 24, background: "rgba(2,6,23,.78)" }}>
            <img src={previewImage} alt="Attachment preview" style={{ maxWidth: "min(92vw, 1200px)", maxHeight: "88vh", objectFit: "contain", borderRadius: 10, boxShadow: "0 20px 60px rgba(0,0,0,.45)" }} />
          </div>}

          {(imageGenerationActive || generatedImage) && (
            <section aria-live="polite" aria-label="Generated image" style={{ maxWidth: 960, width: "calc(100% - 48px)", margin: "0 auto 12px", padding: 14, borderRadius: 12, border: `1px solid ${isLight ? "#bfdbfe" : "#315d9b"}`, background: isLight ? "#eff6ff" : "#172a46" }}>
              {imageGenerationActive && !generatedImage && <div style={{ display: "flex", alignItems: "center", gap: 9, color: isLight ? "#1d4ed8" : "#bfdbfe", fontWeight: 700 }}><span aria-hidden="true" className="image-generation-spinner" />Generating image…</div>}
              {generatedImage && <><div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 9 }}><strong>Generated image</strong><a href={generatedImage.src} download={`trussium-generated-image.${generatedImage.mediaType.split("/")[1] || "png"}`} style={{ color: isLight ? "#1d4ed8" : "#bfdbfe", fontSize: 12, fontWeight: 700 }}>Download image</a></div><img src={generatedImage.src} alt="Generated by the agent" style={{ display: "block", maxWidth: "100%", maxHeight: 560, borderRadius: 9 }} /></>}
            </section>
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

        {pendingApproval && (
          <div role="alert" aria-live="assertive" style={{
            width: "calc(100% - 48px)", maxWidth: 960, boxSizing: "border-box", margin: "0 auto 12px",
            padding: "14px 16px", borderRadius: 12, position: "relative", zIndex: 26,
            background: isLight ? "#fffbeb" : "#1f2937", color: isLight ? "#172033" : "#f8fafc",
            border: "2px solid #f59e0b", boxShadow: isLight ? "0 8px 24px rgba(245,158,11,.14)" : "0 8px 24px rgba(0,0,0,.28)",
          }}>
            <div style={{ fontSize: 14, color: isLight ? "#b45309" : "#fbbf24", fontWeight: 800, letterSpacing: ".02em", marginBottom: 8 }}>APPROVAL REQUIRED</div>
            <div style={{ fontSize: 13, lineHeight: 1.45, marginBottom: 12, overflowWrap: "anywhere" }}>
              The agent is waiting for permission to run <code style={{ color: isLight ? "#92400e" : "#fde68a" }}>{pendingApproval.tool}</code>.
              <pre style={{ margin: "6px 0 0", whiteSpace: "pre-wrap", overflowWrap: "anywhere", font: "inherit", color: isLight ? "#334155" : "#cbd5e1" }}>{JSON.stringify(pendingApproval.arguments, null, 2)}</pre>
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <button onClick={() => void resolveApproval(true)} style={{ padding: "8px 14px", borderRadius: 7, border: "1px solid #15803d", background: "#16a34a", color: "#fff", cursor: "pointer", fontWeight: 700 }}>
                Approve
              </button>
              <button onClick={() => void resolveApproval(false)} style={{ padding: "8px 14px", borderRadius: 7, border: "1px solid #dc2626", background: isLight ? "#fff" : "transparent", color: isLight ? "#b91c1c" : "#fca5a5", cursor: "pointer", fontWeight: 700 }}>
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
                    <div><strong>Access token</strong><span>Active · encrypted locally</span></div>
                    <div><strong>Token storage</strong><span>Device-only credentials</span></div>
                  </section>
                </>
              )}
            </div>
          )}
        <form
          className="workbench-composer"
          aria-label="Run composer"
          onSubmit={submitComposer}
          style={{ position: "relative", maxWidth: 960, width: "calc(100% - 48px)", margin: "0 auto 14px auto", boxSizing: "border-box", background: isLight ? "#ffffff" : "#202024", border: isLight ? "1px solid #cbd5e1" : "1px solid #27272a", borderRadius: 14, padding: "12px 14px" }}
        >
          <details
            className="run-scope"
            data-approval-required={pendingApproval ? "true" : "false"}
            ref={scopeDisclosure}
            onKeyDown={closeDisclosureOnEscape}
          >
            <summary
              className="run-scope-summary"
              aria-label={`Run scope: workspace ${workspaceName}, conversation ${conversationName}, configured execution target ${configuredTarget} (not model location), approval mode ${approvalMode}`}
            >
              <span className="run-scope-summary-content" aria-hidden="true">
                <span className="run-scope-intent">
                  <span className="run-scope-name">{workspaceName}</span>
                  {"\u00a0· "}
                  <span className="run-scope-name">{conversationName}</span>
                </span>
                <span className="run-scope-indicators">
                  <span className="run-scope-target" title="Configured execution target, not the model’s location">Execution: {configuredTarget}</span>
                  <span className="run-scope-mode">Approval: {approvalMode}</span>
                </span>
              </span>
            </summary>
            <div className="run-scope-panel" role="group" aria-label="Change run scope">
              <button className="run-scope-action" type="button" onClick={() => revealScopeTarget("workspace")}>Change workspace</button>
              <button className="run-scope-action" type="button" onClick={() => revealScopeTarget("conversation")}>Change conversation</button>
            </div>
          </details>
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
            placeholder="Describe the outcome you want…"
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
          <input
            ref={attachmentInput}
            type="file"
            multiple
            accept="image/png,image/jpeg,image/webp,image/gif,application/pdf,text/plain,text/markdown,text/csv,application/json,application/javascript,text/javascript,text/typescript,text/x-python,text/css,application/sql"
            onChange={(e) => { void addAttachments(e.target.files); e.currentTarget.value = ""; }}
            style={{ display: "none" }}
          />
          {attachments.length > 0 && (
            <div aria-label="Attached files" style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 8 }}>
              {attachments.map((file, index) => (
                <span key={`${file.name}-${index}`} style={{ display: "inline-flex", alignItems: "center", gap: 6, border: "1px solid #93c5fd", borderRadius: 999, padding: "4px 8px", background: isLight ? "#eff6ff" : "#172a46", color: isLight ? "#1e3a8a" : "#dbeafe", fontSize: 11 }}>
                  <span title={file.media_type}>{file.name}</span>
                  <button type="button" aria-label={`Remove ${file.name}`} onClick={() => setAttachments((current) => current.filter((_, i) => i !== index))} style={{ border: 0, background: "transparent", color: "inherit", cursor: "pointer", padding: 0 }}>×</button>
                </span>
              ))}
            </div>
          )}
          {attachmentError && <p role="alert" style={{ margin: "6px 0 0", fontSize: 12, color: isLight ? "#b91c1c" : "#fca5a5" }}>{attachmentError}</p>}
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 8, gap: 10, flexWrap: "wrap" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <button type="button" title="Attach files" aria-label="Attach files" onClick={() => attachmentInput.current?.click()} style={{ width: 28, height: 28, borderRadius: 999, border: "1px solid #334155", background: "#0f172a", color: "#cbd5e1", cursor: "pointer", fontSize: 14, display: "inline-flex", alignItems: "center", justifyContent: "center" }}>⌕</button>
              <button
                type="button"
                title="Capture browser screenshot"
                onClick={() => void callBrowserApi("/api/browser/screenshot", { full_page: false })}
                style={{ width: 28, height: 28, borderRadius: 999, border: "1px solid #334155", background: "#0f172a", color: "#cbd5e1", cursor: "pointer", fontSize: 12, display: "inline-flex", alignItems: "center", justifyContent: "center" }}
              >
                ⌖
              </button>

            </div>
            <div className="run-model-actions" style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0 }}>
              <details className="run-option-menu run-option-menu--grouped" title="Model and reasoning settings">
                <summary aria-label="Run settings" className="run-option-trigger"><span aria-hidden="true">▱</span><span>Model</span><strong>{selectedModel}</strong><span className="run-option-divider" aria-hidden="true" /> <span aria-hidden="true">◉</span><span>Reasoning</span><strong>{reasoningSupported ? (reasoningEffort === "auto" ? "Auto" : reasoningEffort[0].toUpperCase() + reasoningEffort.slice(1)) : "Not available"}</strong><span aria-hidden="true">⌄</span></summary>
                <div className="run-option-popover">
                  <div className="run-option-section-title">Model</div>
                  {[{ value: "", label: `Default model (${activeProject?.coding_model || settings?.coding_model || "auto"})`, tag: "", icon: "▱" }, { value: "auto", label: "Auto (by role)", tag: "", icon: "▱" }, ...(enabledModels && enabledModels.length > 0 ? availableModels.filter((m) => enabledModels.includes(m)) : availableModels).map((m) => {
                    const c = modelCapabilities[m];
                    const isImgOnly = Boolean(c?.image_generation && !c?.chat);
                    const isAudioOnly = Boolean(c?.audio_stt && !c?.chat);
                    const isVideo = /video|veo|sora|runway/i.test(m);
                    const tag = isImgOnly ? "Image" : isAudioOnly ? "Audio" : isVideo ? "Video" : c?.image_generation ? "Text · Image" : c?.vision ? "Text · Vision" : "Text";
                    const icon = isImgOnly ? "🖼" : isAudioOnly ? "🎙" : isVideo ? "🎬" : "▱";
                    return { value: m, label: m, tag, icon };
                  })].map((option) => (
                    <button key={option.value || "default"} type="button" className={workspaceModel === option.value ? "is-selected" : ""} onClick={() => { setWorkspaceModel(option.value); }}><span aria-hidden="true">{option.icon}</span><span style={{ flex: 1, textAlign: "left" }}>{option.label}</span>{option.tag && <span style={{ fontSize: 10, opacity: 0.75, padding: "1px 6px", borderRadius: 999, border: "1px solid currentColor" }}>{option.tag}</span>}{workspaceModel === option.value && <strong aria-label="Selected">✓</strong>}</button>
                  ))}
                  <div className="run-option-separator" />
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
                <>
                <button
                  type="button"
                  aria-label="Voice input"
                  onClick={async () => {
                    if (isListening && mediaRecorderRef.current) {
                      mediaRecorderRef.current.stop();
                      setIsListening(false);
                      return;
                    }
                    try {
                      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
                      const recorder = new MediaRecorder(stream);
                      const chunks: BlobPart[] = [];
                      recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
                      recorder.onstop = async () => {
                        stream.getTracks().forEach((t) => t.stop());
                        const form = new FormData();
                        form.append("file", new Blob(chunks, { type: "audio/webm" }), "recording.webm");
                        try {
                          const res = await fetch(`${API_BASE}/api/audio/transcribe`, { method: "POST", body: form });
                          if (res.ok) {
                            const data = (await res.json()) as { text?: string };
                            if (data.text) updateGoal((latestGoal.current ? `${latestGoal.current} ` : "") + data.text);
                          }
                        } catch {}
                      };
                      mediaRecorderRef.current = recorder;
                      recorder.start();
                      setIsListening(true);
                    } catch {}
                  }}
                  style={{
                    background: isListening ? "rgba(59,130,246,0.2)" : "transparent",
                    color: isListening ? "#60a5fa" : "#cbd5e1",
                    border: "1px solid #334155",
                    borderRadius: 8,
                    padding: "5px 8px",
                    fontSize: 12,
                    cursor: "pointer",
                  }}
                  title="Voice input (Mic)"
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <rect x="9" y="2" width="6" height="11" rx="3" />
                    <path d="M5 10a7 7 0 0 0 14 0" />
                    <line x1="12" y1="17" x2="12" y2="21" />
                  </svg>
                </button>
                <button
                  type="submit"
                  aria-label={isSubmitting ? "Starting run" : isRunActive ? "Queue message" : "Run Agent"}
                  title={isSubmitting ? "Waiting for the run request" : isRunActive ? "Queue message" : "Send"}
                  disabled={isSubmitting || !goal.trim()}
                  style={{ minHeight: 32, padding: "5px 12px", borderRadius: 8, border: "none", background: goal.trim() ? "#2563eb" : "#334155", color: "#fff", cursor: isSubmitting || !goal.trim() ? "default" : "pointer", fontWeight: 700, fontSize: 12, display: "inline-flex", alignItems: "center", justifyContent: "center" }}
                >
                  {isSubmitting ? "Starting…" : isRunActive ? "Queue message" : "Run agent"}
                </button>
                </>
              )}
            </div>
          </div>
          {submissionMessage && <p role="alert" style={{ fontSize: 12, color: "#fca5a5" }}>{submissionMessage}</p>}
          {imageGenerationError && <p role="alert" style={{ fontSize: 12, color: "#fca5a5" }}>{imageGenerationError}</p>}
          {currentStop?.phase === "failed" && <p role="alert" style={{ fontSize: 12, color: "#fca5a5" }}>{currentStop.message}</p>}
          {queuedHere > 0 && <p role="status" style={{ fontSize: 12, color: "#cbd5e1" }}>
            {queuedHere} {queuedHere === 1 ? "message" : "messages"} queued as drafts. Not sent.
          </p>}
        </form>
      </main>

      {/* The same control occupies the reserved top-right slot in both layouts. */}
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
      >
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
          <rect x="1.5" y="2.5" width="13" height="11" rx="2" />
          <line x1="10.5" y1="2.5" x2="10.5" y2="13.5" />
        </svg>
      </button>}

      {newConversationOpen && (
        <div className="settings-overlay" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setNewConversationOpen(false); }}>
          <section role="dialog" aria-modal="true" aria-labelledby="new-conversation-heading" style={{ width: "min(460px, calc(100vw - 32px))", padding: 24, borderRadius: 16, background: isLight ? "#ffffff" : "#111827", border: `1px solid ${isLight ? "#bfdbfe" : "#334155"}`, boxShadow: "0 24px 60px rgba(15,23,42,.24)" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "start", gap: 12 }}>
              <div><h2 id="new-conversation-heading" style={{ margin: 0, fontSize: 22 }}>New conversation</h2><p style={{ margin: "6px 0 18px", color: isLight ? "#64748b" : "#94a3b8", fontSize: 13 }}>Choose a name and inherit the current workspace context.</p></div>
              <button type="button" aria-label="Close new conversation" onClick={() => setNewConversationOpen(false)} style={{ fontSize: 20, padding: "2px 9px", borderRadius: 8, cursor: "pointer" }}>×</button>
            </div>
            <label style={{ display: "grid", gap: 6, fontSize: 12, color: isLight ? "#334155" : "#cbd5e1" }}>Conversation name<input autoFocus value={newConversationName} onChange={(event) => setNewConversationName(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") void createSession(); }} placeholder="e.g. Investigate API timeouts" style={{ ...inputStyle, fontSize: 14 }} /></label>
            <div style={{ display: "grid", gap: 8, marginTop: 14, padding: 12, borderRadius: 10, background: isLight ? "#eff6ff" : "#172a46", border: `1px solid ${isLight ? "#bfdbfe" : "#3b5d8d"}`, fontSize: 12, color: isLight ? "#334155" : "#cbd5e1" }}>
              <div><strong>Workspace:</strong> {workspaceName}</div>
              <div><strong>Project:</strong> {activeProject?.name || "Default workspace"}</div>
              <div><strong>Execution:</strong> {configuredTarget}</div>
              <span style={{ color: isLight ? "#475569" : "#94a3b8" }}>The conversation inherits project and runtime settings. You can change them later.</span>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 20 }}><button type="button" onClick={() => setNewConversationOpen(false)} style={{ padding: "9px 14px", borderRadius: 8, cursor: "pointer" }}>Cancel</button><button type="button" disabled={!newConversationName.trim()} onClick={() => void createSession()} style={{ padding: "9px 16px", borderRadius: 8, border: 0, background: "#2563eb", color: "#fff", cursor: newConversationName.trim() ? "pointer" : "default", opacity: newConversationName.trim() ? 1 : .5, fontWeight: 700 }}>Create conversation</button></div>
          </section>
        </div>
      )}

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
              {[["settings-general", "General", "⚙"], ["settings-providers", "Providers", "♆"], ["settings-models", "Models", "▱"], ["settings-runtime", "Runtime", "▷"], ["settings-account", "Account", "♙"]].map(([id, label, icon]) => <button key={id} type="button" onClick={() => { setSettingsSection(label.toLowerCase() as typeof settingsSection); document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" }); }} style={{ flex: "0 0 auto", display: "inline-flex", alignItems: "center", gap: 6, border: `1px solid ${settingsSection === label.toLowerCase() ? "#93c5fd" : "#cbd5e1"}`, borderRadius: 999, padding: "7px 12px", background: settingsSection === label.toLowerCase() ? "#dbeafe" : "#eef2f7", color: settingsSection === label.toLowerCase() ? "#1d4ed8" : "#334155", cursor: "pointer", fontSize: 12, transition: "background .15s ease, border-color .15s ease, color .15s ease" }}><span aria-hidden="true" style={{ fontSize: 14, lineHeight: 1 }}>{icon}</span>{label}</button>)}
            </nav>
            <div className="settings-content">{settingsSection === "general" && <UiBuildInfo build={uiBuild} />}
        {settings && (
          <div className="settings-fields" data-settings-section={settingsSection}>
            <div className="settings-section-intro">
              <h3>{settingsSection === "general" ? "General" : settingsSection === "providers" ? "Providers" : settingsSection === "models" ? "Models" : settingsSection === "runtime" ? "Runtime" : "Account"}</h3>
              <p>{settingsSection === "general" ? "Configure how the Agent Harness works for your workspace." : settingsSection === "providers" ? "Connect and manage AI providers and MCP access for your agent harness." : settingsSection === "models" ? "Choose defaults for different tasks and manage enabled models." : settingsSection === "runtime" ? "Configure where agents execute, including timeouts and approval behavior." : "Manage your Trussium account, plan, and security settings."}</p>
            </div>
            {settingsSection === "general" && <>
            <h3 id="settings-general" className="settings-section-title">Workspace & connections</h3>
            <label className="settings-general-field">TRUSSIUM_URL<input value={settings.trussium_url} onChange={(e) => setSettings({ ...settings, trussium_url: e.target.value })} style={{ ...inputStyle, fontSize: 12 }} /></label>
            <label className="settings-general-field" style={{ fontSize: 11 }}>MCP_SANDBOX_URL<input value={settings.mcp_sandbox_url} onChange={(e) => setSettings({ ...settings, mcp_sandbox_url: e.target.value })} style={{ ...inputStyle, fontSize: 12 }} /></label>
            </>}
            {settingsSection === "providers" && <>
            <h3 id="settings-providers" className="settings-section-title">Provider credentials</h3>
            <label className="settings-provider-field">MCP_SANDBOX_TOKEN<input type="password" value={settings.mcp_sandbox_token} onChange={(e) => setSettings({ ...settings, mcp_sandbox_token: e.target.value })} style={{ ...inputStyle, fontSize: 12 }} /></label>
            <label className="settings-provider-field" style={{ fontSize: 11 }}>GEMINI_API_KEY (BYO)<input type="password" placeholder="AIza..." value={settings.gemini_api_key || ""} onChange={(e) => setSettings({ ...settings, gemini_api_key: e.target.value })} style={{ ...inputStyle, fontSize: 12 }} /></label>
            <label className="settings-provider-field" style={{ fontSize: 11 }}>OPENAI_API_KEY (BYO)<input type="password" placeholder="sk-..." value={settings.openai_api_key || ""} onChange={(e) => setSettings({ ...settings, openai_api_key: e.target.value })} style={{ ...inputStyle, fontSize: 12 }} /></label>
            <label className="settings-provider-field" style={{ fontSize: 11 }}>ANTHROPIC_API_KEY (BYO)<input type="password" placeholder="sk-ant-..." value={settings.anthropic_api_key || ""} onChange={(e) => setSettings({ ...settings, anthropic_api_key: e.target.value })} style={{ ...inputStyle, fontSize: 12 }} /></label>
            <label className="settings-provider-field" style={{ fontSize: 11 }}>CF_ACCOUNT_ID (Cloudflare Workers AI)<input type="text" placeholder="32-char account ID" value={settings.cf_account_id || ""} onChange={(e) => setSettings({ ...settings, cf_account_id: e.target.value })} style={{ ...inputStyle, fontSize: 12 }} /></label>
            <label className="settings-provider-field" style={{ fontSize: 11 }}>CF_API_TOKEN (Cloudflare Workers AI)<input type="password" placeholder="Cloudflare API token" value={settings.cf_api_token || ""} onChange={(e) => setSettings({ ...settings, cf_api_token: e.target.value })} style={{ ...inputStyle, fontSize: 12 }} /></label>
            <label className="settings-provider-field" style={{ fontSize: 11 }}>HF_TOKEN (Hugging Face Image Gen)<input type="password" placeholder="hf_..." value={settings.hf_token || ""} onChange={(e) => setSettings({ ...settings, hf_token: e.target.value })} style={{ ...inputStyle, fontSize: 12 }} /></label>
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
          </div>
        )}
          {settingsSection === "providers" && <div className="settings-provider-cards" aria-label="AI providers">
            {[['Gemini', 'Google Gemini models for coding, chat, and vision.'], ['OpenAI', 'OpenAI GPT models for general and coding tasks.'], ['Anthropic', 'Claude models for analysis and long context.'], ['Cloudflare Workers AI', 'Free daily image generation (@cf/black-forest-labs/flux-1-schnell, 10k Neurons/day).'], ['Hugging Face', 'Free serverless image generation via FLUX.1-schnell (HF_TOKEN).']].map(([name, description]) => <section key={name} className={`settings-provider-card${enabledProviders[name] ? "" : " is-disabled"}`}><div><strong>{name}</strong><input type="checkbox" checked={Boolean(enabledProviders[name])} onChange={(e) => { const next = { ...enabledProviders, [name]: e.target.checked }; setEnabledProviders(next); localStorage.setItem("trussium_enabled_providers", JSON.stringify(next)); }} aria-label={`Enable ${name}`} /></div><p>{description}</p><button type="button" onClick={() => setConfiguredProvider(configuredProvider === name ? null : name)} aria-expanded={configuredProvider === name}>Configure</button>{configuredProvider === name && (name === "Cloudflare Workers AI" ? <><label className="settings-provider-config">CF_ACCOUNT_ID<input type="text" placeholder="32-char account ID" value={settings?.cf_account_id || ""} onChange={(e) => { if (settings) setSettings({ ...settings, cf_account_id: e.target.value }); }} /></label><label className="settings-provider-config">CF_API_TOKEN<input type="password" placeholder="Cloudflare API token" value={settings?.cf_api_token || ""} onChange={(e) => { if (settings) setSettings({ ...settings, cf_api_token: e.target.value }); }} /></label></> : <label className="settings-provider-config">{name === "Hugging Face" ? "HF_TOKEN" : `${name} API key`}<input type="password" placeholder={name === "Hugging Face" ? "hf_..." : `${name} API key`} value={name === "Gemini" ? (settings?.gemini_api_key || "") : name === "OpenAI" ? (settings?.openai_api_key || "") : name === "Anthropic" ? (settings?.anthropic_api_key || "") : (settings?.hf_token || "")} onChange={(e) => { if (!settings) return; const key = name === "Gemini" ? "gemini_api_key" : name === "OpenAI" ? "openai_api_key" : name === "Anthropic" ? "anthropic_api_key" : "hf_token"; setSettings({ ...settings, [key]: e.target.value }); }} /></label>)}</section>)}
          </div>}
          {settingsSection === "runtime" && <div className="settings-runtime-cards" aria-label="Execution targets">
            {[['Local', 'Run the agent harness on this machine.', 'Ready'], ['Cloud API', 'Execute agents through the hosted Trussium API.', 'Connected'], ['Hosted MCP', 'Use the protected hosted Model Context Protocol service.', 'Available']].map(([name, description, status], index) => <section key={name} className={`settings-runtime-card${index === 0 ? ' is-selected' : ''}`}><div className="settings-runtime-card__header"><strong>{name}</strong><span>{status}</span></div><p>{description}</p>{index > 0 && <input aria-label={`${name} endpoint`} value={index === 1 ? settings!.trussium_url : settings!.mcp_sandbox_url} onChange={(e) => setSettings({ ...settings!, ...(index === 1 ? { trussium_url: e.target.value } : { mcp_sandbox_url: e.target.value }) })} />}</section>)}
            <div className="settings-runtime-options"><label>Execution timeout<input type="number" defaultValue={300} min={1} /></label><label>Approval mode<select value={settings!.approval_mode} onChange={(e) => setSettings({ ...settings!, approval_mode: e.target.value })}><option value="prompt">Ask before running</option><option value="auto">Automatic</option><option value="deny_side_effects">Deny side effects</option></select></label></div>
          </div>}
          {settingsSection === "models" && <section className="settings-models-list" aria-label="Enabled models">
            <div className="settings-models-list__header"><div><h4>Enabled models</h4><p>Models available to the harness, in priority order.</p></div><button type="button">＋ Enable model</button></div>
            {availableModels.filter((model) => model && model !== "auto").map((model) => { const isEnabled = enabledModels ? enabledModels.includes(model) : true; const caps = modelCapabilities[model] || {}; const canGenerate = Boolean(caps.image_generation); const isStt = Boolean(caps.audio_stt); const isImageOnly = canGenerate && caps.chat === false; const capLabel = isImageOnly ? "Image generation" : isStt ? "Speech-to-Text (STT)" : `Chat · Code · Vision${canGenerate ? " · Image generation" : ""}`; const providerLabel = caps.provider || (model.startsWith("@cf/") ? "Cloudflare Workers AI" : "Trussium provider"); return <div className={`settings-model-row${isEnabled ? "" : " is-disabled"}`} key={model}><span className="settings-model-grip">⠿</span><strong>{model}</strong><span className="settings-model-provider">{providerLabel}</span><span className="settings-model-capability">{capLabel}</span><button type="button" onClick={() => { const current = enabledModels || availableModels.filter((candidate) => candidate && candidate !== "auto"); const next = isEnabled ? current.filter((candidate) => candidate !== model) : [...current, model]; setEnabledModels(next); localStorage.setItem("trussium_enabled_models", JSON.stringify(next)); }} className="settings-model-toggle">{isEnabled ? "✓ Enabled" : "Enable"}</button><button type="button" aria-label={`More actions for ${model}`}>•••</button></div>; })}
          </section>}
          {settingsSection === "general" && <section className="settings-general-cards" aria-label="General workspace settings">
            <div className="settings-general-card"><div><strong>Workspace</strong><span>Active harness workspace</span></div><input value={activeProject?.name || "Default workspace"} readOnly /></div>
            <div className="settings-general-card"><div><strong>MCP connection</strong><span>Connect to an external Model Context Protocol server.</span></div><input value={settings!.mcp_sandbox_url} onChange={(e) => setSettings({ ...settings!, mcp_sandbox_url: e.target.value })} aria-label="MCP URL" /><div className="settings-card-status">● Connected</div></div>
            <div className="settings-general-card"><div><strong>Local runtime</strong><span>Run agents on your local runtime environment.</span></div><input value="/usr/local/trussium-runtime" readOnly aria-label="Runtime path" /><div className="settings-card-status">● Ready</div></div>
            <div className="settings-general-card" aria-label="Desktop downloads"><div><strong>Desktop downloads</strong><span>Always-current installers from the latest published release.</span></div><div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}><a href="https://github.com/trussiumhq/trussium-agent-harness/releases/latest/download/Trussium-Agent-Harness-macos-universal.dmg" target="_blank" rel="noreferrer">macOS</a><a href="https://github.com/trussiumhq/trussium-agent-harness/releases/latest/download/Trussium-Agent-Harness-windows-x64.msi" target="_blank" rel="noreferrer">Windows</a><a href="https://github.com/trussiumhq/trussium-agent-harness/releases/latest/download/Trussium-Agent-Harness-linux-x64.AppImage" target="_blank" rel="noreferrer">Linux</a></div></div>
          </section>}
          {settingsSection === "account" && <section className="settings-account-page" aria-label="Account settings">
            <div className="settings-account-hero"><div><h3>Trussium Cloud account</h3><p>Manage identity, plan access, and local session security.</p></div>{authStatus.signed_in ? <span className="settings-status-good">● Signed in</span> : <span className="settings-status-warn">● {authStatus.auth_error === "expired" ? "Session expired" : "Signed out"}</span>}</div>
            {!authStatus.signed_in && <section className="settings-account-card" aria-label="Cloud sign-in recovery">
              <h4>Cloud session</h4>
              <p className="settings-muted">Your cloud session needs to be refreshed before hosted runs can start.</p>
              {authStatus.auth_error === "expired" && <p role="alert" className="settings-muted">Your cloud session expired. Sign in again to continue.</p>}
              <button type="button" onClick={() => {
                const callback = `${window.location.origin}/api/auth/callback`;
                window.open(`https://trussiumhq.com/?cli_callback=${encodeURIComponent(callback)}`, "_blank");
                let attempts = 0;
                const timer = window.setInterval(async () => {
                  attempts += 1;
                  try {
                    const res = await fetch(`${API_BASE}/api/auth/status`);
                    if (res.ok) {
                      const next = await res.json();
                      setAuthStatus(next);
                      if (next?.signed_in || attempts >= 40) window.clearInterval(timer);
                    }
                  } catch {
                    if (attempts >= 40) window.clearInterval(timer);
                  }
                }, 1500);
              }}>Sign in with Browser</button>
            </section>}
            <div className="settings-account-grid">
              <article className="settings-account-card"><h4>Profile</h4><p className="settings-muted">tim@trussiumhq.com</p><button type="button">Manage profile</button></article>
              <article className="settings-account-card"><h4>Plan & usage</h4><p className="settings-muted">Free plan · Usage limits apply</p><button type="button">View usage</button></article>
              <article className="settings-account-card"><h4>Session security</h4><p className="settings-muted">Local tokens are encrypted in browser storage.</p><button type="button">Sign out all sessions</button></article>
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
        style={{ background: "#111113", borderLeft: "1px solid #27272a", padding: "0 12px 12px", height: "100vh", boxSizing: "border-box", overflowY: "auto" }}
      >
        <div className="workbench-browser-header">
          <strong>Internal Browser</strong>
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
        <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>
          <input
            value={browserUrl}
            onChange={(e) => setBrowserUrl(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void callBrowserApi("/api/browser/navigate", { url: browserUrl });
            }}
            placeholder="https://example.com"
            style={{ ...inputStyle, flex: 1, fontSize: 12 }}
          />
          <button onClick={() => void callBrowserApi("/api/browser/navigate", { url: browserUrl })} disabled={browserLoading} style={{ padding: "6px 10px", borderRadius: 8, border: "none", background: "#2563eb", color: "#fff", cursor: "pointer", fontSize: 12 }}>
            Go
          </button>
        </div>
        <nav aria-label="Browser inspector sections" style={{ display: "flex", gap: 4, borderBottom: `1px solid ${isLight ? "#dbe5f1" : "#334155"}`, marginBottom: 10 }}>
          {["Current", "History", "Artifacts"].map((section, index) => <button key={section} type="button" aria-current={index === 0 ? "page" : undefined} style={{ flex: 1, padding: "7px 4px", border: 0, borderBottom: index === 0 ? "2px solid #2563eb" : "2px solid transparent", background: "transparent", color: index === 0 ? (isLight ? "#1d4ed8" : "#93c5fd") : (isLight ? "#64748b" : "#94a3b8"), fontSize: 11, cursor: "pointer" }}>{section}</button>)}
        </nav>
        {browserError && <div style={{ fontSize: 11, color: "#f87171", marginBottom: 6 }}>{browserError}</div>}
        {previewSrc ? (
          <div>
            <img
              src={previewSrc}
              alt="Live agent viewport"
              onClick={(e) => void handleViewportClick(e)}
              title="Click anywhere on the viewport to click in the browser"
              style={{ width: "100%", borderRadius: 8, border: "1px solid #334155", cursor: "crosshair", display: "block" }}
            />
            <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
              <input
                value={browserTypeText}
                onChange={(e) => setBrowserTypeText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void callBrowserApi("/api/browser/type", { text: browserTypeText });
                }}
                placeholder="Type text..."
                style={{ ...inputStyle, flex: 1, fontSize: 12 }}
              />
              <button onClick={() => void callBrowserApi("/api/browser/type", { text: browserTypeText })} style={{ padding: "6px 10px", borderRadius: 8, border: "1px solid #475569", background: "#0f172a", color: "#e2e8f0", fontSize: 12, cursor: "pointer" }}>
                Send
              </button>
            </div>
          </div>
        ) : (
          <div style={{ display: "grid", gap: 10 }}>
            <div style={{ padding: 14, borderRadius: 10, border: `1px solid ${isLight ? "#bfdbfe" : "#3b5d8d"}`, background: isLight ? "#f4f8ff" : "#172a46" }}>
              <strong style={{ display: "block", marginBottom: 4, color: isLight ? "#0f172a" : "#e2e8f0" }}>Browser workspace</strong>
              <span style={{ fontSize: 12, color: isLight ? "#64748b" : "#94a3b8" }}>Enter a URL above and click Go, or run a browser goal.</span>
            </div>
            <div style={{ padding: 12, borderRadius: 10, border: `1px solid ${isLight ? "#dbe5f1" : "#334155"}`, background: isLight ? "#fbfdff" : "#172033", fontSize: 11 }}>
              <strong style={{ display: "block", marginBottom: 6 }}>Page info</strong>
              <div style={{ display: "grid", gridTemplateColumns: "70px 1fr", gap: 5, color: isLight ? "#64748b" : "#94a3b8" }}><span>Status</span><span>Ready</span><span>URL</span><span>Not loaded</span></div>
            </div>
          </div>
        )}
      </aside>}
    </div>
  );
}
