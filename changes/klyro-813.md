---
type: feature
---
What a `track-author` session may reach is now fixed, before Klyro can start one. It runs only in the sandbox: with `sessions.sandbox.enabled` off, or on a machine without a sandbox, it will refuse to start, whatever `sessions.sandbox.whenUnavailable` says. It gets no network host, no web tools and no connectors, and the hosts and folders you added for workers do not apply to it. Deny patterns stop its usual calls of `gh` and of every `klyro` command but `klyro recall`; they are a seatbelt, and the sandbox is the barrier. Your other sessions keep their settings.
