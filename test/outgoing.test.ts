/** The check of what Klyro sends to GitHub and Linear (src/secret-store/outgoing.ts), and that every client that writes uses it. */
import { generateKeyPairSync } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { outgoingCheck } from "../src/context.js";
import type { EgressFileSystem } from "../src/egress/session-file.js";
import { installationClient, postCheckRun, revokeInstallationToken } from "../src/github/app.js";
import { createGitHubClient } from "../src/github/client.js";
import { GitHubCodeHost } from "../src/github/codehost.js";
import { KLYRO_LABELS } from "../src/github/labels.js";
import { operations } from "../src/linear/operations.js";
import { Refusal } from "../src/refusal.js";
import { parseChangeRef, parseTicketRef } from "../src/refs.js";
import { LEFT_OUT, SECRET_FORMS } from "../src/secret-store/forms.js";
import { createOutgoingCheck, NotSentError, onlyReads, type OutgoingCheck } from "../src/secret-store/outgoing.js";
import type { SecretStore } from "../src/secret-store/store.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { parseBrief, withBrief } from "../src/tickets/brief.js";
import { MAX_REASON } from "../src/text.js";
import { createTrackers } from "../src/tracker/registry.js";
import { content, failingOpen, failingOpenOf, part, put } from "./egress-serve-fakes.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeSecretStore } from "./fake-secret-store.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

const VALUE = 'made-up "value" 0001';
const FORMS: Readonly<Record<(typeof SECRET_FORMS)[number], string>> = {
  plain: VALUE,
  json: JSON.stringify(VALUE),
  url: encodeURIComponent(VALUE),
  base64: Buffer.from(VALUE).toString("base64"),
  hex: Buffer.from(VALUE).toString("hex"),
};

/** A store whose parts a test can break, and how often each was asked. */
function fakeStore(values: Record<string, string> = { openai: VALUE }, placeholderNames?: () => Promise<readonly string[]>) {
  const state = { values, lists: 0, reads: 0, listError: undefined as Error | undefined, readError: undefined as Error | undefined };
  const store = {
    list: async () => {
      state.lists += 1;
      if (state.listError !== undefined) throw state.listError;
      return Object.keys(state.values).sort();
    },
    readAll: async () => {
      state.reads += 1;
      if (state.readError !== undefined) throw state.readError;
      return new Map(Object.entries(state.values));
    },
  } as unknown as SecretStore;
  const clock = new FakeClock();
  return { state, clock, outgoing: createOutgoingCheck({ store, clock, ...(placeholderNames === undefined ? {} : { placeholderNames }) }) };
}

const refusal = async (work: Promise<unknown>): Promise<NotSentError> => {
  const error: unknown = await work.then(() => undefined, (e: unknown) => e);
  expect(error).toBeInstanceOf(NotSentError);
  return error as NotSentError;
};

describe("the check of a payload", () => {
  it.each(SECRET_FORMS)("refuses the form %s at any depth, and shows none of the payload", async (form) => {
    const text = `zz-before ${FORMS[form]} zz-after`;
    for (const payload of [text, { a: { b: { c: text } } }, { a: ["x", [text]] }]) {
      const error = await refusal(fakeStore().outgoing.check("GitHub", payload));
      expect(error).toBeInstanceOf(Refusal);
      expect(error.message).toMatch(new RegExp(`^This was not sent to GitHub: it holds the stored secret openai \\(${form}\\)`));
      expect(error.message).toContain("`klyro secret set`");
      expect(error.cause).toBeUndefined();
      for (const part of [...Object.values(FORMS), "zz-"]) expect(`${error.message}${error.stack}`).not.toContain(part);
    }
  });

  it("names every secret it finds, and looks at no field's name", async () => {
    const { outgoing } = fakeStore({ one: "made-up-value-0001", two: "made-up-value-0002" });
    const { message } = await refusal(outgoing.check("Linear", { a: "made-up-value-0001", b: [Buffer.from("made-up-value-0002").toString("hex")] }));
    expect(message).toContain("one (plain)");
    expect(message).toContain("two (hex)");
    await outgoing.check("Linear", { "made-up-value-0001": "some other text" });
  });

  it("stays under the length the clerk cuts an error to, for the longest name", async () => {
    const name = "n".repeat(63);
    const { message } = await refusal(fakeStore({ [name]: VALUE }).outgoing.check("GitHub", FORMS.base64));
    expect(message).toContain(name);
    expect(message.length).toBeLessThan(300);
  });

  it("gives a store's own refusal, and never another error's text", async () => {
    for (const part of ["listError", "readError"] as const) {
      const s = fakeStore();
      s.state[part] = new Refusal("the keychain is locked");
      expect((await refusal(s.outgoing.check("GitHub", "a longer text"))).message).toContain("could not be checked for stored secrets: the keychain is locked");
      s.state[part] = new Error(`broke on ${VALUE}`);
      const error = await refusal(s.outgoing.check("GitHub", "a longer text"));
      expect(error.message).toContain("the secret store could not be read");
      expect(error.cause).toBeUndefined();
      expect(`${error.message}${error.stack}`).not.toContain(VALUE);
    }
  });

  it("asks the store only for a text of 12 characters or more", async () => {
    const s = fakeStore();
    s.state.listError = new Refusal("down");
    await s.outgoing.check("GitHub", { a: "x".repeat(11), b: 7, c: null, d: undefined });
    expect(s.state.lists).toBe(0);
    await refusal(s.outgoing.check("GitHub", { a: "x".repeat(12) }));
  });

  it("decrypts nothing while the store is empty", async () => {
    const s = fakeStore({});
    await s.outgoing.check("GitHub", VALUE);
    expect(s.state).toMatchObject({ lists: 1, reads: 0 });
  });
});

