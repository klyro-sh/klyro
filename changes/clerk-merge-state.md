---
type: fix
---
An approved, green pull request now merges in the same clerk run when only GitHub's answer on whether it can merge was missing. GitHub works that out a few seconds after it is asked, and again after every merge into the base branch. The clerk used to wait 10 minutes for the next run, in which the base could move again and cause conflicts. It now reads such a pull request again up to three times, 5 seconds apart, and checks everything afresh. This adds at most a minute of waiting to a run.
