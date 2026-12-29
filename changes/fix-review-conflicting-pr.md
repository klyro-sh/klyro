---
type: fix
---
The AI review of Klyro's own pull requests no longer runs on one that conflicts with its base branch. GitHub keeps no merge of such a head, so the review read an older one, listed findings that were already fixed, decided nothing, and spent its tokens all the same. The push that solves the conflict starts the review.
