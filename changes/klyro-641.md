---
type: feature
---
Klyro can now give a worker on Codex CLI its instructions: the rules, what is different on Codex, and the whole worker playbook, which Settings > Roles shows for a role set to Codex. Such a worker runs its reviewers with `klyro helper`, on Codex when you bound them nowhere else. A helper you bound nowhere sends no code to Codex unless the role that calls it is set to Codex. Workers still cannot run on Codex: that waits for a run with a real Codex.
