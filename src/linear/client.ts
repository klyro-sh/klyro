/** The only place that calls Linear. No error from here holds the API key or the body of an answer. */
import { z } from "zod";
import { RateLimitedError } from "../tracker/tracker.js";
import { HOW_TO_SET } from "./config.js";

/** How long one request to Linear may take. */
const TIMEOUT_SECONDS = 20;

/** A GraphQL operation that takes the variables `V`, with the shape of its answer's data. */
export interface LinearOperation<T, V = Readonly<Record<string, unknown>>> {
  readonly query: string;
  /** Never set: it only ties the operation to the type of its variables. */
  readonly variables?: V;
  readonly schema: z.ZodType<T>;
}

/** Linear refused the request with an HTTP status. */
export class LinearHttpError extends Error {
  constructor(readonly status: number) {
    super(`Linear HTTP ${status}${status === 401 || status === 403 ? `: check the key's access to the team, or set another key ${HOW_TO_SET}` : ""}`);
    this.name = "LinearHttpError";
  }
}

/** One page of a list of `type`. */
export const pageOf = <T extends z.ZodType>(type: T) => z.object({
  nodes: z.array(type),
  pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
});
interface Page<T> {
  readonly nodes: readonly T[];
  readonly pageInfo: { readonly hasNextPage: boolean; readonly endCursor: string | null };
}

/** Every node of a paged list. */
export async function readPages<T>(read: (after: string | null) => Promise<Page<T>>): Promise<T[]> {
  const results: T[] = [];
  const seen = new Set<string>();
  let after: string | null = null;
  for (;;) {
    const { nodes, pageInfo }: Page<T> = await read(after);
    results.push(...nodes);
    if (!pageInfo.hasNextPage) return results;
    after = pageInfo.endCursor;
    if (!after || seen.has(after)) throw new Error("Linear gave a broken page cursor; run the same again");
    seen.add(after);
  }
}

const errorsSchema = z.object({ errors: z.array(z.unknown()) });
const errorCodeSchema = z.object({ extensions: z.object({ code: z.string() }) });

/** The codes of the errors in Linear's answer. */
function errorCodes(body: unknown): string[] {
  const read = errorsSchema.safeParse(body);
  if (!read.success) return [];
  return read.data.errors.flatMap((error) => errorCodeSchema.safeParse(error).data?.extensions.code ?? []);
}

/** A failed request's error with a fixed text: fetch can quote a header, and so the key, in its own. */
function unreachable(error: unknown): Error {
  const { name, cause } = error as { name?: unknown; cause?: { code?: unknown } };
  const code = typeof cause?.code === "string" && /^[A-Z][A-Z0-9_]*$/.test(cause.code) ? ` (${cause.code})` : "";
  return new Error(name === "TimeoutError" ? `Linear did not answer in ${TIMEOUT_SECONDS} seconds` : `Could not reach Linear${code}`);
}

/** Sends one operation and returns its data; throws unless the whole answer has the expected shape. */
export async function linearQuery<T, V>(key: string, { query, schema }: LinearOperation<T, V>, variables: V, request = fetch): Promise<T> {
  const response = await request("https://api.linear.app/graphql", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_SECONDS * 1_000),
    headers: { Authorization: key, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  }).catch((error: unknown) => {
    throw unreachable(error);
  });
  const body: unknown = await response.json().catch(() => undefined);
  const codes = errorCodes(body);
  // The key used up its request budget.
  if (response.status === 429 || codes.includes("RATELIMITED")) {
    const seconds = Number(response.headers.get("retry-after") ?? "");
    throw new RateLimitedError(`Linear's rate limit is used up; try again ${Number.isInteger(seconds) && seconds > 0 ? `in ${seconds} seconds` : "later"}`);
  }
  // Linear can refuse a key with another status than 401.
  if (codes.includes("AUTHENTICATION_ERROR")) throw new LinearHttpError(401);
  if (!response.ok) throw new LinearHttpError(response.status);
  const answer = z.object({ data: schema, errors: z.array(z.unknown()).max(0).optional() }).safeParse(body);
  if (answer.success) return answer.data.data;
  const fields = [...new Set(answer.error.issues.map((issue) => issue.path.join(".") || "all of it"))].slice(0, 3).join(", ");
  throw new Error(`Linear rejected the request or returned partial data (${fields}). Check Linear before you try again, and run klyro doctor if it stays`);
}
