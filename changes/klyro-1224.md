---
type: feature
---
With CVE Lite CLI installed, Klyro now keeps an SBOM, the list of packages, of the current code too: once a scan made one for a repo, the hourly job makes a new one whenever a lockfile changes on the repo's default branch. JavaScript lockfiles are read offline. A Python one is not read again: its packages come from the scan of the pull request that changed it, so this job sends no package name out. The job also removes SBOMs older than 30 days, but never the current one.
