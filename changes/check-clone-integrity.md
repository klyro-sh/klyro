---
type: fix
---
`klyro check scan` and `klyro check report` now read commits from Klyro's own copy of the repo, fetched from GitHub, never from the worker's clone or worktree. Push before you scan: a commit GitHub does not have is refused. The first scan of a repo fetches it once into your state folder. A scenario report is refused while git is told to skip a file on disk.
