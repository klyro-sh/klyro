import { execFileSync } from "node:child_process";
import { symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { type GuardContext, type GuardFileRead, FREE_TEXT_COMMANDS, GH_UNCHECKED_REASON, guardBash, PLAIN_CALL_REASON, readGuardFile } from "../src/plugin/hooks.js";
import { RESULT_MARKER } from "../src/tickets/brief.js";
import { tempDir } from "./helpers.js";

const M = RESULT_MARKER;
const REASON = 'A worker posts its result only with klyro worker report (write "klyro result" to mention the marker).';
const UNCHECKED = GH_UNCHECKED_REASON;
const ASSIGNMENT = "Run gh and klyro without leading VAR=value assignments";

describe("the guard keeps the result marker to klyro worker report", () => {
  let root = "";
  let context: GuardContext = {};
  /** A reader that answers `not-regular` for `f`, `too-big` for `big.md`, and reads the rest from disk. */
  const special = (): GuardContext => ({
    root,
    readFile: (path) => (path === join(root, "f") ? { kind: "not-regular" } : path === join(root, "big.md") ? { kind: "too-big" } : readGuardFile(path)),
  });

  beforeEach(async () => {
    root = await tempDir();
    context = { root };
    await writeFile(join(root, "r.md"), `${M}\nFound X\n`);
    await writeFile(join(root, "r.json"), JSON.stringify({ body: `${M}\nFound X` }));
    await writeFile(join(root, "q.graphql"), `mutation { addComment(input: {subjectId: "x", body: "${M}"}) { clientMutationId } }`);
    await writeFile(join(root, "note.md"), "Fixed the review findings.\n");
    await writeFile(join(root, "plain.graphql"), "query { viewer { login } }");
  });

  const markerCalls = (): string[] => [
    `gh pr comment 5 --body '${M} x'`,
    `gh api repos/o/r/issues/2/comments -f body='${M} x'`,
    `gh pr comment 5 --body-file - <<'EOF'\n${M}\nEOF`,
    "gh pr comment 5 --body-file r.md",
    "gh api repos/o/r/issues/2/comments -F body=@r.md",
    "gh api repos/o/r/issues/2/comments --input r.json",
    `gh api graphql -f query='mutation { addComment(input: {subjectId: "x", body: "${M}"}) { clientMutationId } }'`,
    "gh api graphql -F query=@q.graphql",
    `gh pr comment 5 --body '${M.slice(0, 10)}''${M.slice(10)}'`,
  ];
  /** Comment-posting calls whose body comes from stdin the guard cannot read. */
  const stdinCalls = (): string[] => [
    "gh pr comment 5 --body-file -",
    "gh issue comment 2 --body-file -",
    "gh api repos/o/r/issues/2/comments --input -",
    "gh api repos/o/r/issues/2/comments -F body=@-",
    "gh pr comment 5 --body-file - <<'EOF' < r.md\ndone\nEOF",
    "cat <<'EOF' > note.txt\ndone\nEOF\ncat r.md | gh pr comment 5 --body-file -",
    "cat r.md |& gh pr comment 5 --body-file -",
    "gh api graphql --input -",
    "gh api graphql -F query=@-",
  ];
  const refusedCalls = (): string[] => [...markerCalls(), ...stdinCalls()];

  it("refuses a worker's gh call that sends the marker", () => {
    for (const command of markerCalls()) expect(guardBash(command, "worker", context), command).toBe(REASON);
  });

  it("refuses stdin it cannot read, saying how to post the comment instead", () => {
    for (const command of stdinCalls()) expect(guardBash(command, "worker", context), command).toBe(UNCHECKED);
  });

  it("reads a -F body file written straight after the flag", () => {
    expect(guardBash("gh pr comment 5 -Fr.md", "worker", context)).toBe(REASON);
    expect(guardBash("gh issue comment 2 -F=r.md", "worker", context)).toBe(REASON);
    expect(guardBash("gh pr comment 5 -Fnote.md", "worker", context)).toBeUndefined();
    expect(guardBash("gh pr comment 5 -F/etc/hosts", "worker", context)).toMatch(/uploads only files in your own worktree/);
  });

  it("refuses a file it cannot check on a comment-posting call, saying how to post it instead", () => {
    expect(guardBash("gh pr comment 5 --body-file f", "worker", special())).toBe(UNCHECKED);
    expect(guardBash("gh pr comment 5 --body-file big.md", "worker", special())).toBe(UNCHECKED);
    // A file the same call writes does not exist yet when the hook reads it.
    expect(guardBash("cp r.md post.md && gh issue comment 2 --body-file post.md", "worker", context)).toBe(UNCHECKED);
    expect(guardBash("cat <<'EOF' > contest.md\nFinding F1 is wrong\nEOF\ngh pr comment 5 --body-file contest.md", "worker", context)).toBe(UNCHECKED);
    expect(guardBash("gh api repos/o/r/issues/2/comments -F body=@later.md", "worker", context)).toBe(UNCHECKED);
    expect(UNCHECKED).toMatch(/Write the body to a file in your worktree first, in its own command/);
    // gh api takes neither --body-file nor --body, so the advice names its flags too.
    expect(UNCHECKED).toContain("-F body=@<file> or --input <file> for an API call");
  });

  it("posts a contest comment from a body file written by an earlier command", async () => {
    await writeFile(join(root, "contest.md"), "Contesting finding F1: the input is validated in parse().\n");
    expect(guardBash("gh pr comment 5 --body-file contest.md", "worker", context)).toBeUndefined();
    expect(guardBash("gh api repos/o/r/issues/2/comments -F body=@contest.md", "worker", context)).toBeUndefined();
  });

  it("never reads through a symlink that leaves the worktree", async () => {
    const outside = join(await tempDir(), "hosts.yml");
    await writeFile(outside, `${M}\n`);
    await symlink(outside, join(root, "link.md"));
    const read: string[] = [];
    const recording: GuardContext = { root, readFile: (path) => (read.push(path), readGuardFile(path)) };
    const WORKTREE = /uploads only files in your own worktree/;
    for (const command of [
      "gh pr comment 5 --body-file link.md",
      "gh pr create --body-file link.md",
      "gh api graphql -F query=@link.md",
      "gh api graphql --input link.md",
    ]) {
      expect(guardBash(command, "worker", recording), command).toMatch(WORKTREE);
    }
    expect(read).toEqual([]);
  });

  it("knows a quoted endpoint or GraphQL mutation posts a comment", () => {
    for (const command of [
      "cp r.md r2.md && gh api graphql -f query='mutation($b:String!){addComment(input:{subjectId:\"x\",body:$b}){clientMutationId}}' -F b=@r2.md",
      "cp r.md r2.md && gh api 'repos/o/r/issues/2/comments' -F body=@r2.md",
    ]) {
      expect(guardBash(command, "worker", context), command).toBe(UNCHECKED);
    }
  });

  it("refuses a real FIFO without blocking", async () => {
    const dir = await tempDir();
    execFileSync("mkfifo", [join(dir, "f")]);
    expect(guardBash("gh pr comment 5 --body-file f", "worker", { root: dir })).toBe(UNCHECKED);
  }, 5000);

  it("allows ordinary comments and reads", () => {
    expect(guardBash("gh api graphql -f query='query { viewer { login } }' -F v=@f", "worker", special())).toBeUndefined();
    for (const command of [
      "gh pr comment 5 --body-file note.md",
      "gh api repos/o/r/issues/2/comments -F body=@note.md",
      "gh api graphql -F query=@plain.graphql",
      "gh api repos/o/r/issues/2/comments",
      "cat > b.md <<'EOF'\ndone\nEOF",
    ]) {
      expect(guardBash(command, "worker", context), command).toBeUndefined();
    }
    // A heredoc is not a plain argument: a worker writes the body to a file first.
    const heredoc = "gh pr comment 5 --body-file - <<'EOF'\ndone\nEOF";
    expect(guardBash(heredoc, "worker", context)).toBe(PLAIN_CALL_REASON);
    expect(guardBash(heredoc, "manager", context)).toBeUndefined();
  });

  it("leaves managers alone", () => {
    for (const command of refusedCalls()) expect(guardBash(command, "manager", context), command).toBeUndefined();
  });

  it("reads a file only after ghFileReason allowed it", () => {
    const read: string[] = [];
    const recording: GuardContext = {
      root,
      readFile: (path): GuardFileRead => {
        read.push(path);
        return readGuardFile(path);
      },
    };
    expect(guardBash("gh pr comment 5 --body-file r.md", "worker", recording)).toBe(REASON);
    expect(read).toContain(join(root, "r.md"));
    read.length = 0;
    expect(guardBash("gh pr comment 5 --body-file ../x.md", "worker", recording)).toMatch(/uploads only files in your own worktree/);
    expect(read).toEqual([]);
  });
});

describe("the guard and klyro worker report", () => {
  it("refuses env before gh or klyro, like a leading assignment", () => {
    expect(guardBash("env KLYRO_SESSION=x klyro worker report --file a", "worker")).toContain(ASSIGNMENT);
    expect(guardBash("env -u HOME A=b gh pr list", "worker")).toContain(ASSIGNMENT);
  });

  it("checks klyro worker report as a free-text command", () => {
    expect(guardBash("klyro worker report --file result.md", "worker")).toBeUndefined();
    for (const command of ["klyro worker report --file $(id)", "klyro worker report --file result.md; id", "klyro worker report --file a && rm a"]) {
      expect(guardBash(command, "worker"), command).toBe(PLAIN_CALL_REASON);
    }
    expect([...FREE_TEXT_COMMANDS].sort()).toEqual(["finding add", "forget", "friction", "remember", "worker ask", "worker need-secret", "worker report"]);
  });
});
