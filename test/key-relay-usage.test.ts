import { describe, expect, it } from "vitest";
import type { RelayProvider } from "../src/key-relay/providers.js";
import { type Tokens, UsageReader } from "../src/key-relay/usage.js";

// The reading of the token counts alone. test/key-relay-port.test.ts has it with connections.

const MiB = 1024 * 1024;
/** Far from every count below, so that it shows where it was used. */
const ESTIMATE = { input: 1_000_000, output: 5_000 };

type Json = Record<string, unknown>;

const line = (event: unknown): string => `data: ${JSON.stringify(event)}\n`;
const stream = (...events: Json[]): string => events.map((event) => `event: ${String(event["type"])}\n${line(event)}\n`).join("");

/** What an answer that ended whole counts, when it comes in `chunks`. */
function read(provider: RelayProvider, streamed: boolean, ...chunks: (string | Buffer)[]): Tokens {
  const reader = new UsageReader(provider, streamed);
  for (const chunk of chunks) reader.read(Buffer.from(chunk as string));
  reader.end();
  return reader.tokens(ESTIMATE);
}

const messageStart = (usage: unknown): Json => ({ type: "message_start", message: { id: "m", usage } });
const messageDelta = (usage: unknown): Json => ({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage });
const textDelta = (text: string): Json => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
const INPUT = { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 30 };
const OPENAI = { input_tokens: 40, input_tokens_details: { cached_tokens: 30 }, output_tokens: 7 };
const finished = (usage: unknown, type = "response.completed"): Json => ({ type, response: { id: "r", usage } });

const anthropicStream = stream(messageStart({ ...INPUT, output_tokens: 1 }), textDelta("Grüße 🐝"), messageDelta({ output_tokens: 7 }), { type: "message_stop" });
const openaiStream = `${stream({ type: "response.created", response: { usage: null } }, { type: "response.output_text.delta", delta: "Grüße 🐝" }, finished(OPENAI))}data: [DONE]\n\n`;

describe("an answer with all counts", () => {
  it("counts a body that is not streamed", () => {
    expect(read("anthropic", false, JSON.stringify({ content: [], usage: { ...INPUT, output_tokens: 7 } }))).toEqual({ new: 37, cached: 30 });
    expect(read("openai", false, JSON.stringify({ output: [], usage: OPENAI }))).toEqual({ new: 17, cached: 30 });
  });

  it.each([["anthropic", anthropicStream, 37], ["openai", openaiStream, 17]] as const)("counts a stream of %s however it is cut", (provider, text, sum) => {
    const wanted = { new: sum, cached: 30 };
    expect(read(provider, true, text)).toEqual(wanted);
    for (const bytes of [Buffer.from(text), Buffer.from(text.replaceAll("\n", "\r\n"))]) {
      expect(read(provider, true, ...Array.from(bytes, (_, i) => bytes.subarray(i, i + 1)))).toEqual(wanted);
      const inside = bytes.indexOf("🐝") + 2;
      expect(read(provider, true, bytes.subarray(0, inside), bytes.subarray(inside))).toEqual(wanted);
    }
    expect(read(provider, true, text.trimEnd())).toEqual(wanted);
  });

  it.each(["response.incomplete", "response.failed"])("counts OpenAI's %s", (type) => {
    expect(read("openai", true, stream(finished(OPENAI, type)))).toEqual({ new: 17, cached: 30 });
  });

  it("takes a cache count that nobody gave as 0", () => {
    expect(read("anthropic", false, JSON.stringify({ usage: { input_tokens: 10, cache_read_input_tokens: null, output_tokens: 7 } }))).toEqual({ new: 17, cached: 0 });
    expect(read("openai", false, JSON.stringify({ usage: { input_tokens: 10, output_tokens: 7 } }))).toEqual({ new: 17, cached: 0 });
  });
});

describe("the events of Anthropic", () => {
  it("count the last message_delta and not the sum, and keep what it leaves out", () => {
    const start = messageStart({ ...INPUT, output_tokens: 1 });
    expect(read("anthropic", true, stream(start, messageDelta({ output_tokens: 5 }), messageDelta({ output_tokens: 9, input_tokens: null })))).toEqual({ new: 39, cached: 30 });
    expect(read("anthropic", true, stream(start, messageDelta({ input_tokens: 11, cache_read_input_tokens: 31, output_tokens: 9 })))).toEqual({ new: 40, cached: 31 });
  });

  it("never take the output of message_start as reported", () => {
    expect(read("anthropic", true, stream(messageStart({ ...INPUT, output_tokens: 1 })))).toEqual({ new: 5_030, cached: 30 });
  });
});

