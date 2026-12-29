---
type: feature
---
`klyro verify` now also checks that your install is a signed Klyro release: the tag's signature, that no file changed, and that `dist/` was built from that commit. It shows the signer's key fingerprint, so you can compare it with one you got another way. If you follow the branch, the check is skipped. An install past the newest release fails this check until the next one, and shows in `klyro doctor` and System > Health as a warning. Your last result reads as not known to fit until you run it again.
