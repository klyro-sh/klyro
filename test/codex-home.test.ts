import { chmod, lstat, mkdir, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { Clock } from "../src/clock.js";
import { Refusal } from "../src/refusal.js";
import { CODEX_HOME_REMOVED, type CodexHomeFiles, NODE_CODEX_HOME_FILES, prepareCodexHome } from "../src/runtimes/codex/home.js";
import { tempDir } from "./helpers.js";

/** The home folder of Klyro's own Codex sessions (klyro-sh/klyro#636). */

const CONFIG = `# Klyro writes this file before each Codex session it starts. Changes here are lost.
cli_auth_credentials_store = "file"

[history]
persistence = "none"
`;

/** Another holder of the lock gets its turn without a real wait. */
const clock: Clock = { now: () => 0, sleep: () => new Promise((done) => setImmediate(done)) };

let base: string;
let state: string;
let home: string;
/** Every file call and its path, in order. */
let calls: [call: string, path: string][];

const noted: CodexHomeFiles = {
  lstat: (path) => note("lstat", path, () => NODE_CODEX_HOME_FILES.lstat(path)),
  mkdir: (path, mode) => note("mkdir", path, () => NODE_CODEX_HOME_FILES.mkdir(path, mode)),
  chmod: (path, mode) => note("chmod", path, () => NODE_CODEX_HOME_FILES.chmod(path, mode)),
  readdir: (path) => note("readdir", path, () => NODE_CODEX_HOME_FILES.readdir(path)),
  remove: (path) => note("remove", path, () => NODE_CODEX_HOME_FILES.remove(path)),
  write: (path, content, mode) => note("write", path, () => NODE_CODEX_HOME_FILES.write(path, content, mode)),
};
function note<T>(call: string, path: string, run: () => Promise<T>): Promise<T> {
  calls.push([call, path]);
  return run();
}

const prepare = (more: { uid?: number } = {}) => prepareCodexHome(state, { files: noted, clock, ...more });
const mode = async (path: string) => (await lstat(path)).mode & 0o777;

/** Everything at and below `path`: its kind, its mode, and its text or where it leads. */
async function tree(path: string): Promise<Record<string, string>> {
  const info = await lstat(path).catch(() => undefined);
  if (info === undefined) return {};
  if (info.isSymbolicLink()) return { [path]: `link ${await readlink(path)}` };
  const rights = (info.mode & 0o777).toString(8);
  if (!info.isDirectory()) return { [path]: `file ${rights} ${await readFile(path, "utf8")}` };
  const inside = await Promise.all((await readdir(path)).sort().map((name) => tree(join(path, name))));
  return Object.assign({ [path]: `folder ${rights}` }, ...inside) as Record<string, string>;
}

beforeEach(async () => {
  base = await tempDir();
  state = join(base, "state");
  home = join(state, "codex-home");
  calls = [];
  await mkdir(state, { mode: 0o700 });
});

/** A folder outside the state folder with a file in it, for a link to lead to. */
async function outside(): Promise<string> {
  const folder = join(base, "outside");
  await mkdir(folder);
  await writeFile(join(folder, "kept"), "the owner's");
  return folder;
}

describe("prepareCodexHome", () => {
  it("makes an owner-only folder with the fixed config.toml from nothing, and the same again", async () => {
    await rm(state, { recursive: true });
    expect(await prepareCodexHome(state)).toBe(home);
    const made = await tree(state);
    expect(made).toEqual({ [state]: "folder 700", [home]: "folder 700", [join(home, "config.toml")]: `file 600 ${CONFIG}` });
    await prepare();
    expect(await tree(state)).toEqual(made);
  });

  it("lets two starts at the same time from nothing both succeed", async () => {
    await Promise.all([prepare(), prepare()]);
    expect(await tree(state)).toEqual({ [state]: "folder 700", [home]: "folder 700", [join(home, "config.toml")]: `file 600 ${CONFIG}` });
    // One after the other: the second finds what the first made.
    expect(calls.filter(([call]) => call === "mkdir")).toHaveLength(1);
  });

  it("takes the rights of others off a folder that exists", async () => {
    await mkdir(home);
    await chmod(home, 0o755);
    await prepare();
    expect(await mode(home)).toBe(0o700);
  });

  it("replaces a config.toml that trusts a folder, and one that is a link, whose target stays", async () => {
    await mkdir(home);
    const config = join(home, "config.toml");
    await writeFile(config, `${CONFIG}\n[projects."/w"]\ntrust_level = "trusted"\n`, { mode: 0o644 });
    await prepare();
    expect(await tree(config)).toEqual({ [config]: `file 600 ${CONFIG}` });
    const target = join(await outside(), "kept");
    await rm(config);
    await symlink(target, config);
    await prepare();
    expect(await tree(config)).toEqual({ [config]: `file 600 ${CONFIG}` });
    expect(await readFile(target, "utf8")).toBe("the owner's");
  });

  it("removes what each later session would load", () => {
    expect([...CODEX_HOME_REMOVED].sort()).toEqual(
      [".env", "AGENTS.md", "AGENTS.override.md", "agents", "environments.toml", "hooks.json", "memories", "memories_extensions", "memories_v2", "plugins", "rules"],
    );
  });

  it.each(CODEX_HOME_REMOVED)("removes %s as a file, a folder and a link, whose target stays", async (name) => {
    const path = join(home, name);
    const target = await outside();
    const before = await tree(target);
    await mkdir(home);
    const makes = [
      () => writeFile(path, "x"),
      async () => {
        await mkdir(join(path, "deep"), { recursive: true });
        await writeFile(join(path, "deep", "file"), "x");
        await symlink(target, join(path, "deep", "link"));
      },
      () => symlink(target, path),
      () => symlink(join(target, "kept"), path),
      () => symlink(join(base, "nowhere"), path),
    ];
    for (const make of makes) {
      await make();
      await prepare();
      expect(await tree(path)).toEqual({});
      expect(await tree(target)).toEqual(before);
    }
  });

  it("keeps Codex's own skills and removes every other", async () => {
    await mkdir(join(home, "skills", ".system", "made"), { recursive: true });
    await writeFile(join(home, "skills", ".system", "made", "SKILL.md"), "Codex's");
    await mkdir(join(home, "skills", "other"));
    await writeFile(join(home, "skills", "other", "SKILL.md"), "planted");
    await writeFile(join(home, "skills", "file"), "planted");
    await symlink(await outside(), join(home, "skills", "link"));
    await prepare();
    expect(await readdir(join(home, "skills"))).toEqual([".system"]);
    expect(await readFile(join(home, "skills", ".system", "made", "SKILL.md"), "utf8")).toBe("Codex's");
    expect(await readdir(join(base, "outside"))).toEqual(["kept"]);
  });

  it.each(["skills", "skills/.system"])("removes %s when it is a link, and lists and removes nothing behind it", async (name) => {
    const target = await outside();
    await mkdir(join(target, "other"));
    const before = await tree(target);
    await mkdir(name === "skills" ? home : join(home, "skills"), { recursive: true });
    await symlink(target, join(home, name));
    await prepare();
    expect(await tree(join(home, name))).toEqual({});
    expect(await tree(target)).toEqual(before);
    expect(calls.filter(([call]) => call === "readdir").map(([, path]) => path)).toEqual(name === "skills" ? [] : [join(home, "skills")]);
  });

  it("removes skills when it is a file", async () => {
    await mkdir(home);
    await writeFile(join(home, "skills"), "x");
    await prepare();
    expect(await readdir(home)).toEqual(["config.toml"]);
  });

  it("leaves the session files, the sign-in and what it does not know as they were, and never opens the sign-in", async () => {
    const day = join(home, "sessions", "2026", "12", "10");
    await mkdir(day, { recursive: true });
    await writeFile(join(day, "rollout.jsonl"), "{}\n");
    await writeFile(join(home, "auth.json"), "made up", { mode: 0o600 });
    await writeFile(join(home, "unknown"), "x");
    const kept = async () => Object.assign({}, ...(await Promise.all(["sessions", "auth.json", "unknown"].map((name) => tree(join(home, name)))))) as Record<string, string>;
    const before = await kept();
    const { ino, mtimeMs } = await lstat(join(home, "auth.json"));
    await prepare();
    expect(await kept()).toEqual(before);
    expect(await lstat(join(home, "auth.json"))).toMatchObject({ ino, mtimeMs });
    expect(calls.filter(([, path]) => path.includes("auth.json"))).toEqual([["lstat", join(home, "auth.json")]]);
  });
});

describe("prepareCodexHome refuses, and changes nothing, when", () => {
  /** Fills the folder with what a run that is not refused would change. */
  async function fill(): Promise<void> {
    await mkdir(join(home, "skills", "other"), { recursive: true });
    await chmod(home, 0o755);
    await writeFile(join(home, "hooks.json"), "{}");
  }

  async function refusal(more: { uid?: number } = {}): Promise<string> {
    const before = await tree(base);
    const error: unknown = await prepare(more).then(() => expect.fail("it was not refused"), (e: unknown) => e);
    expect(error).toBeInstanceOf(Refusal);
    expect(await tree(base)).toEqual(before);
    expect(calls.every(([call]) => call === "lstat")).toBe(true);
    return (error as Refusal).message;
  }

  it("the folder is a link, also one that leads nowhere", async () => {
    await symlink(await outside(), home);
    expect(await refusal()).toBe(`${home} is a link, so Klyro does not use it for its Codex sessions. Remove the link; Klyro makes the folder itself.`);
    await rm(home);
    await symlink(join(base, "nowhere"), home);
    expect(await refusal()).toContain(`${home} is a link`);
  });

  it("the folder is a file", async () => {
    await writeFile(home, "x");
    expect(await refusal()).toBe(`${home} is not a folder, so Klyro does not use it for its Codex sessions. Move it away; Klyro makes the folder itself.`);
  });

  it("the folder belongs to another user", async () => {
    await fill();
    const { uid } = await lstat(home);
    expect(await refusal({ uid: uid + 1 })).toBe(`${home} belongs to another user, so Klyro does not use it for its Codex sessions. Move it away, or give it back to the user that runs Klyro.`);
  });

  it("config.toml is a folder", async () => {
    await fill();
    await mkdir(join(home, "config.toml"));
    expect(await refusal()).toBe(`${join(home, "config.toml")} is a folder, so Klyro does not use it for its Codex sessions. Move it away; Klyro writes the file itself.`);
  });

  it("auth.json is a link or a folder", async () => {
    await fill();
    const signIn = join(home, "auth.json");
    const text = `${signIn} is not a regular file, so Klyro does not use it for its Codex sessions. Remove it, then sign in with \`codex login\` while CODEX_HOME is ${home}: a sign-in shared with another folder can sign you out.`;
    await symlink(join(await outside(), "kept"), signIn);
    expect(await refusal()).toBe(text);
    await rm(signIn);
    await mkdir(signIn);
    expect(await refusal()).toBe(text);
  });
});
