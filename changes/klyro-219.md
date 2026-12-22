---
type: feature
---
New setting `gates.acceptResults`: with `auto`, Klyro closes a ticket that opens no PR (`ships: none`) without asking you, when its reviewed brief has no `risk:` line and its result marks every acceptance item `PASS`. Each one leaves a comment on the ticket and an event. Klyro does not read the result against the brief. The default, `ask`, keeps asking you in the inbox. Before going back to an older Klyro, remove `acceptResults` from `config.json`.
