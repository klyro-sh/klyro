---
type: fix
---
`klyro check scan` no longer fails semgrep on a file it could read only in part (a syntax its parser does not know). The file becomes a high finding instead, so `klyro/security` passes only once someone has read the PR's changes to it and recorded that. semgrep now gives each rule 180 seconds per file instead of 5, so a busy machine no longer fails the scan on large unchanged files. When semgrep still cannot scan a file, the scan says which rule failed, why, and what to do.
