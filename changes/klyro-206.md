---
type: change
---
Passkey sign-in (`identity.signIn`, off by default) now covers the Tailscale page too: while it is on, every request and the web terminal there need a signed-in session, and a change from a phone still needs its signature. The Tailscale page has no sign-in screen yet, so it stays locked while sign-in is on; the localhost page works as before. If you use both sign-in and remote access, turn sign-in off to open the page again: `klyro config set identity.signIn false`.
