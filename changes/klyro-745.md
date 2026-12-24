---
type: fix
---
A worker whose ticket is on Linear can now name a Linear issue, such as ABC-12, as the follow-up of a review finding it defers. The pull request shows it as "Deferred to `ABC-12`" instead of a GitHub number that could link to an unrelated issue. Klyro refuses an id of another team, the ticket's own id, and wording that would close the follow-up or link the pull request to it, since a pull request linked to two issues is not merged.
