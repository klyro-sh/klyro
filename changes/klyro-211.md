---
type: feature
---
The localhost web app now has its passkey sign-in screen, so turning sign-in on no longer locks the page. Turn it on with `klyro config set identity.signIn true`, after checking that the registered passkey is yours. The first sign-in in a browser needs a code from `klyro identity code`, run in a terminal outside Klyro sessions. Sign out is in Settings, Access. Sign-in stays off by default, and the page over Tailscale does not ask for it yet.
