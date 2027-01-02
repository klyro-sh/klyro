---
type: feature
---
System > Health now warns days before the weekly usage of Claude Code or Codex is likely to run out. An entry "AI usage" says how much of the week's usage is spent and that, at this pace, it runs out before the reset. It is marked "Got worse" when the pace goes up much further, and goes away by itself when the pace drops or the week is reset. Klyro only shows it: it starts no fewer sessions and sends no message, and `klyro now` leaves it out. For API clients: such a signal in `GET /health` has no `ticket` and has a new field `runtime`.
