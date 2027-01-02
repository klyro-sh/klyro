# Cryptography policy

The rules Klyro's own code follows for cryptography, and the list of algorithms it uses or accepts. [`src/crypto/inventory.ts`](../../src/crypto/inventory.ts) holds the same list in code, `./zuke cbom` writes it as a CycloneDX 1.6 cryptographic bill of materials (`dist/cbom.cdx.json`), and [`test/crypto-policy.test.ts`](../../test/crypto-policy.test.ts) fails when the code leaves this policy, or when the inventory and the allowlist below, its table and its lists of files, drift apart. A change that adds an algorithm adds it to the inventory, to the allowlist table and to the lists under it in the same pull request; a change that uses one in another file adds that file to the inventory and to the algorithm's list.

Dependencies' own cryptography is out of this policy's reach: klyro-sh/klyro#151's dependency policy covers it.

## Rules

### Key exchange

Every network hop Klyro controls or configures negotiates the hybrid post-quantum group X25519MLKEM768 (ML-KEM-768 with X25519). Neither portal terminates TLS in Klyro: the local one is plain HTTP on loopback, and the remote one's HTTPS ends in `tailscale serve`. The egress proxy does, for the hosts of a secret (below). What is proved, and how:

- **Klyro's own TLS client.** Node 26's default (`tls.DEFAULT_ECDH_CURVE` is `auto`, on OpenSSL 3.5 or newer) negotiates X25519MLKEM768, and Klyro's code never narrows it. [`test/key-exchange.test.ts`](../../test/key-exchange.test.ts) runs a handshake in memory and reads the group; [`test/crypto-policy.test.ts`](../../test/crypto-policy.test.ts) refuses any file under `src/` or `web/src/` that sets `ecdhCurve` or assigns `DEFAULT_ECDH_CURVE`.
- **The egress proxy.** For a host that has a secret, [`src/egress/tls-end.ts`](../../src/egress/tls-end.ts) ends the TLS of a worker's program and opens its own to the host. A worker whose egress file names an environment uses it. Both sides leave the key exchange at Node's default, so each offers X25519MLKEM768; the worker's program and the host choose what they support, and nothing checks what was negotiated.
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

The key relay's token (`src/key-relay/relay.ts`) is 256 random bits, made at each start and held only in the memory of the relay and in the base address its one program gets. It is stored nowhere, so it has no hash; it is compared as it is, in constant time, and ends with the relay. One OpenCode run puts that address into its config file (mode 0600, in the run's own folder, removed with it). A blind pick, the lookout or a read-only helper on an `opencode` runtime starts such a run.

The password of OpenCode's own server (`src/runtimes/opencode/run.ts`) is 256 random bits, made for each run and held only in the memory of Klyro and in the environment of the run's two programs. It is stored nowhere, so it has no hash, and ends with the run. On macOS other programs of the same user can read it there; the server reaches only what the sandbox lets it.

### Signatures Klyro makes

A signature Klyro itself makes uses ML-DSA, or a hybrid of ML-DSA and a classical scheme. Four exceptions:

- The JWT a GitHub App signs in with (`src/github/app.ts`) is RS256, because GitHub sets its algorithm.
- The JWT for Apple's push service ([`src/push/apple.ts`](../../src/push/apple.ts)) is ES256, because Apple sets its algorithm. It is only in memory and used for at most 50 minutes.
- The JWT Klyro exchanges for an access token of Google's push service ([`src/push/google.ts`](../../src/push/google.ts)) is RS256, because Google sets its algorithm. It names an end one hour later; the token it brings can only send pushes and is only in memory.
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
| Apple and Google push keys | The secret store, under `klyro-push-apple-production`, `klyro-push-apple-sandbox` and `klyro-push-google` | Inside each PKCS#8 private key: EC on P-256 for Apple, RSA of 2048 to 4096 bits for Google | `klyro push setup` with a new key replaces it; then revoke the old one at Apple or Google |

A passkey's algorithm is read from its COSE key and has no field of its own in `passkey.json`, `remote-keys.json` or their public copies:

- Every key ever stored names its algorithm there, and it is the value signatures are checked with, so it cannot differ from the key as a second field could.
- Those files are read with strict schemas, so with a new field an older Klyro could not read the owner's passkeys after a revert.

Settings > Access shows the algorithm of each passkey and signed-in device, and whether it is classical or quantum-safe by the inventory. A key that does not decode, or an algorithm the inventory does not name, is shown as not known. One function reads the algorithm: `coseAlgorithm` in [`src/crypto/passkey-algorithm.ts`](../../src/crypto/passkey-algorithm.ts).

### The secret store

