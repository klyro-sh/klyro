---
type: feature
---
A worker can re-run the failed CI of its ticket's own open pull request with `klyro change rerun`, and comment on that pull request with `klyro change comment`. Both use your sign-in outside the worker's sandbox and act only on a pull request you opened from the worker's branch. Each CI run is re-run at most 3 times; after that the worker asks its manager. A comment that looks like it holds a token, posts a ticket's result or accepts a review finding is refused.
