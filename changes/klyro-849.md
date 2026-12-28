---
type: feature
---
You can let Klyro merge the daily triage's pull requests by itself: turn on `selfImprovement.autoMerge`, under Daily triage in Settings. It is off by default, and then nothing changes. With it on, Klyro still asks about sensitive files, a fixed list of its own code, new dependencies and the label `klyro:ask-before-merge`, and each merge leaves a comment. While auto update is on with the `branch` channel, the setting does nothing and Klyro keeps asking, since your machine would install that code unseen. Klyro sessions may no longer set this key, `selfImprovement.repo`, `sensitivePaths`, `github.checksApp`, `updates.auto` or `updates.channel`.
