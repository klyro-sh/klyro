---
type: change
---
Managers now compact their conversation at 50% of the context window instead of Claude Code's default, so they keep more detail. Workers and the daily triage start with Claude Code's Remote Control off, so they no longer show up on your phone and in claude.ai. Change either per role on the Settings page, or with `klyro role set <role> autoCompactPercent <1-100|claude|default>` and `klyro role set <role> remoteControl <off|owner|default>`. It applies to sessions started afterwards.
