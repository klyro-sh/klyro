# Cryptography policy

The rules Klyro's own code follows for cryptography, and the list of algorithms it uses or accepts. [`src/crypto/inventory.ts`](../../src/crypto/inventory.ts) holds the same list in code, `./zuke cbom` writes it as a CycloneDX 1.6 cryptographic bill of materials (`dist/cbom.cdx.json`), and [`test/crypto-policy.test.ts`](../../test/crypto-policy.test.ts) fails when the code leaves this policy or the inventory and the table below drift apart. A change that adds an algorithm adds it to the inventory and to the allowlist table in the same pull request.

Dependencies' own cryptography is out of this policy's reach: klyro-sh/klyro#151's dependency policy covers it.

## Rules

### Key exchange

Every network hop Klyro controls or configures negotiates the hybrid post-quantum group X25519MLKEM768 (ML-KEM-768 with X25519). Klyro terminates no TLS itself: the local portal is plain HTTP on loopback, and the remote portal's HTTPS ends in `tailscale serve`. What is proved, and how:

- **Klyro's own TLS client.** Node 26's default (`tls.DEFAULT_ECDH_CURVE` is `auto`, on OpenSSL 3.5 or newer) negotiates X25519MLKEM768, and Klyro's code never narrows it. [`test/key-exchange.test.ts`](../../test/key-exchange.test.ts) runs a handshake in memory and reads the group; [`test/crypto-policy.test.ts`](../../test/crypto-policy.test.ts) refuses any file under `src/` or `web/src/` that sets `ecdhCurve` or assigns `DEFAULT_ECDH_CURVE`.
- **The remote portal.** `klyro doctor` (and System > Health) has a `key exchange` check: it connects to the portal's ts.net endpoint with [`src/remote/key-exchange.ts`](../../src/remote/key-exchange.ts), as Node's default client, and warns when the group is not X25519MLKEM768. It shows what Node's client negotiated, not what each browser chose.
- **Clients on the owner's devices.** The mobile app and MCP clients that reach Klyro over Tailscale are expected to use a TLS client that offers X25519MLKEM768. Klyro cannot see or refuse another group, since `tailscale serve` ends the TLS, so nothing checks what such a client negotiated.
- **GitHub.** Klyro's calls to GitHub offer the same default; GitHub chooses its own group.

### Symmetric keys, MACs and hashes

- Symmetric keys and MAC keys are at least 256 bits.
- Hashes are SHA-256 or stronger. Never MD5 or SHA-1, for any purpose.
- An algorithm is named by a string literal at the call, so the policy test can read it.

### Randomness

Only the OS CSPRNG: `randomBytes`, `randomInt`, `randomUUID` and `crypto.getRandomValues`. Never `Math.random` for a secret, an id or a nonce.

### Comparing secrets

A secret, or a hash of one, is compared with `timingSafeEqual` on two buffers of equal length.

### Session and OAuth tokens

- A token is an opaque random value of at least 256 bits from the CSPRNG, checked on the server, and stored only as its SHA-256 hash.
- No JWTs signed with a classical scheme.
- A token is never logged or returned once it has been issued.

Three exceptions. Enrollment codes (`src/decisions/remote-keys.ts`, `CODE_ALPHABET` and `CODE_LENGTH`) are 10 characters from 32 symbols, about 50 bits. A code is typed by hand on a phone, so it is short; it is good for one registration, for 10 minutes, dies after five wrong tries, and only its SHA-256 hash is stored.

The egress proxy's token of a session (`src/egress/session-file.ts`) is 256 random bits, but it is stored as it is, in the owner-only file `sessions/<session>/egress.json`, since the proxy and the session's start both need its value. The `session-start` hook also copies it into the file Claude Code runs before each command of that session, which gets mode 0600 first (`src/runtimes/claude-code/shell.ts`). No sandboxed worker can read `egress.json`, and a deny rule keeps one that uses the proxy from other sessions' files of the second kind; the sandbox of any other worker opens no local port unless `sessions.network.allow` names one, and a worker that runs without a sandbox (`guard-only`) has neither protection. A manager and the triage have no sandbox: the deny rules keep their file tools from it, and Klyro trusts them as it does for its other files in `sessions/`. The token is good for one local port and ends with the session. Nothing makes one yet.

The key relay's token (`src/key-relay/relay.ts`) is 256 random bits, made at each start and held only in the memory of the relay and in the base address its one program gets. It is stored nowhere, so it has no hash; it is compared as it is, in constant time, and ends with the relay. One OpenCode run puts that address into its config file (mode 0600, in the run's own folder, removed with it), and nothing starts such a run yet.

