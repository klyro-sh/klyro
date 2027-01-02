import { describe, expect, it } from "vitest";
import { refuseAnthropic, refuseOpenai } from "../src/key-relay/requests.js";

const RULES = { model: "the-model", served: "this run" as const, outputTokens: 32_000 };
/** Stands where a value goes that no reason may repeat. */
const PRIVATE = "https://private.example/reviewed-code";

type Json = Record<string, unknown>;
type Path = (string | number)[];

/** Without the sharing of parts that structuredClone keeps. */
const clone = (body: Json): Json => JSON.parse(JSON.stringify(body)) as Json;

/** A deep copy of `body` with `value` at `path`. `__proto__` becomes a field of its own, as JSON.parse makes it. */
function set(body: Json, path: Path, value: unknown): Json {
  const copy = clone(body);
  let at = copy as Record<string | number, unknown>;
  for (const step of path.slice(0, -1)) at = at[step] as typeof at;
  Object.defineProperty(at, path.at(-1)!, { value, enumerable: true, configurable: true, writable: true });
  return copy;
}

function without(body: Json, field: string): Json {
  const copy = clone(body);
  delete copy[field];
  return copy;
}

const schema = { type: "object", properties: { path: { $ref: "#/$defs/path" } }, $defs: { path: { type: "string" } } };
const names = ["read", "glob", "grep"];

const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "aGk=" } };
const pdf = { type: "document", source: { type: "base64", media_type: "application/pdf", data: "aGk=" }, title: "a.pdf" };

const anthropic: Json = {
  model: "the-model",
  max_tokens: 32_000,
  stream: true,
  system: [{ type: "text", text: "Review the code.", cache_control: { type: "ephemeral" } }],
  tools: names.map((name) => ({ name, description: `The tool ${name}`, input_schema: schema })),
  tool_choice: { type: "auto" },
  thinking: { type: "enabled", budget_tokens: 16_000 },
  output_config: { effort: "high", format: { type: "json_schema", schema } },
  metadata: { user_id: "run" },
  messages: [
    { role: "user", content: `Look at ${PRIVATE}` },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Read it first.", signature: "c2ln" },
        { type: "redacted_thinking", data: "ZGF0YQ==" },
        { type: "tool_use", id: "t1", name: "read", input: { path: "a.pdf", $ref: PRIVATE, any: [{ thing: null }] } },
      ],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "two files" }, image, pdf] }] },
  ],
};

const openaiTools = names.map((name) => ({ type: "function", name, description: `The tool ${name}`, parameters: schema, strict: false }));
const openai: Json = {
  model: "the-model",
  max_output_tokens: 32_000,
  stream: true,
  store: false,
  include: ["reasoning.encrypted_content"],
  reasoning: { effort: "high", summary: "auto" },
  text: { verbosity: "low", format: { type: "json_schema", name: "answer", schema, strict: true } },
  tools: openaiTools,
  tool_choice: { type: "function", name: "read" },
  prompt_cache_key: "run",
  input: [
    { role: "developer", content: "Review the code." },
    { type: "message", role: "user", content: [{ type: "input_text", text: `Look at ${PRIVATE}` }], phase: null },
    { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "Read it first." }], encrypted_content: "ZGF0YQ==" },
    { type: "function_call", call_id: "c1", name: "read", arguments: "{\"path\":\"a.pdf\"}" },
    {
      type: "function_call_output",
      call_id: "c1",
      output: [
        { type: "input_text", text: "two files" },
        { type: "input_image", image_url: "data:image/png;base64,aGk=", detail: "auto" },
        { type: "input_file", filename: "a.pdf", file_data: "data:application/pdf;base64,aGk=" },
      ],
    },
    { type: "message", role: "assistant", id: "msg_1", status: "completed", content: [{ type: "output_text", text: "Fine." }, { type: "refusal", refusal: "No." }] },
  ],
};
const additional = { type: "additional_tools", role: "developer", tools: openaiTools };

const LONG = "x".repeat(100);

/** What both providers refuse: each with what its reason must name. */
function sharedCases(body: Json, limit: string, tool: Path, field: string): [string, Json, string][] {
  return [
    ["another model", set(body, ["model"], PRIVATE), "model "],
    ["no output limit", without(body, limit), limit],
    ["an output limit above the relay's", set(body, [limit], 32_001), limit],
    ["an output limit of 1.5", set(body, [limit], 1.5), limit],
    ["an output limit of 0", set(body, [limit], 0), limit],
    ["a top-level field named constructor", set(body, ["constructor"], PRIVATE), "constructor is not"],
    ["a top-level field named __proto__", set(body, ["__proto__"], PRIVATE), "__proto__ is not"],
    ["a long field name, cut", set(body, [LONG], PRIVATE), `${"x".repeat(64)} is not`],
    ["a $ref with an address in a tool", set(body, [...tool, field, "properties", "path", "$ref"], PRIVATE), "$ref"],
    ["a $dynamicRef with an address in a tool", set(body, [...tool, field, "$dynamicRef"], PRIVATE), "$ref"],
    ["tools that are no list", set(body, ["tools"], { 0: PRIVATE }), "tools must be a list"],
  ];
}

