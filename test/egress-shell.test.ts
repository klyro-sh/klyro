import { spawnSync } from "node:child_process";
import { chmod, link, mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { SHELL_PREAMBLE } from "../src/runtimes/claude-code/shell.js";
import { content, put, tokenOf } from "./egress-serve-fakes.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

/** The lines the session-start hook adds for a session with an egress file. */

const SESSION = "klyro-worker-a";
const TOKEN = tokenOf(SESSION);
const EGRESS_PORT = 26_123;
const FAILED = "the hook set a failed exit code";

/** Runs the hook on `file`, `times` times, for a session whose egress file holds `egress`; gives what it printed. */
async function hook(file: string, { egress = content(SESSION, EGRESS_PORT), mode = 0o600, session = SESSION, times = 1 }: { egress?: string | null; mode?: number; session?: string; times?: number } = {}): Promise<string> {
  const paths = await tempPaths();
  if (egress !== null) await put(paths.stateDir, SESSION, egress, mode);
  let printed = "";
  const note = (text: string) => void (printed += text);
  for (let i = 0; i < times; i++) {
    await buildProgram({
      paths,
      env: { KLYRO_SESSION: session, KLYRO_ROLE: "worker", KLYRO_REF: "o/r#2", CLAUDE_ENV_FILE: file },
      clock: new FakeClock(0),
      run: fakeRunner(() => undefined).run,
      out: note,
      fail: () => note(FAILED),
      interactive: async () => 0,
      stdin: async () => '{"source":"startup"}',
    }).parseAsync(["node", "klyro", "hook", "session-start"]);
  }
  expect(printed).toContain("# Klyro rules");
  expect(printed).not.toContain(FAILED);
  expect(printed).not.toContain(TOKEN);
  return printed;
}

const newFile = async (): Promise<string> => join(await tempDir(), "env.sh");
const read = (file: string) => readFile(file, "utf8");
const modeOf = async (file: string) => (await stat(file)).mode & 0o777;

describe("the file of the lines", () => {
  it("gets them once after the preamble and what others wrote, however often the hook runs", async () => {
    const file = await newFile();
    await writeFile(file, "export A=1");
    await hook(file, { times: 2 });
    const text = await read(file);
    expect(text.startsWith(`export A=1\n${SHELL_PREAMBLE}: klyro-egress-begin\nif `)).toBe(true);
    expect(text.split("SANDBOX_RUNTIME")).toHaveLength(2);
    expect(text).toContain(TOKEN);
    expect(text).not.toContain(String(EGRESS_PORT));
  });

  it("holds the newest token's lines alone, and what others wrote", async () => {
    const [file, fresh] = [await newFile(), await newFile()];
    await writeFile(file, "export A=1\n");
    await hook(file, { egress: content(SESSION, EGRESS_PORT, { token: "older-token".padEnd(43, "o") }) });
    await writeFile(file, `${await read(file)}export B=2\n`);
    await hook(file);
    await hook(fresh);
    const lines = (await read(fresh)).slice(SHELL_PREAMBLE.length);
    expect(await read(file)).toBe(`export A=1\n${SHELL_PREAMBLE}export B=2\n${lines}`);
  });

  it("takes the place of the lines another version of Klyro wrote, and leaves what is around them", async () => {
    const file = await newFile();
    const other = `: klyro-egress-begin\nexport HTTP_PROXY=http://klyro:older@localhost:1\n: klyro-egress-end\n`;
    await writeFile(file, `export A=1\n${other}export B=2\n${other}: klyro-egress-begin of another kind\n`);
    await hook(file);
    const text = await read(file);
    expect(text).not.toContain("older");
    expect(text.startsWith("export A=1\nexport B=2\n: klyro-egress-begin of another kind\n")).toBe(true);
    expect(text).toContain(SHELL_PREAMBLE);
    expect(text).toContain(TOKEN);
  });

  it("is only the owner's to read, whether it was missing or open to others", async () => {
    const missing = await newFile();
    await hook(missing);
    expect(await modeOf(missing)).toBe(0o600);
    const open = await newFile();
    await writeFile(open, "");
    await chmod(open, 0o644);
    await hook(open);
    expect(await modeOf(open)).toBe(0o600);
    expect(await read(open)).toContain(TOKEN);
  });

  it("holds the preamble alone without a good egress file, a plain token and an allowed session name", async () => {
    const cases: Parameters<typeof hook>[1][] = [
      { egress: null },
      { egress: "{" },
      { mode: 0o644 },
      { egress: content(SESSION, EGRESS_PORT, { token: `$(touch x)'"\n`.padEnd(40, "t") }) },
      { session: "../klyro-worker-a" },
    ];
    for (const options of cases) {
      const file = await newFile();
      await hook(file, options);
      expect(await read(file), JSON.stringify(options)).toBe(SHELL_PREAMBLE);
    }
  });

  it("gets no token when it is a link, has a second name or is a folder", async () => {
    const dir = await tempDir();
    const target = join(dir, "target");
    await writeFile(target, "");
    await symlink(target, join(dir, "link"));
    await hook(join(dir, "link"));
    expect(await read(target)).toBe(SHELL_PREAMBLE);

    const first = join(dir, "first");
    await writeFile(first, "");
    await link(first, join(dir, "second"));
    await hook(join(dir, "second"));
    expect(await read(first)).toBe(SHELL_PREAMBLE);

    await mkdir(join(dir, "folder"));
    await hook(join(dir, "folder"));
    expect(await readdir(join(dir, "folder"))).toEqual([]);
    expect((await readdir(dir)).sort()).toEqual(["first", "folder", "link", "second", "target"]);
  });
});

const PROXIES = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "GRPC_PROXY"];
const ADDRESSED = [...PROXIES, ...PROXIES.map((name) => name.toLowerCase()), "DOCKER_HTTP_PROXY", "DOCKER_HTTPS_PROXY"];

