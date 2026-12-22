---
type: change
---
Marking a Klyro pull request ready no longer starts a second AI review of a commit the reviewer already approved, so a finished pull request does not lose its approval at the last step. The review still runs when the commit, the base branch or a newer request to the reviewer calls for it, and whenever Klyro's build cannot tell.
