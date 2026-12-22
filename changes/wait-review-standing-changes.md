---
type: fix
---
`klyro worker wait-review` now ends within about a minute when the AI review already asked for changes on the PR's head before the wait began. Before, it ignored that review and ran to its 30-minute timeout while the worker sat idle.
