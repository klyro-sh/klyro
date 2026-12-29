import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openCodeReply } from "../src/runtimes/opencode/events.js";
import { safeText } from "../src/text.js";

/** Written by hand from OpenCode's source: see the README beside them. */
const sample = (name: string) => readFileSync(join(import.meta.dirname, "fixtures/opencode", `${name}-2.6.7.jsonl`), "utf8");

const TOOLS = ["read", "glob", "grep"];
const reply = (stdout: string, code = 0) => openCodeReply({ code, stdout }, TOOLS);
const failure = (reason: string) => ({ ok: false, error: `OpenCode gave no reply Klyro can use: ${reason}` });

const UNREADABLE = failure("its output could not be read");
const FORBIDDEN = failure("it used execute, which it may not");
const BACKGROUND = failure("it left work in the background");
const UNFINISHED = failure("it did not finish its answer");
const MIXED = failure("its answer was cut or repeated");
const EMPTY = failure("its answer is empty");

/** One line with only the fields Klyro reads. */
const line = (type: string, rest: object = {}) => JSON.stringify({ type, timestamp: 1, sessionID: "ses_1", ...rest });
const start = (messageID: string) => line("step_start", { part: { messageID } });
const text = (messageID: string, value: string) => line("text", { part: { messageID, text: value } });
const tool = (messageID: string, name: string) => line("tool_use", { part: { messageID, tool: name } });
const finish = (messageID: string, reason: string) => line("step_finish", { part: { messageID, reason } });
const retry = (messageID: string) => line("retry", { messageID });
const error = (type: string, rest: object = {}) => line("error", { error: { type, ...rest } });
const WAIT = line("background_wait");
const output = (...lines: readonly string[]) => `${lines.join("\n")}\n`;

const ANSWER = [start("b"), text("b", "Yes."), finish("b", "stop")];

describe("an answer of OpenCode", () => {
  it.each([
    ["without tools", "run", "Pick option B."],
    ["after two tool steps, without the text between them", "tools", "No findings.\n"],
    ["in two text parts, joined and not trimmed", "two-texts", " First half, second half.\n"],
    ["after a retry before the first text", "retry", "Pick option A."],
    ["after an allowed tool that ended with an error", "tool-error", "The file is gone."],
    ["after a first message that failed without text, its end printed last", "late-error", "Pick option C."],
    ["after a first message that stopped without text", "empty-first", "Pick option D."],
  ])("%s", (_, name, expected) => {
    expect(reply(sample(name))).toStrictEqual({ ok: true, reply: expected });
  });

  it("without the line break at the end of the output", () => {
    expect(reply(sample("run").replace(/\n$/, ""))).toStrictEqual({ ok: true, reply: "Pick option B." });
  });

  it("in the samples, which each end with a line break", () => {
    for (const name of ["run", "tools", "two-texts", "retry", "tool-error", "late-error", "empty-first", "broken", "failed"]) expect(sample(name), name).toMatch(/\}\n$/);
  });
});

