---
type: fix
---
`klyro check scan` and `klyro check report` no longer let a checkout's git config start a program outside the worker's sandbox, in their own git calls or in the scanners'. Both now work only in a ticket's worktree made by Klyro; any other checkout, also one named with `--dir`, is refused. They fetch over HTTPS with the GitHub CLI's sign-in.
