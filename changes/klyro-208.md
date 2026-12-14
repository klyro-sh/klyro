---
type: fix
---
An idle session no longer shows as quiet, or gets reported as maybe hung, after Claude Code compacts it or its transcript file is touched. Klyro now reads when the transcript last recorded real work, and a compaction keeps the session's earlier state.
