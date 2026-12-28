---
type: feature
---
You can let Klyro merge the daily triage's pull requests by itself: turn on `selfImprovement.autoMerge`, under Daily triage in Settings. It is off by default, and then nothing changes. With it on, Klyro still asks about sensitive files, the code that decides these merges, new dependencies and the label `klyro:ask-before-merge`, and each merge leaves a comment. With auto update on the `branch` channel, your machine then runs that code unseen. Klyro sessions may no longer set this key, `selfImprovement.repo`, `sensitivePaths` or `github.checksApp`.
