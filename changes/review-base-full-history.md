---
type: fix
---
`klyro prove` no longer fails with "no merge base" after a worker ran Klyro's AI review locally: the review's fetch keeps the shared clone's full history, `klyro worker fetch` gets the history back when a clone has become shallow, and `klyro prove` says so when that is the cause.
