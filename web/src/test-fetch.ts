import { type BoundFunctions, fireEvent, type queries, screen, within } from "@testing-library/react";
import { vi } from "vitest";

/** One request the page sent, as the fake server saw it. */
export interface Call {
  readonly path: string;
  readonly body?: unknown;
  readonly headers: Record<string, string>;
}

/** A route that answers an error status with `{ error }`, as the server does. */
export class Failure {
  constructor(
    readonly status: number,
    readonly error: string,
  ) {}
}
export const fail = (status: number, error: string) => new Failure(status, error);

/**
 * Stubs fetch with a fake server for the web tests. A route is keyed "METHOD path" and answers a value, a Failure,
 * or a function of the request body; a function may answer a promise, to hold the answer back. A path with no route
 * answers 404. Each request is pushed to calls(). The getters let a suite swap its lists in beforeEach.
 */
export function stubFetch(routes: () => Record<string, unknown>, calls: () => Call[]): void {
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    calls().push({ path, headers: init.headers as Record<string, string>, ...(body !== undefined ? { body } : {}) });
    const key = `${init.method ?? "GET"} ${path}`;
    const answer = routes()[key];
    if (answer === undefined) return new Response(JSON.stringify({ error: `no route ${key}` }), { status: 404 });
    if (answer instanceof Failure) return new Response(JSON.stringify({ error: answer.error }), { status: answer.status });
    return new Response(JSON.stringify(typeof answer === "function" ? await (answer as (b: unknown) => unknown)(body) : answer), { status: 200 });
  });
}

/** Opens the options of the Board's track with this name and gives them. */
export function options(track: string): BoundFunctions<typeof queries> {
  fireEvent.click(screen.getByRole("button", { name: `Options for ${track}` }));
  return within(screen.getByRole("menu", { name: `Options for ${track}` }));
}

/** Puts the page at a path, as a link or a typed address would. */
export function at(path: string): void {
  history.replaceState(null, "", path);
}
