/** Creating a repo's labels and finding one, for issues (issues.ts) and pull requests (pulls.ts). */
import type { GitHubClient } from "./client.js";
import type { LabelSpec } from "./labels.js";

/** Creates one label; false when another run created it meanwhile. */
export async function createLabel(client: GitHubClient, owner: string, repo: string, spec: LabelSpec): Promise<boolean> {
  try {
    await client.rest.issues.createLabel({ owner, repo, ...spec });
    return true;
  } catch (error) {
    if (!isAlreadyExists(error)) throw error;
    return false;
  }
}

/** A 422 from createLabel because another run created the label meanwhile. */
function isAlreadyExists(error: unknown): boolean {
  const e = error as { status?: number; response?: { data?: { errors?: Array<{ code?: string }> } } };
  return e.status === 422 && (e.response?.data?.errors ?? []).some((item) => item.code === "already_exists");
}

/** The repo's label as it is written there, found ignoring case so no second one is created; a missing one is created. */
export async function labelOf(client: GitHubClient, { owner, repo }: { readonly owner: string; readonly repo: string }, spec: LabelSpec): Promise<string> {
  try {
    // GitHub looks a label up ignoring case, so one request finds it without listing the repo's labels.
    return (await client.rest.issues.getLabel({ owner, repo, name: spec.name })).data.name;
  } catch (error) {
    if ((error as { status?: number }).status !== 404) throw error;
  }
  await createLabel(client, owner, repo, spec);
  return spec.name;
}

/** The names in a list of labels as REST gives it, where an entry may be a bare name; none when there is no list. */
export function labelNames(labels: unknown): string[] {
  if (!Array.isArray(labels)) return [];
  return labels.map((label: unknown) => (typeof label === "string" ? label : (label as { name?: unknown } | null)?.name)).filter((name) => typeof name === "string");
}

/** Whether `names` holds the label, ignoring case as GitHub does. */
export function hasLabel(names: readonly string[], spec: LabelSpec): boolean {
  return names.some((name) => name.toLowerCase() === spec.name);
}
