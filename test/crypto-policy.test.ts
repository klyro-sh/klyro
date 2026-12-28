import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { buildCbom, type Cbom } from "../src/crypto/cbom.js";
import { CRYPTO_INVENTORY, type CryptoAlgorithm, WEBAUTHN_ALGORITHM_IDS } from "../src/crypto/inventory.js";
import { HYBRID_GROUP } from "../src/remote/key-exchange.js";
import { stripComments } from "./strip-comments.js";

/**
 * Keeps Klyro's code inside docs/security/crypto-policy.md. It reads every
 * .ts and .tsx file under src/ and web/src/ and finds crypto calls by
 * pattern, not by type analysis: a call through an alias or a re-export
 * could slip past (the brief's accepted edge case), and the bad-input cases
 * below pin the patterns.
 */

const ROOT = join(import.meta.dirname, "..");
const SOURCE_ROOTS = ["src", "web/src"];
const POLICY = join(ROOT, "docs/security/crypto-policy.md");

/** Files allowed to use Math.random, each with why it is not a secret, id or nonce. None today. */
const MATH_RANDOM_ALLOWED: Record<string, string> = {};

/** node:crypto functions whose algorithm the policy checks, with the argument that names it. */
const ALGORITHM_CALLS: Record<string, number | "self"> = {
  createHash: 0,
  createHmac: 0,
  createCipheriv: 0,
  createDecipheriv: 0,
  createSign: 0,
  createVerify: 0,
  sign: 0,
  verify: 0,
  generateKeyPair: 0,
  generateKeyPairSync: 0,
  pbkdf2: 4,
  pbkdf2Sync: 4,
  hkdf: 0,
  hkdfSync: 0,
  // scrypt names no algorithm: the function is the algorithm.
  scrypt: "self",
  scryptSync: "self",
};
/**
 * WebCrypto's SubtleCrypto methods, with the arguments that name an algorithm.
 * The rest take one at 0. exportKey names none: its first argument is a key format.
 */
const SUBTLE_ALGORITHM_ARGS: Record<string, number[]> = {
  importKey: [2],
  exportKey: [],
  wrapKey: [3],
  unwrapKey: [3, 4],
  deriveKey: [0, 2],
};
const CSPRNG_CALLS =["randomBytes", "randomInt", "randomUUID", "getRandomValues"];
const FORBIDDEN = new Set(["md5", "sha1"]);

interface Scan {
  /** Policy violations, each naming the file and line. */
  errors: string[];
  /** The inventory entries this file uses, by name. */
  uses: Set<string>;
}

/** The top-level arguments of the call whose `(` is at `open`, as source text. */
function callArguments(text: string, open: number): string[] {
  const args: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let start = open + 1;
  for (let i = open + 1; i < text.length; i++) {
    const c = text[i]!;
    if (quote !== undefined) {
      if (c === "\\") i++;
      else if (c === quote) quote = undefined;
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" && depth === 0) {
      const last = text.slice(start, i).trim();
      if (last !== "" || args.length > 0) args.push(last);
      return args;
    } else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === "," && depth === 0) {
      args.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  return args;
}

/** A string literal's value, or undefined when the argument is anything else. */
function literal(arg: string | undefined): string | undefined {
  const m = /^(?:"([^"\\]*)"|'([^'\\]*)'|`([^`\\$]*)`)$/.exec(arg ?? "");
  return m === null ? undefined : (m[1] ?? m[2] ?? m[3]);
}

const lineOf = (text: string, index: number): number => text.slice(0, index).split("\n").length;

/** An algorithm name compared without case or dashes, so WebCrypto's "SHA-256" is node's "sha256". */
const normalize = (name: string): string => name.toLowerCase().replace(/-/g, "");

/** The inventory entries a call may name as its algorithm: not the CSPRNG, timingSafeEqual or a passkey algorithm. */
const allowedAlgorithms = (inventory: readonly CryptoAlgorithm[]): Map<string, string> =>
  new Map(inventory.filter((e) => e.coseId === undefined && e.primitive !== "drbg" && e.primitive !== "other").map((e) => [normalize(e.name), e.name]));

