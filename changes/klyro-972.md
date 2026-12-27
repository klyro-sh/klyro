---
type: change
---
Klyro now holds the part of its egress proxy that makes certificates for the hosts that have a secret, and for no other host. Its key exists only in memory and is never written to disk. Nothing uses it yet, so your sessions reach the network as before. Four packages that Klyro already installed through another one are now named as its own: `@peculiar/x509`, `@peculiar/asn1-x509`, `@peculiar/asn1-schema` and `reflect-metadata`.
