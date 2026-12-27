---
type: feature
---
You can now connect Linear without looking up a team's UUID. `klyro linear teams` lists the teams your key can read. `klyro linear connect APP owner/app` tests the team and your access to the repo, then saves the mapping and turns Linear on in one step; if anything is wrong it says what to do and changes nothing. `klyro linear disconnect` turns the tracker back to GitHub and keeps the mapping and the key. Both ask first when registered tracks would stop.
