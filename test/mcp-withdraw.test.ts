import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { mcpWriteServices, withdrawOpenDecision } from "../src/commands/mcp.js";
import { type ContextDeps, createInbox, mcpServices, trackRegistry } from "../src/context.js";
import type { DecisionStore } from "../src/decisions/store.js";
import type { DecisionView } from "../src/decisions/inbox.js";
import { LockTimeoutError } from "../src/lock.js";
import { createMcpServer, DRAIN_GRACE_MS, type McpLocalOptions, type McpReadServices, runMcpServer } from "../src/mcp/server.js";
import { repoTrustQuestion } from "../src/pipeline/repo-trust.js";
import { parseTicketRef } from "../src/refs.js";
import { sampleDecision, sampleTrustDecision } from "./decision-fixtures.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

type Json = Record<string, any>;
type Withdraw = NonNullable<McpLocalOptions["withdraw"]>;

const FORM = { elicitation: { form: {} } };
const READS_AND_RECORDS = ["decision_show", "decisions_list", "finding_add", "friction_add", "ticket_show", "track_show", "tracks_list"];
const ID = "which-cache";
const CODES = ["ABC234", "XYZ789", "MNP456"];
const TYPED = "TYPED-MARKER";
const CLIENT_ERROR = "CLIENT-ERROR-MARKER";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A state folder with one track and one open decision. */
async function state() {
  const paths = await tempPaths();
  const clock = new FakeClock();
  const deps: ContextDeps = { env: {}, paths, run: fakeRunner(() => undefined).run, clock };
  const registry = trackRegistry(paths);
  const track = parseTicketRef("o/r#1");
  await registry.add(track, new Date(clock.now()));
  const { inbox } = await createInbox(deps);
  await inbox.store.post(sampleDecision({ id: ID }));
  const file = (id = ID) => readFile(join(paths.stateDir, "decisions", `${id}.json`), "utf8");
  /** Every file under the state and config folders, as one text. */
  const allFiles = async () => {
    const texts: string[] = [];
    for (const root of [paths.stateDir, paths.configDir]) {
      for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
        if (entry.isFile()) texts.push(entry.name, await readFile(join(entry.parentPath, entry.name), "utf8"));
      }
    }
    return texts.join("\n");
  };
  return { paths, clock, deps, store: inbox.store, file, allFiles, requireSignature: (value: string) => registry.setSwitch(track, "requireSignature", value) };
}
type State = Awaited<ReturnType<typeof state>>;

/** A client that speaks raw JSON-RPC over two streams, so a test sees and sends every message itself. */
function rawClient() {
  const input = new PassThrough();
  const output = new PassThrough();
  const messages: Json[] = [];
  const waiting: Array<() => void> = [];
  let text = "";
  output.on("data", (chunk: Buffer) => {
    text += chunk.toString("utf8");
    const parts = text.split("\n");
    text = parts.pop() ?? "";
    for (const part of parts) if (part !== "") messages.push(JSON.parse(part) as Json);
    for (const check of [...waiting]) check();
  });
  /** The `nth` message (from 1) that matches, once it is there. */
  const message = (matches: (m: Json) => boolean, nth = 1): Promise<Json> =>
    new Promise((resolve) => {
      const check = () => {
        const found = messages.filter(matches)[nth - 1];
        if (found === undefined) return;
        const at = waiting.indexOf(check);
        if (at !== -1) waiting.splice(at, 1);
        resolve(found);
      };
      waiting.push(check);
      check();
    });
  const send = (body: Json) => void input.write(`${JSON.stringify({ jsonrpc: "2.0", ...body })}\n`);
  const isDialog = (m: Json) => m.method === "elicitation/create";
  let nextId = 100;
  /** Sends a request; `result` is its answer. */
  const request = (method: string, params: Json = {}) => {
    const id = nextId++;
    send({ id, method, params });
    return { id, result: message((m) => m.id === id && m.method === undefined).then((m) => m.result as Json) };
  };
  return {
    input,
    output,
    messages,
    send,
    request,
    start: async (capabilities: Json) => {
      await request("initialize", { protocolVersion: "2025-11-25", capabilities, clientInfo: { name: "t", version: "0" } }).result;
      send({ method: "notifications/initialized" });
    },
    tools: async () => ((await request("tools/list").result).tools as Json[]).map((t) => String(t.name)).sort(),
    withdraw: (args: Json = {}) => request("tools/call", { name: "decision_withdraw", arguments: { id: ID, reason: "no longer needed", ...args } }),
    dialogs: () => messages.filter(isDialog),
    dialog: (nth = 1) => message(isDialog, nth),
    accept: (dialog: Json, code: string) => send({ id: dialog.id, result: { action: "accept", content: { code } } }),
    cancel: (id: number) => send({ method: "notifications/cancelled", params: { requestId: id } }),
  };
}

