---
type: feature
---
With `github.checksApp.id` set and your App's private key at `~/.config/klyro/github-app.pem` (mode 600), `klyro check report` posts the security, review and proof gates as check runs from your own Klyro GitHub App instead of commit statuses. The scenario stays a status. If the key or the App sign-in fails, nothing passes and no status is set.
