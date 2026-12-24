# Harness agent engineering

This note describes the Harness design against six practical agent-engineering
areas. It separates behavior implemented today from work that still needs
design or validation.

## 1. Agent loop

The Harness runs a bounded observe, decide, act, and verify loop. Each model
turn can request tools; the Harness validates and dispatches those requests,
records run events, and returns observed results to the model. Runs have a
configured step limit and support pause, cancellation, approval, and explicit
failure states. Requests for specific operations such as workspace information
are checked against the actual tool result before the Harness reports success.

Subagents are supported for focused coding, browser, and vision work. The model
can request several in one turn; up to four run concurrently, and additional
delegations queue. Each child gets a separate conversation context, a bounded
step count (at most 20), a selected role/model, and an optional tool allowlist.
Children cannot recursively create more subagents. An explicit empty allowlist
means the child gets no tools. Parent and child events retain run and child
identifiers for attribution.

## 2. Context management

Project instructions, guardrails, lessons, folders, and user-maintained project
memory are added to the run prompt. Conversation history is reused between
turns. Compact-model paths currently limit supplied history to the most recent
six entries; other paths pass the available history through. Subagents receive
their own task prompt rather than the parent's full transcript.

The Harness reports model/context-limit information when available, but it does
not yet perform reliable token-budget-based selection, summarization, or
compaction across all providers. Very long sessions and large project memory
can therefore exceed a provider's context window. Before introducing automatic
memory writes, add provenance, user review/edit controls, and a clear distinction
between durable project facts and temporary run notes.

## 3. Tools

The Harness obtains tools from the selected MCP Sandbox and selects a narrower
set based on the request. Missing requested capabilities produce an explicit
failure before execution. Tool calls are recorded with their arguments and
results subject to the existing redaction rules. Browser, desktop, filesystem,
and command tools remain capabilities of the selected worker, not implicit
Harness privileges.

Subagents receive role-scoped tools, further narrowed by `allowed_tools` when
provided. Validate tool schemas and enforce the same worker-side allowlist and
workspace boundary for every child call. A model's tool request alone is never
evidence that the operation succeeded.

## 4. Memory

SQLite persists projects, sessions, runs, settings, and user-editable project
memory. Repository `AGENTS.md` and Harness surface files can contribute
instructions, guardrails, and lessons. This is useful durable context, but it
is not yet an automatically curated agent memory system. Keep durable memory
user-controlled and scoped to its project; do not silently promote credentials,
private data, or unverified model claims into it.

## 5. Permissions

The Harness applies approval modes to side-effecting tools and records approval
outcomes. Fleet actions are bound to an explicitly selected node; remote
mutations require node approval even where local policy allows automatic
execution. Sandbox credentials, tool allowlists, workspace restrictions, and
fail-closed worker behavior are separate enforcement layers. Subagents share
the run's approval/checkpoint machinery and cannot expand their tool set beyond
their effective allowlist.

Continue to treat model output and discovered nodes as untrusted. Any future
per-tool or per-subagent permission UI should show the target, action, and
scope, and should not silently broaden a saved policy.

## 6. Verification

The Harness distinguishes a tool request from a verified result, emits step and
tool events, and records run completion/failure. Focused tests cover concurrent
subagent dispatch, event attribution, step limits, cancellation, and tool
allowlists. CI also exercises local and two-node fleet flows.

Verification quality still depends on the task and available tools. A generic
assistant answer is not proof that a change works. For coding tasks, the agent
should run relevant checks and report their exact outcome; for computer use,
inspect the resulting screen or application state. Future work should attach
verification evidence to the run summary and preserve the distinction between
checks requested, checks run, and checks passed.

## Recommended follow-up

1. Add provider-independent token budgeting and compaction with tests for
   history, project memory, and tool-result limits.
2. Add explicit aggregate concurrency and step/token budgets across simultaneous
   parent runs, not only the four-child per-turn pool.
3. Make verification evidence a first-class run result (command, target,
   status, and bounded output), and avoid reporting success when a required
   check did not run.
4. Add user-reviewed, provenance-bearing memory proposals rather than automatic
   promotion of arbitrary conversation content.
5. Keep delegated-tool tests for omitted, narrow, and empty allowlists and for
   side-effect approval on local and remote workers.
