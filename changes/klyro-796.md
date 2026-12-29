---
type: change
---
Pull requests should lose an answered merge question to a conflict less often. `AGENTS.md` now holds one sentence per line and one line per file in its repository map, and the cryptography policy lists each algorithm's files one per line, so two pull requests conflict there only when they change neighbouring lines. `./zuke reflow` puts the sentences of `AGENTS.md` right. `SPEC.md` follows in its own pull request.
