import { z } from "zod";

/** The time limit of one step of a local runtime's check, such as the read of a server's model list. */
export const READINESS_TIMEOUT_MS = 10_000;

const ModelList = z.object({ data: z.array(z.object({ id: z.string() })) });

/**
 * Why the OpenAI-compatible server at `baseUrl` cannot be asked for `model`,
 * in Klyro's own words, or undefined when its model list names it. Reads that
 * list alone, without inference: it follows no redirect, and what the server
 * answered is never quoted. `signal` ends the read, and holds its time limit.
 */
export async function modelListProblem({ baseUrl, model }: { readonly baseUrl: string; readonly model: string }, request: typeof fetch, signal: AbortSignal): Promise<string | undefined> {
  let response: Response;
  try {
    response = await request(`${baseUrl}/models`, { redirect: "error", signal });
  } catch {
    return `no model server answers at ${baseUrl}; start it`;
  }
  if (!response.ok) return `the model server at ${baseUrl} answered HTTP ${response.status} for its model list`;
  const list = ModelList.safeParse(await response.json().catch(() => undefined));
  if (!list.success) return `the model server at ${baseUrl} gave a model list Klyro cannot read`;
  return list.data.data.some(({ id }) => id === model) ? undefined : `the model server at ${baseUrl} does not list ${model}`;
}
