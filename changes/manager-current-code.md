---
type: fix
---
Managers check a brief's facts against a fresh shallow `gh repo clone` of the default branch, instead of a local checkout that git could not fetch (it asked for a username) and that could be behind.
