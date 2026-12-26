---
type: fix
---
After an update that adds a new kind of event, a manager that was already waiting for events no longer misses them and is no longer told that older events were trimmed. The wait now prints an event of a kind it does not know yet like any other.
