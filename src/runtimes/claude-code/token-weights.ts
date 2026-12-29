import type { TokenWeightList, TokenWeights } from "../types.js";

/**
 * What a model's tokens weigh against its own uncached input token: the
 * ratios of Anthropic's price list
 * (https://platform.claude.com/docs/en/about-claude/pricing) on the date in
 * `TOKEN_WEIGHTS`, which changes with them. They are no prices, so the numbers
 * of two models must not be added up.
 */

/** The same for every model below; only cached input differs. */
const SHARED = { cacheWrite5m: 1.25, cacheWrite1h: 2, output: 5 } as const;

/** The models by the weight of a cached input token. */
const MODELS_BY_CACHE_READ: readonly (readonly [number, readonly string[]])[] = [
  [0.025, ["claude-fable-5-1", "claude-fable-5-2"]],
  [0.05, ["claude-opus-5-5", "claude-opus-5-6", "claude-sonnet-5-5", "claude-sonnet-5-6"]],
  [
    0.1,
    [
      "claude-fable-5",
      "claude-opus-5",
      "claude-opus-4-5",
      "claude-opus-4-6",
      "claude-opus-4-7",
      "claude-opus-4-8",
      "claude-sonnet-5",
      "claude-sonnet-4-5",
      "claude-sonnet-4-6",
      "claude-haiku-4-5",
      "claude-haiku-5-5",
    ],
  ],
];

const WEIGHTS: ReadonlyMap<string, TokenWeights> = new Map(
  MODELS_BY_CACHE_READ.flatMap(([cacheRead, models]) => models.map((model): [string, TokenWeights] => [model, { ...SHARED, cacheRead }])),
);

/** The weights of a listed model, by its exact id or its id and a date (`-20261101`). Undefined for any other: none is guessed from a similar name. */
function weightsOf(model: string): TokenWeights | undefined {
  return WEIGHTS.get(model) ?? WEIGHTS.get(model.replace(/-\d{8}$/, ""));
}

export const TOKEN_WEIGHTS: TokenWeightList = { priceList: "Anthropic's price list of 28 December 2026", of: weightsOf };