for (const [shell, noFiles] of [["bash", "--norc"], ["zsh", "-f"]] as const) {
  const missing = spawnSync(shell, ["-c", ":"]).error !== undefined;
  describe.skipIf(missing)(`the lines in ${shell}${missing ? ` (skipped: no ${shell} on this machine)` : ""}`, () => {
    /** Every variable a program sees after `text` ran with `env`, and those only the shell has. */
    const after = (text: string, env: Record<string, string>) => {
      const all = { PATH: process.env.PATH ?? "", ...env };
      const ran = spawnSync(shell, [noFiles, "-c", `set -u\n${text}echo "--- $?"\nenv -0\necho ---\nset`], { env: all, encoding: "utf8" });
      expect(ran.stderr).toBe("");
      expect(ran.status).toBe(0);
      const [, status, exported = "", own = ""] = /^--- (\d+)\n([\s\S]*?)---\n([\s\S]*)$/.exec(ran.stdout) ?? expect.fail(ran.stdout);
      expect(status).toBe("0");
      const names = new Set([...own.matchAll(/^([A-Za-z_][A-Za-z0-9_]*)=/gm)].map((match) => match[1] ?? ""));
      return { env: new Map(exported.split("\0").filter((entry) => entry !== "").map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)])), names };
    };

    it("add the token to the sandbox's own address, whatever port the egress file names", async () => {
      const file = await newFile();
      await hook(file);
      const env = { SANDBOX_RUNTIME: "1", HTTP_PROXY: "http://localhost:3128", NO_PROXY: "localhost" };
      const [before, now] = [after("", env), after(await read(file), env)];
      const added = new Map([
        ...ADDRESSED.map((name) => [name, `http://klyro:${TOKEN}@localhost:3128`] as const),
        ["CLOUDSDK_PROXY_USERNAME", "klyro"],
        ["CLOUDSDK_PROXY_PASSWORD", TOKEN],
        ["GIT_HTTP_PROXY_AUTHMETHOD", "basic"],
      ]);
      expect(now.env).toEqual(new Map([...before.env, ...added]));
      expect([...now.names].filter((name) => !before.names.has(name) && !added.has(name))).toEqual([]);
    });

    it("change nothing outside the sandbox, or for another address", async () => {
      const file = await newFile();
      await hook(file);
      const text = await read(file);
      const unchanged: Record<string, string>[] = [
        {},
        { HTTP_PROXY: "http://localhost:3128" },
        { SANDBOX_RUNTIME: "0", HTTP_PROXY: "http://localhost:3128" },
        { SANDBOX_RUNTIME: "1" },
        ...["", "http://localhost:3128/x", "http://srt:abc@localhost:3128", "http://localhost:", "http://example.com:3128", "http://localhost:3128\n", "http://localhost:$(id)"].map((address) => ({ SANDBOX_RUNTIME: "1", HTTP_PROXY: address })),
      ];
      for (const env of unchanged) expect(after(text, env), JSON.stringify(env)).toEqual(after("", env));
    });
  });
}
