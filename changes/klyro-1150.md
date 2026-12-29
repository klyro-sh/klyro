---
type: feature
---
You can let a pull request of the daily triage merge without Klyro's own security scan and code review: turn off `selfImprovement.qualityGate`, under Daily triage in Settings. It is on by default. Off, nothing of Klyro scans it for a secret or reviews it; GitHub's approval and checks stay needed. The merge question says so, and a merge without a passed result leaves a comment. With `selfImprovement.autoMerge` on, one in which nothing asks then merges with no question. Take the key out of the config before going back to an older Klyro, which refuses it.
