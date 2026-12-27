---
type: feature
---
Klyro now closes old findings on its own: one that a single session saw, and that nobody reported again for 30 days. For one recorded before this update, that counts from its first report. None is deleted: `klyro finding list --all` shows them, and a new report opens one again. System > Improve and the janitor's report count them. Change the time under Settings > Housekeeping ("Close old findings after") or with `klyro config set janitor.findingDays <days>`; 0 turns it off. With the default nothing closes before 12 January 2027, as findings were first recorded on 13 December 2026.
