---
type: feature
---
Managers and the stall watchdog now compact an idle session themselves, without asking you to type `/compact`. A manager runs `klyro session compact <session>` on a session of its own track, and the watchdog compacts an idle worker whose screen asks for it, once per idle spell. Neither types into a session that is working, shows a menu, or has text typed in its box.
