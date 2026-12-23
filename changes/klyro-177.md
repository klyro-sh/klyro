---
type: change
---
Klyro's server is prepared for MCP clients that sign in with OAuth: a client can ask for access, you approve it with your passkey, and it gets short-lived tokens. It works only while passkey sign-in (`identity.signIn`, off by default) is on. Nothing can connect yet: the page where you approve a client and the MCP address it would use come later. `klyro identity reset` now also forgets these clients, and removing a passkey removes the clients it approved.
