---
type: feature
---
The daily triage now runs Klyro's security and code review on the pull requests it opens in Klyro's repository, as a worker does on a ticket's, and marks one ready only once both passed. `klyro check scan` and `klyro check report` take such a pull request with `--change <change>`; you can run them yourself for one the triage recorded. Klyro does not merge these pull requests because of the results.
