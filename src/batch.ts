import type { ProviderId, TicketRef } from "./refs.js";

/**
 * Reads many tickets with one batch per provider, and returns the results in
 * the order of `refs`. `read` settles every ref it is given and never rejects.
 */
export async function readByProvider<T>(
  refs: readonly TicketRef[],
  read: (provider: ProviderId, refs: readonly TicketRef[]) => Promise<Array<PromiseSettledResult<T>>>,
): Promise<Array<PromiseSettledResult<T>>> {
  const results = new Map<TicketRef, PromiseSettledResult<T>>();
  for (const provider of new Set(refs.map((ref) => ref.provider))) {
    const group = refs.filter((ref) => ref.provider === provider);
    for (const [i, result] of (await read(provider, group)).entries()) results.set(group[i] as TicketRef, result);
  }
  return refs.map((ref) => results.get(ref) ?? { status: "rejected", reason: new Error("the ticket was not read") });
}
