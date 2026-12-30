import { ByteBuffer } from "./body.js";
import type { RelayProvider } from "./providers.js";

/**
 * The token counts in a provider's 2xx answer, read while it passes (SPEC.md
 * "The key relay"). Only the provider's own fields count: in a stream, those of
 * an event whose `type` is at the top of its JSON, so a text of the model that
 * looks like an event is a string inside one and changes nothing.
 */

/** The most that is kept of one line, or of a body that is not streamed. */
const MAX_KEPT = 32 * 1024 * 1024;
const DATA = Buffer.from("data:");
const NEWLINE = 0x0a;

export interface Tokens {
  /** Input that did not come from the provider's cache, input written to it, and output. */
  readonly new: number;
  /** Input read from the provider's cache. */
  readonly cached: number;
}

/** What stands in for a count the provider did not give. */
export interface Estimate {
  readonly input: number;
  readonly output: number;
}

/** What was reported so far. A field that is missing was not. */
interface Reported {
  /** Input neither read from the cache nor written to it. */
  readonly input?: number;
  readonly written?: number;
  readonly cached?: number;
  readonly output?: number;
}

/** A count that is not allowed: from there on, nothing of the answer counts. */
class BadCount extends Error {}

type Fields = Readonly<Record<string, unknown>>;

const fieldsOf = (value: unknown): Fields | undefined => (typeof value === "object" && value !== null ? (value as Fields) : undefined);

/** The object at `name`, or an empty one when it is missing or null. */
function part(of: Fields, name: string): Fields {
  const value = of[name] ?? {};
  const fields = fieldsOf(value);
  if (fields === undefined) throw new BadCount();
  return fields;
}

/** The counts at `names`, without those that are missing or null. */
function counts<Name extends string>(of: Fields, names: Readonly<Record<Name, string>>): { [name in Name]?: number } {
  const found: { [name in Name]?: number } = {};
  for (const name of Object.keys(names) as Name[]) {
    const value = of[names[name]] ?? undefined;
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || (value as number) < 0) throw new BadCount();
    found[name] = value as number;
  }
  return found;
}

const anthropicCounts = (usage: Fields): Reported =>
  counts(usage, { input: "input_tokens", written: "cache_creation_input_tokens", cached: "cache_read_input_tokens", output: "output_tokens" });

function openaiCounts(usage: Fields): Reported {
  const { input, output } = counts(usage, { input: "input_tokens", output: "output_tokens" });
  const { cached } = counts(part(usage, "input_tokens_details"), { cached: "cached_tokens" });
  if (input !== undefined && cached !== undefined && cached > input) throw new BadCount();
  return {
    ...(input === undefined ? {} : { input: input - (cached ?? 0) }),
    ...(cached === undefined ? {} : { cached }),
    ...(output === undefined ? {} : { output }),
  };
}

interface Format {
  readonly body: (body: Fields) => Reported;
  readonly event: (event: Fields) => Reported;
}

const FORMATS: Readonly<Record<RelayProvider, Format>> = {
  anthropic: {
    body: (body) => anthropicCounts(part(body, "usage")),
    event: (event) => {
      if (event["type"] === "message_delta") return anthropicCounts(part(event, "usage"));
      if (event["type"] !== "message_start") return {};
      // Its output is only what the first event holds, so it never stands for the output of the answer.
      const { output: _, ...input } = anthropicCounts(part(part(event, "message"), "usage"));
      return input;
    },
  },
  openai: {
    body: (body) => openaiCounts(part(body, "usage")),
    event: (event) =>
      event["type"] === "response.completed" || event["type"] === "response.incomplete" || event["type"] === "response.failed"
        ? openaiCounts(part(part(event, "response"), "usage"))
        : {},
  },
};

export class UsageReader {
  private readonly format: Format;
  /** The line being read, or the whole body. */
  private readonly kept = new ByteBuffer(MAX_KEPT);
  /** The line being read is not a `data:` line, so nothing of it is kept. */
  private skipping = false;
  /** Something could not be read: what follows does not count. */
  private stopped = false;
  private reported: Reported = {};

  constructor(
    provider: RelayProvider,
    private readonly stream: boolean,
  ) {
    this.format = FORMATS[provider];
  }

  /** Takes the next bytes of the answer, wherever they are cut. */
  read(chunk: Buffer): void {
    if (!this.stream) return this.keep(chunk);
    let from = 0;
    while (!this.stopped) {
      const end = chunk.indexOf(NEWLINE, from);
      this.keep(chunk.subarray(from, end === -1 ? chunk.length : end));
      if (end === -1) return;
      this.endLine();
      from = end + 1;
    }
  }

  /** The answer has ended whole, so what is still kept is whole too. */
  end(): void {
    if (this.stream) this.endLine();
    else this.take(this.kept.bytes().toString(), this.format.body);
  }

  /** What was reported, with `estimate` in place of an input or output that was not. */
  tokens(estimate: Estimate): Tokens {
    const { input = estimate.input, written = 0, cached = 0, output = estimate.output } = this.reported;
    return { new: input + written + output, cached };
  }

  private keep(bytes: Buffer): void {
    if (this.stopped || this.skipping) return;
    const missing = DATA.length - this.kept.size;
    if (this.stream && missing > 0 && bytes.length > missing) {
      // What the line is comes first, so that a long line of another kind is skipped and not too long.
      this.keep(bytes.subarray(0, missing));
      return this.keep(bytes.subarray(missing));
    }
    if (!this.kept.add(bytes)) return this.stop();
    if (this.stream && this.kept.size === DATA.length && !this.kept.bytes().equals(DATA)) this.skipping = true;
  }

  private endLine(): void {
    const isData = !this.skipping && this.kept.size >= DATA.length;
    const text = isData ? this.kept.bytes().subarray(DATA.length).toString() : "";
    this.kept.clear();
    this.skipping = false;
    if (isData && text.trim() !== "[DONE]") this.take(text, this.format.event);
  }

  /** Adds the counts of one JSON text: all of them, or none when one is not allowed. */
  private take(text: string, countsOf: (fields: Fields) => Reported): void {
    if (this.stopped) return;
    try {
      this.reported = { ...this.reported, ...countsOf(fieldsOf(JSON.parse(text)) ?? {}) };
    } catch {
      this.stop();
    }
  }

  private stop(): void {
    this.stopped = true;
    this.kept.clear();
  }
}
