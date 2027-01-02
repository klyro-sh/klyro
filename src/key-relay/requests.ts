import { z } from "zod";

/**
 * What a request to a provider may hold (SPEC.md "The key relay"): a list of
 * what is allowed. An object with a field that is not listed for it is
 * refused, at every level, and so is a part that names a URL, a stored file, a
 * container or a tool that runs anywhere but in the program itself: such a
 * part would make the provider fetch an address, and so carry the reviewed
 * code away.
 *
 * Every list stops at its first wrong part, so that a body of a million wrong
 * ones costs no more than one.
 */

/** What one relay allows, and how its refusals name what it serves. */
export interface RequestRules {
  readonly model: string;
  /** What the relay serves, as its refusals name it. */
  readonly served: "this run" | "this session";
  /** The most output tokens one request may ask for. */
  readonly outputTokens: number;
  /** Whether the thinking budget has that limit too, as in a session, where it stands in for output nobody reported. */
  readonly limitBudget?: boolean;
}

type Path = readonly PropertyKey[];
type Checked = z.core.ParsePayload<unknown>;

/** The longest path or type a reason repeats. */
const SHOWN = 64;
const WRONG = "is missing or not of an allowed form";

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const problem = (checked: Checked, path: Path, message: string): void => {
  checked.issues.push({ code: "custom", input: undefined, path: [...path], message });
};

/** The first problem of `value`, as the path to it and a text without any value. */
function firstProblem(schema: z.ZodType, value: unknown): { path: Path; message: string } | undefined {
  const issue = schema.safeParse(value).error?.issues[0];
  if (issue === undefined) return undefined;
  if (issue.code === "unrecognized_keys") return { path: [...issue.path, issue.keys[0]!], message: "is not an allowed field" };
  return { path: issue.path, message: issue.code === "custom" ? issue.message : WRONG };
}

/** Checks one part, and says whether it is allowed. */
function part(checked: Checked, path: Path, schema: z.ZodType, value: unknown): boolean {
  const found = firstProblem(schema, value);
  if (found !== undefined) problem(checked, [...path, ...found.path], found.message);
  return found === undefined;
}

const must = (allowed: (value: unknown) => boolean, message: string) =>
  z.unknown().check((checked) => {
    if (!allowed(checked.value)) problem(checked, [], message);
  });

const list = (item: z.ZodType) =>
  z.unknown().check((checked) => {
    if (!Array.isArray(checked.value)) return problem(checked, [], "must be a list");
    for (let i = 0; i < checked.value.length; i++) if (!part(checked, [i], item, checked.value[i])) return;
  });

/** A text, one of `texts` when they are given, or what `schema` allows. */
const textOr = (schema: z.ZodType, texts?: readonly string[]) =>
  z.unknown().check((checked) => {
    if (typeof checked.value !== "string") part(checked, [], schema, checked.value);
    else if (texts !== undefined && !texts.includes(checked.value)) problem(checked, [], WRONG);
  });

/** An object whose `type` picks its schema; `untyped` is for one without a `type`. */
const byType = (kinds: Readonly<Record<string, z.ZodType>>, untyped?: z.ZodType) =>
  z.unknown().check((checked) => {
    const { value } = checked;
    if (!isObject(value)) return problem(checked, [], "must be an object");
    const { type } = value;
    if (type === undefined && untyped !== undefined) part(checked, [], untyped, value);
    else if (typeof type !== "string") problem(checked, ["type"], "must be a text");
    else if (Object.hasOwn(kinds, type)) part(checked, [], kinds[type]!, value);
    else problem(checked, ["type"], `may not be ${JSON.stringify(type.slice(0, SHOWN))}`);
  });

const REFS = new Set(["$ref", "$dynamicRef", "$recursiveRef"]);

/** Whether a JSON schema points only at itself. Without recursion, so its depth does not matter. */
function refersToItself(schema: unknown): boolean {
  const rest = [schema];
  while (rest.length > 0) {
    const value = rest.pop();
    if (typeof value !== "object" || value === null) continue;
    for (const [key, child] of Object.entries(value)) {
      if (typeof child === "string" && !child.startsWith("#") && REFS.has(key)) return false;
      rest.push(child);
    }
  }
  return true;
}

const text = z.string();
const flag = z.boolean();
const number = z.number();
/** The input of a tool call: free. */
const free = must(isObject, "must be an object");
const jsonSchema = free.check((checked) => {
  if (!refersToItself(checked.value)) problem(checked, [], "holds a $ref that does not start with #");
});
const dataUrl = must((value) => typeof value === "string" && value.startsWith("data:"), "must start with data:");

/** An object that `byType` picked, so its `type` is known. */
const kind = (fields: z.ZodRawShape) => z.strictObject({ type: text, ...fields });

const modelOf = (rules: RequestRules) => must((value) => value === rules.model, `is not the model of ${rules.served}`);
const outputLimit = (rules: RequestRules) =>
  must((value) => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= rules.outputTokens, `must be a whole number from 1 to ${rules.outputTokens}`);

/** Why `body` is refused, or undefined when it is allowed. */
function refusal(schema: z.ZodType, body: unknown): string | undefined {
  const found = firstProblem(schema, body);
  if (found === undefined) return undefined;
  const path = found.path.map((step) => (typeof step === "number" ? `[${step}]` : `.${String(step)}`)).join("");
  return `${path === "" ? "the body" : path.replace(/^\./, "").slice(0, SHOWN)} ${found.message}`;
}

