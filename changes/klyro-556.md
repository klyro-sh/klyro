---
type: change
---
`klyro remote enroll` now refuses to run in a Klyro session: run it yourself, in a terminal. If you lose a device, do three things: remove its passkey, run `klyro remote off`, which closes what the device still has open within 30 seconds, and remove the device from your tailnet before you run `klyro remote setup` again. This also prepares passkey sign-in on the Tailscale page, which is not built yet.