/** What a text with this placeholder is refused with. */
const ONE = "This was not sent to GitHub: it holds the placeholder of this session's secret openai. Write the secret's name without `klyro-secret:` before it.";
const BOTH = "This was not sent to GitHub: it holds the placeholders of this session's secrets openai, stripe. Write each secret's name without `klyro-secret:` before it.";

describe("the check for placeholders", () => {
  /** A check in a session with these secrets, that counts how often their names were asked for. */
  const session = (names: readonly string[] = ["openai", "stripe"]) => {
    const asked = { times: 0 };
    const s = fakeStore({ mail: VALUE }, async () => {
      asked.times += 1;
      return names;
    });
    return { ...s, asked };
  };

  it("refuses one at any depth, for GitHub and for Linear", async () => {
    const text = 'before "klyro-secret:openai". After';
    for (const payload of [text, "klyro-secret:openai", { a: { b: { c: text } } }, { a: ["x", [text]] }]) {
      const error = await refusal(session().outgoing.check("GitHub", payload));
      expect(error.message).toBe(ONE);
      expect(error.cause).toBeUndefined();
      expect((await refusal(session().outgoing.check("Linear", payload))).message).toBe(ONE.replace("GitHub", "Linear"));
    }
  });

  it("names each secret once, in alphabetical order", async () => {
    const twice = { a: "klyro-secret:openai klyro-secret:openai", b: "klyro-secret:openai" };
    expect((await refusal(session().outgoing.check("GitHub", twice))).message).toBe(ONE);
    for (const payload of ["klyro-secret:stripe klyro-secret:openai", { a: "klyro-secret:stripe", b: "klyro-secret:openai" }, { a: "klyro-secret:openai", b: "klyro-secret:stripe" }]) {
      expect((await refusal(session().outgoing.check("GitHub", payload))).message).toBe(BOTH);
    }
  });

  it.each(["klyro-secret:openai-2", "klyro-secret:open", "klyro-secret:<name>", "klyro-secret:", "openai", "klyro-secret:mail", "klyro-secret:example"])("lets %s pass", async (text) => {
    await session().outgoing.check("GitHub", { a: `see ${text}`, b: text });
  });

  it("comes after the check for stored values, whose refusals stay as they are", async () => {
    const s = session();
    const payload = `klyro-secret:openai ${VALUE}`;
    expect((await refusal(s.outgoing.check("GitHub", payload))).message).toMatch(/^This was not sent to GitHub: it holds the stored secret mail \(plain\)/);
    s.state.listError = new Refusal("the keychain is locked");
    expect((await refusal(s.outgoing.check("GitHub", payload))).message).toBe("This was not sent to GitHub, since its text could not be checked for stored secrets: the keychain is locked");
  });

  it("asks for the names only for a payload that holds the start of one, and then once", async () => {
    const s = session();
    await s.outgoing.check("GitHub", { a: "a longer text about openai", b: "KLYRO-SECRET:openai" });
    expect(s.asked.times).toBe(0);
    await refusal(s.outgoing.check("GitHub", ["klyro-secret:openai", "klyro-secret:stripe", "klyro-secret:other"]));
    expect(s.asked.times).toBe(1);
  });

  it("stays within the length the clerk cuts an error to, with as many names as fit", async () => {
    const names = Array.from({ length: 50 }, (_, i) => `n${String(i).padStart(2, "0")}`.padEnd(63, "x"));
    const { message } = await refusal(session(names).outgoing.check("Linear", names.map((name) => `klyro-secret:${name}`)));
    expect(MAX_REASON).toBe(300);
    expect(message.length).toBeLessThanOrEqual(MAX_REASON);
    const shown = names.filter((name) => message.includes(name));
    expect(shown.length).toBeGreaterThan(0);
    expect(shown).toEqual(names.slice(0, shown.length));
    expect(message).toContain(`${shown.at(-1)} and ${50 - shown.length} more. `);
    expect(message.endsWith("Write each secret's name without `klyro-secret:` before it.")).toBe(true);
  });

  it("does not touch what a session hands to Klyro, or its screen", async () => {
    const s = session();
    expect(await s.outgoing.look("klyro-secret:openai")).toEqual({ found: new Map() });
    expect(await s.outgoing.cleanLines("klyro-secret:openai")).toEqual({ text: "klyro-secret:openai" });
    expect(s.asked.times).toBe(0);
  });
});

