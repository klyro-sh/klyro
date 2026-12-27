---
type: feature
---
You can now let workers run on Codex CLI: set `sessions.worker.runtime` to a runtime of the kind `codex` and turn `sessions.worker.allowPreviewRuntime` on. It is off by default, since this is a preview: no real Codex has run a worker or Klyro's hooks. It needs Codex 0.180.0, a second sign-in and the sandbox on, and what the worker reads goes to your Codex provider; docs/runtimes/codex.md says how. On a Mac no worker starts there while it could reach your GitHub sign-in in the Keychain. Nothing changes if you do not set it.
