---
type: change
---
Both pages, localhost and Tailscale, now ask for your passkey by default. The first sign-in needs a code: run `klyro identity code` in a terminal outside Klyro sessions. The Tailscale page has its sign-in screen now. Your own scripts that call the API are refused. A config that says false stays off: `klyro config set identity.signIn true` turns sign-in on, `klyro config set identity.signIn false` turns it off. If you start the inbox by hand, restart it. `klyro doctor` says where you stand.
