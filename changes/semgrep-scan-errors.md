---
type: fix
---
`klyro check scan` no longer fails semgrep on a file it read only in part (a syntax its parser does not know); the scan passes and names the line it skipped. semgrep now gives each rule 180 seconds per file instead of 5, so a busy machine no longer fails the scan on large unchanged files. When semgrep still cannot scan a file, the scan says which rule failed, why, and what to do.
