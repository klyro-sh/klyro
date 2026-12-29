import { chmod, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runProcess, type Runner, type RunOptions, type RunResult } from "../src/exec.js";
import type { ReleaseDeps, UnavailableCode } from "../src/release-git.js";
import { checkReleaseTag, fetchReleaseTags, readSigners, type ReleaseResult, resolveRelease, type RefusedCode, resolveUpdateTarget, SIGNERS_FILE, TOOLS_MESSAGE } from "../src/release.js";
import { releaseSentence } from "../src/release-text.js";

/** Holds the keys, the repos and the clones; nothing outside it is read or written. */
let home: string;
/** Klyro's state folder; no test makes it. */
let stateDir: string;
let env: NodeJS.ProcessEnv;
let origin: string;
/** A clone of `origin` at `mid`, which every test copies. */
let template: string;
let alice: Key;
let bob: Key;
/** `base` lists alice; `mid` and `top` follow it on main; `side` follows `base` on a branch of its own. */
const commits = { base: "", mid: "", top: "", side: "" };

interface Key {
  readonly file: string;
  /** Type and base64, as a signers file holds them. */
  readonly pub: string;
  readonly fingerprint: string;
}

async function ok(program: string, args: readonly string[], options: RunOptions = {}): Promise<string> {
  const result = await runProcess(program, args, { env, ...options });
  if (result.code !== 0) throw new Error(`${program} ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

const git = (cwd: string, ...args: string[]) => ok("git", ["-C", cwd, ...args]);

async function makeKey(name: string): Promise<Key> {
  const file = join(home, name);
  await ok("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", `${name}-comment`, "-f", file]);
  const pub = (await readFile(`${file}.pub`, "utf8")).split(" ").slice(0, 2).join(" ");
  const fingerprint = (await ok("ssh-keygen", ["-lf", `${file}.pub`])).split(" ")[1] ?? "";
  return { file, pub, fingerprint };
}

const listing = (...keys: Key[]) => keys.map((key) => `owner namespaces="git" ${key.pub}\n`).join("");

/** Commits `files` on what is checked out; an undefined text removes the file. */
async function commit(repo: string, message: string, files: Record<string, string | undefined> = {}): Promise<string> {
  for (const [name, text] of Object.entries(files)) {
    await rm(join(repo, name), { recursive: true, force: true });
    if (text === undefined) continue;
    await mkdir(dirname(join(repo, name)), { recursive: true });
    await writeFile(join(repo, name), text);
  }
  await git(repo, "add", "-A");
  await git(repo, "commit", "--quiet", "--allow-empty", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

let copies = 0;
async function copyOf(repo: string): Promise<string> {
  const to = join(home, `copy-${(copies += 1)}`);
  await cp(repo, to, { recursive: true });
  return to;
}

/** A clone whose HEAD is `at`, tracking origin/main at `top`. */
async function cloneAt(at: string = commits.mid): Promise<string> {
  const root = await copyOf(template);
  if (at !== commits.mid) await git(root, "reset", "--quiet", "--hard", at);
  return root;
}

/** A clone whose HEAD holds what `write` put there, with one commit ahead of it on the tracked branch. */
async function cloneWith(write: (root: string) => Promise<unknown>, next: Record<string, string | undefined> = {}): Promise<{ root: string; ahead: string }> {
  const root = await cloneAt();
  await rm(join(root, SIGNERS_FILE));
  await mkdir(join(root, ".github"), { recursive: true });
  await write(root);
  const head = await commit(root, "installed");
  const ahead = await commit(root, "next", next);
  await git(root, "update-ref", "refs/remotes/origin/main", ahead);
  await git(root, "reset", "--quiet", "--hard", head);
  return { root, ahead };
}

const withSigners = (text: string, next?: Record<string, string | undefined>) => cloneWith((root) => writeFile(join(root, SIGNERS_FILE), text), next);

/** Tags `target` with git itself, signed by `key`; the tag object's id. */
async function sign(repo: string, tag: string, target: string, key: Key = alice, message = "release"): Promise<string> {
  await git(repo, "-c", "gpg.format=ssh", "-c", `user.signingkey=${key.file}`, "tag", "-s", "-m", message, tag, target);
  return git(repo, "rev-parse", `refs/tags/${tag}`);
}

/** Points a tag at a tag object with exactly this text. */
async function rawTag(repo: string, tag: string, text: string): Promise<void> {
  const id = await ok("git", ["-C", repo, "hash-object", "-t", "tag", "-w", "--literally", "--stdin"], { input: text });
  await git(repo, "update-ref", `refs/tags/${tag}`, id);
}

/** The text with alice's SSH signature after it, as git places it. */
async function signedText(text: string): Promise<string> {
  const signature = await ok("ssh-keygen", ["-Y", "sign", "-n", "git", "-f", alice.file], { input: text });
  return `${text}${signature}\n`;
}

const header = (target: string, tag: string) => `object ${target}\ntype commit\ntag ${tag}\ntagger t <t@example.com> 1700000000 +0000\n`;

type Answer = (args: readonly string[], options: RunOptions | undefined) => RunResult | undefined | Promise<RunResult | undefined>;

/** The real programs, but for the calls `answer` answers. */
function answering(program: string, answer: Answer): Runner {
  return async (name, args, options) => (name === program ? await answer(args, options) : undefined) ?? runProcess(name, args, options);
}

const resolve = (root: string, options?: { firstTrust: boolean }, deps: Partial<ReleaseDeps> = {}) => resolveRelease({ root, run: runProcess, stateDir, env, ...deps }, options);

function reasonOf(result: ReleaseResult): string {
  return "reason" in result ? result.reason : `no reason: ${JSON.stringify(result)}`;
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "klyro-release-test-"));
  stateDir = join(home, "state");
  // On a Mac, git on PATH is a launcher that is slow with a HOME it does not know; git's own folder holds the program.
  const programs = (await runProcess("git", ["--exec-path"])).stdout.trim();
  env = {
    PATH: `${programs}:${process.env.PATH ?? ""}`,
    HOME: home,
    TMPDIR: tmpdir(),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    ...Object.fromEntries(["AUTHOR", "COMMITTER"].flatMap((who) => [[`GIT_${who}_NAME`, "t"], [`GIT_${who}_EMAIL`, "t@example.com"]])),
  };
  [alice, bob] = await Promise.all([makeKey("alice"), makeKey("bob")]);
  origin = join(home, "origin");
  await ok("git", ["init", "--quiet", "--template=", "--initial-branch=main", origin]);
  commits.base = await commit(origin, "base", { [SIGNERS_FILE]: listing(alice) });
  commits.mid = await commit(origin, "mid");
  commits.top = await commit(origin, "top", { [SIGNERS_FILE]: listing(alice, bob) });
  await git(origin, "checkout", "--quiet", "-b", "side", commits.base);
  commits.side = await commit(origin, "side");
  await git(origin, "checkout", "--quiet", "main");
  template = join(home, "template");
  await ok("git", ["clone", "--quiet", "--template=", origin, template]);
  await git(template, "reset", "--quiet", "--hard", commits.mid);
});

afterAll(() => rm(home, { recursive: true, force: true }));

describe("the committed signers file", () => {
  it("lists the owner's key and no other", async () => {
    const keys = await readSigners({ root: ".", run: runProcess, stateDir, env }, await readFile(SIGNERS_FILE, "utf8"));
    expect(keys).toEqual([{ principal: "totollygeek", type: "ssh-rsa", fingerprint: "SHA256:JlUUjtBl1HUj9VvGC3Kndl5uQhgOMBfFdyLfa+BJbL4" }]);
  });
});

describe("resolveUpdateTarget", () => {
  const targetOf = (root: string, deps: Partial<ReleaseDeps> = {}) => resolveUpdateTarget({ root, run: runProcess, stateDir, env, ...deps }, "branch");

  it.each<[string, (root: string) => Promise<unknown>]>([
    ["behind", async () => {}],
    ["level", (root) => git(root, "reset", "--quiet", "--hard", commits.top)],
    ["ahead", async (root) => {
      await git(root, "reset", "--quiet", "--hard", commits.top);
      await commit(root, "local");
    }],
  ])("gives the tracked branch's full commit id on a clone that is %s, and fetches nothing", async (_name, move) => {
    const root = await cloneAt();
    await move(root);
    const calls: (readonly string[])[] = [];
    const run = answering("git", (args) => {
      calls.push(args);
      return undefined;
    });
    expect(await targetOf(root, { run })).toEqual({ kind: "target", commit: commits.top });
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter((args) => args.includes("fetch"))).toEqual([]);
  });

  it("gives the tracked branch's commit also when the clone holds a signed release", async () => {
    const root = await cloneAt(commits.top);
    await sign(root, "v0.2.0", commits.top);
    const next = await commit(root, "after the release");
    await git(root, "update-ref", "refs/remotes/origin/main", next);
    await git(root, "reset", "--quiet", "--hard", commits.mid);
    expect(await resolve(root)).toMatchObject({ kind: "target", commit: commits.top });
    expect(await targetOf(root)).toEqual({ kind: "target", commit: next });
  });

  it("gives git's error line alone on a branch with no upstream", async () => {
    const root = await cloneAt();
    await git(root, "checkout", "--quiet", "--no-track", "-b", "local");
    expect(await targetOf(root)).toEqual({ kind: "unreadable", ran: true, reason: "fatal: no upstream configured for branch 'local'" });
  });

  it.each<[string, RunResult, string, boolean]>([
    ["timed out", { code: 124, stdout: "", stderr: "git: timed out after 1 ms" }, "git rev-parse did not run: git: timed out after 1 ms", false],
    ["was not found", { code: 127, stdout: "", stderr: "git: not found" }, "git rev-parse did not run: git: not found", false],
    ["failed without a word", { code: 128, stdout: "", stderr: "" }, "exit code 128", true],
  ])("gives a line and does not throw when git %s", async (_name, answer, reason, ran) => {
    expect(await targetOf(await cloneAt(), { run: answering("git", () => answer) })).toEqual({ kind: "unreadable", ran, reason });
  });
});

describe("resolveRelease", () => {
  it("returns the newest signed tag ahead of HEAD, by version number", async () => {
    const root = await cloneAt();
    await sign(root, "v0.9.0", commits.top);
    const object = await sign(root, "v0.10.0", commits.top);
    expect(await resolve(root)).toEqual({ kind: "target", tag: "v0.10.0", object, commit: commits.top, principal: "owner", fingerprint: alice.fingerprint });
  });

  it("returns none when there is nothing newer", async () => {
    const root = await cloneAt();
    expect(await resolve(root)).toEqual({ kind: "none" });
    for (const tag of ["v1.0", "v1.0.0-rc.1", "v01.0.0", "1.0.0", "v1.0.0.0"]) await git(root, "tag", tag, commits.top);
    expect(await resolve(root)).toEqual({ kind: "none" });
    await sign(root, "v0.1.0", commits.base);
    // Signed by a key the installed file does not list.
    await sign(root, "v0.2.0", commits.mid, bob);
    expect(await resolve(root)).toEqual({ kind: "none" });
  });

  describe("higher tags on installed commits", () => {
    /** A bad v1.2.3, off the tracked branch. */
    const signBad = (root: string) => sign(root, "v1.2.3", commits.side);

    it.each(["mid", "base"] as const)("ends the block of a bad tag once a higher release is installed, at `%s` with HEAD at `mid`, and still finds a later one", async (at) => {
      const root = await cloneAt();
      await signBad(root);
      expect(await resolve(root)).toMatchObject({ kind: "refused", tag: "v1.2.3" });
      await sign(root, "v1.2.4", commits[at]);
      expect(await resolve(root)).toEqual({ kind: "none" });
      await sign(root, "v1.2.5", commits.top);
      expect(await resolve(root)).toMatchObject({ kind: "target", tag: "v1.2.5" });
    });

    it("returns none for a good release with a lower number than one HEAD holds", async () => {
      const root = await cloneAt();
      await sign(root, "v1.2.4", commits.base);
      await sign(root, "v1.2.3", commits.top);
      expect(await resolve(root)).toEqual({ kind: "none" });
    });

    // Alice is listed at `base` and `mid`; the installed commit after them lists bob only.
    const hidesNothing: readonly [name: string, make: (root: string) => Promise<unknown>][] = [
      ["lightweight", (root) => git(root, "tag", "v99.0.0", commits.base)],
      ["unsigned", (root) => git(root, "tag", "-a", "-m", "m", "v99.0.0", commits.mid)],
      ["a signed object under another name", async (root) => git(root, "update-ref", "refs/tags/v99.0.0", await sign(root, "v0.1.0", commits.base, bob))],
      ["by a key its own commit lists and HEAD does not", (root) => sign(root, "v99.0.0", commits.mid)],
    ];
    it.each(hidesNothing)("does not let one hide a release: %s", async (_name, make) => {
      const { root, ahead } = await withSigners(listing(bob));
      await make(root);
      await sign(root, "v1.2.5", ahead, bob);
      expect(await resolve(root)).toMatchObject({ kind: "target", tag: "v1.2.5", fingerprint: bob.fingerprint });
      await git(root, "tag", "-d", "v1.2.5");
      await sign(root, "v1.2.5", ahead);
      expect(await resolve(root)).toMatchObject({ kind: "refused", tag: "v1.2.5" });
    });

    it("keeps the block when the installed release removed its own signer, until the next good release", async () => {
      const { root, ahead } = await withSigners(listing(bob));
      await sign(root, "v1.2.4", "HEAD");
      await signBad(root);
      expect(await resolve(root)).toMatchObject({ kind: "refused", tag: "v1.2.3" });
      await sign(root, "v1.2.5", ahead, bob);
      expect(await resolve(root)).toMatchObject({ kind: "target", tag: "v1.2.5" });
    });

    it("checks no signature without a candidate, and only the held tags above it, down to the first release", async () => {
      const root = await cloneAt();
      const checked: string[] = [];
      let answer: RunResult | undefined;
      const run = answering("git", (args) => {
        if (!args.includes("verify-tag")) return undefined;
        checked.push(args.at(-1) ?? "");
        return answer;
      });
      const [, first, , unlisted] = [
        await sign(root, "v1.0.0", commits.base),
        await sign(root, "v1.3.0", commits.mid),
        await sign(root, "v1.2.4", commits.mid),
        await sign(root, "v1.4.0", commits.mid, bob),
      ];
      expect(await resolve(root, undefined, { run })).toEqual({ kind: "none" });
      expect(checked).toEqual([]);
      await signBad(root);
      expect(await resolve(root, undefined, { run })).toEqual({ kind: "none" });
      expect(checked).toEqual([unlisted, first]);
      answer = { code: 124, stdout: "", stderr: "git: timed out after 1 ms" };
      expect(await resolve(root, undefined, { run })).toEqual({ kind: "unavailable", code: "no-answer", reason: "git verify-tag did not run: git: timed out after 1 ms" });
    });

    it("counts none of them when HEAD has no signers file", async () => {
      const { root, ahead } = await cloneWith(async () => undefined, { [SIGNERS_FILE]: listing(alice) });
      await sign(root, "v99.0.0", commits.mid);
      await sign(root, "v1.2.5", ahead);
      expect(await resolve(root)).toMatchObject({ kind: "untrusted", tag: "v1.2.5" });
      expect(await resolve(root, { firstTrust: true })).toMatchObject({ kind: "target", tag: "v1.2.5" });
    });
  });

  /** The reasons that are about something else than the tag itself. */
  const CODES: Readonly<Record<string, string>> = {
    "that the installed .github/allowed_signers does not list": "unlisted-key",
    "its commit does not descend from the installed commit": "not-ahead",
  };
  const bad: readonly [name: string, reason: string, make: (root: string) => Promise<unknown>][] = [
    ["unsigned", "it is not signed", (root) => git(root, "tag", "-a", "-m", "m", "v0.3.0", commits.top)],
    ["lightweight", "it is a lightweight tag", (root) => git(root, "tag", "v0.3.0", commits.top)],
    ["on a blob", "it tags a blob, not a commit", (root) => sign(root, "v0.3.0", `${commits.top}:${SIGNERS_FILE}`)],
    ["on a tree", "it tags a tree, not a commit", (root) => sign(root, "v0.3.0", `${commits.top}^{tree}`)],
    ["a tag of a tag", "it tags a tag, not a commit", (root) => sign(root, "v0.3.0", "v0.2.0")],
    [
      "a repeated tag line",
      "its header is not exactly one object, type, tag and tagger line",
      async (root) => rawTag(root, "v0.3.0", await signedText(`${header(commits.top, "v0.3.0").replace("tag v0.3.0\n", "tag v0.3.0\ntag v0.3.0\n")}\nm\n`)),
    ],
    ["by an unlisted key", "that the installed .github/allowed_signers does not list", (root) => sign(root, "v0.3.0", commits.top, bob)],
    ["not a descendant of HEAD", "its commit does not descend from the installed commit", (root) => sign(root, "v0.3.0", commits.side)],
  ];
  it.each(bad)("refuses a newest tag that is bad and never takes a lower one: %s", async (_name, reason, make) => {
    const root = await cloneAt();
    await sign(root, "v0.2.0", commits.top);
    expect(await resolve(root)).toMatchObject({ kind: "target", tag: "v0.2.0" });
    await make(root);
    expect(await resolve(root)).toEqual({ kind: "refused", tag: "v0.3.0", code: CODES[reason] ?? "bad-tag", reason: expect.stringContaining(reason) as string });
  });

  it("refuses a descendant of HEAD that is not on the tracked branch", async () => {
    const root = await cloneAt(commits.base);
    await sign(root, "v0.2.0", commits.top);
    await sign(root, "v0.3.0", commits.side);
    expect(await resolve(root)).toEqual({ kind: "refused", tag: "v0.3.0", code: "not-on-branch", reason: "its commit is not on the tracked branch" });
  });

  it("does not trust a key only the tag's commit or the working tree lists", async () => {
    // `top` lists bob; `mid` does not.
    const root = await cloneAt();
    await sign(root, "v0.2.0", commits.top, bob);
    await writeFile(join(root, SIGNERS_FILE), listing(alice, bob));
    const result = await resolve(root);
    expect(result).toMatchObject({ kind: "refused", tag: "v0.2.0" });
    expect(reasonOf(result)).toBe(`it is signed by a key (${bob.fingerprint}) that the installed .github/allowed_signers does not list`);
  });

  it.each(["release", "release\n\ntag v9.9.9"])("refuses a signed tag object under another name, with message %j", async (message) => {
    const root = await cloneAt();
    const object = await sign(root, "v0.2.0", commits.top, alice, message);
    await git(root, "update-ref", "refs/tags/v9.9.9", object);
    expect(await resolve(root)).toEqual({ kind: "refused", tag: "v9.9.9", code: "bad-tag", reason: "the signed tag is named v0.2.0" });
  });

  it.each(["PGP SIGNATURE", "SIGNED MESSAGE"])("refuses a %s, whatever program the clone's config names", async (kind) => {
    const root = await cloneAt();
    const program = join(home, "always-good");
    await writeFile(program, "#!/bin/sh\ncat >/dev/null\nprintf '\\n[GNUPG:] GOODSIG 0123456789ABCDEF owner\\n[GNUPG:] TRUST_ULTIMATE 0 pgp\\n'\n");
    await chmod(program, 0o755);
    for (const key of ["gpg.program", "gpg.openpgp.program", "gpg.x509.program"]) await git(root, "config", key, program);
    await rawTag(root, "v0.2.0", `${header(commits.top, "v0.2.0")}\nm\n-----BEGIN ${kind}-----\n\nAAAA\n-----END ${kind}-----\n`);
    // Git alone, with that config, takes it.
    await git(root, "verify-tag", "v0.2.0");
    expect(await resolve(root)).toEqual({ kind: "refused", tag: "v0.2.0", code: "bad-tag", reason: "its signature is not an SSH signature" });
  });

  it("uses its own ssh-keygen and signers file, not the clone's, and keeps the clone's revocations", async () => {
    const root = await cloneAt();
    const signers = join(home, "bob-only");
    await writeFile(signers, listing(bob));
    await git(root, "config", "gpg.ssh.program", "false");
    await git(root, "config", "gpg.ssh.allowedSignersFile", signers);
    // Git signs with gpg.ssh.program too, so the tags are made with the real one.
    const make = (tag: string, key: Key) => git(root, "-c", "gpg.ssh.program=ssh-keygen", "-c", "gpg.format=ssh", "-c", `user.signingkey=${key.file}`, "tag", "-s", "-m", "m", tag, commits.top);
    await make("v0.2.0", alice);
    expect(await resolve(root)).toMatchObject({ kind: "target", tag: "v0.2.0" });
    await make("v0.3.0", bob);
    expect(await resolve(root)).toMatchObject({ kind: "refused", tag: "v0.3.0", reason: expect.stringContaining("does not list") as string });
    await git(root, "tag", "-d", "v0.3.0");
    await git(root, "config", "gpg.ssh.revocationFile", `${alice.file}.pub`);
    expect(await resolve(root)).toMatchObject({ kind: "refused", tag: "v0.2.0", reason: expect.stringContaining("its signature does not verify") as string });
  });

  describe("signers files", () => {
    const text = (write: () => string | Promise<string>) => async (root: string) => writeFile(join(root, SIGNERS_FILE), await write());
    const unusable: readonly [name: string, write: (root: string) => Promise<unknown>][] = [
      ["no key line", text(() => "# nobody\n\n")],
      ["cert-authority", text(() => `owner cert-authority,namespaces="git" ${alice.pub}\n`)],
      ["a wildcard principal", text(() => `* namespaces="git" ${alice.pub}\n`)],
      ["two principals", text(() => `owner,other namespaces="git" ${alice.pub}\n`)],
      ["no option", text(() => `owner ${alice.pub}\n`)],
      ["another namespace", text(() => `owner namespaces="file" ${alice.pub}\n`)],
      ["an extra option", text(() => `owner namespaces="git",valid-after="20200101" ${alice.pub}\n`)],
      ["no quotes", text(() => `owner namespaces=git ${alice.pub}\n`)],
      ["a key that cannot be read", text(() => 'owner namespaces="git" ssh-ed25519 AAAA\n')],
      [
        "a certificate",
        text(async () => {
          await cp(`${bob.file}.pub`, join(home, "certified.pub"));
          await ok("ssh-keygen", ["-q", "-s", alice.file, "-I", "id", "-n", "owner", join(home, "certified.pub")]);
          return `owner namespaces="git" ${(await readFile(join(home, "certified-cert.pub"), "utf8")).split(" ").slice(0, 2).join(" ")}\n`;
        }),
      ],
      ["one good line beside one bad line", text(() => `${listing(alice)}other ${bob.pub}\n`)],
      ["one good key beside one that cannot be read", text(() => `${listing(alice)}owner namespaces="git" ssh-ed25519 AAAA\n`)],
      ["a symlink", async (root) => {
        await writeFile(join(root, "elsewhere"), listing(alice));
        await symlink("../elsewhere", join(root, SIGNERS_FILE));
      }],
      ["a folder", async (root) => {
        await mkdir(join(root, SIGNERS_FILE));
        await writeFile(join(root, SIGNERS_FILE, "file"), listing(alice));
      }],
    ];
    it.each(unusable)("is unavailable with %s", async (_name, write) => {
      const { root, ahead } = await cloneWith(write);
      await sign(root, "v0.2.0", ahead);
      const result = await resolve(root, { firstTrust: true });
      expect(result.kind).toBe("unavailable");
      expect(reasonOf(result)).toMatch(/^\.github\/allowed_signers in [0-9a-f]{7} (cannot be used|is not a regular file)/);
    });

    it("takes either key of a file with a comment and a blank line", async () => {
      const { root, ahead } = await withSigners(`# releases\n\n${listing(alice)}second namespaces="git" ${bob.pub} a comment\n`);
      await sign(root, "v0.2.0", ahead);
      expect(await resolve(root)).toMatchObject({ kind: "target", principal: "owner", fingerprint: alice.fingerprint });
      await sign(root, "v0.3.0", ahead, bob);
      expect(await resolve(root)).toMatchObject({ kind: "target", principal: "second", fingerprint: bob.fingerprint });
    });
  });

  describe("a HEAD without a signers file", () => {
    const without = (next: Record<string, string | undefined>) => cloneWith(async () => undefined, next);

    it("reports the tag's own keys, and takes the tag only with firstTrust", async () => {
      // The comment holds an escape character, which no result may carry.
      const { root, ahead } = await without({ [SIGNERS_FILE]: `owner namespaces="git" ${alice.pub} \u001b[31mred\n` });
      const object = await sign(root, "v0.2.0", ahead);
      const keys = [{ principal: "owner", type: "ssh-ed25519", fingerprint: alice.fingerprint }];
      expect(await resolve(root)).toEqual({ kind: "untrusted", tag: "v0.2.0", commit: ahead, keys });
      expect(await resolve(root, { firstTrust: true })).toEqual({
        kind: "target", tag: "v0.2.0", object, commit: ahead, principal: "owner", fingerprint: alice.fingerprint, firstTrusted: keys,
      });
    });

    it.each([false, true])("refuses a tag that fails a check, with firstTrust %s", async (firstTrust) => {
      const { root, ahead } = await without({ [SIGNERS_FILE]: listing(alice) });
      await sign(root, "v0.2.0", ahead, bob);
      expect(await resolve(root, { firstTrust })).toMatchObject({ kind: "refused", tag: "v0.2.0", reason: expect.stringContaining("that its own .github/allowed_signers does not list") as string });
      await sign(root, "v0.3.0", `${ahead}:${SIGNERS_FILE}`);
      expect(await resolve(root, { firstTrust })).toEqual({ kind: "refused", tag: "v0.3.0", code: "bad-tag", reason: "it leads to no commit" });
    });

    it.each([false, true])("refuses a target without the file, and cannot use one with a bad file, with firstTrust %s", async (firstTrust) => {
      const none = await without({ other: "text" });
      await sign(none.root, "v0.2.0", none.ahead);
      expect(await resolve(none.root, { firstTrust })).toEqual({ kind: "refused", tag: "v0.2.0", code: "bad-tag", reason: "its commit has no .github/allowed_signers" });
      const bad = await without({ [SIGNERS_FILE]: `* ${alice.pub}\n` });
      await sign(bad.root, "v0.2.0", bad.ahead);
      expect((await resolve(bad.root, { firstTrust })).kind).toBe("unavailable");
    });
  });

  describe("what it cannot check", () => {
    it("is unavailable without an upstream and in a shallow clone", async () => {
      const root = await cloneAt();
      await sign(root, "v0.2.0", commits.top);
      await git(root, "branch", "--quiet", "--unset-upstream");
      expect(reasonOf(await resolve(root))).toContain("the checked-out branch tracks no remote branch");
      const shallow = join(home, "shallow");
      await ok("git", ["clone", "--quiet", "--depth", "1", `file://${origin}`, shallow]);
      expect(await resolve(shallow)).toEqual({ kind: "unavailable", code: "shallow", reason: expect.stringContaining("shallow") as string });
    });

    it("never takes a failing tree listing for a missing file", async () => {
      const root = await cloneAt();
      await sign(root, "v0.2.0", commits.top);
      const run = answering("git", (args) => (args.includes("ls-tree") ? { code: 128, stdout: "", stderr: "fatal: not a tree object" } : undefined));
      expect(await resolve(root, { firstTrust: true }, { run })).toEqual({ kind: "unavailable", code: "git-failed", reason: "git ls-tree failed: fatal: not a tree object" });
    });

    it.each<[string, string, string, RunResult]>([
      ["an old git", "git", "--version", { code: 0, stdout: "git version 2.33.0\n", stderr: "" }],
      ["no ssh-keygen", "ssh-keygen", "find-principals", { code: 127, stdout: "", stderr: "ssh-keygen: not found" }],
      ["an old ssh-keygen", "ssh-keygen", "find-principals", { code: 1, stdout: "", stderr: "ssh-keygen: illegal option -- Y\nusage: ssh-keygen" }],
    ])("needs newer tools than %s", async (_name, program, word, answer) => {
      const root = await cloneAt();
      await sign(root, "v0.2.0", commits.top);
      const run = answering(program, (args) => (args.includes(word) ? answer : undefined));
      expect(await resolve(root, undefined, { run })).toEqual({ kind: "unavailable", code: "tools", reason: TOOLS_MESSAGE });
    });

    it("reads Apple's version of git, and closes the probe's input", async () => {
      const root = await cloneAt();
      await sign(root, "v0.2.0", commits.top);
      const inputs: (string | undefined)[] = [];
      const keygen = answering("ssh-keygen", (args, options) => {
        if (args.includes("find-principals")) inputs.push(options?.input);
        return undefined;
      });
      const run: Runner = async (program, args, options) =>
        program === "git" && args.includes("--version") ? { code: 0, stdout: "git version 2.54.0 (Apple Git-157)\n", stderr: "" } : keygen(program, args, options);
      expect(await resolve(root, undefined, { run })).toMatchObject({ kind: "target", tag: "v0.2.0" });
      expect(inputs).toEqual([""]);
    });

    it.each([124, 127])("does not refuse a tag when verify-tag ends with the runner's code %i", async (code) => {
      const root = await cloneAt();
      await sign(root, "v0.2.0", commits.top);
      const run = answering("git", (args) => (args.includes("verify-tag") ? { code, stdout: "", stderr: "git: no answer" } : undefined));
      expect(await resolve(root, undefined, { run })).toEqual({ kind: "unavailable", code: "no-answer", reason: "git verify-tag did not run: git: no answer" });
    });
  });

  it.each(["a replace ref", "a grafts file"])("reads history as it is, past %s", async (how) => {
    const root = await cloneAt();
    await sign(root, "v0.2.0", commits.side);
    if (how === "a replace ref") await git(root, "replace", "--graft", commits.side, commits.mid);
    else {
      await mkdir(join(root, ".git", "info"), { recursive: true });
      await writeFile(join(root, ".git", "info", "grafts"), `${commits.side} ${commits.mid}\n`);
    }
    // Git alone takes `side` for a descendant of `mid`.
    await git(root, "merge-base", "--is-ancestor", commits.mid, commits.side);
    expect(await resolve(root)).toEqual({ kind: "refused", tag: "v0.2.0", code: "not-ahead", reason: "its commit does not descend from the installed commit" });
  });

  it("keeps to the object it read first when the ref moves", async () => {
    const root = await cloneAt(commits.base);
    const object = await sign(root, "v0.2.0", commits.mid);
    await git(root, "tag", "-d", "v0.2.0");
    const other = await sign(root, "v0.2.0", commits.top);
    await git(root, "update-ref", "refs/tags/v0.2.0", object);
    const run = answering("git", async (args, options) => {
      if (!args.includes("refs/tags")) return undefined;
      const listed = await runProcess("git", args, options);
      await git(root, "update-ref", "refs/tags/v0.2.0", other);
      return listed;
    });
    expect(await resolve(root, undefined, { run })).toMatchObject({ kind: "target", object, commit: commits.mid });
    expect(await git(root, "rev-parse", "refs/tags/v0.2.0")).toBe(other);
  });

  it("verifies in a folder in the state folder only the owner can open, and leaves none", async () => {
    const root = await cloneAt();
    await sign(root, "v0.2.0", commits.top);
    const folders: string[] = [];
    let answer: RunResult | undefined;
    const run = answering("git", async (args) => {
      const file = args.find((arg) => arg.startsWith("gpg.ssh.allowedSignersFile="))?.split("=")[1];
      if (file === undefined) return undefined;
      expect((await stat(dirname(file))).mode & 0o777).toBe(0o700);
      folders.push(dirname(file));
      return answer;
    });
    const kinds = [(await resolve(root, undefined, { run })).kind];
    answer = { code: 124, stdout: "", stderr: "git: timed out after 1 ms" };
    const late = await resolve(root, undefined, { run });
    expect(late).toMatchObject({ code: "no-answer" });
    kinds.push(late.kind);
    answer = undefined;
    await sign(root, "v0.3.0", commits.top, bob);
    kinds.push((await resolve(root, undefined, { run })).kind);
    expect(kinds).toEqual(["target", "unavailable", "refused"]);
    expect(folders).toHaveLength(3);
    for (const folder of folders) expect(dirname(folder)).toBe(await realpath(join(stateDir, "run")));
    expect(await readdir(join(stateDir, "run"))).toEqual([]);
  });

  it("is unavailable without a folder for the signers file, and does not verify", async () => {
    const root = await cloneAt();
    await sign(root, "v0.2.0", commits.top);
    const blocked = join(home, "blocked");
    await mkdir(blocked);
    await writeFile(join(blocked, "run"), "");
    const run = answering("git", (args) => (args.includes("verify-tag") ? expect.fail("verified the tag") : undefined));
    expect(await resolve(root, undefined, { run, stateDir: blocked })).toEqual({
      kind: "unavailable",
      code: "temp-file",
      reason: `could not write the signers file to check against: Klyro could not make a folder of its own in its state folder: ${join(blocked, "run")} is not a folder`,
    });
  });
});

