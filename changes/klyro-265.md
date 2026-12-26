---
type: feature
---
You can now let workers run on Codex CLI: `klyro config set sessions.worker.runtime cx`, where `cx` is a runtime of the kind `codex`. This is a preview: it is written from Codex's source, and no real Codex has run a worker. It needs Codex 0.180.0, a second sign-in and the sandbox on, and what the worker reads goes to your Codex provider; docs/runtimes/codex.md says how. Before a worker starts there, Klyro checks that your Codex refuses a host off the allowed list. `klyro doctor` names writable folders that stay closed there. The manager and the triage stay on Claude Code. Nothing changes if you do not set it.
