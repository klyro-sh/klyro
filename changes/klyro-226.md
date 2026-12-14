---
type: fix
---
`klyro check report` no longer reads a file a worker's sandbox keeps from it, such as your passkey, Klyro's config or your SSH keys, even through a symlink or a hard link; it refuses the file instead. Its errors no longer quote a file's content, and `klyro worker report` no longer hangs on a FIFO.