describe("fetchReleaseTags", () => {
  const fetchIn = (root: string, deps: Partial<ReleaseDeps> = {}) => fetchReleaseTags({ root, run: runProcess, stateDir, env, ...deps });

  /** A clone and its own remote, both holding v0.1.0. */
  async function pair(): Promise<{ root: string; remote: string; object: string }> {
    const [root, remote] = [await cloneAt(), await copyOf(origin)];
    await git(root, "remote", "set-url", "origin", remote);
    const object = await sign(remote, "v0.1.0", commits.mid);
    expect(await fetchIn(root)).toEqual({ fetched: true });
    expect(await git(root, "rev-parse", "refs/tags/v0.1.0")).toBe(object);
    return { root, remote, object };
  }

  it("brings new tags and the tracked branch, also when the branch was rewritten", async () => {
    const { root, remote } = await pair();
    await git(remote, "reset", "--quiet", "--hard", commits.base);
    const rewritten = await commit(remote, "rewritten");
    const object = await sign(remote, "v0.2.0", rewritten);
    expect(await fetchIn(root)).toEqual({ fetched: true });
    expect(await git(root, "rev-parse", "origin/main", "refs/tags/v0.2.0")).toBe(`${rewritten}\n${object}`);
    expect(await git(root, "rev-parse", "HEAD")).toBe(commits.mid);
  });

  it.each([false, true])("never moves a tag the clone has, with a forced tag refspec in its config: %s", async (forced) => {
    const { root, remote, object } = await pair();
    if (forced) await git(root, "config", "--add", "remote.origin.fetch", "+refs/tags/*:refs/tags/*");
    await git(remote, "tag", "-d", "v0.1.0");
    await sign(remote, "v0.1.0", commits.top);
    const result = await fetchIn(root);
    expect(result).toEqual({ fetched: false, reason: expect.stringMatching(/^could not fetch release tags: ! \[rejected\] .*v0\.1\.0/) as string, rejectedTag: "v0.1.0" });
    expect(await git(root, "rev-parse", "refs/tags/v0.1.0")).toBe(object);
  });

  it("names the first of two rejected tags, and the other once that one is gone", async () => {
    const { root, remote } = await pair();
    await sign(root, "v0.2.0", commits.top);
    for (const tag of ["v0.1.0", "v0.2.0"]) {
      await git(remote, "tag", "-f", "-a", "-m", "moved", tag, commits.top);
    }
    const first = await fetchIn(root);
    expect(first).toMatchObject({ fetched: false, rejectedTag: "v0.1.0" });
    await git(root, "tag", "-d", "v0.1.0");
    expect(await fetchIn(root)).toMatchObject({ fetched: false, rejectedTag: "v0.2.0" });
  });

  it("never deletes a tag only the clone has", async () => {
    const { root } = await pair();
    await git(root, "config", "fetch.prune", "true");
    await git(root, "config", "fetch.pruneTags", "true");
    const object = await sign(root, "v0.5.0", commits.top);
    expect(await fetchIn(root)).toEqual({ fetched: true });
    expect(await git(root, "rev-parse", "refs/tags/v0.5.0")).toBe(object);
  });

  it("fails without a tracked remote branch", async () => {
    const root = await cloneAt();
    const none = { fetched: false, reason: "could not fetch release tags: the checked-out branch tracks no remote branch" };
    await git(root, "checkout", "--quiet", "-b", "local", "--track", "main");
    expect(await fetchIn(root)).toEqual(none);
    await git(root, "checkout", "--quiet", "--detach");
    expect(await fetchIn(root)).toEqual(none);
  });

  const fetchAnswers = (code: number, stderr: string) => answering("git", (args) => (args.includes("fetch") ? { code, stdout: "", stderr } : undefined));

  it("says that a fetch timed out", async () => {
    const run = fetchAnswers(124, "git: timed out after 1 ms");
    expect(await fetchIn(await cloneAt(), { run })).toEqual({ fetched: false, reason: expect.stringMatching(/^could not fetch release tags: .*git: timed out after 1 ms$/) as string, offline: true });
  });

  it("quotes git's own line, past hints, with control characters shown", async () => {
    const run = fetchAnswers(1, "hint: try again\nwarning: slow\nfatal: \u001b[31mno\n ! [rejected] v0.1.0 -> v0.1.0 (\u202ewould clobber)\n");
    expect(await fetchIn(await cloneAt(), { run })).toEqual({ fetched: false, reason: "could not fetch release tags: ! [rejected] v0.1.0 -> v0.1.0 (\\u202ewould clobber)" });
    const fatal = fetchAnswers(128, "hint: try again\nwarning: slow\nfatal: \u001b[31mno\n");
    expect(await fetchIn(await cloneAt(), { run: fatal })).toEqual({ fetched: false, reason: "could not fetch release tags: fatal: \\u001b[31mno" });
    const other = fetchAnswers(1, "hint: try again\nsomething else\n");
    expect(await fetchIn(await cloneAt(), { run: other })).toEqual({ fetched: false, reason: "could not fetch release tags: something else" });
  });

  it.each([1, 124])("shows no credentials of the remote's address, with code %i", async (code) => {
    const run = fetchAnswers(code, "fatal: unable to access 'https://fake-user:fake-test-token@example.com/r.git/': no\n");
    const result = await fetchIn(await cloneAt(), { run });
    expect(result).toMatchObject({ fetched: false, reason: expect.stringContaining("https://***@example.com/r.git/") as string });
    expect(JSON.stringify(result)).not.toMatch(/fake-user|fake-test-token/);
  });
});

