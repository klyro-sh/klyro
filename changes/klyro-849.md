---
type: feature
---
You can let Klyro merge the daily triage's pull requests by itself: turn on `selfImprovement.autoMerge`, under Daily triage in Settings. It is off by default. Klyro still asks about sensitive files, a fixed list of its own code, new dependencies and the label `klyro:ask-before-merge`, in `klyro-sh/klyro` about all but changelog entries and spec, and about every one while auto update follows `branch`. Each merge leaves a comment. Klyro sessions may no longer set this key, `selfImprovement.repo`, `sensitivePaths`, `github.checksApp`, `updates.auto` or `updates.channel`.
