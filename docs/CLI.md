# Trussium terminal UI

The Python package includes a repository-aware terminal interface. It uses the
same harness service, sessions, model routing, MCP approval flow, and run event
stream as the web UI:

```bash
pip install trussium-agent-harness
trussium serve
cd path/to/repository
trussium chat
```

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