describe("a worker's commands that post text", () => {
  const S = "klyro-worker-a";
  const HELD = "It uses klyro-secret:openai here.";
  const BRIEF = parseBrief("## Goal\n\nX.\n\n## Acceptance\n\n- x\n\n## Security\n\n- Inputs: none.\n\n## Out of scope\n\nNone.\n\n## Accepted edge cases\n\nNone.\n", "read");
  /** Each command, with the text its file gets. */
  const COMMANDS: Readonly<Record<string, { argv: readonly string[]; body: (text: string) => string; opened?: true }>> = {
    "change open": { argv: ["--title", "feat: x", "--body-file", "b.md"], body: (t) => `${t}\n\nCloses o/r#2\n` },
    "change edit": { argv: ["--body-file", "b.md"], body: (t) => `${t}\n\nCloses o/r#2\n`, opened: true },
    "change comment": { argv: ["--body-file", "b.md"], body: (t) => t, opened: true },
    "worker report": { argv: ["--file", "b.md"], body: (t) => `${t}\n\n## Acceptance\n\n- PASS 1: x\n` },
    "worker follow-up": { argv: ["--title", "Trim the cache", "--body-file", "b.md"], body: (t) => t },
  };

  /** A worker's session on o/r#2 whose egress file is `egress`; none when null. */
  async function world({ egress = content(S, 26_001, { secrets: part() }) as string | null, env = {}, egressFiles }: { egress?: string | null; env?: Record<string, string | undefined>; egressFiles?: EgressFileSystem } = {}) {
    const gh = new FakeGitHub();
    gh.repoLabels.set("o/r", new Set(KLYRO_LABELS.map((label) => label.name)));
    gh.addIssue("o/r#2", { labels: ["klyro:working"], body: withBrief("", { ...BRIEF, ships: "none" }) });
    gh.branches.set("o/r", new Set(["klyro/2"]));
    const [paths, worktree] = [await tempPaths(), await tempDir()];
    await new SessionRegistry(join(paths.stateDir, "sessions.json")).put({
      name: S, role: "worker", ref: "o/r#2", cwd: worktree, worktree: { repoDir: join(paths.stateDir, "repos", "o", "r"), path: worktree, branch: "klyro/2" }, startedAt: "2026-12-10T12:00:00.000Z",
    });
    if (egress !== null) await put(paths.stateDir, S, egress);
    const deps = {
      env: { GITHUB_TOKEN: "t", KLYRO_ROLE: "worker", KLYRO_SESSION: S, KLYRO_REF: "o/r#2", ...env },
      paths, cwd: worktree, run: fakeRunner(() => undefined).run, out: () => {}, fail: () => {}, interactive: async () => 0,
      github: { fetch: gh.fetch, throttle: false }, clock: new FakeClock(), secretStore: new FakeSecretStore(), ...(egressFiles === undefined ? {} : { egressFiles }),
    };
    const run = async (name: string, text: string) => {
      const { argv, body, opened } = COMMANDS[name]!;
      const start = async (command: string, args: readonly string[], file: string) => {
        await writeFile(join(worktree, "b.md"), file);
        await buildProgram(deps).exitOverride().parseAsync(["node", "klyro", ...command.split(" "), ...args]);
      };
      if (opened === true) await start("change open", COMMANDS["change open"]!.argv, COMMANDS["change open"]!.body("Adds x."));
      await start(name, argv, body(text));
    };
    /** Whether a request that is no read held the text. */
    const wrote = (text: string) => gh.requests.some((r) => r.method !== "GET" && JSON.stringify(r.body ?? "").includes(text));
    return { gh, deps, run, wrote };
  }

  it.each(Object.keys(COMMANDS))("klyro %s refuses the placeholder of a secret of its session, and sends another", async (name) => {
    const w = await world();
    expect((await refusal(w.run(name, HELD))).message).toBe(ONE);
    expect(w.wrote("klyro-secret:")).toBe(false);
    const other = await world();
    await other.run(name, "It uses klyro-secret:example here.");
    expect(other.wrote("klyro-secret:example")).toBe(true);
  });

  it.each<[string, Parameters<typeof world>[0]]>([
    ["without an egress file", { egress: null }],
    ["with a file that names no environment", { egress: content(S, 26_001) }],
    ["with a file that is not JSON", { egress: "{ klyro-secret:openai" }],
    ["with a file whose read fails for the machine", { egressFiles: failingOpenOf(S, "EMFILE") }],
    ["with a file on a disk that is gone", { egressFiles: failingOpenOf(S, "ESTALE") }],
  ])("send it %s", async (_, options) => {
    const w = await world(options);
    await w.run("change open", HELD);
    expect(w.wrote("klyro-secret:openai")).toBe(true);
  });

  it.each<[string, Error]>([
    ["an error without a code", new TypeError("a mistake")],
    ["an error with a code of its own", Object.assign(new Error("a mistake"), { code: "E_BAD_SHAPE" })],
    ["Node's own error for wrong use", Object.assign(new TypeError("a mistake"), { code: "ERR_INVALID_ARG_TYPE" })],
  ])("a mistake in the read does not turn the check off: %s", async (_, error) => {
    const w = await world({ egressFiles: failingOpen((path) => (path.endsWith(`/${S}/egress.json`) ? error : undefined)) });
    await expect(outgoingCheck(w.deps).check("GitHub", { body: HELD })).rejects.toBe(error);
  });

  it.each<[string, Record<string, string | undefined>]>([
    ["a manager", { KLYRO_ROLE: "manager" }],
    ["no session", { KLYRO_ROLE: undefined, KLYRO_SESSION: undefined }],
    ["a worker with no session name", { KLYRO_SESSION: undefined }],
    ["a name that is no session's", { KLYRO_SESSION: `../sessions/${S}` }],
  ])("the same text goes out for %s", async (_, env) => {
    const { deps, wrote } = await world({ env });
    // These callers may not run a worker's commands, so the client every command uses sends it.
    const client = createGitHubClient({ outgoing: outgoingCheck(deps), token: "t", fetch: deps.github.fetch, throttle: false, onWarn: () => {} });
    await client.rest.issues.createComment({ ...at, issue_number: 2, body: HELD });
    expect(wrote("klyro-secret:openai")).toBe(true);
  });
});

