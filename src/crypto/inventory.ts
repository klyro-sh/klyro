/**
 * Every cryptographic algorithm Klyro's own code uses or accepts, the
 * machine-readable half of docs/security/crypto-policy.md. The policy's
 * allowlist table holds one row per entry, and the lists under it say for each
 * file of `usedIn` what it uses the algorithm for. `./zuke cbom` turns the
 * entries into dist/cbom.cdx.json. test/crypto-policy.test.ts fails when a file
 * under src/ or web/src/ uses an algorithm that is not here, when an entry's
 * `usedIn` stops matching the files that use it, or when the policy's table or
 * lists stop matching the entries.
 *
 * No imports, so build.ts can load this file directly with Node's type
 * stripping.
 */

/** A CycloneDX 1.6 cryptographic primitive (`algorithmProperties.primitive`). */
export type CryptoPrimitive =
  | "drbg"
  | "mac"
  | "block-cipher"
  | "stream-cipher"
  | "signature"
  | "hash"
  | "pke"
  | "xof"
  | "kdf"
  | "key-agree"
  | "kem"
  | "ae"
  | "combiner"
  | "other"
  | "unknown";

export interface CryptoAlgorithm {
  /** The name the policy's allowlist table shows in its Algorithm column. */
  readonly name: string;
  readonly primitive: CryptoPrimitive;
  /** Every file under src/ and web/src/ that uses it, sorted. */
  readonly usedIn: readonly string[];
  /** Whether it resists an attacker with a large quantum computer. */
  readonly quantumSafe: boolean;
  /** Its object identifier, where one exists. */
  readonly oid?: string;
  /** Its COSE algorithm id, for an algorithm a WebAuthn passkey signs with. */
  readonly coseId?: number;
}

/** What the pages say of a passkey's key. */
export interface KeyKind {
  /** The algorithm's name in the inventory, such as ES256. */
  readonly algorithm: string;
  /** Whether it resists an attacker with a large quantum computer; false is a classical key. */
  readonly quantumSafe: boolean;
}

/** Something with a passkey's key; `keyKind` is left out when Klyro does not know the key's algorithm. */
export interface WithKeyKind {
  readonly keyKind?: KeyKind;
}

