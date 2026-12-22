---
type: fix
---
`klyro overlaps` and the runner now find a file a brief names inside a command in inline code, such as `rg x web/src/a.tsx`, and `klyro overlaps --ticket` says when a brief names no file at all instead of only "No overlaps.", so a brief that writes its files as plain text is caught before two tickets change the same file.
