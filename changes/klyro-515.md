---
type: fix
---
On Klyro's own repo, the clerk now asks you before it merges any change to the AI runtime files, the helper command or the list of protected paths. Before, only some of the runtime files were on its list, so a change to the others could merge without asking you. Other repos are not affected.
