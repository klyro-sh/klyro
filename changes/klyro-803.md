---
type: change
---
Sessions no longer get GITHUB_TOKEN or GH_TOKEN from your shell: they use the account gh is signed in to. If you have only a variable, run `gh auth login` once; `klyro doctor` in a terminal tells you and names the command. A repo's build no longer finds these variables in a session. A running session keeps its environment until it is started again.
