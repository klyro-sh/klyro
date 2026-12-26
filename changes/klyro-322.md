---
type: change
---
SPEC.md now describes Secrets, the planned way to give a worker an API key it can use and never see: you store the key encrypted, sign which hosts it may go to with your passkey, and Klyro adds it to the worker's requests outside the sandbox. The threat model lists the attacks this must stop. Secrets for workers are only specified: nothing of it works yet, and nothing changes in how Klyro runs today.
