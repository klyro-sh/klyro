---
type: fix
---
`klyro change comments` now prints why the AI review keeps a finding that a worker contested. The review writes its reason into the finding's thread only the first time. When a later run keeps the finding for another reason, that reason stood only in a hidden part of the summary comment, so workers and managers took the finding for an old one and lost rounds on it.