describe("a run of OpenCode without an answer", () => {
  it.each<[string, string]>([
    ["no output", ""],
    ["only white space", " \n\n"],
    ["a cut last line", sample("run").slice(0, -20)],
    ["an empty line in the middle", output(start("b"), "", text("b", "Yes."), finish("b", "stop"))],
    ["two line breaks at the end", `${output(...ANSWER)}\n`],
    ["a line that is no object", output(...ANSWER, "7")],
    ["a line that is null", output("null", ...ANSWER)],
    ["a line that is a list", output("[]", ...ANSWER)],
    ["an unknown type", output(...ANSWER, line("step_pause"))],
    ["a line without a session", output(...ANSWER, JSON.stringify({ type: "background_wait", timestamp: 1 }))],
    ["a part without its message", output(...ANSWER, line("reasoning", { part: {} }))],
  ])("1: cannot be read with %s", (_, stdout) => {
    expect(reply(stdout)).toStrictEqual(UNREADABLE);
  });

  it("2: used a tool it may not", () => {
    expect(reply(output(start("a"), tool("a", "execute"), finish("a", "tool-calls"), ...ANSWER))).toStrictEqual(FORBIDDEN);
  });

  it("2: used a tool where none is allowed", () => {
    expect(openCodeReply({ code: 0, stdout: sample("tools") }, [])).toStrictEqual(failure("it used grep, which it may not"));
  });

  it("3: ended with an error, with a status only when that is an HTTP status", () => {
    expect(reply(sample("failed"))).toStrictEqual(failure("it ended with provider.rate-limit (429)"));
    expect(reply(output(error("aborted")))).toStrictEqual(failure("it ended with aborted"));
    for (const status of [100, 599]) expect(reply(output(error("api", { status })))).toStrictEqual(failure(`it ended with api (${status})`));
    for (const status of [99, 600, 429.5, "429", null, {}]) expect(reply(output(error("api", { status })))).toStrictEqual(failure("it ended with api"));
  });

  it("4: ended with another code, also after a whole answer", () => {
    expect(reply("", 1)).toStrictEqual(failure("it ended with code 1"));
    expect(reply(output(...ANSWER), 137)).toStrictEqual(failure("it ended with code 137"));
  });

  it("5: left work in the background", () => {
    expect(reply(output(...ANSWER, WAIT))).toStrictEqual(BACKGROUND);
  });

  it.each<[string, readonly string[]]>([
    ["no end", [start("b"), text("b", "Yes.")]],
    ["the end length", [start("b"), text("b", "Yes."), finish("b", "length")]],
    ["the end tool-calls", [start("b"), text("b", "Yes."), finish("b", "tool-calls")]],
    ["a message cut at the length before it", [start("a"), text("a", "Ye"), finish("a", "length"), ...ANSWER]],
    ["no start of a step", [text("b", "Yes."), finish("b", "stop")]],
    ["two ends", [...ANSWER, finish("b", "stop")]],
    ["an earlier message without text that ended with content-filter", [start("a"), finish("a", "content-filter"), ...ANSWER]],
    ["an earlier message without text that ended with unknown", [start("a"), finish("a", "unknown"), ...ANSWER]],
  ])("6: did not finish, with %s", (_, lines) => {
    expect(reply(output(...lines))).toStrictEqual(UNFINISHED);
  });

  it.each<[string, readonly string[]]>([
    ["an earlier message with text and no end", [start("a"), text("a", "Ye"), ...ANSWER]],
    ["the text of a message without an end printed after the answer", [start("a"), ...ANSWER, text("a", "Yes.")]],
    ["an earlier message with text that ended with error", [start("a"), text("a", "Ye"), finish("a", "error"), ...ANSWER]],
    ["an earlier message with text that ended with error, printed last", [start("a"), ...ANSWER, text("a", "Ye"), finish("a", "error")]],
    ["an earlier message with text that ended with stop", [start("a"), text("a", "No."), finish("a", "stop"), ...ANSWER]],
    ["an earlier message with text and two ends", [start("a"), text("a", "No."), finish("a", "tool-calls"), finish("a", "tool-calls"), ...ANSWER]],
    ["a retry after a text of the answer", [start("b"), text("b", "Ye"), retry("b"), text("b", "Yes."), finish("b", "stop")]],
    ["a retry after the answer's end", [start("b"), finish("b", "stop"), retry("b")]],
    ["a tool in the answer's message", [start("b"), tool("b", "read"), text("b", "Yes."), finish("b", "stop")]],
    ["a text after the answer's end", [...ANSWER, text("b", "No.")]],
  ])("7: was cut or repeated, with %s", (_, lines) => {
    expect(reply(output(...lines))).toStrictEqual(MIXED);
  });

  it("7: was cut or repeated, in the sample of a broken connection", () => {
    expect(reply(sample("broken"))).toStrictEqual(MIXED);
  });

  it.each<[string, readonly string[]]>([
    ["spaces", [start("b"), text("b", "  "), finish("b", "stop")]],
    ["no text", [start("b"), finish("b", "stop")]],
  ])("8: is empty, with %s", (_, lines) => {
    expect(reply(output(...lines))).toStrictEqual(EMPTY);
  });
});

describe("the order of the failures", () => {
  it("names a forbidden tool before an error, and an error before the code", () => {
    expect(reply(output(error("api"), tool("a", "execute")), 1)).toStrictEqual(FORBIDDEN);
    expect(reply(output(error("api")), 1)).toStrictEqual(failure("it ended with api"));
  });

  it("skips a line it cannot read only when the code is not 0", () => {
    expect(reply(output("{cut", error("api")), 1)).toStrictEqual(failure("it ended with api"));
    expect(reply(output("{cut", tool("a", "execute")), 0)).toStrictEqual(UNREADABLE);
  });

  it("names work in the background before an answer without an end", () => {
    expect(reply(output(start("b"), text("b", "Yes."), WAIT))).toStrictEqual(BACKGROUND);
  });
});

describe("what an error of OpenCode's reply holds", () => {
  it("escapes and cuts a tool's name and an error's type", () => {
    const name = `\u001b[2J${"x".repeat(200)}`;
    expect(reply(output(tool("a", name)))).toStrictEqual(failure(`it used ${safeText(name).slice(0, 64)}, which it may not`));
    expect(reply(output(error(name)))).toStrictEqual(failure(`it ended with ${safeText(name).slice(0, 64)}`));
  });

  it("leaves out the provider's message and a status that is a text", () => {
    const secret = "made-up-private-words";
    expect(JSON.stringify(reply(output(error("api", { message: secret, status: secret }))))).not.toContain(secret);
  });
});
