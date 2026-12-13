---
type: feature
---
A worker now records its `klyro prove` result on the PR: `klyro check report --kind proof` sets a `klyro/proof` status and adds a Proof block under Security and review. Klyro checks the base, the changed files and any skip against GitHub's copy itself. The clerk does not require `klyro/proof` yet, so nothing new holds a merge.