/** The local names a file imports from node:crypto: each name it uses, keyed by the export it stands for, and its namespace names. */
function cryptoImports(text: string): { named: Map<string, string>; namespaces: string[] } {
  const named = new Map<string, string>();
  const namespaces: string[] = [];
  for (const m of text.matchAll(/import\s+(?!type\s)([^;]*?)\s+from\s+["'](?:node:)?crypto["']/g)) {
    const clause = m[1]!;
    const braces = /\{([^}]*)\}/.exec(clause);
    for (const part of braces?.[1]?.split(",") ?? []) {
      const spec = part.trim();
      if (spec === "" || spec.startsWith("type ")) continue;
      const [exported, local] = spec.split(/\s+as\s+/);
      named.set(local ?? exported!, exported!);
    }
    const ns = /\*\s+as\s+(\w+)/.exec(clause);
    if (ns !== null) namespaces.push(ns[1]!);
    const def = /^(\w+)\s*(?:,|$)/.exec(clause.trim());
    if (def !== null) namespaces.push(def[1]!);
  }
  return { named, namespaces };
}

/** Checks one source file against the policy, given its path relative to the repo. */
function scanSource(file: string, source: string, inventory: readonly CryptoAlgorithm[] = CRYPTO_INVENTORY): Scan {
  const text = stripComments(source, file);
  const errors: string[] = [];
  const uses = new Set<string>();
  const allowed = allowedAlgorithms(inventory);
  const csprng = inventory.find((e) => e.primitive === "drbg")?.name;
  const timingSafe = inventory.find((e) => e.name === "timingSafeEqual")?.name;
  const { named, namespaces } = cryptoImports(text);

  // Every call to a node:crypto function: by its imported local name, or through a namespace import.
  const calls: Array<{ fn: string; index: number; open: number }> = [];
  for (const [local, exported] of named) {
    for (const m of text.matchAll(new RegExp(`(?<![\\w.$])${local}\\s*\\(`, "g"))) calls.push({ fn: exported, index: m.index, open: m.index + m[0].length - 1 });
  }
  for (const ns of namespaces) {
    for (const m of text.matchAll(new RegExp(`(?<![\\w.$])${ns}\\.(\\w+)\\s*\\(`, "g"))) calls.push({ fn: m[1]!, index: m.index, open: m.index + m[0].length - 1 });
  }

  const checkAlgorithm = (where: string, call: string, algorithm: string | undefined): void => {
    if (algorithm === undefined) {
      errors.push(`${where}: ${call} names its algorithm with something other than a string literal; name it literally so the policy can check it`);
      return;
    }
    const key = normalize(algorithm);
    if (FORBIDDEN.has(key)) {
      errors.push(`${where}: ${call} uses ${algorithm}, which the crypto policy forbids; use sha256`);
      return;
    }
    const entry = allowed.get(key);
    if (entry === undefined) {
      errors.push(`${where}: ${call} uses ${algorithm}, which is not in src/crypto/inventory.ts; add it there and to the policy's allowlist, or use an algorithm that is`);
      return;
    }
    uses.add(entry);
  };

  for (const { fn, index, open } of calls) {
    const where = `${file}:${lineOf(text, index)}`;
    if (CSPRNG_CALLS.includes(fn)) {
      if (csprng !== undefined) uses.add(csprng);
      continue;
    }
    if (fn === "timingSafeEqual") {
      if (timingSafe !== undefined) uses.add(timingSafe);
      continue;
    }
    const position = ALGORITHM_CALLS[fn];
    if (position === undefined) continue;
    const args = callArguments(text, open);
    checkAlgorithm(where, fn, position === "self" ? fn : literal(args[position]));
    // A check names only its hash, so an ECDSA one says so with dsaEncoding: with SHA-256 it is ES256.
    if (fn === "verify" || fn === "createVerify") {
      if (fn === "verify" && /\bdsaEncoding\s*:\s*"der"/.test(args[2] ?? "") && normalize(literal(args[0]) ?? "") === "sha256") uses.add("ES256");
      else errors.push(`${where}: ${fn} does not show which signature it checks; call verify("sha256", ...) with dsaEncoding: "der" for ES256, or teach this check the new algorithm`);
    }
  }

  // WebCrypto: crypto.subtle (or globalThis.crypto.subtle) with a literal algorithm name.
  for (const m of text.matchAll(/\bsubtle\s*\.\s*(\w+)\s*\(/g)) {
    const where = `${file}:${lineOf(text, m.index)}`;
    const args = callArguments(text, m.index + m[0].length - 1);
    for (const position of SUBTLE_ALGORITHM_ARGS[m[1]!] ?? [0]) {
      const arg = args[position] ?? "";
      const name = literal(arg) ?? literal(/^\{[^}]*\bname\s*:\s*([^,}]+)/.exec(arg)?.[1]?.trim());
      checkAlgorithm(where, `crypto.subtle.${m[1]}`, name);
    }
  }
  // The CSPRNG through the global crypto object, as the web app would reach it.
  if (csprng !== undefined && /\bcrypto\s*\.\s*(?:getRandomValues|randomUUID)\s*\(/.test(text)) uses.add(csprng);

  for (const m of text.matchAll(/\bMath\s*\.\s*random\b/g)) {
    if (MATH_RANDOM_ALLOWED[file] === undefined) {
      errors.push(`${file}:${lineOf(text, m.index)}: Math.random is not a CSPRNG; use randomBytes, randomInt or randomUUID from node:crypto`);
    }
  }

  // Passkey algorithms: the file that passes the inventory's COSE ids to @simplewebauthn/server.
  if (/\bsupportedAlgorithmIDs\s*:/.test(text)) for (const e of inventory) if (e.coseId !== undefined) uses.add(e.name);

  // The hybrid TLS group: a file that names it in a string literal. The inventory's own name fields are not a use.
  const hybrid = inventory.find((e) => e.name === HYBRID_GROUP)?.name;
  if (hybrid !== undefined && file !== "src/crypto/inventory.ts" && /(["'`])X25519MLKEM768\1/.test(text)) uses.add(hybrid);

  // Narrowing the TLS groups would undo Node's hybrid default, which the policy relies on.
  for (const m of text.matchAll(/\becdhCurve["']?\s*[:=](?!=)/g)) {
    errors.push(`${file}:${lineOf(text, m.index)}: sets ecdhCurve, which narrows the TLS groups and undoes Node's hybrid ${HYBRID_GROUP} default; leave it unset`);
  }
  for (const m of text.matchAll(/\bDEFAULT_ECDH_CURVE\s*=(?!=)/g)) {
    errors.push(`${file}:${lineOf(text, m.index)}: assigns DEFAULT_ECDH_CURVE, which narrows the TLS groups and undoes Node's hybrid ${HYBRID_GROUP} default; leave it unset`);
  }

  return { errors, uses };
}

/** Each inventory entry's usedIn against the files that use it, both ways. */
function checkUsedIn(usesByFile: Map<string, Set<string>>, inventory: readonly CryptoAlgorithm[] = CRYPTO_INVENTORY): string[] {
  const errors: string[] = [];
  for (const entry of inventory) {
    const listed = new Set(entry.usedIn);
    for (const [file, uses] of usesByFile) {
      if (uses.has(entry.name) && !listed.has(file)) errors.push(`${file} uses ${entry.name} but is not in its usedIn in src/crypto/inventory.ts`);
    }
    for (const file of listed) {
      if (!usesByFile.get(file)?.has(entry.name)) errors.push(`${file} is in ${entry.name}'s usedIn in src/crypto/inventory.ts but no longer uses it`);
    }
  }
  return errors;
}

/** The policy's `Algorithm | Primitive | Used in | Quantum-safe` table against the inventory. */
function checkPolicyTable(markdown: string, inventory: readonly CryptoAlgorithm[] = CRYPTO_INVENTORY): string[] {
  const lines = markdown.split("\n");
  const header = lines.findIndex((l) => /^\|\s*Algorithm\s*\|\s*Primitive\s*\|\s*Used in\s*\|\s*Quantum-safe\s*\|\s*$/.test(l));
  if (header === -1) return ["docs/security/crypto-policy.md has no `Algorithm | Primitive | Used in | Quantum-safe` table"];
  const rows = new Map<string, { primitive: string; usedIn: string; quantumSafe: string }>();
  for (const line of lines.slice(header + 2)) {
    if (!line.startsWith("|")) break;
    const cells = line.split("|").slice(1, -1).map((c) => c.trim().replace(/^`|`$/g, ""));
    rows.set(cells[0] ?? "", { primitive: cells[1] ?? "", usedIn: cells[2] ?? "", quantumSafe: cells[3] ?? "" });
  }
  const errors: string[] = [];
  for (const entry of inventory) {
    const row = rows.get(entry.name);
    if (row === undefined) {
      errors.push(`the policy's allowlist table has no row for ${entry.name}`);
      continue;
    }
    if (row.primitive !== entry.primitive) errors.push(`the policy's allowlist table says ${entry.name} is ${row.primitive}; the inventory says ${entry.primitive}`);
    // "Used in" lists exactly the entry's usedIn files, as a set.
    const cited = new Set(row.usedIn.match(/\b(?:web\/)?src\/[\w./-]+\.tsx?\b/g) ?? []);
    for (const file of entry.usedIn) {
      if (!cited.has(file)) errors.push(`the policy's allowlist table's Used in for ${entry.name} leaves out ${file}`);
    }
    for (const file of cited) {
      if (!entry.usedIn.includes(file)) errors.push(`the policy's allowlist table's Used in for ${entry.name} lists ${file}, which is not in its usedIn`);
    }
    const safe = entry.quantumSafe ? "yes" : "no";
    if (row.quantumSafe !== safe) errors.push(`the policy's allowlist table says ${entry.name} is quantum-safe "${row.quantumSafe}"; the inventory says "${safe}"`);
  }
  for (const name of rows.keys()) {
    if (!inventory.some((e) => e.name === name)) errors.push(`the policy's allowlist table lists ${name}, which is not in src/crypto/inventory.ts`);
  }
  return errors;
}

async function sourceFiles(): Promise<string[]> {
  const files: string[] = [];
  for (const root of SOURCE_ROOTS) {
    for (const entry of await readdir(join(ROOT, root), { recursive: true, withFileTypes: true })) {
      if (entry.isFile() && /\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
        files.push(relative(ROOT, join(entry.parentPath, entry.name)).split(sep).join("/"));
      }
    }
  }
  return files.sort();
}

async function scanRepo(): Promise<{ errors: string[]; usesByFile: Map<string, Set<string>> }> {
  const errors: string[] = [];
  const usesByFile = new Map<string, Set<string>>();
  for (const file of await sourceFiles()) {
    const scan = scanSource(file, await readFile(join(ROOT, file), "utf8"));
    errors.push(...scan.errors);
    usesByFile.set(file, scan.uses);
  }
  return { errors, usesByFile };
}

describe("Klyro's code follows the crypto policy", () => {
  it("uses only inventory algorithms, named literally, and no Math.random", async () => {
    const { errors } = await scanRepo();
    expect(errors).toEqual([]);
  });

  it("lists in each inventory entry's usedIn exactly the files that use it", async () => {
    const { usesByFile } = await scanRepo();
    expect(checkUsedIn(usesByFile)).toEqual([]);
  });

  it("signs only the GitHub App JWT: createSign(\"RSA-SHA256\") in src/github/app.ts is the only createSign call under src/", async () => {
    const calls: string[] = [];
    for (const file of (await sourceFiles()).filter((f) => f.startsWith("src/"))) {
      const text = stripComments(await readFile(join(ROOT, file), "utf8"), file);
      for (const m of text.matchAll(/\bcreateSign\s*\(([^)]*)\)/g)) calls.push(`${file} ${m[1]}`);
    }
    expect(calls).toEqual(['src/github/app.ts "RSA-SHA256"']);
  });

  it("keeps the policy's allowlist table in step with the inventory", async () => {
    expect(checkPolicyTable(await readFile(POLICY, "utf8"))).toEqual([]);
  });

  it("passes the inventory's passkey algorithms to every WebAuthn registration call", async () => {
    // On Node 26 the library's default equals the inventory, so only the source shows a missing list.
    const text = stripComments(await readFile(join(ROOT, "src/decisions/passkey.ts"), "utf8"));
    const calls = [...text.matchAll(/\b(generateRegistrationOptions|verifyRegistrationResponse)\s*\(/g)];
    expect(calls.map((m) => m[1]).sort()).toEqual(["generateRegistrationOptions", "verifyRegistrationResponse"]);
    for (const m of calls) {
      const args = callArguments(text, m.index + m[0].length - 1).join(",");
      expect(args, m[1]).toMatch(/\bsupportedAlgorithmIDs\s*:\s*\[\s*\.\.\.WEBAUTHN_ALGORITHM_IDS\s*\]/);
    }
  });

  it("holds the eleven entries in order, with ML-DSA-44 and X25519MLKEM768 quantum-safe", () => {
    expect(CRYPTO_INVENTORY.map((e) => e.name)).toEqual(["sha256", "CSPRNG", "timingSafeEqual", "ML-DSA-44", "EdDSA", "ES256", "RS256", "RSA-SHA256", "ECDSA", "X25519MLKEM768", "sha512"]);
    expect(CRYPTO_INVENTORY.find((e) => e.name === "ML-DSA-44")?.quantumSafe).toBe(true);
    expect(CRYPTO_INVENTORY.find((e) => e.name === HYBRID_GROUP)).toEqual({ name: "X25519MLKEM768", primitive: "kem", quantumSafe: true, usedIn: ["src/remote/key-exchange.ts"] });
    expect(WEBAUTHN_ALGORITHM_IDS).toEqual([-48, -8, -7, -257]);
  });
});

describe("the policy check refuses", () => {
  const scan = (source: string) => scanSource("src/bad.ts", source).errors;

  it("md5", () => {
    expect(scan(`import { createHash } from "node:crypto";\nconst h = createHash("md5");`)).toEqual([
      "src/bad.ts:2: createHash uses md5, which the crypto policy forbids; use sha256",
    ]);
  });

  it("sha1 in an HMAC", () => {
    expect(scan(`import { createHmac } from "node:crypto";\ncreateHmac("sha1", k);`)).toEqual([
      "src/bad.ts:2: createHmac uses sha1, which the crypto policy forbids; use sha256",
    ]);
  });

  it("an algorithm in a variable", () => {
    expect(scan(`import { createHash } from "node:crypto";\n\nconst h = createHash(alg);`)).toEqual([
      "src/bad.ts:3: createHash names its algorithm with something other than a string literal; name it literally so the policy can check it",
    ]);
  });

  it("an algorithm the inventory does not list, under an imported alias or a namespace", () => {
    expect(scan(`import { createHash as h } from "node:crypto";\nh("sha384");`)).toEqual([
      "src/bad.ts:2: createHash uses sha384, which is not in src/crypto/inventory.ts; add it there and to the policy's allowlist, or use an algorithm that is",
    ]);
    expect(scan(`import * as c from "node:crypto";\nc.createCipheriv("aes-128-cbc", k, iv);`)).toEqual([
      "src/bad.ts:2: createCipheriv uses aes-128-cbc, which is not in src/crypto/inventory.ts; add it there and to the policy's allowlist, or use an algorithm that is",
    ]);
  });

  it("a key derivation the inventory does not list", () => {
    expect(scan(`import { scryptSync, pbkdf2Sync } from "node:crypto";\nscryptSync(p, s, 32);\npbkdf2Sync(p, s, 1, 32, "sha1");`)).toEqual([
      "src/bad.ts:2: scryptSync uses scryptSync, which is not in src/crypto/inventory.ts; add it there and to the policy's allowlist, or use an algorithm that is",
      "src/bad.ts:3: pbkdf2Sync uses sha1, which the crypto policy forbids; use sha256",
    ]);
  });

  it("crypto.subtle with an unlisted or non-literal algorithm", () => {
    expect(scan(`await crypto.subtle.digest("SHA-1", data);`)).toEqual([
      "src/bad.ts:1: crypto.subtle.digest uses SHA-1, which the crypto policy forbids; use sha256",
    ]);
    expect(scan(`await crypto.subtle.sign({ name: algo }, key, data);`)).toEqual([
      "src/bad.ts:1: crypto.subtle.sign names its algorithm with something other than a string literal; name it literally so the policy can check it",
    ]);
  });

  it("the algorithm of crypto.subtle.importKey, not its key format", () => {
    expect(scan(`await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);`)).toEqual([
      "src/bad.ts:1: crypto.subtle.importKey uses HMAC, which is not in src/crypto/inventory.ts; add it there and to the policy's allowlist, or use an algorithm that is",
    ]);
    expect(scan(`await crypto.subtle.exportKey("jwk", key);`)).toEqual([]);
  });

  it("a call hidden behind a regex literal that holds // or a quote", () => {
    expect(scan(`import { createHash } from "node:crypto";\nconst re = /\\/\\//; createHash("md5");`)).toEqual([
      "src/bad.ts:2: createHash uses md5, which the crypto policy forbids; use sha256",
    ]);
    expect(scan(`import { createHash } from "node:crypto";\nconst q = /"/;\n// createHash("md5")\ncreateHash("sha256");`)).toEqual([]);
  });

  it("nothing in a comment at the end of a code line", () => {
    expect(scan(`import { createHash } from "node:crypto";\ncreateHash("sha256"); // was createHash("md5")\nconst n = 1; /* not Math.random */`)).toEqual([]);
  });

  it("Math.random in a source file", () => {
    expect(scan(`const id = Math.random().toString(36);`)).toEqual([
      "src/bad.ts:1: Math.random is not a CSPRNG; use randomBytes, randomInt or randomUUID from node:crypto",
    ]);
  });

  it("nothing in a comment, and an allowed call", () => {
    expect(scan(`import { createHash } from "node:crypto";\n// createHash("md5") and Math.random\ncreateHash("sha256");`)).toEqual([]);
  });

  it("a file that narrows the TLS groups with ecdhCurve or DEFAULT_ECDH_CURVE", () => {
    expect(scan(`import tls from "node:tls";\nconst s = tls.connect({ ecdhCurve: "X25519" });`)).toEqual([
      "src/bad.ts:2: sets ecdhCurve, which narrows the TLS groups and undoes Node's hybrid X25519MLKEM768 default; leave it unset",
    ]);
    expect(scan(`import tls from "node:tls";\n\ntls.DEFAULT_ECDH_CURVE = "X25519";`)).toEqual([
      "src/bad.ts:3: assigns DEFAULT_ECDH_CURVE, which narrows the TLS groups and undoes Node's hybrid X25519MLKEM768 default; leave it unset",
    ]);
    // Reading the default, or naming it in a comment, is not narrowing it.
    expect(scan(`import tls from "node:tls";\nconst auto = tls.DEFAULT_ECDH_CURVE === "auto";\n// never set ecdhCurve: "X25519"`)).toEqual([]);
  });

  it("a file outside usedIn that names X25519MLKEM768, but not the inventory's own name field", async () => {
    const rogue = scanSource("src/bad.ts", `const group = "X25519MLKEM768";`);
    expect(rogue.errors).toEqual([]);
    expect(checkUsedIn(new Map([["src/bad.ts", rogue.uses]]), CRYPTO_INVENTORY.filter((e) => e.name === HYBRID_GROUP))).toEqual([
      "src/bad.ts uses X25519MLKEM768 but is not in its usedIn in src/crypto/inventory.ts",
      "src/remote/key-exchange.ts is in X25519MLKEM768's usedIn in src/crypto/inventory.ts but no longer uses it",
    ]);
    expect(scanSource("src/bad.ts", `// "X25519MLKEM768" in a comment`).uses.has(HYBRID_GROUP)).toBe(false);
    const inventory = scanSource("src/crypto/inventory.ts", await readFile(join(ROOT, "src/crypto/inventory.ts"), "utf8"));
    expect(inventory.uses.has(HYBRID_GROUP)).toBe(false);
    expect(checkUsedIn(new Map([["src/crypto/inventory.ts", inventory.uses], ["src/remote/key-exchange.ts", new Set([HYBRID_GROUP])]]), CRYPTO_INVENTORY.filter((e) => e.name === HYBRID_GROUP))).toEqual([]);
  });

  it("a file that uses an algorithm but is not in its usedIn, and one listed that no longer uses it", () => {
    const uses = new Map<string, Set<string>>();
    for (const entry of CRYPTO_INVENTORY as readonly CryptoAlgorithm[]) {
      for (const file of entry.usedIn) uses.set(file, (uses.get(file) ?? new Set()).add(entry.name));
    }
    expect(checkUsedIn(uses)).toEqual([]);
    uses.set("src/new.ts", new Set(["sha256"]));
    uses.get("src/away.ts")?.delete("sha256");
    expect(checkUsedIn(uses)).toEqual([
      "src/new.ts uses sha256 but is not in its usedIn in src/crypto/inventory.ts",
      "src/away.ts is in sha256's usedIn in src/crypto/inventory.ts but no longer uses it",
    ]);
  });

  it("a file that checks a device key's signature but is not in ES256's usedIn", async () => {
    const file = "src/crypto/device-signature.ts";
    const { errors, uses } = scanSource(file, await readFile(join(ROOT, file), "utf8"));
    expect(errors).toEqual([]);
    expect([...uses].sort()).toEqual(["ES256", "sha256"]);
    const es256 = (CRYPTO_INVENTORY as readonly CryptoAlgorithm[]).filter((e) => e.name === "ES256");
    const usesByFile = new Map([[file, uses], ["src/decisions/passkey.ts", new Set(["ES256"])]]);
    expect(checkUsedIn(usesByFile, es256)).toEqual([]);
    expect(checkUsedIn(usesByFile, es256.map((e) => ({ ...e, usedIn: e.usedIn.filter((f) => f !== file) })))).toEqual([
      `${file} uses ES256 but is not in its usedIn in src/crypto/inventory.ts`,
    ]);
  });

  it("a signature check that does not show its algorithm", () => {
    const unnamed = (fn: string) =>
      `src/bad.ts:2: ${fn} does not show which signature it checks; call verify("sha256", ...) with dsaEncoding: "der" for ES256, or teach this check the new algorithm`;
    expect(scan(`import { verify } from "node:crypto";\nverify("sha256", data, key, signature);`)).toEqual([unnamed("verify")]);
    expect(scan(`import { createVerify } from "node:crypto";\ncreateVerify("sha256").update(data);`)).toEqual([unnamed("createVerify")]);
  });

  it("a policy table missing an inventory entry", async () => {
    const policy = await readFile(POLICY, "utf8");
    const withoutRs256 = policy.split("\n").filter((l) => !l.startsWith("| RS256 |")).join("\n");
    expect(checkPolicyTable(withoutRs256)).toEqual(["the policy's allowlist table has no row for RS256"]);
    const swapped = policy.replace("`src/away.ts`, ", "`src/new.ts`, ");
    expect(checkPolicyTable(swapped)).toEqual([
      "the policy's allowlist table's Used in for sha256 leaves out src/away.ts",
      "the policy's allowlist table's Used in for sha256 lists src/new.ts, which is not in its usedIn",
    ]);
    expect(checkPolicyTable("# No table here")).toEqual(["docs/security/crypto-policy.md has no `Algorithm | Primitive | Used in | Quantum-safe` table"]);
  });
});

/** CycloneDX 1.6's cryptographic primitives (`algorithmProperties.primitive`). */
const CYCLONEDX_PRIMITIVES = ["drbg", "mac", "block-cipher", "stream-cipher", "signature", "hash", "pke", "xof", "kdf", "key-agree", "kem", "ae", "combiner", "other", "unknown"];

describe("the CBOM", () => {
  it("is CycloneDX 1.6 with one cryptographic-asset component per inventory entry", () => {
    // Through JSON, as dist/cbom.cdx.json holds it.
    const bom = JSON.parse(JSON.stringify(buildCbom(CRYPTO_INVENTORY, "1.2.3"))) as Cbom;
    expect(bom.bomFormat).toBe("CycloneDX");
    expect(bom.specVersion).toBe("1.6");
    expect(bom.components.map((c) => c.name)).toEqual(CRYPTO_INVENTORY.map((e) => e.name));
    for (const component of bom.components) {
      expect(component.type).toBe("cryptographic-asset");
      expect(component.cryptoProperties.assetType).toBe("algorithm");
      expect(CYCLONEDX_PRIMITIVES).toContain(component.cryptoProperties.algorithmProperties.primitive);
    }
    expect(new Set(bom.components.map((c) => c["bom-ref"])).size).toBe(CRYPTO_INVENTORY.length);
    expect(bom.components.find((c) => c.name === "ML-DSA-44")?.cryptoProperties.oid).toBe("2.16.840.1.101.3.4.3.17");
    expect(bom.components.find((c) => c.name === "X25519MLKEM768")?.cryptoProperties.algorithmProperties.primitive).toBe("kem");
  });
});