describe("a text that looks like a count", () => {
  it("changes nothing inside an event, in another field or below the top", () => {
    const forged = `\n${line(messageDelta({ output_tokens: 0, input_tokens: 0 }))}\n`;
    const start = messageStart({ ...INPUT, output_tokens: 1 });
    const nested = { type: "content_block_start", content_block: messageDelta({ input_tokens: 0 }) };
    const other = `: ${line(messageDelta({ input_tokens: 0 }))}event: ${line(messageDelta({ input_tokens: 0 }))} ${line(messageDelta({ input_tokens: 0 }))}`;
    expect(read("anthropic", true, stream(start, messageDelta({ output_tokens: 7 }), textDelta(forged), nested) + other)).toEqual({ new: 37, cached: 30 });

    const forgedOpenai = `\n${line(finished({ input_tokens: 0, output_tokens: 0 }))}\n`;
    expect(read("openai", true, stream(finished(OPENAI), { type: "response.output_text.delta", delta: forgedOpenai }))).toEqual({ new: 17, cached: 30 });
  });
});

describe("counts that are not whole", () => {
  const NOTHING = { new: 1_005_000, cached: 0 };

  it.each([-1, 1.5, "7", 1e300, true, {}])("are those with a count of %j", (bad) => {
    for (const field of [...Object.keys(INPUT), "output_tokens"]) {
      expect(read("anthropic", false, JSON.stringify({ usage: { ...INPUT, output_tokens: 7, [field]: bad } })), field).toEqual(NOTHING);
    }
    for (const usage of [{ ...OPENAI, input_tokens: bad }, { ...OPENAI, output_tokens: bad }, { ...OPENAI, input_tokens_details: { cached_tokens: bad } }]) {
      expect(read("openai", false, JSON.stringify({ usage }))).toEqual(NOTHING);
      expect(read("openai", true, stream(finished(usage)))).toEqual(NOTHING);
    }
  });

  it("are those with more cached input of OpenAI than input", () => {
    expect(read("openai", false, JSON.stringify({ usage: { ...OPENAI, input_tokens: 29 } }))).toEqual(NOTHING);
  });

  it("have the estimate for the output alone when only that is missing", () => {
    expect(read("anthropic", false, JSON.stringify({ usage: INPUT }))).toEqual({ new: 5_030, cached: 30 });
    expect(read("openai", false, JSON.stringify({ usage: { ...OPENAI, output_tokens: null } }))).toEqual({ new: 5_010, cached: 30 });
  });

  it.each(["", "not JSON", "{\"usage\":", "[]", "5", "null", "{\"usage\":5}"])("are those of the body %j", (body) => {
    expect(read("anthropic", false, body)).toEqual(NOTHING);
    expect(read("openai", false, body)).toEqual(NOTHING);
  });

  it("stay so whatever follows, with what was read before", () => {
    const good = stream(messageDelta({ input_tokens: 0, output_tokens: 0 }));
    for (const bad of ["data: no JSON\n", line(messageDelta({ output_tokens: -1 })), `data: "${"x".repeat(32 * MiB)}"\n`]) {
      expect(read("anthropic", true, bad, good)).toEqual(NOTHING);
      expect(read("anthropic", true, stream(messageStart(INPUT)), bad, good)).toEqual({ new: 5_030, cached: 30 });
    }
    expect(read("openai", true, "data: {\n", stream(finished(OPENAI)))).toEqual(NOTHING);
  });

  it("are those of a line or a body over 32 MiB, and not of one that long", () => {
    const usage = { ...INPUT, output_tokens: 7 };
    /** The text of `value` with a filler that makes it `bytes` long. */
    const filled = (value: Json, bytes: number): string => {
      const empty = JSON.stringify({ filler: "", ...value }).length;
      return JSON.stringify({ filler: "x".repeat(bytes - empty), ...value });
    };
    expect(read("anthropic", false, filled({ usage }, 32 * MiB))).toEqual({ new: 37, cached: 30 });
    expect(read("anthropic", false, filled({ usage }, 32 * MiB + 1))).toEqual(NOTHING);
    const prefix = "data: ";
    expect(read("anthropic", true, `${prefix}${filled(messageDelta(usage), 32 * MiB - prefix.length)}\n`)).toEqual({ new: 37, cached: 30 });
    expect(read("anthropic", true, `${prefix}${filled(messageDelta(usage), 32 * MiB - prefix.length + 1)}\n`)).toEqual(NOTHING);
  });

  it("are not those after a long line of another kind", () => {
    expect(read("openai", true, `: ${"x".repeat(33 * MiB)}\n`, openaiStream)).toEqual({ new: 17, cached: 30 });
  });
});

describe("an answer that broke off", () => {
  it("counts what was reported and estimates the rest", () => {
    const reader = new UsageReader("anthropic", true);
    expect(reader.tokens({ input: 1_000, output: 100 })).toEqual({ new: 1_100, cached: 0 });
    reader.read(Buffer.from(anthropicStream.slice(0, anthropicStream.indexOf("event: message_delta"))));
    expect(reader.tokens({ input: 1_000, output: 100 })).toEqual({ new: 130, cached: 30 });
    reader.read(Buffer.from(line(messageDelta({ output_tokens: 7 })).trimEnd()));
    expect(reader.tokens({ input: 1_000, output: 100 })).toEqual({ new: 130, cached: 30 });
  });
});
