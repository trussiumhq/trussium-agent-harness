# Trussium terminal UI

The `trussium-agent-harness` package is published on PyPI. Install it with
Python 3.12 or newer, then start the service and terminal client:

```bash
python -m pip install --upgrade trussium-agent-harness
trussium serve
```

In another terminal, run `trussium chat` from the repository you want to work
in. For source installation, see the [README](../README.md#run-from-source).

The terminal client creates a persistent harness session, displays progress as
the run executes, asks for approval when a tool is requested, and prints the
assistant response when the run finishes. Each prompt includes the current
working directory, Git branch, and a compact `git status` snapshot so repository
tasks have useful context.

## Commands

Inside `trussium chat`:

- `/help` — show terminal commands.
- `/status` — show the current repository and Git status.
- `/model MODEL` — select a model for subsequent runs.
- `/exit` — leave the session.

The service must be running before `trussium chat`; it can use the local
runtime, Ollama, configured provider keys, or a cloud runtime according to the
harness Settings. The terminal UI does not bypass approval controls, and it
does not automatically commit, push, delete, or run destructive operations.

## Shared configuration

The CLI reads and writes the same `/api/settings` record used by the web UI.
Changes made in either interface are therefore visible to the other:

```bash
trussium config show
trussium config set coding_model gemini-3.5-flash-lite
trussium config set approval_mode prompt
trussium config set gemini_api_key   # prompts without echoing the key
```

Inside `trussium chat`, `/settings` displays the shared settings with secrets
redacted, and `/set KEY VALUE` updates them. API keys should be entered using
the interactive prompt rather than putting them in shell history.
