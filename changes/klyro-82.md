---
type: fix
---
The session guard no longer splits a command at an escaped `\;`, `\&` or `\|`, or at the `|` of a `>|` redirect. A force-push written as `git push origin x\;y --force`, or a write to `~/.npmrc` with `>|`, is now refused like its plain form, while `find … -exec … \;` still runs.
