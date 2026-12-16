---
type: change
---
Groundwork for passkey sign-in to the web app. New `klyro identity code` and `klyro identity reset` work only in your own terminal; nothing accepts their code until sign-in itself arrives. `klyro passkey remove` and replacing the passkey now also keep the sign-in devices in step with the passkey. If the passkey file cannot be read, `klyro passkey remove` still removes it and forgets every sign-in device. Klyro sessions cannot run `klyro identity` or read its files.
