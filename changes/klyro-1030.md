---
type: change
---
Klyro's web server can now run an AI runtime's own sign-in for the page on your Mac, started only with your passkey and never over Tailscale. One sign-in runs at a time per runtime, it ends when its page closes or after 10 minutes, and nothing it shows is stored. No page has a button for it yet: until then, `klyro runtime sign-in` in a terminal works as before.
