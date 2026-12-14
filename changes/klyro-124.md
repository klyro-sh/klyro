---
type: feature
---
A new setting, `remote.full` (off by default), opens the whole portal over Tailscale to your own login on an untagged device: every page's API, the owner's actions and the web terminal, so another laptop needs no SSH tunnel. Turn it on with `klyro config set remote.full true`. Passkey registration and enrollment codes stay on the Mac, and once a passkey is registered, what it signs is refused remotely. Until the page update lands, type a page's path to reach it.
