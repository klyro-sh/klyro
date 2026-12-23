---
type: feature
---
New setting `gates.folderTrust`: a list of repositories, such as `["my-org/app"]`, whose new worker folders the clerk trusts without asking you. Each folder is still checked, and each use is recorded as a `gate-skipped` event. Your own answer about a repository (`klyro repo-trust`) wins over the list; to stop it, remove the repository from the list. The default, `[]`, asks as before. Before going back to an older Klyro, remove `gates.folderTrust` from `config.json`, or the runner and the clerk stop.
