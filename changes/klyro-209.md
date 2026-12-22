---
type: change
---
The localhost web app can now ask for your passkey before it answers anything: `klyro config set identity.signIn true`. It is off by default, and best left off for now, since the page's sign-in screen is not there yet: turning it on locks the page until you run `klyro config set identity.signIn false`. While it is on, a program on this machine needs a signed-in session to use the web app, unless remote access is on; `klyro doctor` warns about that. Klyro sessions cannot change the setting.