describe("checkReleaseTag", () => {
  const versionFile = (version: string) => ({ "package.json": `${JSON.stringify({ name: "klyro", version })}\n` });
  /** `signed` lists alice and has version 0.2.0; `later` follows it on main; `off` follows it on a branch. */
  const at = { signed: "", later: "", off: "" };
  let releases: string;

  beforeAll(async () => {
    releases = await copyOf(origin);
    at.signed = await commit(releases, "version 0.2.0", { [SIGNERS_FILE]: listing(alice), ...versionFile("0.2.0") });
    at.later = await commit(releases, "later");
    await git(releases, "checkout", "--quiet", "-b", "off", at.signed);
    at.off = await commit(releases, "off");
    await git(releases, "checkout", "--quiet", "main");
  });

  /** A remote with main at `main`, and a clone of it with HEAD at `head`, both without a release tag. */
  async function pair({ main = at.later, head = at.signed }: { main?: string; head?: string } = {}): Promise<{ remote: string; root: string }> {
    const remote = await copyOf(releases);
    await git(remote, "reset", "--quiet", "--hard", main);
    const root = join(home, `checkout-${(copies += 1)}`);
    await ok("git", ["clone", "--quiet", "--template=", remote, root]);
    await git(root, "checkout", "--quiet", "--detach", head);
    return { remote, root };
  }

  /** The same, for a main with one more commit, which `files` change and which is checked out. */
  async function pairWith(files: Record<string, string | undefined>): Promise<{ remote: string; root: string; head: string }> {
    const { remote, root } = await pair({ main: at.signed });
    const head = await commit(remote, "changed", files);
    await git(root, "fetch", "--quiet", "origin");
    await git(root, "checkout", "--quiet", "--detach", head);
    return { remote, root, head };
  }

  const checkTag = (root: string, tag = "v0.2.0", deps: Partial<ReleaseDeps> = {}) => checkReleaseTag({ root, run: runProcess, stateDir, env, ...deps }, tag);

  it.each([["main itself", "signed"], ["an ancestor of main", "later"]] as const)("takes a signed tag on %s", async (_name, main) => {
    const { remote, root } = await pair({ main: at[main] });
    const object = await sign(remote, "v0.2.0", at.signed);
    expect(await checkTag(root)).toEqual({ kind: "valid", tag: "v0.2.0", object, commit: at.signed, principal: "owner", fingerprint: alice.fingerprint });
  });

  it.each(["v1.0", "v1.0.0-rc.1", "v01.0.0", "1.0.0", "", "v1.0.0\n", "--upload-pack=x"])("refuses the name %j before it runs anything", async (tag) => {
    const run: Runner = () => Promise.reject(new Error("ran a command"));
    expect(await checkTag(home, tag, { run })).toEqual({ kind: "refused", reason: expect.stringContaining("is not a release name, v<major>.<minor>.<patch>") as string });
  });

  it.each(["v1.0", "v1.0.0-rc.1"])("refuses a validly signed %s", async (tag) => {
    const { remote, root } = await pair();
    await sign(remote, tag, at.signed);
    expect(await checkTag(root, tag)).toEqual({ kind: "refused", reason: `"${tag}" is not a release name, v<major>.<minor>.<patch>` });
  });

  const bad: readonly [name: string, reason: string, make: (remote: string) => Promise<unknown>][] = [
    ["unsigned", "it is not signed", (remote) => git(remote, "tag", "-a", "-m", "m", "v0.2.0", at.signed)],
    ["lightweight", "it is a lightweight tag, which carries no signature", (remote) => git(remote, "tag", "v0.2.0", at.signed)],
    ["a signed object under another name", "the signed tag is named v0.1.0", async (remote) => git(remote, "update-ref", "refs/tags/v0.2.0", await sign(remote, "v0.1.0", at.signed))],
    ["off main", "its commit is not on main", (remote) => sign(remote, "v0.2.0", at.off)],
    ["on a commit that is not checked out", "its commit is not the one checked out", (remote) => sign(remote, "v0.2.0", at.later)],
  ];
  it.each(bad)("refuses a tag that is bad: %s", async (_name, reason, make) => {
    // Checked out where the off-main tag points, that tag fails only the rule about main.
    const { remote, root } = await pair({ head: reason.endsWith("on main") ? at.off : at.signed });
    await make(remote);
    const elsewhere = reason === "its commit is not the one checked out";
    expect(await checkTag(root)).toEqual({ kind: "refused", reason, ...(elsewhere ? { notCheckedOut: true } : {}) });
  });

  it("refuses a key that main does not list", async () => {
    const { remote, root } = await pair();
    await sign(remote, "v0.2.0", at.signed, bob);
    expect(await checkTag(root)).toEqual({ kind: "refused", reason: `it is signed by a key (${bob.fingerprint}) that main's ${SIGNERS_FILE} does not list` });
  });

  it.each<[string, Record<string, string | undefined>, string]>([
    ["another version", versionFile("0.3.0"), "package.json in its commit has version 0.3.0"],
    ["no version", { "package.json": "{}" }, "package.json in its commit has no version"],
    ["no JSON", { "package.json": "version" }, "package.json in its commit is not JSON"],
    ["no file", { "package.json": undefined }, "its commit has no package.json"],
  ])("refuses a package.json with %s", async (_name, files, reason) => {
    const { remote, root, head } = await pairWith(files);
    await sign(remote, "v0.2.0", head);
    expect(await checkTag(root)).toEqual({ kind: "refused", reason });
  });

  it("trusts the keys of main, not those of the tagged commit or the working tree", async () => {
    // The tagged commit lists alice, and main after it bob.
    const { remote, root } = await pair({ main: at.signed });
    await commit(remote, "bob signs now", { [SIGNERS_FILE]: listing(bob) });
    await sign(remote, "v0.2.0", at.signed);
    const refused = { kind: "refused", reason: `it is signed by a key (${alice.fingerprint}) that main's ${SIGNERS_FILE} does not list` };
    expect(await checkTag(root)).toEqual(refused);
    await git(remote, "tag", "-d", "v0.2.0");
    await sign(remote, "v0.2.0", at.signed, bob);
    expect(await checkTag(root)).toMatchObject({ kind: "valid", fingerprint: bob.fingerprint });

    const other = await pair();
    await writeFile(join(other.root, SIGNERS_FILE), listing(alice, bob));
    await sign(other.remote, "v0.2.0", at.signed, bob);
    expect(await checkTag(other.root)).toMatchObject({ kind: "refused", reason: expect.stringContaining("does not list") as string });
  });

  it.each<[string, string | undefined, RegExp]>([
    ["without the signers file", undefined, /^main has no \.github\/allowed_signers$/],
    ["with an unusable one", "* ssh-ed25519 AAAA\n", /^\.github\/allowed_signers in [0-9a-f]{7} cannot be used/],
  ])("is unavailable for a main %s", async (_name, text, reason) => {
    const { remote, root } = await pair({ main: at.signed });
    await commit(remote, "signers", { [SIGNERS_FILE]: text });
    await sign(remote, "v0.2.0", at.signed);
    expect(await checkTag(root)).toEqual({ kind: "unavailable", reason: expect.stringMatching(reason) as string });
  });

  it("is unavailable when the tag cannot be fetched, also when an earlier run fetched it", async () => {
    const { remote, root } = await pair();
    await sign(remote, "v0.2.0", at.signed);
    expect(await checkTag(root)).toMatchObject({ kind: "valid" });
    await git(remote, "tag", "-d", "v0.2.0");
    expect(await checkTag(root)).toEqual({ kind: "unavailable", reason: expect.stringMatching(/^could not fetch v0\.2\.0 and main: fatal: .*refs\/tags\/v0\.2\.0/) as string });
  });

  it("shows no credentials of the remote's address when the fetch fails", async () => {
    const { root } = await pair();
    const stderr = "fatal: unable to access 'https://fake-user:fake-test-token@example.com/r.git/': no\n";
    const run = answering("git", (args) => (args.includes("fetch") ? { code: 128, stdout: "", stderr } : undefined));
    const result = await checkTag(root, "v0.2.0", { run });
    expect(result).toEqual({ kind: "unavailable", reason: expect.stringContaining("https://***@example.com/r.git/") as string });
    expect(JSON.stringify(result)).not.toMatch(/fake-user|fake-test-token/);
  });

  it("is unavailable in a shallow clone", async () => {
    const { remote } = await pair();
    await sign(remote, "v0.2.0", at.later);
    const shallow = join(home, "shallow-checkout");
    await ok("git", ["clone", "--quiet", "--depth", "1", `file://${remote}`, shallow]);
    expect(await checkTag(shallow)).toEqual({ kind: "unavailable", reason: expect.stringContaining("shallow") as string });
  });

  it.each<[string, string, string, RunResult, string]>([
    ["an old git", "git", "--version", { code: 0, stdout: "git version 2.33.0\n", stderr: "" }, TOOLS_MESSAGE],
    ["no ssh-keygen", "ssh-keygen", "find-principals", { code: 127, stdout: "", stderr: "ssh-keygen: not found" }, TOOLS_MESSAGE],
    ["an old ssh-keygen", "ssh-keygen", "find-principals", { code: 1, stdout: "", stderr: "ssh-keygen: illegal option -- Y\nusage: ssh-keygen" }, TOOLS_MESSAGE],
    ["a verify-tag that timed out", "git", "verify-tag", { code: 124, stdout: "", stderr: "git: no answer" }, "git verify-tag did not run: git: no answer"],
    ["a verify-tag that was not found", "git", "verify-tag", { code: 127, stdout: "", stderr: "git: no answer" }, "git verify-tag did not run: git: no answer"],
  ])("is unavailable with %s", async (_name, program, word, answer, reason) => {
    const { remote, root } = await pair();
    await sign(remote, "v0.2.0", at.signed);
    const run = answering(program, (args) => (args.includes(word) ? answer : undefined));
    expect(await checkTag(root, "v0.2.0", { run })).toEqual({ kind: "unavailable", reason });
  });

  it("gives every command its fixed environment over the caller's", async () => {
    const { remote, root } = await pair();
    await sign(remote, "v0.2.0", at.signed);
    const environments: (NodeJS.ProcessEnv | undefined)[] = [];
    const run: Runner = (program, args, options) => {
      environments.push(options?.env);
      return runProcess(program, args, options);
    };
    const callers = { ...env, LC_ALL: "de_DE.UTF-8", GIT_NO_REPLACE_OBJECTS: "", GIT_GRAFT_FILE: "elsewhere", GIT_SSH_COMMAND: "ssh -o BatchMode=yes" };
    expect(await checkTag(root, "v0.2.0", { run, env: callers })).toMatchObject({ kind: "valid" });
    expect(environments.length).toBeGreaterThan(5);
    for (const given of environments) {
      expect(given).toMatchObject({ LC_ALL: "C", GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null", GIT_SSH_COMMAND: "ssh -o BatchMode=yes" });
    }
  });

  it("reads history as it is, past a replace ref", async () => {
    const { remote, root } = await pair({ head: at.off });
    await sign(remote, "v0.2.0", at.off);
    await git(root, "replace", "--graft", at.later, at.off);
    // Git alone takes `off` for an ancestor of main.
    await git(root, "merge-base", "--is-ancestor", at.off, at.later);
    expect(await checkTag(root)).toEqual({ kind: "refused", reason: "its commit is not on main" });
  });

  it("adds two refs of its own to the checkout, which stay, and changes no other", async () => {
    const { remote, root } = await pair();
    const object = await sign(remote, "v0.2.0", at.signed);
    const refs = () => git(root, "for-each-ref", "--format=%(objectname) %(refname)");
    const before = await refs();
    expect(await checkTag(root)).toMatchObject({ kind: "valid" });
    const added = [`${at.later} refs/klyro-release/main`, `${object} refs/klyro-release/tag`];
    expect((await refs()).split("\n").sort()).toEqual([...before.split("\n"), ...added].sort());
  });

  it("checks the remote's tag, and neither reads nor changes the checkout's own", async () => {
    const { remote, root } = await pair();
    const object = await sign(remote, "v0.2.0", at.signed);
    await git(root, "tag", "v0.2.0", at.later);
    await git(root, "config", "--add", "remote.origin.fetch", "+refs/tags/*:refs/tags/*");
    expect(await checkTag(root)).toMatchObject({ kind: "valid", object, commit: at.signed });
    expect(await git(root, "rev-parse", "refs/tags/v0.2.0")).toBe(at.later);
  });

  it("keeps to the ids it read first when the refs and HEAD move", async () => {
    const { remote, root } = await pair();
    const object = await sign(remote, "v0.2.0", at.signed);
    let moved = 0;
    const run = answering("git", async (args, options) => {
      if (!args.includes("HEAD^{commit}")) return undefined;
      const read = await runProcess("git", args, options);
      const refs = (await git(root, "for-each-ref", "--format=%(refname)", "refs/klyro-release/")).split("\n");
      expect(refs).toHaveLength(2);
      for (const ref of refs) await git(root, "update-ref", ref, commits.base);
      await git(root, "checkout", "--quiet", "--detach", at.off);
      moved += 1;
      return read;
    });
    expect(await checkTag(root, "v0.2.0", { run })).toMatchObject({ kind: "valid", object, commit: at.signed });
    expect(moved).toBe(1);
  });
});

it("gives every command the caller's environment and limit, with its own locale", async () => {
  const root = await cloneAt();
  await sign(root, "v0.2.0", commits.top);
  const calls: { program: string; args: readonly string[]; options: RunOptions | undefined }[] = [];
  const run: Runner = (program, args, options) => {
    calls.push({ program, args, options });
    return runProcess(program, args, options);
  };
  const deps = { root, run, stateDir, env: { ...env, LC_ALL: "de_DE.UTF-8", GIT_SSH_COMMAND: "ssh -o BatchMode=yes" }, timeoutMs: 19_000 };
  expect(await fetchReleaseTags(deps)).toEqual({ fetched: true });
  expect(await resolveRelease(deps)).toMatchObject({ kind: "target", tag: "v0.2.0" });
  expect(new Set(calls.map((call) => call.program))).toEqual(new Set(["git", "ssh-keygen"]));
  for (const { program, args, options } of calls) {
    expect(options?.timeoutMs).toBe(19_000);
    expect(options?.env).toMatchObject({ LC_ALL: "C", GIT_SSH_COMMAND: "ssh -o BatchMode=yes", GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null" });
    if (program === "git") expect(args).toContain("advice.graftFileDeprecated=false");
  }
});

describe("releaseSentence", () => {
  const context = { root: "/k", head: "a".repeat(40), upstream: "origin/main" };

  it.each<[RefusedCode, RegExp]>([
    ["bad-tag", /; a higher good release takes its place; or compare it with the releases on GitHub, and if it is gone or differs there, run `git tag -d v1\.0\.0` in \/k and check again$/],
    ["unlisted-key", /; this install may have skipped the release that brought the key: docs\/releasing\.md says how to catch up by hand$/],
    ["not-on-branch", /; the clone tracks origin\/main, and must track the branch the releases are cut from: check out that branch, then check again$/],
    ["not-ahead", /; wait for a higher release$/],
  ])("gives a refused tag its next step: %s", (code, step) => {
    const text = releaseSentence({ kind: "refused", tag: "v1.0.0", code, reason: "why" }, context);
    expect(text).toMatch(/^the release v1\.0\.0 is refused: why; /);
    expect(text).toMatch(step);
    expect(text.includes("tag -d")).toBe(code === "bad-tag");
  });

  it("names the branch the clone tracks, escaped, for a tag that is not on it", () => {
    const text = (upstream: string) => releaseSentence({ kind: "refused", tag: "v1.0.0", code: "not-on-branch", reason: "why" }, { ...context, upstream });
    expect(text("fork/next")).toContain("; the clone tracks fork/next, and must track");
    expect(text("fork/\u001b[31mnext")).not.toContain("\u001b");
  });

  it.each<[UnavailableCode, string]>([
    ["tools", "install or update both"],
    ["no-answer", "see that git and ssh-keygen run"],
    ["shallow", "then check again"],
    ["no-upstream", "check out main"],
    ["installed-signers", "docs/releasing.md says how to move by hand"],
    ["release-signers", "wait for a higher release"],
    ["temp-file", "make room in Klyro's state folder or let Klyro write there, then check again"],
    ["git-failed", "run `git fsck` in the clone"],
  ])("gives a check that could not be made its next step: %s", (code, step) => {
    expect(releaseSentence({ kind: "unavailable", code, reason: "why" }, context)).toContain(`the releases cannot be checked: why; ${step}`);
  });

  it.each(["x;y", "-f", "a$(b)", "a b"])("shows no command for the tag %s", (rejectedTag) => {
    const text = releaseSentence({ fetched: false, reason: "why", rejectedTag }, context);
    expect(text).toContain(`the tag ${rejectedTag} in this clone differs`);
    expect(text).not.toContain("`");
  });

  it("says that no signatures are checked where it names the branch", () => {
    expect(releaseSentence({ kind: "none" }, context)).toBe(
      "no signed release newer than aaaaaaa; wait for the next one, or follow origin/main, where Klyro checks no signatures: klyro config set updates.channel branch",
    );
  });
});
