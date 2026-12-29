---
type: feature
---
The web app has a new page, **Environments**: which secrets workers may use, and where. Make an environment, add secrets with the only hosts each may go to, and bind it to a track or a repo. You see exactly what your passkey signs, beside what stood before. The page never asks for or shows a secret's value: store it with `klyro secret set <name>` in a terminal. It is only on the localhost page, not over Tailscale. No worker gets a secret from an environment yet. With `selfImprovement.autoMerge` on, Klyro also asks before a triage fix changes which files `klyro verify` compares.
