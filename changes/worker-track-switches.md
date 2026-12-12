---
type: fix
---
Workers can read their track's switches again: the sandbox blocked `klyro track list`, so a worker had to guess whether the scenario check or the quality gate was on. Workers already running need a restart to get this.

The branch protection warning now says what closes the gap it found. If you keep a bypass on purpose, add the repo to the new `github.acceptedBypass` setting and the warning goes away; missing rules still warn.