describe("the look at a text", () => {
  it.each(SECRET_FORMS)("gives the name and the form %s", async (form) => {
    expect(await fakeStore().outgoing.look({ a: [`before ${FORMS[form]} after`] })).toEqual({ found: new Map([["openai", form]]) });
  });

  it("finds nothing with an empty store, and decrypts nothing", async () => {
    const s = fakeStore({});
    expect(await s.outgoing.look(VALUE)).toEqual({ found: new Map() });
    expect(s.state).toMatchObject({ lists: 1, reads: 0 });
  });

  it.each(["listError", "readError"] as const)("says why the store could not be read, never in another error's words (%s)", async (part) => {
    const s = fakeStore();
    s.state[part] = new Refusal("the keychain is locked");
    expect(await s.outgoing.look("a longer text")).toEqual({ unread: "the keychain is locked" });
    s.state[part] = new Error(`broke on ${VALUE}`);
    expect(await s.outgoing.look("a longer text")).toEqual({ unread: "the secret store could not be read" });
  });
});

describe("the lines of a text", () => {
  it.each(SECRET_FORMS)("are left out where they hold a value in the form %s, and the others stay in their order", async (form) => {
    const text = `first\n\n  ${FORMS[form]} x\nmiddle\n${FORMS[form]}\nlast\n`;
    expect(await fakeStore().outgoing.cleanLines(text)).toEqual({ text: `first\n\n${LEFT_OUT}\nmiddle\n${LEFT_OUT}\nlast\n` });
  });

  it("are all left out when a value in base64 is wrapped over two of them", async () => {
    const text = `first\n${FORMS.base64.slice(0, 14)}\n${FORMS.base64.slice(14)}\nlast`;
    expect(await fakeStore().outgoing.cleanLines(text)).toEqual({ text: LEFT_OUT });
  });

  it("stay as they are with no value in them, with an empty store and, with the reason, while the store fails", async () => {
    expect(await fakeStore().outgoing.cleanLines("one line\nand another")).toEqual({ text: "one line\nand another" });
    expect(await fakeStore({}).outgoing.cleanLines(VALUE)).toEqual({ text: VALUE });
    const s = fakeStore();
    s.state.readError = new Refusal("the keychain is locked");
    expect(await s.outgoing.cleanLines(VALUE)).toEqual({ text: VALUE, unread: "the keychain is locked" });
  });
});

