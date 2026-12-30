---
type: feature
---
`klyro secret search <owner/repo>` looks for every value of your secret store in the whole history of a GitHub repository: its branches, tags and pull requests. It names the secret, the file and the commit, never the value, and says what it could not read. Run it by hand; nothing starts it, and it changes nothing on GitHub. Also, `klyro check scan --base` now takes only a branch on GitHub, such as `main` or `origin/main`; a full commit id, which it took until now, is refused.
