---
type: change
---
Klyro's own CI runs the macOS check on `main` only, so a pull request no longer waits for a scarce GitHub macOS runner. When a check fails or times out on `main`, CI opens an issue on Klyro's own track, or comments on the one still open, so a worker can fix it. A macOS job that never got a runner is not reported.
