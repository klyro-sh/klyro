---
type: change
---
Klyro's own dependencies are now pinned to exact versions. Every build checks their licences and download source, and CI also checks their registry signatures (a local build skips that check and says so). Dependabot proposes updates weekly, only for versions at least 7 days old.
