---
type: fix
---
The command guard now reads heredocs the way the shell does. A command written after a heredoc opener on the same line, or hidden by something that only looks like a heredoc (a quoted `<<`, `<<<`, a `<<` in a comment or in arithmetic), is checked and refused like any other. Every command the guard refused before is still refused.
