---
type: feature
---
Klyro now keeps a log of who made each change in the web app: the localhost page or the Tailscale page, the device that was signed in, and whether a passkey signed it. It covers settings, answers, sessions, tickets, tracks and the other actions, and it never holds a value, a message or a token. The log is `activity-log.jsonl` in Klyro's state folder; a page that shows it comes next. Changes from the terminal are not in it yet.
