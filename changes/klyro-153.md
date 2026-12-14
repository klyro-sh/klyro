---
type: feature
---
Klyro now has a written cryptography policy (docs/security/crypto-policy.md) and a cryptographic bill of materials, dist/cbom.cdx.json, that every build writes. A test keeps the code inside the policy. Nothing changes in how Klyro works: passkeys offer and accept the same four algorithms as before, now named by Klyro instead of a library default.
