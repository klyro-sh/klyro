---
type: feature
---
What a `track-author` session may reach is now fixed, before Klyro can start one. It runs only in the sandbox: with `sessions.sandbox.enabled` off, or on a machine without a sandbox, it will refuse to start, whatever `sessions.sandbox.whenUnavailable` says. It gets no network host, no web tools, no connectors, and of the `klyro` commands only `klyro recall`; the hosts and folders you added for workers do not apply to it. Your other sessions keep the settings they have.
