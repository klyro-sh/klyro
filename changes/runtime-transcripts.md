---
type: change
---
Klyro now reads session transcripts through each role's AI runtime. Nothing changes with Claude Code: the cost reports, the session watch, the folder-trust check and restore work as before. A role on a runtime that reports no token usage now shows its spend as "unknown" in `klyro stats --cost` and the scorecard, never as 0.