/** An unknown field in each object at one of `paths`. */
const strictCases = (body: Json, paths: Path[]): [string, Json, string][] =>
  paths.map((path) => [`an unknown field in ${path.join(".") || "the body"}`, set(body, [...path, "extra"], PRIVATE), "extra is not an allowed field"]);

function refuses(refuse: typeof refuseAnthropic, cases: [string, Json, string][]): void {
  it.each(cases)("refuses %s", (_, body, named) => {
    const reason = refuse(body, RULES);
    expect(reason).toContain(named);
    expect(reason).not.toContain("private.example");
    expect(reason!.length).toBeLessThan(200);
  });
}

describe("a request to Anthropic", () => {
  const CALL: Path = ["messages", 1, "content"];
  const RESULT: Path = ["messages", 2, "content", 0];
  const block = (value: unknown): Json => set(anthropic, [...CALL, 0], value);
  const inResult = (value: unknown): Json => set(anthropic, [...RESULT, "content", 0], value);

  it("is allowed when it looks like OpenCode's", () => {
    expect(refuseAnthropic(anthropic, RULES)).toBeUndefined();
    expect(refuseAnthropic(set(anthropic, ["system"], "Review the code."), RULES)).toBeUndefined();
    expect(refuseAnthropic(set(anthropic, ["tools", 0, "type"], "custom"), RULES)).toBeUndefined();
    expect(refuseAnthropic(block({ type: "document", source: { type: "text", media_type: "text/plain", data: "hi" } }), RULES)).toBeUndefined();
  });

  refuses(refuseAnthropic, [
    ...sharedCases(anthropic, "max_tokens", ["tools", 0], "input_schema"),
    ...strictCases(anthropic, [
      [],
      ["system", 0],
      ["system", 0, "cache_control"],
      ["tools", 0],
      ["tool_choice"],
      ["thinking"],
      ["output_config"],
      ["output_config", "format"],
      ["metadata"],
      ["messages", 0],
      [...CALL, 0],
      [...CALL, 1],
      [...CALL, 2],
      RESULT,
      [...RESULT, "content", 0],
      [...RESULT, "content", 1],
      [...RESULT, "content", 1, "source"],
      [...RESULT, "content", 2],
      [...RESULT, "content", 2, "source"],
    ]),
    ["allowed_callers on a tool", set(anthropic, ["tools", 1, "allowed_callers"], [PRIVATE]), "tools[1].allowed_callers"],
    ["a $ref with an address in the output format", set(anthropic, ["output_config", "format", "schema", "$ref"], PRIVATE), "output_config.format.schema"],
    ...["web_fetch_20260318", "web_search_20260318", "code_execution_20260120"].map((type): [string, Json, string] => [
      `a tool of the type ${type}`,
      set(anthropic, ["tools", 2], { type, name: "x", url: PRIVATE }),
      `tools[2].type may not be "${type}"`,
    ]),
    ["mcp_servers", set(anthropic, ["mcp_servers"], [{ type: "url", url: PRIVATE }]), "mcp_servers"],
    ["container", set(anthropic, ["container"], PRIVATE), "container"],
    ...["image", "document"].flatMap((type) =>
      ["url", "file"].flatMap((source): [string, Json, string][] => {
        const bad = { type, source: { type: source, url: PRIVATE } };
        return [
          [`an ${type} with a source of the type ${source}`, block(bad), `source.type may not be "${source}"`],
          [`an ${type} with a source of the type ${source} in a tool_result`, inResult(bad), `source.type may not be "${source}"`],
        ];
      }),
    ),
    ["a tool_addition in a message", block({ type: "tool_addition", tools: [PRIVATE] }), '"tool_addition"'],
    ["a server_tool_use block", block({ type: "server_tool_use", id: "s", name: "web_fetch", input: { url: PRIVATE } }), '"server_tool_use"'],
    ["a tool_use in a tool_result", inResult({ type: "tool_use", id: "s", name: "x", input: {} }), '"tool_use"'],
    ["a block type named constructor", block({ type: "constructor" }), '"constructor"'],
    ["a block type named __proto__", block({ type: "__proto__" }), '"__proto__"'],
    ["a long block type, cut", block({ type: LONG }), `"${"x".repeat(64)}"`],
    ["a block without a type", block({ text: PRIVATE }), "type"],
  ]);

  it("names only the first of many wrong parts", () => {
    const body = set(anthropic, ["messages"], Array.from({ length: 200_000 }, () => 0));
    expect(refuseAnthropic(body, RULES)).toMatch(/^messages\[0\] /);
  });
});