// Anthropic: https://platform.claude.com/docs/en/api/messages

const cacheControl = z.strictObject({ type: text, ttl: text.optional() }).optional();
const block = (fields: z.ZodRawShape) => kind({ ...fields, cache_control: cacheControl });

const base64 = kind({ media_type: text, data: text });
const textBlock = block({ text });
const image = block({ source: byType({ base64 }) });
const document = block({ source: byType({ base64, text: base64 }), title: text.nullish(), context: text.nullish() });

const anthropicBlock = byType({
  text: textBlock,
  thinking: block({ thinking: text, signature: text }),
  redacted_thinking: block({ data: text }),
  tool_use: block({ id: text, name: text, input: free }),
  tool_result: block({ tool_use_id: text, is_error: flag.optional(), content: textOr(list(byType({ text: textBlock, image, document }))).optional() }),
  image,
  document,
});

const anthropicTool = z.strictObject({ type: text.optional(), name: text, description: text.optional(), input_schema: jsonSchema, cache_control: cacheControl });

/** Why a request to Anthropic's `POST /v1/messages` is refused, or undefined. */
export function refuseAnthropic(body: unknown, rules: RequestRules): string | undefined {
  return refusal(
    z.strictObject({
      model: modelOf(rules),
      max_tokens: outputLimit(rules),
      messages: list(z.strictObject({ role: z.enum(["user", "assistant", "system"]), content: textOr(list(anthropicBlock)) })),
      system: textOr(list(byType({ text: textBlock }))).optional(),
      tools: list(byType({ custom: anthropicTool }, anthropicTool)).optional(),
      tool_choice: z.strictObject({ type: text, name: text.optional(), disable_parallel_tool_use: flag.optional() }).optional(),
      stream: flag.optional(),
      temperature: number.optional(),
      top_p: number.optional(),
      top_k: number.optional(),
      stop_sequences: list(text).optional(),
      thinking: z.strictObject({ type: text, budget_tokens: (rules.limitBudget === true ? outputLimit(rules) : number).optional(), display: text.optional() }).optional(),
      output_config: z.strictObject({ effort: text.optional(), format: byType({ json_schema: kind({ schema: jsonSchema }) }).optional() }).optional(),
      cache_control: cacheControl,
      metadata: z.strictObject({ user_id: text.optional() }).optional(),
    }),
    body,
  );
}

// OpenAI: https://platform.openai.com/docs/api-reference/responses/create

const openaiTools = list(byType({ function: kind({ name: text, description: text.optional(), parameters: jsonSchema, strict: flag.optional() }) }));

/** `content` of a message and `output` of a tool call. */
const openaiParts = textOr(
  list(
    byType({
      input_text: kind({ text }),
      output_text: kind({ text }),
      refusal: kind({ refusal: text }),
      input_image: kind({ image_url: dataUrl, detail: text.optional() }),
      input_file: kind({ filename: text.optional(), file_data: dataUrl, detail: text.optional() }),
    }),
  ),
);

const openaiMessage = z.strictObject({
  type: text.optional(),
  role: z.enum(["user", "assistant", "system", "developer"]),
  content: openaiParts,
  id: text.optional(),
  status: text.optional(),
  phase: text.nullish(),
});

/** An item with only an `id` would name one stored at the provider, so each kind must have its content. */
const openaiItem = byType(
  {
    message: openaiMessage,
    reasoning: kind({
      id: text.optional(),
      summary: list(byType({ summary_text: kind({ text }) })),
      encrypted_content: must((value) => typeof value === "string" && value !== "", "must be there and not empty"),
    }),
    function_call: kind({ id: text.optional(), call_id: text, name: text, arguments: text, status: text.optional() }),
    function_call_output: kind({ call_id: text, output: openaiParts }),
    additional_tools: kind({ role: z.literal("developer"), tools: openaiTools }),
  },
  openaiMessage,
);

/** Why a request to OpenAI's `POST /v1/responses` is refused, or undefined. */
export function refuseOpenai(body: unknown, rules: RequestRules): string | undefined {
  return refusal(
    z.strictObject({
      model: modelOf(rules),
      max_output_tokens: outputLimit(rules),
      input: list(openaiItem),
      instructions: text.optional(),
      tools: openaiTools.optional(),
      tool_choice: textOr(byType({ function: kind({ name: text }) }), ["auto", "none", "required"]).optional(),
      stream: flag.optional(),
      // Left out, it is true, and the provider keeps the request.
      store: must((value) => value === false, "must be false"),
      include: list(z.literal("reasoning.encrypted_content")).optional(),
      reasoning: z.strictObject({ effort: text.optional(), summary: text.optional() }).optional(),
      text: z
        .strictObject({
          verbosity: text.optional(),
          format: byType({ text: kind({}), json_schema: kind({ name: text, description: text.optional(), schema: jsonSchema, strict: flag.optional() }) }).optional(),
        })
        .optional(),
      parallel_tool_calls: flag.optional(),
      temperature: number.optional(),
      top_p: number.optional(),
      prompt_cache_key: text.optional(),
    }),
    body,
  );
}
