import type { TicketRef } from "./refs.js";

/**
 * Reads many tickets with one batch per provider, and returns the results in
 * the order of `refs`. `read` gets a provider's refs and the first of them,
 * to find that provider by. Never rejects: a `read` that throws fails its own
 * provider's tickets, each with the error.
 */
export async function readByProvider<T>(
  refs: readonly TicketRef[],
  read: (refs: readonly TicketRef[], first: TicketRef) => Promise<Array<PromiseSettledResult<T>>>,
): Promise<Array<PromiseSettledResult<T>>> {
  const groups = new Map<string, TicketRef[]>();
  for (const ref of refs) groups.set(ref.provider, [...(groups.get(ref.provider) ?? []), ref]);
  const results = new Map<TicketRef, PromiseSettledResult<T>>();
  for (const group of groups.values()) {
    const [first] = group;
    if (first === undefined) continue;
    let settled: Array<PromiseSettledResult<T>>;
    try {
      settled = await read(group, first);
    } catch (reason) {
      settled = group.map(() => ({ status: "rejected", reason }));
    }
    for (const [i, ref] of group.entries()) results.set(ref, settled[i] ?? { status: "rejected", reason: new Error("the ticket was not read") });
  }
  return refs.map((ref) => results.get(ref) ?? { status: "rejected", reason: new Error("the ticket was not read") });
}
