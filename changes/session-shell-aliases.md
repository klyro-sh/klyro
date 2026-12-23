---
type: fix
---
A session no longer hangs on a command that waits for input. Sessions used to load your shell aliases, so a worker's plain `ls` could run `eza`, which waited for input that never came and held up its ticket for hours. Klyro's sessions now run commands without your aliases and with no open input. Your own terminal is unchanged. Sessions already running pick this up when they next start, resume or compact.
