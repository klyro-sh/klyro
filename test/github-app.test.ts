import { generateKeyPairSync, verify } from "node:crypto";
import { chmod, link, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { appJwt, readAppKey } from "../src/github/app.js";
import { checkRunOutput, SUMMARY_CUT_NOTE, SUMMARY_MAX_BYTES } from "../src/quality/check-run.js";
import type { Finding } from "../src/quality/report.js";
import { runProcess } from "../src/exec.js";
import { nodeSafeFileSystem, type SafeFileSystem } from "../src/sessions/safe-read.js";
import { rejectionWithin, tempDir } from "./helpers.js";

const RSA = generateKeyPairSync("rsa", { modulusLength: 2048 });
const RSA_PEM = RSA.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const EC_PEM = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();

describe("readAppKey", () => {
  /** A config folder with `github-app.pem` holding `text` at `mode`. */
  async function configWith(text: string | undefined, mode = 0o600): Promise<{ dir: string; path: string }> {
    const dir = await tempDir();
    const path = join(dir, "github-app.pem");
    if (text !== undefined) {
      await writeFile(path, text, { mode });
      await chmod(path, mode);
    }
    return { dir, path };
  }

  /** The refusal's message, which must name the path and quote no line of the file. */
  async function refusal(dir: string, path: string, fileText: string, fs?: SafeFileSystem): Promise<string> {
    const message = await rejectionWithin(readAppKey(dir, fs), 2000);
    expect(message).toContain(`the GitHub App key ${path} `);
    for (const line of fileText.split("\n").filter((l) => l.trim().length > 3)) expect(message).not.toContain(line);
    return message;
  }

  it("reads an RSA key the owner alone can read", async () => {
    const { dir } = await configWith(RSA_PEM);
    const key = await readAppKey(dir);
    expect(key.asymmetricKeyType).toBe("rsa");
    expect(key.type).toBe("private");
  });

  it("refuses a missing file, a loose mode, a symlink, a folder and a second hard link", async () => {
    const missing = await configWith(undefined);
    expect(await refusal(missing.dir, missing.path, "")).toMatch(/is missing or changed while it was read$/);

    for (const mode of [0o644, 0o640]) {
      const loose = await configWith(RSA_PEM, mode);
      const text = `can be read or written by others (mode 0${mode.toString(8)}); run chmod 600 ${loose.path}`;
      expect(await refusal(loose.dir, loose.path, RSA_PEM)).toContain(text);
    }

    const elsewhere = await configWith(RSA_PEM);
    const linked = await configWith(undefined);
    await symlink(elsewhere.path, linked.path);
    expect(await refusal(linked.dir, linked.path, RSA_PEM)).toMatch(/is a symlink$/);

    const folder = await configWith(undefined);
    await mkdir(folder.path);
    expect(await refusal(folder.dir, folder.path, "")).toMatch(/is not a regular file$/);

    const hard = await configWith(RSA_PEM);
    await link(hard.path, join(hard.dir, "copy.pem"));
    expect(await refusal(hard.dir, hard.path, RSA_PEM)).toMatch(/has more than one hard link$/);
  });

  it("refuses a FIFO at once instead of waiting on it", async () => {
    const fifo = await configWith(undefined);
    expect((await runProcess("mkfifo", [fifo.path])).code).toBe(0);
    expect(await refusal(fifo.dir, fifo.path, "")).toMatch(/is not a regular file$/);
  });

  it("refuses a file over 16 KiB, an EC key and text that is not a key", async () => {
    const big = `${RSA_PEM}${"x".repeat(16 * 1024)}`;
    const large = await configWith(big);
    expect(await refusal(large.dir, large.path, RSA_PEM)).toMatch(/is over 16 KiB$/);

    const ec = await configWith(EC_PEM);
    expect(await refusal(ec.dir, ec.path, EC_PEM)).toMatch(/is not an RSA private key$/);

    const words = "-----BEGIN PRIVATE KEY-----\nthis is not a key at all\n-----END PRIVATE KEY-----\n";
    const text = await configWith(words);
    expect(await refusal(text.dir, text.path, words)).toMatch(/is not an RSA private key$/);
  });

  it("refuses a key another user owns", async () => {
    const { dir, path } = await configWith(RSA_PEM);
    const foreign: SafeFileSystem = {
      ...nodeSafeFileSystem,
      open: async (p, flags) => {
        const handle = await nodeSafeFileSystem.open(p, flags);
        return {
          read: (...args) => handle.read(...args),
          close: () => handle.close(),
          stat: async () => ({ ...(await handle.stat()), isFile: () => true, uid: (process.getuid?.() ?? 0) + 1 }),
        };
      },
    };
    expect(await refusal(dir, path, RSA_PEM, foreign)).toMatch(/is not owned by you$/);
  });
});

describe("appJwt", () => {
  it("signs an RS256 JWT for the App that verifies with its public key", () => {
    const now = 1_800_000_000;
    const jwt = appJwt(31337, RSA.privateKey, now);
    const [header = "", payload = "", signature = ""] = jwt.split(".");
    expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as { iat: number; exp: number; iss: unknown };
    expect(claims.iss).toBe("31337");
    expect(claims.iat).toBe(now - 60);
    expect(claims.exp - claims.iat).toBe(600);
    expect(verify("RSA-SHA256", Buffer.from(`${header}.${payload}`), RSA.publicKey, Buffer.from(signature, "base64url"))).toBe(true);
  });
});

describe("checkRunOutput", () => {
  const finding = (over: Partial<Finding>): Finding =>
    ({
      id: "R1",
      source: "review",
      severity: "high",
      file: "src/a.ts",
      line: 3,
      title: "Off by one",
      scenario: "x",
      confidence: "high",
      verdict: "confirmed",
      disposition: { kind: "fixed", commit: "d".repeat(40) },
      ...over,
    }) as Finding;

  it("keeps a block under the limit, and takes its heading as the title without ### and at most 200 characters", () => {
    const block = "### Security review: passed on aaaaaaa\n\nNo findings.";
    expect(checkRunOutput("security", block)).toEqual({ title: "Security review: passed on aaaaaaa", summary: block, annotations: [] });
    expect(checkRunOutput("review", `### ${"t".repeat(300)}\nbody`).title.length).toBeLessThanOrEqual(200);
  });

  it("cuts a summary over 65,000 UTF-8 bytes on a character boundary, ending with the note", () => {
    // Three bytes per character, so the cut falls inside a character unless it is placed with care.
    const block = `### Code review: passed\n\n${"é漢".repeat(20_000)}`;
    const { summary } = checkRunOutput("review", block);
    expect(Buffer.byteLength(summary, "utf8")).toBeLessThanOrEqual(SUMMARY_MAX_BYTES);
    expect(summary.endsWith(`\n${SUMMARY_CUT_NOTE}`)).toBe(true);
    expect(summary).not.toContain("�");
    expect(block.startsWith(summary.slice(0, -SUMMARY_CUT_NOTE.length - 2))).toBe(true);
  });

  it("maps severities to annotation levels and leaves out findings without a line, and proof gets none", () => {
    const findings = [
      finding({ id: "C1", severity: "critical", line: 1 }),
      finding({ id: "H1", severity: "high", line: 2 }),
      finding({ id: "M1", severity: "medium", line: 3, disposition: { kind: "declined", reason: "Out of scope: the brief leaves it out." } }),
      finding({ id: "L1", severity: "low", line: 4 }),
      finding({ id: "N1", severity: "low", line: undefined }),
    ];
    const { annotations } = checkRunOutput("review", "### Code review: passed", findings);
    expect(annotations.map((a) => [a.title, a.annotation_level, a.path, a.start_line, a.end_line])).toEqual([
      ["C1 critical", "failure", "src/a.ts", 1, 1],
      ["H1 high", "failure", "src/a.ts", 2, 2],
      ["M1 medium", "warning", "src/a.ts", 3, 3],
      ["L1 low", "notice", "src/a.ts", 4, 4],
    ]);
    expect(annotations[2]?.message).toBe("Off by one Declined: Out of scope: the brief leaves it out.");
    expect(checkRunOutput("proof", "### Proof: passed", findings).annotations).toEqual([]);
  });
});