describe("the values kept in memory", () => {
  const CLEAN = "a text with no secret";

  it("are read once for checks at one time and for 60 seconds", async () => {
    const s = fakeStore();
    await Promise.all([s.outgoing.check("GitHub", CLEAN), s.outgoing.check("Linear", CLEAN)]);
    s.clock.advance(59_000);
    await s.outgoing.check("GitHub", CLEAN);
    expect(s.state.reads).toBe(1);
    s.clock.advance(1_000);
    await s.outgoing.check("GitHub", CLEAN);
    expect(s.state.reads).toBe(2);
  });

  it("are not kept after a failed read", async () => {
    const s = fakeStore();
    s.state.readError = new Refusal("locked");
    await refusal(s.outgoing.check("GitHub", CLEAN));
    s.state.readError = undefined;
    await s.outgoing.check("GitHub", CLEAN);
    await refusal(s.outgoing.check("GitHub", VALUE));
    expect(s.state.reads).toBe(2);
  });

  it("are read again when a name was added, and not used once the last one is gone", async () => {
    const s = fakeStore();
    await s.outgoing.check("GitHub", CLEAN);
    s.state.values = { ...s.state.values, added: "made-up-value-0002" };
    expect((await refusal(s.outgoing.check("GitHub", "made-up-value-0002"))).message).toContain("added (plain)");
    s.state.values = {};
    await s.outgoing.check("GitHub", VALUE);
  });

  it("are read again by a check that shares a read from before a name was added", async () => {
    const s = fakeStore();
    const before = s.outgoing.check("GitHub", CLEAN);
    await Promise.resolve();
    s.state.values = { ...s.state.values, added: "made-up-value-0002" };
    await refusal(s.outgoing.check("GitHub", "made-up-value-0002"));
    await before;
  });
});

