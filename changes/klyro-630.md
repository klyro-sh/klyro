---
type: feature
---
Klyro can now build the command line and the settings file a worker needs to start, resume and be restored on Codex CLI. Workers still cannot run on Codex: the checks before each command are not connected yet. A repository with a Codex configuration of its own (`.codex/config.toml`, hooks, rules or agents) will be refused there. A role bound to a Codex runtime can now have an effort level: `low`, `medium`, `high` or `xhigh`.
