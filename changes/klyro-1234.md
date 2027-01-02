---
type: feature
---
While the lookout is on (`lookout.enabled`, off by default), a track's manager is told when the lookout finds a step it can take for a slow ticket: write its brief, look at its hold, ask its worker, order it after another, or split it. The manager gets one event per finding, checks the model's guess first, and decides. Nothing is sent for a paused track, and the event allows no merge, approval or looser check. `klyro daily` prints how many it told managers about.
