# Security policy

Klyro runs on your own machine with your GitHub and Claude credentials, merges pull requests its own sessions wrote, and updates itself from the branch it tracks. How it defends against attacks, and where each defence is proved, is in [docs/security/threat-model.md](docs/security/threat-model.md) and [docs/security/evidence.md](docs/security/evidence.md).

## Reporting a vulnerability

Report it privately through GitHub's private vulnerability reporting:

<https://github.com/klyro-sh/klyro/security/advisories/new>

Do not open a public issue, pull request or discussion for it. Say what an attacker can do, what they need first (a GitHub account, a Tailscale login, a process on the machine, a crafted issue or dependency), and the steps to reproduce it. Never include a real token, key or passkey in the report.

## Supported versions

Klyro publishes no tags or releases. Only the latest commit of `main` is supported: `klyro update` moves your clone along the branch it tracks, unless you set it to follow signed releases (see [SPEC.md "Updating"](SPEC.md#updating)), and a fix lands there. If your clone tracks another branch, or is behind `main`, update before you report, and say which commit you run (`klyro --version`, or the commit in `dist/build.json`).

## Response times

- **Acknowledgement:** within 7 days of the report.
- **A fix or a plan:** within 30 days of the report. When a fix takes longer, the plan says what is done meanwhile and when the fix is expected.
- **Disclosure:** coordinated. The advisory is published once the fix is on `main`, and credits the reporter if they want to be named.
