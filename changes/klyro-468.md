---
type: change
---
Nothing changes in how Klyro runs. The checks that every code host must pass now also cover what Klyro writes: opening, editing, merging and commenting on a pull request, setting statuses, answering review threads and re-running CI. A new code host that repeats a write after a lost answer, or merges another commit than the one checked, now fails them.
