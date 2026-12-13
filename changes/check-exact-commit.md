---
type: fix
---
`klyro check scan` and `klyro check report` now judge exactly the commit they record. A scan stops and records nothing when the worktree moves to another commit or a tracked file changes while it runs; scan again then. Both read every commit's own content, also where the clone holds a git replacement for it. Scanner variables in your environment, such as `GITLEAKS_CONFIG`, no longer change a scan; `SEMGREP_APP_TOKEN` still works.
