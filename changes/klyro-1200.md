---
type: feature
---
`klyro doctor` and System > Health have two new checks. Secret store says whether your stored secrets can be opened, and fails when they cannot, since Klyro then sends nothing to GitHub or Linear. Egress proxy says whether the proxy answers for each session that uses it, and whether the certificate of a session with secrets is valid and limited to that session's hosts. Each failure says what to do.
