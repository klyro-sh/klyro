---
type: feature
---
A worker can change the title and body of its ticket's own open pull request with `klyro change edit`, and take it out of draft with `klyro change ready`. Both find the pull request by the worker's branch, use your sign-in outside the worker's sandbox, and act only on a pull request you opened. `edit` keeps the quality reports already in the body. `ready` refuses a pull request that goes into another branch than the default one, or that does not close its ticket alone.
