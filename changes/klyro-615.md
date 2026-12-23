---
type: change
---
Klyro sessions no longer load an MCP server at `/mcp` on a `ts.net` host, or at any path on Klyro's own localhost port (`inbox.port`). They use the `klyro` command instead, so what they write carries their own name. This prepares MCP over HTTP, which is not there yet: klyro-sh/klyro#178 brings it. A session started before this update cannot be restored after a reboot until you start it again.
