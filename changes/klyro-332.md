---
type: feature
---
A worker that lacks a secret can now ask you for it. The request is an item in your Inbox with the secret's name, the exact host and the worker's reason. It gives nothing by itself: you still store the value with `klyro secret set` and sign the entry on the Environments page. Klyro takes the answer "I added it" only once both are there. Never put a value in the note. Before you go back to a version without this, withdraw the open requests in your Inbox, since an older Klyro cannot read them.
