---
type: fix
---
When you move a role to another AI runtime, a session that already runs on the old one is now read rightly until it ends: its state, its menus, its folder-trust prompt, and the checks before Klyro types a message into it. Before, Klyro read it as one on the new runtime. Nothing changes if you never change a role's runtime. If a worker runs on Codex CLI, stop it before you go back to an older Klyro, which cannot read its record.
