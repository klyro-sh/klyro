import { z } from "zod";
import { CMD_PATTERN, GH_SUBCOMMANDS, MAX_HOOK_CALLS, RESOURCE_PATTERN, SESSION_PATTERN } from "./budget.js";

/**
 * The strict schema of one GitHub budget line (budget.ts). Only readers
 * import it, lazily, so the guard hook and the client's recording never load
 * zod.
 */
const whole = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

const common = {
  v: z.literal(1),
  at: whole,
  session: z.string().regex(SESSION_PATTERN).optional(),
};

const BudgetLineSchema = z.discriminatedUnion("src", [
  z
    .object({
      ...common,
      src: z.literal("client"),
      cmd: z.string().regex(CMD_PATTERN),
      resource: z.string().regex(RESOURCE_PATTERN),
      used: whole,
      remaining: whole,
      limit: whole,
      reset: whole,
    })
    .strict(),
  z
    .object({
      ...common,
      src: z.literal("hook"),
      cmd: z.enum(GH_SUBCOMMANDS),
      calls: z.number().int().min(1).max(MAX_HOOK_CALLS),
    })
    .strict(),
]);

export type BudgetLine = z.infer<typeof BudgetLineSchema>;

/** One line of the record, or undefined when it is not JSON or fails the schema. */
export function parseBudgetLine(raw: string): BudgetLine | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const parsed = BudgetLineSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
