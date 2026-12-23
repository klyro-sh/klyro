---
type: feature
---
A worker can read the review threads of a pull request with `klyro change threads`, and answer and resolve threads on its ticket's own open pull request with `klyro change reply` and `klyro change resolve`. All three use your sign-in outside the worker's sandbox. The two writes act only on a pull request you opened from the worker's branch. A reply that looks like it holds a token, posts a ticket's result or accepts a review finding is refused.
