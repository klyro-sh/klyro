---
type: feature
---
New setting `github.checksApp.id`: set it to your own Klyro GitHub App's id and the clerk also accepts that App's check runs for the security, review and proof gates. The App's newest run then decides alone, and runs from any other App or from GitHub Actions never count. Left unset, nothing changes. Changing it on the page needs your passkey. Set it only for an App whose private key lives outside GitHub Actions secrets: a workflow that a pull request can change must never reach it, or that workflow could post passing runs.