The password of OpenCode's own server (`src/runtimes/opencode/run.ts`) is 256 random bits, made for each run and held only in the memory of Klyro and in the environment of the run's two programs. It is stored nowhere, so it has no hash, and ends with the run. On macOS other programs of the same user can read it there; the server reaches only what the sandbox lets it.

### Signatures Klyro makes

A signature Klyro itself makes uses ML-DSA, or a hybrid of ML-DSA and a classical scheme. Two exceptions:

- The JWT a GitHub App signs in with (`src/github/app.ts`) is RS256, because GitHub sets its algorithm.
- The certificates of the egress proxy's authority ([`src/egress/authority.ts`](../../src/egress/authority.ts)) are signed with ECDSA on P-256 with SHA-256, because the tools a worker runs verify them, and many versions in use cannot verify an ML-DSA certificate. The risk is small: a signature is only of use while the authority is trusted, which is at most a year and only inside a worker's session. The authority's key cannot be exported and exists only in the memory of the process that made it, so it is in no store below: a new authority replaces the old one. Nothing uses the authority yet.

Klyro makes no other signature today: every signature it checks (a passkey's or a device key's) is made by an authenticator or a phone. Release tags carry SSH signatures the owner makes with a classical key, and `ssh-keygen` checks them, not Klyro's own crypto ([`src/release.ts`](../../src/release.ts), [docs/releasing.md](../releasing.md)). Any other signature it comes to make follows this rule.

### Passkey algorithms

Klyro offers and accepts exactly the COSE algorithms in the inventory, in this order: ML-DSA-44 (-48), EdDSA (-8), ES256 (-7), RS256 (-257). `src/decisions/passkey.ts` passes them as `supportedAlgorithmIDs` both when it asks for a new passkey and when it verifies one, so the server refuses a key with any other algorithm, and a library upgrade cannot change the list silently.

### Device keys

The mobile app's signing key is a P-256 key a phone's secure hardware makes and holds. Klyro only checks its signatures, in [`src/crypto/device-signature.ts`](../../src/crypto/device-signature.ts): the proof that comes with a key as the owner registers it on the localhost page, and a decision answer, over the same challenge a passkey signs. A registered key signs nothing else. The decision routes of the Tailscale page take such an answer with the app's access token and the scope `answer`, which the owner grants the app with a passkey on the approval page. The formats are exact, so a key or signature has no second spelling:

