---
type: feature
---
Klyro can now keep the address at which the coming mobile app's phone takes push notifications. The app registers it itself, and an app you approved needs no new approval. Settings > Access and `klyro identity clients` say which app registered, for which platform and since when. It stops counting as soon as the app loses its access: when you revoke it, remove the passkey that approved it, or it does not connect for 30 days. Nothing is sent yet.