SOPS and age encrypt the secret store ([SPEC.md "The secret store"](../../SPEC.md#the-secret-store)), as programs of their own: age wraps the file's data key with X25519 and ChaCha20-Poly1305, and SOPS encrypts each value with AES-256-GCM. X25519 is not quantum-safe, so neither is the store: who keeps a copy of the file could read it with a future quantum computer. Klyro's own code calls none of these algorithms, so they are in neither the inventory nor the allowlist's table and lists.

## Cannot be post-quantum yet

| What | Why |
| --- | --- |
| Most WebAuthn passkeys | Klyro accepts ML-DSA-44, but most authenticators offer only ES256, EdDSA or RS256, so most passkeys stay classical. RS256 stays accepted though authenticators' RSA keys are often 2048-bit, below the strength of a 256-bit symmetric key: dropping it could lock out an owner whose authenticator offers only RS256. |
| Device keys of the mobile app | ES256 only: Klyro cannot rely on phones' secure hardware to offer ML-DSA. A key records its algorithm, so it can be replaced once it can. |
| Certificates of the egress proxy's authority | ECDSA on P-256: many versions of the tools a worker runs (curl, git, Python, Node) cannot verify an ML-DSA certificate. An authority lasts at most a year and is trusted only inside a worker's session, so a new one can change the algorithm. |
| Push notifications | Apple takes only ES256 for its JWT, and Google RS256 for the assertion. Apple and Google control the TLS of their servers: Klyro offers X25519MLKEM768, and they choose the group. |
| WireGuard inside Tailscale | Curve25519 key exchange; Tailscale controls it. |
| Release signing (klyro-sh/klyro#164) | Release tags carry SSH signatures by a classical key: the owner's is RSA, 4096 bits, on a hardware card. `ssh-keygen` checks them, not Klyro's own crypto. |
| Build provenance of a release | Sigstore signs it with classical keys, a short-lived one per run; `actions/attest` and Sigstore choose the algorithm. |
| GitHub's TLS and tokens | GitHub controls them. |
| Claude Code's connections to Anthropic | Claude Code makes them in its own process; Klyro does not configure them. |

## Allowlist

One row per entry of [`src/crypto/inventory.ts`](../../src/crypto/inventory.ts), in its order. The lists below the table name each algorithm's files.

| Algorithm | Primitive | Quantum-safe |
| --- | --- | --- |
| sha256 | hash | yes |
| CSPRNG | drbg | yes |
| timingSafeEqual | other | yes |
| ML-DSA-44 | signature | yes |
| EdDSA | signature | no |
| ES256 | signature | no |
| RS256 | signature | no |
| RSA-SHA256 | signature | no |
| ECDSA | signature | no |
| X25519MLKEM768 | kem | yes |
| sha512 | hash | yes |

### Where each algorithm is used

One list per algorithm, in the table's order: exactly the files of the entry's `usedIn`, in its order, each with what it uses the algorithm for. The test checks that they match.

#### sha256

- `src/away.ts`: the name of the file that remembers what Klyro typed into a session, and the digest of each of those texts.
- `src/crypto/device-signature.ts`: the id of a device key, over its public key, and the hash its signatures are made over.
- `src/decisions/model.ts`: the digest of a decision, which an answer is bound to.
- `src/decisions/passkey.ts`: the hash inside each passkey challenge, which binds the signature to the exact question, answer or action, and the hash of an OAuth client's request in the approval of that client.
- `src/decisions/remote-keys.ts`: the hash of an enrollment code, the only form it is stored in.
- `src/drafts/issue-text.ts`: the hash of the approved section of a published ticket.
- `src/egress/authority.ts`: the key identifier of the egress authority, and the hash its certificates are signed over.
- `src/egress/proxy.ts`: the hash of the egress proxy's credentials, its token among them, for the comparison in constant time.
- `src/environments/service.ts`: the digest of a secret's value the owner stores on the page, which the passkey signs in the value's place.
- `src/environments/store.ts`: the version of the environments file.
- `src/findings-promote.ts`: the hash of a promoted finding's issue text, by which an issue already opened is found again.
- `src/github/linked-cache.ts`: the cache key of a ticket's linked pull requests.
- `src/github/search-cache.ts`: the cache key of a search.
- `src/identity/common.ts`: the hash of a sign-in token or an OAuth token, the only form it is stored in.
- `src/linear/key.ts`: the digest of a Linear API key, which the passkey signs in the key's place.
- `src/linear/tracker.ts`: the receipt of a reviewed brief (its file name and the brief's hash), and the number that stands for a comment's id.
- `src/lock.ts`: the names of lock guards.
- `src/pipeline/acceptance.ts`: the ticket's part of the id of a question to accept a result.
- `src/pipeline/finished-track.ts`: the id of the question to close a track.
- `src/pipeline/held-findings.ts`: the tag of a pull request's head in the id of a question about a held finding.
- `src/pipeline/merge-hold.ts`: the repository's part of the id of a merge question.
- `src/pipeline/overlaps.ts`: the mark of an overlap event, one per pair of tickets.
- `src/pipeline/repo-trust.ts`: the id of a repository's standing folder-trust decision.
- `src/pipeline/runner.ts`: the mark of a wait event, and the hash of a brief that was not reviewed.
- `src/pipeline/section-gate.ts`: the mark of an event about a changed approved section, or about a draft that cannot be read.
- `src/pipeline/section-question.ts`: the ticket's part of the id of a question about a changed approved section.
- `src/pipeline/trust.ts`: the id of a session's folder-trust decision.
- `src/quality/scenario.ts`: the digest of a brief's scenario, which the commit status carries.
- `src/runtimes/claude-code/plugin.ts`: the folder names of the role plugin and the helper plugin, over what they hold.
- `src/runtimes/codex/session-hooks.ts`: the trust in a Codex hook: the hash of the hook that Codex compares.
- `src/sessions/activity.ts`: the digest of a session's screen, which shows whether it changed.
- `src/sessions/need-secret.ts`: the id of a worker's request for a secret, and the name of the ticket's lock file.
- `src/sessions/service.ts`: the hash in a session's name, and the hash of its settings file in the launch record.
- `src/tickets/brief.ts`: the brief review hash, which a review record names.
- `src/tracks/service.ts`: the hash of a ticket's result comment, which pins the text a question was asked about.
- `src/verify.ts`: the hash of each file in `dist/`, compared with the manifest that a release published.
- `web/src/signed-config.ts`: the signed digest of a Linear API key or of a secret's value, worked out in the browser.
- `web/src/views/settings/SigningKey.tsx`: the fingerprint of a device key, worked out in the browser.

#### CSPRNG

- `src/broker.ts`: the id that joins the two lines of a run in the log of used secrets.
- `src/decisions/passkey.ts`: the nonces of passkey challenges.
- `src/decisions/remote-keys.ts`: enrollment codes.
- `src/doctor.ts`: the temporary file name of the check that the state folder is writable.
- `src/drafts/store.ts`: draft ids.
- `src/egress/authority.ts`: the name of the egress authority.
- `src/egress/session-file.ts`: the egress proxy's session tokens, and where the search for a free port starts.
- `src/findings.ts`: the record ids of findings.
- `src/friction.ts`: the record ids of friction entries.
- `src/fsutil.ts`: the temporary file names of atomic writes.
- `src/identity/common.ts`: sign-in tokens and OAuth tokens.
- `src/identity/oauth.ts`: the record ids of OAuth clients.
- `src/identity/store.ts`: the record ids of devices.
- `src/key-relay/relay.ts`: the key relay's token.
- `src/mcp/server.ts`: the MCP withdraw dialog's one-time codes.
- `src/memory.ts`: the record ids of facts in the repo memory.
- `src/push/queue.ts`: the ids of push notifications.
- `src/quality/ci-proof.ts`: the token that lets the CI runner read commands again after a proof's output.
- `src/quality/prove-queue.ts`: the tokens in the proof queue's lock file and waiters' files, the names of the latter, and the name a stale file is moved aside to.
- `src/release-git.ts`: the release reminder's separator between the files git prints, one that no file's text can match; no key, no secret.
- `src/runtimes/claude-code/author-trial/trial.ts`: the name of the author trial's folder, and the names and markers of what it plants there.
- `src/runtimes/claude-code/plugin.ts`: the temporary folder names of a plugin copy.
- `src/runtimes/codex/sandbox.ts`: Codex permission profile names.
- `src/runtimes/opencode/run.ts`: the password of OpenCode's server.
- `src/sessions/canary.ts`: the file name in the check of a Codex worker's hooks.
- `src/sessions/tmux.ts`: the name of the tmux buffer that holds a message.
- `src/snapshot.ts`: the temporary file and folder names of a snapshot.
- `src/web/runtime-sign-ins.ts`: the name that opens the terminal of a sign-in, a runtime's or GitHub's, once.

#### timingSafeEqual

- `src/decisions/remote-keys.ts`: comparing the hash of an enrollment code.
- `src/egress/proxy.ts`: comparing the hash of the egress proxy's credentials.
- `src/identity/common.ts`: comparing the hash of a sign-in token or an OAuth token.
- `src/key-relay/relay.ts`: comparing the key relay's token.

#### ML-DSA-44

- `src/decisions/passkey.ts`: passkeys, verified only.

#### EdDSA

- `src/decisions/passkey.ts`: passkeys, verified only.

#### ES256

- `src/crypto/device-signature.ts`: the mobile app's device keys, verified only.
- `src/decisions/passkey.ts`: passkeys, verified only.
- `src/push/apple.ts`: the JWT for Apple's push service, signing only; Apple sets the algorithm.

#### RS256

- `src/decisions/passkey.ts`: passkeys, verified only.

#### RSA-SHA256

- `src/github/app.ts`: the GitHub App JWT, signing only; GitHub sets the algorithm.
- `src/push/google.ts`: the assertion for an access token of Google's push service, signing only; Google sets the algorithm.

#### ECDSA

- `src/egress/authority.ts`: P-256 with SHA-256: the certificates of the egress authority, for itself and its hosts.

#### X25519MLKEM768

- `src/remote/key-exchange.ts`: hybrid TLS key exchange, Node's default; doctor checks the remote portal negotiates it.

#### sha512

- `src/verify.ts`: npm's lockfile integrity, compared with the tarballs `klyro verify` fetches, and the hash of `package-lock.json` kept with its result, which tells `klyro doctor` whether the dependencies changed since.