- **Public key:** base64url without padding, canonical, of a 91-byte DER SubjectPublicKeyInfo with the named curve P-256 and an uncompressed point on the curve.
- **Signature:** ES256, ECDSA on P-256 with SHA-256, DER encoded, as canonical base64url without padding. The raw 64-byte form is refused. Both values of S are accepted, since secure hardware does not normalize S, so a signature's bytes never serve as an identifier or to detect reuse. The single-use challenge and the counter, which each answer must raise, do that.
- **Signed bytes:** `klyro-device`, the origin, the challenge and the counter, with a NUL between them ([SPEC.md "Remote signing"](../../SPEC.md#remote-signing), Native app keys).

Each stored key records its algorithm (`algorithm`, today always `ES256`), so that a key with another one can replace it.

### Stored keys and credentials

Every stored key and credential records its algorithm and has a way to rotate it. The stores today, under `~/.local/state/klyro/` unless the row names another place:

| Store | Path | Algorithm recorded | Rotation |
| --- | --- | --- | --- |
| Local passkey | `passkey.json` | Inside the stored COSE public key (its `alg`, label 3) | Replaced on the Settings page, signed by the current passkey; or removed with `klyro passkey remove` and registered again |
| Remote passkeys | `remote-keys.json`, public copy `memory/remote-owner-keys.json` | Inside each stored COSE public key (its `alg`, label 3) | `klyro remote keys remove <id>`, then enroll the device again |
| Enrollment code | `remote-enroll.json` | Explicitly: the file holds a SHA-256 hash (`hash`), never the code | One use, 10 minutes, five tries; `klyro remote enroll` replaces it |
| Signed-in devices | `identity/devices.json` | Explicitly: each device's record holds the COSE id of its passkey's algorithm (`alg`) | Follows the passkey: replacing the Mac's passkey updates it, removing a passkey removes its devices; a revoke or `klyro identity reset` removes the record |
| Sign-in sessions | `identity/sessions.json` | Explicitly: each session holds the SHA-256 of its token (`hash`), never the token | Signing out ends one session; `klyro identity reset` ends them all. A session ends 12 hours idle or 7 days after sign-in |
| OAuth clients | `identity/oauth.json` | Explicitly: each token and each token family's name is held as its SHA-256 (`hash`, `refresh`, `name`), never as itself; codes are held only in memory, as a hash | A refresh replaces the refresh token; `/oauth/revoke` ends a client's tokens; `klyro identity clients revoke`, Revoke in Settings > Access, removing the passkey that approved a client, or `klyro identity reset`, removes it. An access token lasts 1 hour, a refresh token 30 days |
| Device keys (registered on the localhost page; they sign decision answers only, which the routes take with the scope `answer`, granted by the owner on the approval page) | `identity/device-keys.json` | Explicitly: each key's `algorithm`, `ES256` | Removed with its client by a revoke or the removal of the passkey that approved it, or with `klyro remote keys remove <id>`; the app then signs in as a new client, and the owner registers its new key |
| Sign-in code | `identity/enroll.json` | Explicitly: the file holds a SHA-256 hash (`hash`), never the code | One use, 10 minutes, five tries; `klyro identity code` and `klyro identity reset` replace it |
| Age key of the secret store | The OS keychain, service `klyro-secret-store`; what it opens is `secrets.sops.json` in Klyro's config folder | In the key's own form: `AGE-SECRET-KEY-1` and the recipient's `age1` name X25519 | `klyro secret rotate-key`: makes a new key, encrypts the file to it, and then removes the old key |

A passkey's algorithm is read from its COSE key and has no field of its own in `passkey.json`, `remote-keys.json` or their public copies:

- Every key ever stored names its algorithm there, and it is the value signatures are checked with, so it cannot differ from the key as a second field could.
- Those files are read with strict schemas, so with a new field an older Klyro could not read the owner's passkeys after a revert.

Settings > Access shows the algorithm of each passkey and signed-in device, and whether it is classical or quantum-safe by the inventory. A key that does not decode, or an algorithm the inventory does not name, is shown as not known. One function reads the algorithm: `coseAlgorithm` in [`src/crypto/passkey-algorithm.ts`](../../src/crypto/passkey-algorithm.ts).

### The secret store

SOPS and age encrypt the secret store ([SPEC.md "The secret store"](../../SPEC.md#the-secret-store)), as programs of their own: age wraps the file's data key with X25519 and ChaCha20-Poly1305, and SOPS encrypts each value with AES-256-GCM. X25519 is not quantum-safe, so neither is the store: who keeps a copy of the file could read it with a future quantum computer. Klyro's own code calls none of these algorithms, so they are in neither the inventory nor the allowlist table.

## Cannot be post-quantum yet

| What | Why |
| --- | --- |
| Most WebAuthn passkeys | Klyro accepts ML-DSA-44, but most authenticators offer only ES256, EdDSA or RS256, so most passkeys stay classical. RS256 stays accepted though authenticators' RSA keys are often 2048-bit, below the strength of a 256-bit symmetric key: dropping it could lock out an owner whose authenticator offers only RS256. |
| Device keys of the mobile app | ES256 only: Klyro cannot rely on phones' secure hardware to offer ML-DSA. A key records its algorithm, so it can be replaced once it can. |
| Certificates of the egress proxy's authority | ECDSA on P-256: many versions of the tools a worker runs (curl, git, Python, Node) cannot verify an ML-DSA certificate. An authority lasts at most a year and is trusted only inside a worker's session, so a new one can change the algorithm. |
| WireGuard inside Tailscale | Curve25519 key exchange; Tailscale controls it. |
| Release signing (klyro-sh/klyro#164) | Release tags carry SSH signatures by a classical key: the owner's is RSA, 4096 bits, on a hardware card. `ssh-keygen` checks them, not Klyro's own crypto. |
| Build provenance of a release | Sigstore signs it with classical keys, a short-lived one per run; `actions/attest` and Sigstore choose the algorithm. |
| GitHub's TLS and tokens | GitHub controls them. |
| Claude Code's connections to Anthropic | Claude Code makes them in its own process; Klyro does not configure them. |

## Allowlist

One row per entry of [`src/crypto/inventory.ts`](../../src/crypto/inventory.ts), in its order. Used in lists exactly the entry's `usedIn` files; the test checks that they match.

| Algorithm | Primitive | Used in | Quantum-safe |
| --- | --- | --- | --- |
| sha256 | hash | Decision digests, brief review hashes, the approved section of a published ticket, cache keys, enrollment code, sign-in token and OAuth token hashes, device key ids, fingerprints and signatures, the trust in a Codex hook, the egress proxy's token, the key identifier of the egress authority, the signed digest of a Linear API key, the version of the environments file, the names of lock guards: `src/away.ts`, `src/crypto/device-signature.ts`, `src/decisions/model.ts`, `src/decisions/passkey.ts`, `src/decisions/remote-keys.ts`, `src/drafts/issue-text.ts`, `src/egress/authority.ts`, `src/egress/proxy.ts`, `src/environments/store.ts`, `src/findings-promote.ts`, `src/github/linked-cache.ts`, `src/github/search-cache.ts`, `src/identity/common.ts`, `src/linear/key.ts`, `src/linear/tracker.ts`, `src/lock.ts`, `src/pipeline/acceptance.ts`, `src/pipeline/finished-track.ts`, `src/pipeline/held-findings.ts`, `src/pipeline/merge-hold.ts`, `src/pipeline/overlaps.ts`, `src/pipeline/repo-trust.ts`, `src/pipeline/runner.ts`, `src/pipeline/trust.ts`, `src/quality/scenario.ts`, `src/runtimes/claude-code/plugin.ts`, `src/runtimes/codex/session-hooks.ts`, `src/sessions/activity.ts`, `src/sessions/service.ts`, `src/tickets/brief.ts`, `src/tracks/service.ts`, `web/src/views/settings/LinearKey.tsx`, `web/src/views/settings/SigningKey.tsx` | yes |
| CSPRNG | drbg | Passkey challenges, enrollment codes, sign-in tokens, record ids, draft ids, temporary file names, the egress proxy's session tokens and ports, the name of the egress authority, the key relay's token, the password of OpenCode's server, the tokens in the proof queue's lock file and waiters' files and the names of the latter, the token that lets the CI runner read commands again after a proof's output, Codex permission profile names, the file name in the check of a Codex worker's hooks, the MCP withdraw dialog's one-time codes: `src/decisions/passkey.ts`, `src/decisions/remote-keys.ts`, `src/doctor.ts`, `src/drafts/store.ts`, `src/egress/authority.ts`, `src/egress/session-file.ts`, `src/findings.ts`, `src/friction.ts`, `src/fsutil.ts`, `src/identity/common.ts`, `src/identity/oauth.ts`, `src/identity/store.ts`, `src/key-relay/relay.ts`, `src/mcp/server.ts`, `src/memory.ts`, `src/quality/ci-proof.ts`, `src/quality/prove-queue.ts`, `src/runtimes/claude-code/plugin.ts`, `src/runtimes/codex/sandbox.ts`, `src/runtimes/opencode/run.ts`, `src/sessions/canary.ts`, `src/sessions/tmux.ts`, `src/snapshot.ts` | yes |
| timingSafeEqual | other | Comparing the hash of an enrollment code, a sign-in token, an OAuth token or the egress proxy's credentials, and the key relay's token: `src/decisions/remote-keys.ts`, `src/egress/proxy.ts`, `src/identity/common.ts`, `src/key-relay/relay.ts` | yes |
| ML-DSA-44 | signature | Passkeys, verified only: `src/decisions/passkey.ts` | yes |
| EdDSA | signature | Passkeys, verified only: `src/decisions/passkey.ts` | no |
| ES256 | signature | Passkeys and the mobile app's device keys, verified only: `src/crypto/device-signature.ts`, `src/decisions/passkey.ts` | no |
| RS256 | signature | Passkeys, verified only: `src/decisions/passkey.ts` | no |
| RSA-SHA256 | signature | GitHub App JWT, signing only; GitHub sets the algorithm: `src/github/app.ts` | no |
| ECDSA | signature | P-256 with SHA-256: the certificates of the egress authority, for itself and its hosts: `src/egress/authority.ts` | no |
| X25519MLKEM768 | kem | Hybrid TLS key exchange, Node's default; doctor checks the remote portal negotiates it: `src/remote/key-exchange.ts` | yes |
| sha512 | hash | npm's lockfile integrity, compared with the tarballs `klyro verify` fetches, and the hash of `package-lock.json` kept with its result, which tells `klyro doctor` whether the dependencies changed since: `src/verify.ts` | yes |
