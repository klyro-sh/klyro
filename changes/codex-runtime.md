---
type: feature
---
Codex CLI can now give the decision inbox's second opinion, the blind pick. Add a `codex` runtime, set `inbox.blindPickRuntime` and run `klyro doctor`, which checks the CLI, its sign-in and its file isolation. Managers, workers, the triage and helpers do not run on Codex: Klyro refuses to start them there. Claude Code stays the default. Every session is now also denied Codex's sign-in file, and no longer inherits `CODEX_*` variables. If you set `CODEX_HOME`, run `klyro install` again.
