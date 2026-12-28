---
type: fix
---
`klyro finding promote` no longer opens a second issue when GitHub's answer to the first is lost. It sends the request once and says that GitHub did not confirm it; run the command again, and it finds the issue if it was opened. A short outage of GitHub that Klyro used to get over by itself can now need that second run too.
