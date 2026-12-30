---
type: feature
---
`klyro doctor` and System > Health have a new check, Environments. It names the tracks and repos whose workers get no secrets, and why, such as the egress proxy being off. It also says what is wrong with an environment you bound: a signature that does not count, a secret without a value, or a host that `sessions.network.allow` does not have.
