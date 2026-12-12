---
type: fix
---
The `scenarioBeforeMerge` track switch now works. With it on, the clerk merges a PR whose brief has a `## Scenario` only after that scenario passed on the PR's latest commit. The worker has a fresh helper run the steps and records each result in the PR as the `klyro/scenario` status. A brief without a scenario merges as before, and a new or revised one must number its steps. The switch stays off by default, and turning it off on the Settings page asks for your passkey once you have one. Running workers learn this when they restart.
