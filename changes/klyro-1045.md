---
type: change
---
Codex's short-lived files are now in Klyro's state folder, in `run/`, like Klyro's others, so a snapshot leaves them out. Two rare things change: when Klyro cannot make such a folder, a Codex ask or a run on a local model gives that as its reason, and a folder that cannot be removed no longer turns a good result into a failure.
