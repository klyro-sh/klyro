---
type: feature
---
New command `klyro helper <name>`: a session can run a read-only helper agent, such as the brief reviewer, as its own process on a runtime you choose with `--runtime`, and get its reply back. The helper reads only inside its session's folder, never your credentials, and never falls back to another runtime. Nothing uses it by itself yet; a later update lets you bind a helper to a runtime.
