---
type: change
---
Klyro keeps its own short-lived files in its state folder, in `run/`, and no longer in the system's temp folder: those of a local Pi model, the secret check of a draft, the release check and `klyro verify`. `klyro verify` and the release check now need to be able to write in the state folder, and a release check that has no room there says so.
