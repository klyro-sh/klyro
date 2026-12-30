---
type: feature
---
Klyro can now tell whether the approved part of a ticket it published from a draft still says what you approved, and if not, whether you or somebody else changed it. This is groundwork for published drafts: nothing uses it yet. One thing works differently already: `klyro brief write` refuses a write that would change the approved part of such a ticket, and says to put the issue's text right first.
