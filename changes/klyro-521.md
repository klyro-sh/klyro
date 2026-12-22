---
type: fix
---
A signed request to the page's API whose passkey response cannot be read is now refused like a wrong signature: 403 with "the passkey response cannot be read", on localhost and over Tailscale. Before, most routes answered 500 and the Tailscale listener logged a server fault. The two owner ruling routes in Memory still answer 409, now with that text instead of a JavaScript error. Nothing more is accepted than before.
