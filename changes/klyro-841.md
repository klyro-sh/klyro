---
type: feature
---
The clerk now follows the pull requests the daily triage opens in Klyro's repository. Once one is approved, green and past the security and code review gates, you get a question in the inbox, and the clerk merges it only on your passkey-signed "Merge it". "Hold it" keeps it open until a new push. A new push, a conflict or a change request takes the question back. For a triage pull request opened before this update, run `klyro triage follow <link>` once.
