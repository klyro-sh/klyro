---
type: feature
---
Klyro can take tickets from a Linear team. GitHub Issues stays the default, and GitHub still holds the code. Set `providers.linear` and a `linear.key` file, then add a Linear parent issue as a track. A pull request closes its ticket only when its title or body says so, such as `Fixes APP-42`. An open one that Klyro cannot match to a single ticket is refused, and the track's manager is told why. You can also merge by hand: the clerk still finishes the ticket.