describe("a GraphQL document", () => {
  it("that Klyro reads GitHub with counts as a read, so a store that cannot be read stops no read", async () => {
    const folder = join(import.meta.dirname, "..", "src", "github");
    const names: string[] = [];
    for (const file of (await readdir(folder)).filter((name) => name.endsWith(".ts"))) {
      const text = await readFile(join(folder, file), "utf8");
      expect(text, file).not.toMatch(/\bfragment \w+ on /);
      for (const { index, 0: start } of text.matchAll(/\bquery (?:Klyro\w+|\$\{operation\}|\{)/g)) {
        // The document is the text between the quotes the operation stands in, and nothing may come before the operation.
        const quote = Math.max(text.lastIndexOf("`", index), text.lastIndexOf('"', index));
        const document = text.slice(quote + 1, text.indexOf(text.charAt(quote), index));
        expect(onlyReads(document), `${file}: ${start}`).toBe(true);
        names.push(start);
      }
    }
    expect(names).toEqual(expect.arrayContaining(["query {", "query ${operation}", "query KlyroTicket", "query KlyroPullDetails", "query KlyroReviewThreads", "query KlyroShippedEntry"]));
  });

  it("only reads when it starts with a query and holds no mutation", () => {
    for (const read of ["query { a }", "\n  query A($b: C) { d }", "{ a }"]) expect(onlyReads(read)).toBe(true);
    for (const write of ["mutation { a }", "\nmutation A { b }", "# c\nmutation { a }", "# c\nquery { a }", "fragment F on T { a } mutation { b }", "query A { b } mutation C { d }", "queryX", ""]) expect(onlyReads(write)).toBe(false);
  });
});

/** The client over a fetch that answers each request with `answers` in turn, the last one again and again. */
function github(outgoing: OutgoingCheck | undefined, answers: ReadonlyArray<{ status?: number; body?: unknown }> = [{ body: {} }], options: { throttle?: boolean; token?: string } = {}) {
  const sent: { method: string; path: string }[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const { status = 200, body = {} } = answers[Math.min(sent.length, answers.length - 1)] ?? {};
    sent.push({ method: init?.method ?? "GET", path: new URL(String(input)).pathname });
    return new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  return { sent, fetch, client: createGitHubClient({ outgoing, token: options.token ?? "t", fetch, throttle: options.throttle ?? false, onWarn: () => {} }) };
}

const at = { owner: "o", repo: "r" };

describe("the GitHub client", () => {
  it("sends no write that holds a stored value, wherever it is in the request", async () => {
    const { client, sent } = github(fakeStore().outgoing);
    const text = `see ${VALUE}`;
    const annotation = { path: "a.ts", start_line: 1, end_line: 1, annotation_level: "notice" as const, message: text };
    for (const write of [
      () => client.rest.issues.createComment({ ...at, issue_number: 1, body: text }),
      () => client.rest.issues.create({ ...at, title: text }),
      () => client.rest.issues.create({ ...at, title: "t", body: text }),
      () => client.rest.pulls.update({ ...at, pull_number: 1, body: text }),
      () => client.rest.issues.removeLabel({ ...at, issue_number: 1, name: text }),
      () => client.rest.repos.createCommitStatus({ ...at, sha: "a".repeat(40), state: "success", description: text }),
      () => client.request("POST /repos/{owner}/{repo}/check-runs", { ...at, name: "n", head_sha: "a".repeat(40), output: { title: "t", summary: "s", annotations: [annotation] } }),
    ]) {
      expect((await refusal(write())).message).toContain("openai (plain)");
    }
    expect(sent).toEqual([]);
  });

  it("asks the check once per request, outside the retries and the throttling", async () => {
    let checks = 0;
    let refuse = true;
    const outgoing: OutgoingCheck = {
      check: async () => {
        checks += 1;
        if (refuse) throw new NotSentError("no");
      },
    };
    const { client, sent } = github(outgoing, [{ status: 502 }, { body: { id: 1 } }], { throttle: true });
    const comment = () => client.rest.issues.createComment({ ...at, issue_number: 1, body: "b" });
    await refusal(comment());
    expect([checks, sent.length]).toEqual([1, 0]);
    refuse = false;
    await comment();
    expect([checks, sent.length]).toEqual([2, 2]);
  });

  it("sends a read with the value, and no mutation with it, however its document starts", async () => {
    const { client, sent } = github(fakeStore().outgoing, [{ body: { data: {} } }]);
    await client.rest.issues.list({ filter: VALUE as never });
    await client.graphql("\nquery A($b: String) { c }", { b: VALUE });
    expect(sent).toHaveLength(2);
    for (const start of ["", "\n", "# a comment\n", "fragment F on T { a }\n"]) await refusal(client.graphql(`${start}mutation A($b: String) { c }`, { b: VALUE }));
    await refusal(client.graphql(`mutation { a(b: ${JSON.stringify(VALUE)}) }`));
    expect(sent).toHaveLength(2);
  });

  it("never looks at the token", async () => {
    const token = "made-up-token-0001";
    const { client, sent } = github(fakeStore({ github: token }).outgoing, undefined, { token });
    await client.rest.issues.createComment({ ...at, issue_number: 1, body: "a comment without it" });
    expect(sent).toHaveLength(1);
  });
});

describe("a write that was not sent", () => {
  const pull = parseChangeRef("o/r#7");
  const ticket = parseTicketRef("o/r#2");
  const LONG_REPO = { owner: "an-owner", repo: "a-repo" };
  /** What every read gives that comes before one of these writes. */
  const READ = { node_id: "PR_kwDOAbcdefgh", default_branch: "main", ref: "refs/heads/klyro/2", name: "klyro/2", object: { sha: "a".repeat(40) } };

  it("reaches the caller of each code host and tracker call as it is", async () => {
    const { client, sent } = github(fakeStore().outgoing, [{ body: READ }]);
    const host = new GitHubCodeHost(client);
    const tracker = createTrackers(client).github;
    const calls: Record<string, () => Promise<unknown>> = {
      openDraftChange: () => host.openDraftChange(ticket, { branch: "klyro/2", title: "t", body: VALUE }),
      editChange: () => host.editChange(pull, { body: VALUE }),
      commentOnChangeOnce: () => host.commentOnChangeOnce(pull, VALUE),
      replyToThreadOnce: () => host.replyToThreadOnce(pull, "12", VALUE),
      createFollowUp: () => tracker.createFollowUp(at, "t", VALUE),
    };
    for (const [name, call] of Object.entries(calls)) expect((await refusal(call())).message, name).toContain("openai (plain)");
    expect(sent.filter((r) => r.method !== "GET")).toEqual([]);
  });

  it("stops a change made from files where the value is, and nothing is written after it", async () => {
    const change = { parent: "a".repeat(40), branch: "version-1.4.0", base: "main", files: [{ path: "package.json", text: "{}" }], message: "chore: a message", title: "chore: a title", body: "Body." };
    const cases = [
      { with: { files: [{ path: "package.json", text: `{ "a": ${FORMS.json} }` }] }, sent: [], branch: false },
      { with: { message: `chore: ${VALUE}` }, sent: ["/repos/o/r/git/trees"], branch: false },
      { with: { title: `chore: ${VALUE}` }, sent: ["/repos/o/r/git/trees", "/repos/o/r/git/commits", "/repos/o/r/git/refs"], branch: true },
      { with: { body: VALUE }, sent: ["/repos/o/r/git/trees", "/repos/o/r/git/commits", "/repos/o/r/git/refs"], branch: true },
    ];
    for (const { with: secret, sent, branch } of cases) {
      const gh = new FakeGitHub();
      gh.branches.set("o/r", new Set(["main"]));
      const host = new GitHubCodeHost(createGitHubClient({ outgoing: fakeStore().outgoing, token: "t", fetch: gh.fetch, throttle: false, onWarn: () => {} }));
      expect((await refusal(host.openFilesChange("o/r", { ...change, ...secret }, new AbortController().signal))).message).toContain("openai");
      expect(gh.requests.filter((r) => r.method !== "GET").map((r) => r.path)).toEqual(sent);
      expect(gh.branches.get("o/r")?.has("version-1.4.0")).toBe(branch);
      expect(gh.pulls).toEqual([]);
    }
    // The branch itself is refused with the value in its name, and GitHub is not asked again whether it is there.
    const { client, sent } = github({ check: async (_to, payload) => (JSON.stringify(payload).includes("refs/heads/") ? Promise.reject(new NotSentError("no")) : undefined) }, [
      { body: { name: "main", commit: { sha: "a".repeat(40), commit: { tree: { sha: "b".repeat(40) } } } } }, { status: 404 }, { body: { sha: "c".repeat(40) } },
    ]);
    await refusal(new GitHubCodeHost(client).openFilesChange("o/r", change, new AbortController().signal));
    expect(sent.map((r) => r.method)).toEqual(["GET", "GET", "POST", "POST"]);
  });

  it("reaches the caller of createUnlinked, in a repo that has every label", async () => {
    const gh = new FakeGitHub();
    gh.repoLabels.set("o/r", new Set(KLYRO_LABELS.map((label) => label.name)));
    const tracker = createTrackers(createGitHubClient({ outgoing: fakeStore().outgoing, token: "t", fetch: gh.fetch, throttle: false, onWarn: () => {} })).github;
    for (const [title, body] of [[VALUE, "b"], ["t", VALUE]] as const) {
      expect((await refusal(tracker.createUnlinked({ owner: "o", repo: "r" }, title, body))).message).toContain("openai (plain)");
    }
    expect(gh.requests.filter((r) => r.method !== "GET")).toEqual([]);
  });

  it("reaches the caller of a call that sends only ids", async () => {
    const s = fakeStore();
    s.state.listError = new Refusal("the keychain is locked");
    const { client, sent } = github(s.outgoing, [{ body: READ }]);
    const host = new GitHubCodeHost(client);
    const long = parseChangeRef(`${LONG_REPO.owner}-long/${LONG_REPO.repo}#7`);
    for (const call of [
      () => host.resolveThreadOnce(long, "PRRT_kwDOAbcdefgh"),
      () => host.markChangeReady(long),
      () => host.rerunFailedJobsOnce(parseChangeRef(`${LONG_REPO.owner}-longer/${LONG_REPO.repo}#7`), 12),
    ]) {
      expect((await refusal(call())).message).toContain("the keychain is locked");
    }
    expect(sent.filter((r) => r.method !== "GET")).toEqual([]);
  });

  it("reaches the caller of a check run, and the client that signs in as the App is not checked", async () => {
    const s = fakeStore();
    const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    const { fetch, sent } = github(undefined, [{ body: { id: 1 } }, { body: { token: "ghs_x" } }, { body: { id: 2 } }]);
    const client = await installationClient({ appId: 1, key, repo: at, now: 1_800_000_000, github: { fetch, throttle: false }, outgoing: s.outgoing });
    expect([s.state.lists, sent.length]).toEqual([0, 2]);
    const run = { name: "klyro/review", headSha: "a".repeat(40), conclusion: "success", completedAt: "2026-12-10T12:00:00Z", detailsUrl: "https://x.invalid", output: { title: "t", summary: VALUE, annotations: [] } } as const;
    if (client === undefined) throw new Error("no client");
    expect((await refusal(postCheckRun(client, at, run))).message).toContain("openai (plain)");
    expect(sent).toHaveLength(2);
  });

  it("still ends the App's token while the store fails, since that request carries no text", async () => {
    const s = fakeStore();
    s.state.listError = new Refusal("the keychain is locked");
    const { client, sent } = github(s.outgoing, [{ status: 204, body: null }]);
    await revokeInstallationToken(client);
    expect(sent).toEqual([{ method: "DELETE", path: "/installation/token" }]);
    // Only that request, with nothing in it.
    await refusal(client.request("DELETE /installation/token", { note: "x" }));
    await refusal(client.request("DELETE /repos/o/r/labels/x"));
    expect(sent).toHaveLength(1);
  });

  it("is refused for a value that is only in the address, with no parameters", async () => {
    const { client, sent } = github(fakeStore({ openai: "made-up-value-0001" }).outgoing);
    expect((await refusal(client.request("DELETE /repos/o/r/labels/made-up-value-0001"))).message).toContain("openai (plain)");
    expect(sent).toEqual([]);
  });

  it.each(["listError", "readError"] as const)("stops a merge, a status change and a close while the store fails (%s)", async (part) => {
    const s = fakeStore();
    s.state[part] = new Refusal("the keychain is locked");
    // The repo has every label and short names, so no text of the status change or the close is long enough to hold a value.
    const gh = new FakeGitHub();
    gh.repoLabels.set("o/r", new Set(KLYRO_LABELS.map((label) => label.name)));
    gh.addIssue("o/r#2", { labels: ["klyro:review"] });
    gh.addPull("o/r#7");
    const client = createGitHubClient({ outgoing: s.outgoing, token: "t", fetch: gh.fetch, throttle: false, onWarn: () => {} });
    const tracker = createTrackers(client).github;
    const locked = /the keychain is locked/;
    await expect(new GitHubCodeHost(client).merge(pull, "a".repeat(40))).rejects.toThrow(locked);
    await expect(tracker.setStatus(ticket, "held")).rejects.toThrow(locked);
    await expect(tracker.setStatus(ticket, "done")).rejects.toThrow(locked);
    await expect(tracker.closeTicket(ticket)).rejects.toThrow(locked);
    expect(gh.requests.filter((r) => r.method !== "GET" && r.path !== "/graphql")).toEqual([]);
    expect([...gh.issue("o/r#2").labels]).toEqual(["klyro:review"]);
    expect(gh.issue("o/r#2").state).toBe("OPEN");
  });
});

describe("who can write", () => {
  it("only the GitHub code host and the App make a client, only the Linear tracker uses a mutation, and only what sends no text goes without the check", async () => {
    const src = join(import.meta.dirname, "..", "src");
    const mutations = Object.entries(operations).filter(([, { query }]) => !onlyReads(query)).map(([name]) => name);
    expect(mutations).toContain("updateIssue");
    const uses = new RegExp(`\\b(?:${mutations.join("|")})\\b`);
    const makes: string[] = [];
    const mutates: string[] = [];
    /** How often each file gives no check on purpose. */
    const unchecked: Record<string, number> = {};
    for (const entry of await readdir(src, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
      const path = join(entry.parentPath, entry.name);
      const file = relative(src, path);
      const text = await readFile(path, "utf8");
      if (/\bcreateGitHubClient\b/.test(text) && file !== "github/client.ts") makes.push(file);
      if (/linear\/operations\.js|\.\/operations\.js/.test(text) && uses.test(text)) mutates.push(file);
      const without = text.match(/\boutgoing: undefined\b|\blinearSetup\(.*, undefined\)/g)?.length ?? 0;
      if (without > 0) unchecked[file] = without;
    }
    expect(makes.sort()).toEqual(["github/app.ts", "github/codehost.ts"]);
    expect(mutates).toEqual(["linear/tracker.ts"]);
    // The sign-in as the App, the reads of the App, the doctor's reads, the read of the sign-in for the page, and the Linear setup that can send nothing.
    expect(unchecked).toEqual({ "commands/admin.ts": 1, "doctor.ts": 3, "github/app.ts": 2, "linear/config.ts": 1 });
  });
});
