import { constants } from "node:fs";
import { link, mkdir, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { createTrackService } from "../src/context.js";
import { runProcess } from "../src/exec.js";
import { SessionRegistry, type SessionRecord } from "../src/sessions/registry.js";
import { nodeResultFileSystem, readResultFile, type ResultFileSystem } from "../src/sessions/report.js";
import { parseBrief, RESULT_MARKER, withBrief } from "../src/tickets/brief.js";
import { parseTicketRef } from "../src/refs.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, fakeRunner, rejectionWithin, tempDir, tempPaths } from "./helpers.js";

const BRIEF_TEXT = `## Goal

Find why X happens.

## Acceptance

- the result names the cause of X

## Security

- Inputs: none; an investigation.

## Out of scope

None.

## Accepted edge cases

None.
`;
const PR_BRIEF = parseBrief(BRIEF_TEXT, "read");
const SHIPS = { ...PR_BRIEF, ships: "none" as const };
const LABELS = ["klyro:new", "klyro:ready", "klyro:working", "klyro:review", "klyro:held", "klyro:done", "klyro:track", "klyro:ask-before-merge"];

interface Options {
  readonly label?: string;
  readonly brief?: typeof PR_BRIEF;
  readonly editor?: string;
  readonly env?: Record<string, string | undefined>;
  readonly record?: Partial<SessionRecord> | null;
  readonly cwd?: (worktree: string) => Promise<string>;
}

async function world(options: Options = {}) {
  const gh = new FakeGitHub();
  gh.repoLabels.set("o/r", new Set(LABELS));
  gh.addIssue("o/r#2", { labels: [options.label ?? "klyro:working"], body: withBrief("", options.brief ?? SHIPS), ...(options.editor !== undefined ? { lastEditedBy: options.editor } : {}) });
  const paths = await tempPaths();
  const worktree = await tempDir();
  if (options.record !== null) {
    await new SessionRegistry(join(paths.stateDir, "sessions.json")).put({
      name: "klyro-worker-a",
      role: "worker",
      ref: "o/r#2",
      cwd: worktree,
      worktree: { repoDir: join(paths.stateDir, "repos", "o", "r"), path: worktree, branch: "klyro/2" },
      startedAt: "2026-12-10T12:00:00.000Z",
      ...options.record,
    } as SessionRecord);
  }
  const base: Record<string, string | undefined> = { GITHUB_TOKEN: "t", KLYRO_ROLE: "worker", KLYRO_SESSION: "klyro-worker-a", KLYRO_REF: "o/r#2", ...options.env };
  const env = Object.fromEntries(Object.entries(base).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const cwd = options.cwd === undefined ? worktree : await options.cwd(worktree);
  const github = { fetch: gh.fetch, throttle: false };
  const report = async (file: string) => {
    let output = "";
    const program = buildProgram({
      env,
      paths,
      cwd,
      run: fakeRunner(() => undefined).run,
      out: (text) => {
        output += text;
      },
      fail: () => {},
      interactive: async () => 0,
      github,
      clock: new FakeClock(),
    });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", "worker", "report", "--file", file]);
    return output;
  };
  const write = async (name: string, text: string | Uint8Array) => {
    await writeFile(join(worktree, name), text);
    return name;
  };
  const comments = () => gh.issue("o/r#2").comments;
  const labels = () => [...gh.issue("o/r#2").labels].sort();
  const tracks = () => createTrackService({ env, paths, run: fakeRunner(() => undefined).run, github });
  return { gh, paths, worktree, report, write, comments, labels, tracks };
}

/** Runs a report that must be refused with `message`, and checks nothing changed on GitHub. */
async function refused(w: Awaited<ReturnType<typeof world>>, file: string, message: string | RegExp, labels = ["klyro:working"]) {
  const error = await w.report(file).then(
    () => undefined,
    (e: unknown) => e as Error,
  );
  expect(error, "the run was refused").toBeInstanceOf(Error);
  if (typeof message === "string") expect(error?.message).toContain(message);
  else expect(error?.message).toMatch(message);
  expect(w.comments()).toEqual([]);
  expect(w.labels()).toEqual(labels);
  return error as Error;
}

describe("klyro worker report", () => {
  it("posts the result as the owner's result comment and moves the ticket to review", async () => {
    const w = await world();
    const file = await w.write("result.md", "Found X");
    const out = await w.report(file);
    expect(w.comments()).toHaveLength(1);
    const [comment] = w.comments();
    expect(comment?.author).toBe("owner");
    expect(comment?.body).toBe(`${RESULT_MARKER}\n\nFound X`);
    expect(w.labels()).toEqual(["klyro:review"]);
    expect(out).toContain(`Posted the result on o/r#2: ${comment?.url}.`);
    expect(out).toContain("o/r#2 is now in review");
    const result = await (await w.tracks()).readResult(parseTicketRef("o/r#2"));
    expect(result?.id).toBe(comment?.id);
  });

  it.each([
    ["a passing list", "Found X\n\n## Acceptance\n- PASS 1: the result names the cause of X\n- PASS 2: it links the log\n", "marks all 2 items PASS."],
    ["an item marked FAIL", "Found X\n\n## Acceptance\n- PASS 1: the result names the cause of X\n- FAIL 2: it links the log\n", "does not pass: item 2 is marked FAIL."],
    ["no list", "Found X", "does not pass: the result has no ## Acceptance section."],
  ])("posts a result with %s and says so at the end of its line", async (_, text, ending) => {
    const w = await world({ brief: parseBrief(`ships: none\n\n${BRIEF_TEXT.replace("cause of X\n", "cause of X\n- it links the log\n")}`) });
    const out = await w.report(await w.write("result.md", text));
    expect(w.comments()).toHaveLength(1);
    expect(w.labels()).toEqual(["klyro:review"]);
    expect(out).toBe(`Posted the result on o/r#2: ${w.comments()[0]?.url}. o/r#2 is now in review; the owner accepts it in the inbox, or Klyro accepts it under gates.acceptResults. Its acceptance list ${ending}\n`);
  });

  it("refuses a file outside the worktree", async () => {
    const w = await world();
    const outside = join(await tempDir(), "secret.md");
    await writeFile(outside, "outside text");
    await refused(w, outside, "is not a file in this worker's worktree");
  });

  it("refuses a file below a folder, whose folder could be swapped for a symlink", async () => {
    const w = await world();
    await mkdir(join(w.worktree, "d"));
    await writeFile(join(w.worktree, "d", "r.md"), "Found X");
    await refused(w, "d/r.md", "is not a file in this worker's worktree; pass the name of a file in its top folder");
    await refused(w, join(w.worktree, "d", "r.md"), "is not a file in this worker's worktree");
  });

  it("refuses a symlink in the worktree pointing outside it", async () => {
    const w = await world();
    const outside = join(await tempDir(), "secret.md");
    await writeFile(outside, "outside text");
    await symlink(outside, join(w.worktree, "link.md"));
    await refused(w, "link.md", "is not a file in this worker's worktree");
  });

  it("refuses a hard link to a file outside the worktree", async () => {
    const w = await world();
    const outside = join(await tempDir(), "secret.md");
    await writeFile(outside, "outside text");
    await link(outside, join(w.worktree, "hard.md"));
    await refused(w, "hard.md", "has other hard links");
  });

  it("refuses a directory", async () => {
    const w = await world();
    await mkdir(join(w.worktree, "folder"));
    await refused(w, "folder", "is not a regular file");
  });

  it("refuses a file over 60,000 bytes and posts one of exactly 60,000", async () => {
    const w = await world();
    await refused(w, await w.write("big.md", "a".repeat(60_001)), "is over 60,000 bytes");
    await w.report(await w.write("full.md", "a".repeat(60_000)));
    expect(w.comments()).toHaveLength(1);
    expect(w.comments()[0]?.body).toBe(`${RESULT_MARKER}\n\n${"a".repeat(60_000)}`);
  });

  it("refuses an empty result", async () => {
    const w = await world();
    await refused(w, await w.write("empty.md", "  \n\n \t\n"), "is empty");
  });

  it.each(["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "lin_api_", "PRIVATE KEY-----"])("refuses a result holding %s, without quoting it", async (pattern) => {
    const w = await world();
    const error = await refused(w, await w.write("r.md", `Found X\n${pattern}SECRETMARKER\n`), "looks like it holds a token or key");
    expect(error.message).not.toContain("SECRETMARKER");
  });

  it("refuses a private key block without quoting it", async () => {
    const w = await world();
    const error = await refused(w, await w.write("r.md", "-----BEGIN OPENSSH PRIVATE KEY-----\nSECRETMARKER\n"), "looks like it holds a token or key");
    expect(error.message).not.toContain("SECRETMARKER");
  });

  it("refuses a brief without ships: none", async () => {
    const w = await world({ brief: PR_BRIEF });
    await refused(w, await w.write("r.md", "Found X"), "o/r#2's brief does not say ships: none; open a PR instead");
  });

  it("refuses a brief someone other than the owner last edited", async () => {
    const w = await world({ editor: "mallory" });
    await refused(w, await w.write("r.md", "Found X"), "someone other than the owner last edited o/r#2's issue");
  });

  it("refuses a ticket that is not working", async () => {
    const w = await world({ label: "klyro:review" });
    await refused(w, await w.write("r.md", "Found X"), "o/r#2 is review, not working", ["klyro:review"]);
  });

  it("runs only inside a worker session", async () => {
    for (const env of [{ KLYRO_ROLE: "manager" }, { KLYRO_SESSION: undefined }]) {
      const w = await world({ env });
      await refused(w, await w.write("r.md", "Found X"), "`klyro worker report` runs only inside a Klyro worker session");
    }
  });

  it("refuses without a worker record with a worktree", async () => {
    for (const record of [null, { role: "manager" as const }, { worktree: undefined }]) {
      const w = await world({ record });
      await refused(w, await w.write("r.md", "Found X"), "Klyro has no worktree on record for klyro-worker-a");
    }
  });

  it("refuses a KLYRO_REF that is not the session's ticket", async () => {
    const w = await world({ env: { KLYRO_REF: "o/r#3" } });
    await refused(w, await w.write("r.md", "Found X"), "KLYRO_REF (o/r#3) is not this session's ticket (o/r#2)");
  });

  it("runs only from the worker's worktree", async () => {
    const w = await world({ cwd: async () => tempDir() });
    const file = join(w.worktree, await w.write("r.md", "Found X"));
    await refused(w, file, "klyro worker report runs from this worker's worktree");
  });

  it("runs only from the worktree's top folder, never a subfolder", async () => {
    const w = await world({
      cwd: async (worktree) => {
        await mkdir(join(worktree, "notes"));
        return join(worktree, "notes");
      },
    });
    await w.write("result.md", "Old result");
    await writeFile(join(w.worktree, "notes", "result.md"), "Found X");
    await refused(w, "result.md", "klyro worker report runs from this worker's worktree, in its top folder");
  });

  it("says the result was posted when the ticket cannot be moved, and posts a newer one on a second run", async () => {
    const w = await world();
    const file = await w.write("r.md", "Found X");
    w.gh.failAddLabels = true;
    const error = await w.report(file).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    const first = w.comments()[0];
    expect(error?.message).toContain(`posted the result (${first?.url})`);
    expect(w.labels()).toEqual(["klyro:working"]);
    w.gh.failAddLabels = false;
    await w.report(file);
    expect(w.comments()).toHaveLength(2);
    expect(w.labels()).toEqual(["klyro:review"]);
  });
});

describe("readResultFile", () => {
  async function setup() {
    const worktree = await realpath(await tempDir());
    await writeFile(join(worktree, "r.md"), "Found X");
    const requested = join(worktree, "r.md");
    const flags: number[] = [];
    let realpaths = 0;
    const fs: ResultFileSystem = {
      ...nodeResultFileSystem,
      realpath: async (path) => {
        if (path === requested) realpaths += 1;
        return nodeResultFileSystem.realpath(path);
      },
      open: async (path, flag) => {
        flags.push(flag);
        return nodeResultFileSystem.open(path, flag);
      },
    };
    return { worktree, requested, fs, flags, count: () => realpaths };
  }

  it("opens the file with O_NOFOLLOW and reads it", async () => {
    const s = await setup();
    expect(await readResultFile(s.worktree, "r.md", s.fs)).toBe("Found X");
    expect(s.flags).toHaveLength(1);
    expect((s.flags[0] ?? 0) & constants.O_NOFOLLOW).toBe(constants.O_NOFOLLOW);
  });

  it("refuses when the path leaves the worktree after the open", async () => {
    const s = await setup();
    const outside = join(await realpath(await tempDir()), "x.md");
    await writeFile(outside, "outside");
    const fs: ResultFileSystem = { ...s.fs, realpath: async (path) => (path === s.requested && s.count() >= 1 ? outside : s.fs.realpath(path)) };
    await expect(readResultFile(s.worktree, "r.md", fs)).rejects.toThrow("changed while Klyro read it");
  });

  it("refuses when the path names another file after the open", async () => {
    const s = await setup();
    const fs: ResultFileSystem = {
      ...s.fs,
      stat: async (path) => {
        const real = await stat(path);
        return { dev: real.dev, ino: real.ino + 1 };
      },
    };
    await expect(readResultFile(s.worktree, "r.md", fs)).rejects.toThrow("changed while Klyro read it");
  });

  it("refuses when the path became a symlink before the open", async () => {
    const s = await setup();
    const fs: ResultFileSystem = {
      ...s.fs,
      open: async () => {
        throw Object.assign(new Error("too many symbolic links"), { code: "ELOOP" });
      },
    };
    await expect(readResultFile(s.worktree, "r.md", fs)).rejects.toThrow("changed while Klyro read it");
  });

  it("refuses a FIFO at once instead of waiting on it, and opens without blocking", async () => {
    const s = await setup();
    expect((await runProcess("mkfifo", [join(s.worktree, "fifo.md")])).code).toBe(0);
    // Only the read is timed: one that waited on the FIFO would never return.
    expect(await rejectionWithin(readResultFile(s.worktree, "fifo.md", s.fs), 1000)).toContain("fifo.md is not a regular file");
    expect(s.flags).toEqual([]);
    expect(await readResultFile(s.worktree, "r.md", s.fs)).toBe("Found X");
    expect((s.flags[0] ?? 0) & constants.O_NONBLOCK).toBe(constants.O_NONBLOCK);
  });
});
