---
type: change
---
Klyro now updates to signed releases by default: `klyro update`, System > Updates, auto update and doctor follow the newest release its owner signed, not each commit of `main`. An install past the newest release stays where it is and says so until the next one. To follow the branch as before, where Klyro checks no signatures, run `klyro config set updates.channel branch`. An install that already names a channel keeps it.