export const CRYPTO_INVENTORY = [
  {
    // createHash("sha256"), and SHA-256 through WebCrypto. What each file hashes is in the policy, under "Where each algorithm is used".
    name: "sha256",
    primitive: "hash",
    oid: "2.16.840.1.101.3.4.2.1",
    quantumSafe: true,
    usedIn: [
      "src/away.ts",
      "src/crypto/device-signature.ts",
      "src/decisions/model.ts",
      "src/decisions/passkey.ts",
      "src/decisions/remote-keys.ts",
      "src/drafts/issue-text.ts",
      "src/egress/authority.ts",
      "src/egress/proxy.ts",
      "src/environments/service.ts",
      "src/environments/store.ts",
      "src/findings-promote.ts",
      "src/github/linked-cache.ts",
      "src/github/search-cache.ts",
      "src/identity/common.ts",
      "src/linear/key.ts",
      "src/linear/tracker.ts",
      "src/lock.ts",
      "src/pipeline/acceptance.ts",
      "src/pipeline/finished-track.ts",
      "src/pipeline/held-findings.ts",
      "src/pipeline/merge-hold.ts",
      "src/pipeline/overlaps.ts",
      "src/pipeline/repo-trust.ts",
      "src/pipeline/runner.ts",
      "src/pipeline/section-gate.ts",
      "src/pipeline/section-question.ts",
      "src/pipeline/trust.ts",
      "src/quality/scenario.ts",
      "src/runtimes/claude-code/plugin.ts",
      "src/runtimes/codex/session-hooks.ts",
      "src/sessions/activity.ts",
      "src/sessions/need-secret.ts",
      "src/sessions/service.ts",
      "src/tickets/brief.ts",
      "src/tracks/service.ts",
      "src/verify.ts",
      "web/src/signed-config.ts",
      "web/src/views/settings/SigningKey.tsx",
    ],
  },
  {
    // The OS CSPRNG through randomBytes, randomInt, randomUUID or crypto.getRandomValues.
    name: "CSPRNG",
    primitive: "drbg",
    quantumSafe: true,
    usedIn: [
      "src/broker.ts", // The id that joins the two lines of a run in the log of used secrets.
      "src/decisions/passkey.ts",
      "src/decisions/remote-keys.ts",
      "src/doctor.ts",
      "src/drafts/store.ts",
      "src/egress/authority.ts",
      "src/egress/session-file.ts",
      "src/findings.ts",
      "src/friction.ts",
      "src/fsutil.ts",
      "src/identity/common.ts",
      "src/identity/oauth.ts",
      "src/identity/store.ts",
      "src/key-relay/relay.ts",
      "src/mcp/server.ts",
      "src/memory.ts",
      "src/push/queue.ts",
      "src/quality/ci-proof.ts",
      "src/quality/prove-queue.ts",
      "src/release-git.ts", // A separator between the files git prints that no file's text can match: no key, no secret.
      "src/runtimes/claude-code/author-trial/trial.ts",
      "src/runtimes/claude-code/plugin.ts",
      "src/runtimes/codex/sandbox.ts",
      "src/runtimes/opencode/run.ts",
      "src/sessions/canary.ts",
      "src/sessions/tmux.ts",
      "src/snapshot.ts",
      "src/web/runtime-sign-ins.ts",
    ],
  },
  {
    // Constant-time comparison. What each file compares is in the policy, under "Where each algorithm is used".
    name: "timingSafeEqual",
    primitive: "other",
    quantumSafe: true,
    usedIn: ["src/decisions/remote-keys.ts", "src/egress/proxy.ts", "src/identity/common.ts", "src/key-relay/relay.ts"],
  },
  {
    // The passkey algorithms Klyro offers and accepts, verified only: an authenticator signs.
    name: "ML-DSA-44",
    primitive: "signature",
    oid: "2.16.840.1.101.3.4.3.17",
    coseId: -48,
    quantumSafe: true,
    usedIn: ["src/decisions/passkey.ts"],
  },
  {
    name: "EdDSA",
    primitive: "signature",
    oid: "1.3.101.112",
    coseId: -8,
    quantumSafe: false,
    usedIn: ["src/decisions/passkey.ts"],
  },
  {
    // Passkeys and the mobile app's device keys, verified only, and the JWT of Apple's push service: ECDSA on P-256.
    name: "ES256",
    primitive: "signature",
    oid: "1.2.840.10045.4.3.2",
    coseId: -7,
    quantumSafe: false,
    usedIn: ["src/crypto/device-signature.ts", "src/decisions/passkey.ts", "src/push/apple.ts"],
  },
  {
    name: "RS256",
    primitive: "signature",
    oid: "1.2.840.113549.1.1.11",
    coseId: -257,
    quantumSafe: false,
    usedIn: ["src/decisions/passkey.ts"],
  },
  {
    name: "RSA-SHA256",
    primitive: "signature",
    oid: "1.2.840.113549.1.1.11",
    quantumSafe: false,
    usedIn: ["src/github/app.ts", "src/push/google.ts"],
  },
  {
    // On P-256 with SHA-256: the egress authority signs its own certificate and its hosts'. The tools that verify them set the algorithm.
    name: "ECDSA",
    primitive: "signature",
    oid: "1.2.840.10045.4.3.2",
    quantumSafe: false,
    usedIn: ["src/egress/authority.ts"],
  },
  {
    // The hybrid TLS group the remote portal's endpoint should negotiate; Node offers it by default, and doctor checks it.
    name: "X25519MLKEM768",
    primitive: "kem",
    quantumSafe: true,
    usedIn: ["src/remote/key-exchange.ts"],
  },
  {
    // npm's lockfile integrity is SHA-512; `klyro verify` compares tarballs with it, and keeps the hash of package-lock.json with its result.
    name: "sha512",
    primitive: "hash",
    oid: "2.16.840.1.101.3.4.2.3",
    quantumSafe: true,
    usedIn: ["src/verify.ts"],
  },
] as const satisfies readonly CryptoAlgorithm[];

/**
 * The COSE algorithm ids a passkey may use, in the inventory's order, which is
 * the order Klyro offers them in: ML-DSA-44, EdDSA, ES256, RS256.
 */
export const WEBAUTHN_ALGORITHM_IDS: readonly number[] = CRYPTO_INVENTORY.flatMap((entry: CryptoAlgorithm) =>
  entry.coseId === undefined ? [] : [entry.coseId],
);