describe("a request to OpenAI", () => {
  const OUTPUT: Path = ["input", 4, "output"];
  const item = (value: unknown): Json => set(openai, ["input", 0], value);
  const withAdditional = item(additional);

  it("is allowed when it looks like OpenCode's", () => {
    expect(refuseOpenai(openai, RULES)).toBeUndefined();
    expect(refuseOpenai(without(withAdditional, "tools"), RULES)).toBeUndefined();
    for (const choice of ["auto", "none", "required"]) expect(refuseOpenai(set(openai, ["tool_choice"], choice), RULES)).toBeUndefined();
    expect(refuseOpenai(set(openai, ["text", "format"], { type: "text" }), RULES)).toBeUndefined();
  });

  const toolTypes = ["web_search", "mcp", "file_search", "code_interpreter", "shell", "custom"];
  const badParts: [string, Json, string][] = [
    ["an input_image with an https: address", { type: "input_image", image_url: PRIVATE }, "image_url must start with data:"],
    ["an input_image with a file_id", { type: "input_image", file_id: PRIVATE }, "image_url"],
    ["an input_image with a file_id beside its data", { type: "input_image", image_url: "data:,", file_id: PRIVATE }, "file_id"],
    ["an input_file with file_url", { type: "input_file", file_data: "data:,", file_url: PRIVATE }, "file_url"],
    ["an input_file with file_id", { type: "input_file", file_data: "data:,", file_id: PRIVATE }, "file_id"],
    ["an input_file with an https: address in file_data", { type: "input_file", file_data: PRIVATE }, "file_data must start with data:"],
  ];

  refuses(refuseOpenai, [
    ...sharedCases(openai, "max_output_tokens", ["tools", 0], "parameters"),
    ...strictCases(openai, [
      [],
      ["reasoning"],
      ["text"],
      ["text", "format"],
      ["tools", 0],
      ["tool_choice"],
      ["input", 0],
      ["input", 1],
      ["input", 1, "content", 0],
      ["input", 2],
      ["input", 2, "summary", 0],
      ["input", 3],
      ["input", 4],
      [...OUTPUT, 1],
      [...OUTPUT, 2],
      ["input", 5, "content", 0],
      ["input", 5, "content", 1],
    ]),
    ...strictCases(withAdditional, [["input", 0], ["input", 0, "tools", 0]]),
    ["reasoning.mode", set(openai, ["reasoning", "mode"], PRIVATE), "reasoning.mode"],
    ["allowed_callers on a tool", set(openai, ["tools", 1, "allowed_callers"], [PRIVATE]), "tools[1].allowed_callers"],
    ["a $ref with an address in the output format", set(openai, ["text", "format", "schema", "$ref"], PRIVATE), "text.format.schema"],
    ...toolTypes.flatMap((type): [string, Json, string][] => [
      [`a tool of the type ${type}`, set(openai, ["tools", 2], { type, server_url: PRIVATE }), `tools[2].type may not be "${type}"`],
      [`a tool of the type ${type} in additional_tools`, set(withAdditional, ["input", 0, "tools", 2], { type, server_url: PRIVATE }), `input[0].tools[2].type may not be "${type}"`],
    ]),
    ["store missing", without(openai, "store"), "store must be false"],
    ["store true", set(openai, ["store"], true), "store must be false"],
    ...["background", "conversation", "previous_response_id", "prompt"].map((field): [string, Json, string] => [field, set(openai, [field], PRIVATE), field]),
    ["another include", set(openai, ["include"], [PRIVATE]), "include[0]"],
    ["another tool_choice", set(openai, ["tool_choice"], PRIVATE), "tool_choice"],
    ...badParts.flatMap(([name, bad, named]): [string, Json, string][] => [
      [`${name} in a message`, set(openai, ["input", 1, "content", 0], bad), named],
      [`${name} in an output`, set(openai, [...OUTPUT, 0], bad), named],
    ]),
    ["an item with only an id", item({ id: PRIVATE }), "input[0]"],
    ["an item_reference", item({ type: "item_reference", id: PRIVATE }), '"item_reference"'],
    ["a reasoning item without encrypted_content", item({ type: "reasoning", id: PRIVATE, summary: [] }), "input[0].encrypted_content"],
    ["a reasoning item with an empty encrypted_content", item({ type: "reasoning", summary: [], encrypted_content: "" }), "input[0].encrypted_content"],
    ["a reasoning item without a summary", item({ type: "reasoning", encrypted_content: "x" }), "input[0].summary"],
    ["additional_tools of another role", item({ ...additional, role: "user" }), "input[0].role"],
    ["an item type named constructor", item({ type: "constructor" }), '"constructor"'],
    ["an item type named __proto__", item({ type: "__proto__" }), '"__proto__"'],
  ]);
});

it("names what each provider's relay serves when the model is wrong", () => {
  const cases = [
    [refuseAnthropic, anthropic] as const,
    [refuseOpenai, openai] as const,
  ];
  for (const [refuse, body] of cases) {
    for (const served of ["this run", "this session"] as const) {
      expect(refuse(set(body, ["model"], PRIVATE), { ...RULES, served })).toBe(`model is not the model of ${served}`);
    }
  }
});
