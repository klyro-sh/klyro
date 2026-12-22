---
type: fix
---
Klyro removes the worktree of a finished ticket whose worker had rebased its branch. Before, it took the old copies of the rebased commits for unsaved work and kept the worktree for good. Flutter's `.dart_tool` folders no longer keep a worktree either; if you set `janitor.disposableIgnored` yourself, add `.dart_tool` to it.
