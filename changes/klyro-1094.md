---
type: feature
---
You can give Klyro your own Apple and Google keys for push notifications to the mobile app: `klyro push setup apple` and `klyro push setup google` check the file you downloaded and keep the key in Klyro's secret store. `klyro push status` says what is set, without showing a key, and `klyro push remove` removes one. Nothing is sent yet. The checks that look for stored secrets now also recognise a private key inside a stored value when it stands on its own.
