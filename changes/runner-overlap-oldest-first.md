---
type: fix
---
A ready ticket the runner holds because a ticket in flight changes the same files no longer waits for hours while newer tickets on those files keep starting first: a newer ticket that shares files with it now waits behind it, so the older one can start once the ticket in flight is done. A held ticket that sits below a ticket free to start on another track is not looked for yet in that run.
