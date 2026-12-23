---
type: feature
---
You can now stop Klyro from asking about sensitive files you always approve. Add globs such as `klyro-sh/klyro:src/plugin/**` to "Sensitive files that need no question" in Settings > Safety, or with `klyro config set gates.sensitiveExcept`. On a track with auto merge, a green and approved PR that changes only those files then merges without a question and leaves a comment that says so. A PR you were already asked about still waits for your answer. The list is empty until you change it.
