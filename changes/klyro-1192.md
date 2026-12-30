---
type: feature
---
A worker can no longer put the placeholder of one of its secrets, such as `klyro-secret:openai`, into an issue, a comment or a pull request's text on GitHub or Linear. Klyro refuses the text, names the secret and tells the worker to write the name alone. Placeholders of other names, such as an example, still go through, and nothing changes for sessions without secrets.
