---
type: change
---
Each AI runtime now says which session roles it can run, and Settings > Roles offers a role only those. Codex CLI is set up for workers alone: a manager or the triage will stay refused there, and so will a worker while the sandbox setting is off, which `klyro doctor` now reports as a failure for a worker set to Codex. Nothing you run today changes, and no session runs on Codex yet.
