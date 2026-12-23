---
type: change
---
`klyro helper`, which runs a read-only helper agent as its own process, can now run from a worker outside its sandbox, so it can sign in. Before it starts, it refuses a runtime command that lies in a folder a session can write (the worktree, temp or a package cache) and keeps git away from the worktree's config. If your `claude` is installed only in such a folder, the helper says so and names the setting to fix: `runtimes.<id>.command`. Nothing calls it by itself yet.
