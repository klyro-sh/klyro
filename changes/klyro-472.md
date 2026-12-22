---
type: feature
---
When a track's `autoMerge` switch is on, or its `requireSignature` switch is off, Klyro now records each time that lets something go ahead without you: a comment on the merged pull request, and a `gate-skipped` event for the track's manager. An unsigned answer to another "ask me first" question gets the event only. Tracks with both switches at their defaults see no change.
