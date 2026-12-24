---
type: feature
---
Your MCP client can use Klyro from another device. This works only while passkey sign-in is on (`identity.signIn`), and needs remote access. Run `klyro mcp --install --http` here and the line it prints on the other device, then approve the client on the page that opens. It reads tracks, tickets and decisions, and can record findings and friction entries, within the scopes you approve. `klyro identity clients` lists your clients and when each was last seen; `klyro identity clients revoke <id>` removes one.
