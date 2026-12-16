---
type: fix
---

The checks App is optional per repo. On a track repo where the App is not installed, `klyro check report` sets the owner's status as it would without the App, and `klyro doctor`'s `checks app` check stays ok and names that repo, instead of failing. A suspended installation or one without Checks: Read and write still fails.
