---
type: change
---
Klyro now holds the filter of its own egress proxy: it lets a session reach the hosts on its list and nothing else, also when a name on the list leads to your own machine. Nothing uses it yet, so your sessions reach the network as before. It adds one dependency, `proxy-chain`, for the secrets that later updates bring.
