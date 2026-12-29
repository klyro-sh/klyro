---
type: change
---
`.klyro/proof.json` takes an optional `notTests`: a list of globs for files that are no tests although `tests` matches them, such as suites your test command leaves out. Each entry can stand on a line of its own, so pull requests that add one seldom conflict. Settings without it work as before. Klyro's own repository uses it now.