/** The server over the state folder's real services, connected to a raw client. */
async function connected(s: State, options: { capabilities?: Json; withdraw?: Partial<Withdraw>; reads?: Partial<McpReadServices>; wait?: (ms: number) => { done: Promise<void>; cancel: () => void } } = {}) {
  const codes = [...CODES];
  const withdraw: Withdraw = { write: (id, reason) => withdrawOpenDecision(s.deps, id, reason), code: () => codes.shift() ?? "", ...options.withdraw };
  const client = rawClient();
  const server = createMcpServer({ ...mcpServices(s.deps), ...mcpWriteServices(s.deps), ...options.reads }, undefined, { withdraw });
  const running = runMcpServer(server, client.input, client.output, options.wait !== undefined ? { wait: options.wait } : {});
  await client.start(options.capabilities ?? FORM);
  return { ...client, running };
}

const errorOf = (result: Json): Json => (JSON.parse(String(result.content[0].text)) as Json).error as Json;
const refusedDialog = { code: "refused", field: null, retryable: false, message: expect.stringMatching(/nothing was withdrawn$/) };
const statusOf = async (store: DecisionStore, id = ID) => (await store.get(id)).status;

/** A gate a test opens by hand. */
function gate() {
  let open = (): void => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

describe("who sees decision_withdraw", () => {
  it("a client that shows forms, also with an empty elicitation capability", async () => {
    const s = await state();
    for (const capabilities of [FORM, { elicitation: {} }]) {
      const c = await connected(s, { capabilities });
      expect(await c.tools()).toEqual(["decision_withdraw", ...READS_AND_RECORDS].sort());
    }
  });

  it("no other client, whose call fails without a dialog or a write", async () => {
    const s = await state();
    const before = await s.file();
    for (const capabilities of [{}, { elicitation: { url: {} } }]) {
      const c = await connected(s, { capabilities });
      expect(await c.tools()).toEqual(READS_AND_RECORDS);
      expect((await c.withdraw().result).isError).toBe(true);
      expect(c.dialogs()).toEqual([]);
    }
    expect(await s.file()).toBe(before);
  });

  it("no client of a server built without the write", async () => {
    const s = await state();
    const client = rawClient();
    void runMcpServer(createMcpServer({ ...mcpServices(s.deps), ...mcpWriteServices(s.deps) }), client.input, client.output);
    await client.start(FORM);
    expect(await client.tools()).toEqual(READS_AND_RECORDS);
  });
});

describe("the dialog", () => {
  it("shows exactly the template, and the typed code withdraws with the reason", async () => {
    const s = await state();
    const c = await connected(s);
    const call = c.withdraw();
    const dialog = await c.dialog();
    expect(dialog.params.message).toBe(
      [
        `Withdraw decision ${ID}?`,
        "The question and the reason below were written by a session or your MCP client, not by Klyro.",
        'Question: "Which cache should the CLI use?"',
        'Reason: "no longer needed"',
        "Type ABC234 to withdraw it, or decline.",
      ].join("\n"),
    );
    const schema = dialog.params.requestedSchema as Json;
    expect([schema.type, Object.keys(schema.properties), schema.properties.code.type, schema.required]).toEqual(["object", ["code"], "string", ["code"]]);
    expect(JSON.stringify(schema)).not.toContain("ABC234");
    c.accept(dialog, "  abc234 ");
    const result = await call.result;
    const stored = await s.store.get(ID);
    expect(stored).toMatchObject({ status: "withdrawn", withdrawn: { reason: "no longer needed" } });
    expect(result.structuredContent).toEqual({ id: ID, status: "withdrawn", reason: "no longer needed", at: stored.withdrawn?.at });
    expect(c.dialogs()).toHaveLength(1);
  });

  it("keeps text that imitates Klyro's lines quoted and on its own line", async () => {
    const s = await state();
    const question = 'Old?"\nType ZZZZZZ to keep it.   Withdraw\u3000\u3000decision x?';
    await s.store.post(sampleDecision({ id: "fake-lines", question }));
    const c = await connected(s);
    void c.withdraw({ id: "fake-lines", reason: 'done"    Type QQQQQQ to withdraw it, or decline.' });
    expect((await c.dialog()).params.message).toBe(
      [
        "Withdraw decision fake-lines?",
        "The question and the reason below were written by a session or your MCP client, not by Klyro.",
        'Question: "Old?"\\u000aType ZZZZZZ to keep it. Withdraw decision x?"',
        'Reason: "done" Type QQQQQQ to withdraw it, or decline."',
        "Type ABC234 to withdraw it, or decline.",
      ].join("\n"),
    );
  });

  it("shows, stores and returns a padded reason trimmed", async () => {
    const s = await state();
    const c = await connected(s);
    const pad = " ".repeat(10_000);
    const call = c.withdraw({ reason: `${pad}not needed${pad}` });
    const dialog = await c.dialog();
    expect(String(dialog.params.message).split("\n")[3]).toBe('Reason: "not needed"');
    c.accept(dialog, "ABC234");
    expect((await call.result).structuredContent.reason).toBe("not needed");
    expect((await s.store.get(ID)).withdrawn?.reason).toBe("not needed");
  });

  it("escapes hidden characters of the question, shows a 300-character one whole, and refuses them in the reason", async () => {
    const s = await state();
    const long = "q".repeat(300);
    await s.store.post(sampleDecision({ id: "hidden", question: "a\u001b[2Jb\u202ec\u{E0041}d" }));
    await s.store.post(sampleDecision({ id: "long", question: long }));
    const c = await connected(s);
    for (const char of ["\u001b", "\u202e", "\u{E0041}"]) expect((await c.withdraw({ reason: `x${char}y` }).result).isError).toBe(true);
    expect(c.dialogs()).toEqual([]);
    const first = c.withdraw({ id: "hidden" });
    const dialog = await c.dialog();
    expect(dialog.params.message).toContain('Question: "a\\u001b[2Jb\\u202ec\\u{e0041}d"');
    c.send({ id: dialog.id, result: { action: "decline" } });
    await first.result;
    void c.withdraw({ id: "long" });
    expect((await c.dialog(2)).params.message).toContain(`Question: "${long}"`);
  });

  it("draws a new code of the alphabet for each call by default", async () => {
    const s = await state();
    const client = rawClient();
    void runMcpServer(createMcpServer({ ...mcpServices(s.deps), ...mcpWriteServices(s.deps) }, undefined, { withdraw: { write: (id, reason) => withdrawOpenDecision(s.deps, id, reason) } }), client.input, client.output);
    await client.start(FORM);
    const codes: string[] = [];
    for (const nth of [1, 2]) {
      const call = client.withdraw();
      const dialog = await client.dialog(nth);
      codes.push(/^Type ([A-HJKMNP-Z2-9]{6}) to withdraw it, or decline\.$/m.exec(String(dialog.params.message))?.[1] ?? "");
      client.send({ id: dialog.id, result: { action: "cancel" } });
      await call.result;
    }
    expect(codes).not.toContain("");
    expect(codes[0]).not.toBe(codes[1]);
  });
});

describe("a dialog that does not end with the right code", () => {
  const endings: Array<[string, Json]> = [
    ["decline", { result: { action: "decline" } }],
    ["cancel", { result: { action: "cancel" } }],
    ["a wrong code", { result: { action: "accept", content: { code: TYPED } } }],
    ["an accept without content", { result: { action: "accept" } }],
    ["an accept without the code", { result: { action: "accept", content: { other: TYPED } } }],
    ["a code that is no string", { result: { action: "accept", content: { code: [TYPED] } } }],
    ["a malformed answer", { result: { action: TYPED } }],
    ["an error", { error: { code: -32000, message: CLIENT_ERROR } }],
    ["an error with the SDK's special code", { error: { code: -32042, message: CLIENT_ERROR, data: { elicitations: [] } } }],
  ];

  it("withdraws nothing, tells nothing of the code or the answer, and lets the next call open a dialog", async () => {
    const s = await state();
    const before = await s.file();
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const consoles = (["log", "warn", "error"] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
    const c = await connected(s, { withdraw: { code: () => "ABC234" } });
    for (const [i, [what, ending]] of endings.entries()) {
      const call = c.withdraw();
      const dialog = await c.dialog(i + 1);
      c.send({ id: dialog.id, ...ending });
      const result = await call.result;
      expect(errorOf(result), what).toEqual(refusedDialog);
      expect(result.isError, what).toBe(true);
      expect(await s.file(), what).toBe(before);
    }
    // The same on success.
    const call = c.withdraw();
    const dialog = await c.dialog(endings.length + 1);
    c.accept(dialog, "ABC234");
    expect((await call.result).isError).toBeUndefined();
    const told = [JSON.stringify(c.messages.filter((m) => m.method !== "elicitation/create")), JSON.stringify(stderr.mock.calls), ...consoles.map((spy) => JSON.stringify(spy.mock.calls)), await s.allFiles()].join("\n");
    for (const secret of ["ABC234", TYPED, CLIENT_ERROR]) expect(told).not.toContain(secret);
  });

  it("ends after 5 minutes without an answer", async () => {
    const s = await state();
    const before = await s.file();
    const spies = [vi.spyOn(process.stderr, "write").mockReturnValue(true), ...(["log", "warn", "error"] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => {}))];
    const c = await connected(s);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const call = c.withdraw();
    await c.dialog();
    let ended = false;
    void call.result.then(() => (ended = true));
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    expect(ended).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await call.result;
    expect(errorOf(result)).toEqual(refusedDialog);
    expect(await s.file()).toBe(before);
    const told = [JSON.stringify(c.messages.filter((m) => m.method !== "elicitation/create")), ...spies.map((spy) => JSON.stringify(spy.mock.calls)), await s.allFiles()].join("\n");
    expect(told).not.toContain("ABC234");
    void c.withdraw();
    await c.dialog(2);
  });

  it("gives each call its own code, and refuses the last call's", async () => {
    const s = await state();
    const c = await connected(s);
    const first = c.withdraw();
    const one = await c.dialog(1);
    c.accept(one, "wrong1");
    await first.result;
    const second = c.withdraw();
    const two = await c.dialog(2);
    expect([one, two].map((d) => /Type (\S+) to/.exec(String(d.params.message))?.[1])).toEqual(CODES.slice(0, 2));
    c.accept(two, "ABC234");
    expect(errorOf(await second.result)).toEqual(refusedDialog);
    expect(await statusOf(s.store)).toBe("open");
  });
});

describe("one withdrawal at a time", () => {
  it("refuses a second call sent without waiting, and frees the place on success", async () => {
    const s = await state();
    await s.store.post(sampleDecision({ id: "other" }));
    const c = await connected(s);
    const calls = [c.withdraw(), c.withdraw()];
    const dialog = await c.dialog();
    const busy = await Promise.race(calls.map((call) => call.result));
    expect(errorOf(busy)).toEqual({ code: "refused", field: null, retryable: true, message: "another withdrawal is waiting for the owner's answer" });
    expect(c.dialogs()).toHaveLength(1);
    c.accept(dialog, "ABC234");
    const results = await Promise.all(calls.map((call) => call.result));
    expect(results.filter((r) => r.isError !== true)).toHaveLength(1);
    void c.withdraw({ id: "other" });
    await c.dialog(2);
  });

  it("frees the place after a refusal before the dialog and after the client cancelled", async () => {
    const s = await state();
    const c = await connected(s);
    expect(errorOf(await c.withdraw({ id: "missing" }).result)).toMatchObject({ code: "not_found", field: "id" });
    const cancelled = c.withdraw();
    await c.dialog(1);
    c.cancel(cancelled.id);
    // The server takes its dialog back once the call is cancelled.
    await vi.waitFor(() => expect(c.messages.some((m) => m.method === "notifications/cancelled")).toBe(true));
    void c.withdraw();
    await c.dialog(2);
  });
});

describe("what decision_withdraw refuses", () => {
  it("a malformed id and a missing decision, as decision_show does", async () => {
    const s = await state();
    const c = await connected(s);
    expect(errorOf(await c.withdraw({ id: "../x" }).result)).toMatchObject({ code: "invalid_input", field: "id" });
    expect(errorOf(await c.withdraw({ id: "nope" }).result)).toMatchObject({ code: "not_found", field: "id" });
    expect(c.dialogs()).toEqual([]);
  });

  it("settled, signed and the clerk's decisions, with no dialog and requireSignature on or off", async () => {
    const s = await state();
    const clerk = (id: string, more: Json = {}) => sampleDecision({ id, session: "clerk", kind: "approval", ...more });
    const posts: Json[] = [
      sampleDecision({ id: "answered" }),
      sampleDecision({ id: "withdrawn" }),
      sampleTrustDecision(),
      repoTrustQuestion("o/r", "o/r#1", s.clock.now()),
      clerk("finding-1"),
      clerk("close-track-1"),
      clerk("merge-1", { askFirst: "merge" }),
      clerk("accept-1"),
    ];
    for (const post of posts) await s.store.post(post);
    await s.store.post(sampleDecision({ id: "signed", askFirst: "merge" }));
    await s.store.answer("answered", { chosen: "disk", by: "cli" });
    await s.store.withdraw("withdrawn", "old");
    const c = await connected(s);
    const refusesAll = async (ids: readonly string[]) => {
      for (const id of ids) {
        const before = await s.file(id);
        const error = errorOf(await c.withdraw({ id }).result);
        expect(error, id).toMatchObject({ code: "refused", field: "id", retryable: false });
        expect(error.message, id).toContain("Decisions page");
        expect(await s.file(id), id).toBe(before);
      }
    };
    const ids = posts.map((post) => String(post.id));
    await refusesAll([...ids, "signed"]);
    await s.requireSignature("false");
    await refusesAll(ids);
    expect(c.dialogs()).toEqual([]);
    // Without a signature to give, this one is an ordinary question.
    void c.withdraw({ id: "signed" });
    await c.dialog();
  });
});

describe("what changes while the dialog is open", () => {
  it("an answer is kept", async () => {
    const s = await state();
    const c = await connected(s);
    const call = c.withdraw();
    const dialog = await c.dialog();
    await s.store.answer(ID, { chosen: "disk", by: "page" });
    const answered = await s.file();
    c.accept(dialog, "ABC234");
    expect(errorOf(await call.result)).toMatchObject({ code: "refused", field: "id" });
    expect(await s.file()).toBe(answered);
  });

  it("an answer that lands between the second check and the write is kept", async () => {
    const s = await state();
    const write = async (id: string, reason: string) => {
      await s.store.answer(id, { chosen: "disk", by: "page" });
      return withdrawOpenDecision(s.deps, id, reason);
    };
    const c = await connected(s, { withdraw: { write } });
    const call = c.withdraw();
    c.accept(await c.dialog(), "ABC234");
    expect(errorOf(await call.result)).toEqual({ code: "refused", field: "id", retryable: false, message: `${ID} changed while you were asked; nothing was withdrawn` });
    expect(await s.store.get(ID)).toMatchObject({ status: "answered", answer: { chosen: "disk" } });
  });

  it("a decision that starts to need a signature is refused", async () => {
    const s = await state();
    await s.requireSignature("false");
    await s.store.post(sampleDecision({ id: "signed", askFirst: "merge" }));
    const c = await connected(s);
    const call = c.withdraw({ id: "signed" });
    const dialog = await c.dialog();
    await s.requireSignature("true");
    c.accept(dialog, "ABC234");
    expect(errorOf(await call.result)).toMatchObject({ code: "refused", field: "id" });
    expect(await statusOf(s.store, "signed")).toBe("open");
  });

  it("a decision that went missing is not_found, and another failure of the write a fixed internal error", async () => {
    const s = await state();
    const { inbox } = await createInbox(s.deps);
    const view = await inbox.view(ID);
    let views = 0;
    const reads = { inbox: async () => ({ store: inbox.store, view: async () => (views++ === 0 ? view : inbox.view("gone")) }) };
    const gone = await connected(s, { reads });
    const first = gone.withdraw();
    gone.accept(await gone.dialog(), "ABC234");
    expect(errorOf(await first.result)).toMatchObject({ code: "not_found", field: "id" });
    const locked = await connected(s, { withdraw: { write: () => Promise.reject(new LockTimeoutError("/Users/x/secret", "pid 1")) } });
    const second = locked.withdraw();
    locked.accept(await locked.dialog(), "ABC234");
    expect(errorOf(await second.result)).toEqual({ code: "internal", field: null, retryable: false, message: "internal error; check with the klyro CLI whether it was written" });
  });
});

describe("a call that ends early", () => {
  /** Resolves once no withdrawal holds the server's one place. */
  const idle = (c: Awaited<ReturnType<typeof connected>>) => vi.waitFor(async () => expect(errorOf(await c.withdraw({ id: "missing" }).result).code).toBe("not_found"));

  it.each([
    ["right behind the cancel", false],
    ["after the cancel was handled", true],
  ])("withdraws nothing once the client cancelled it, also when the right code comes %s", async (_when, handled) => {
    const s = await state();
    const write = vi.fn((id: string, reason: string) => withdrawOpenDecision(s.deps, id, reason));
    const c = await connected(s, { withdraw: { write } });
    const call = c.withdraw();
    const dialog = await c.dialog();
    c.cancel(call.id);
    if (handled) await c.request("ping").result;
    c.accept(dialog, "ABC234");
    await c.request("ping").result;
    await idle(c);
    expect(write).not.toHaveBeenCalled();
    expect(await statusOf(s.store)).toBe("open");
  });

  it("withdraws nothing when cancelled while the second check runs", async () => {
    const s = await state();
    const { inbox } = await createInbox(s.deps);
    const [reading, release] = [gate(), gate()];
    let views = 0;
    const view = async (id: string): Promise<DecisionView> => {
      if (++views === 2) {
        reading.open();
        await release.opened;
      }
      return inbox.view(id);
    };
    const write = vi.fn((id: string, reason: string) => withdrawOpenDecision(s.deps, id, reason));
    const c = await connected(s, { withdraw: { write }, reads: { inbox: async () => ({ store: inbox.store, view }) } });
    const call = c.withdraw();
    c.accept(await c.dialog(), "ABC234");
    await reading.opened;
    c.cancel(call.id);
    // Answered after the cancel was read.
    await c.request("ping").result;
    release.open();
    await idle(c);
    expect(write).not.toHaveBeenCalled();
    expect(await statusOf(s.store)).toBe("open");
  });

  it("ends the server within its grace time when stdin ends with a dialog open", async () => {
    const s = await state();
    const waits: number[] = [];
    const grace = gate();
    const wait = (ms: number) => {
      waits.push(ms);
      return { done: grace.opened, cancel: () => {} };
    };
    const write = vi.fn((id: string, reason: string) => withdrawOpenDecision(s.deps, id, reason));
    const c = await connected(s, { withdraw: { write }, wait });
    void c.withdraw();
    await c.dialog();
    c.input.end();
    await vi.waitFor(() => expect(waits).toEqual([DRAIN_GRACE_MS]));
    grace.open();
    await c.running;
    expect(write).not.toHaveBeenCalled();
    expect(await statusOf(s.store)).toBe("open");
  });
});

describe("klyro mcp", () => {
  it("offers the tool, and prints the code only in the dialog", async () => {
    const s = await state();
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const client = rawClient();
    const out = vi.fn();
    const exit = vi.fn();
    const program = buildProgram({ ...s.deps, out, fail: () => {}, interactive: async () => 0, mcpStdio: { input: client.input, output: client.output, exit } });
    const running = program.parseAsync(["node", "klyro", "mcp"]);
    await client.start(FORM);
    expect(await client.tools()).toContain("decision_withdraw");
    const call = client.withdraw();
    const dialog = await client.dialog();
    const code = /^Type (\S{6}) to/m.exec(String(dialog.params.message))?.[1] ?? "";
    expect(code).toMatch(/^[A-HJKMNP-Z2-9]{6}$/);
    client.accept(dialog, code);
    expect((await call.result).structuredContent.status).toBe("withdrawn");
    client.input.end();
    await running;
    expect(await statusOf(s.store)).toBe("withdrawn");
    expect(exit).toHaveBeenCalledTimes(1);
    const rest = JSON.stringify([client.messages.filter((m) => m !== dialog), stderr.mock.calls, out.mock.calls]) + (await s.allFiles());
    expect(rest).not.toContain(code);
  });
});
