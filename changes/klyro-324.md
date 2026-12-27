---
type: feature
---
Klyro now has environments: named sets of secrets, each with the hosts it may go to, for a track or a repo. `klyro env` lists, shows, creates and removes them, and `klyro env bind <track> --none` gives a track none on purpose. An entry or a binding counts only with your passkey's signature over exactly it. You cannot add a secret to one or bind one yet: a page for that comes later, and no worker gets a secret before then.
