---
type: feature
---
`klyro finding promote <id> --track <owner/repo#n>` turns a finding into a `klyro:new` ticket on a track of its repo, quoting its text safely; a retry reuses the issue it made. `klyro finding add` now refuses control and hidden characters in the text and the path.
