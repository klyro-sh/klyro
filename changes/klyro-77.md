---
type: feature
---
A ticket whose brief says `ships: none` can now finish without a pull request: once you accept its result comment in the decision inbox (signed where the track requires it), the clerk closes it and moves it to done. The clerk never merges a PR for such a ticket. `klyro brief write` does not take `ships: none` yet; that comes with the follow-up that lets workers report a result.
