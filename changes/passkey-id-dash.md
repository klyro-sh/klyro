---
type: fix
---
`klyro remote keys remove <id>` now removes a device's passkey whose id starts with a dash. About one id in 64 does, and the command refused it as an unknown option.
