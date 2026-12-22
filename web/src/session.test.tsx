// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/now"}
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, api } from "./api";
import { onChange } from "./live";
import { onAskIdentity, storageWorks, storedToken, storeToken } from "./session";
import { type Call, fail, stubFetch } from "./test-fetch";
import { STORED_SESSION } from "./views/terminal/protocol";

const TOKEN = "fake-test-token";
const NEWER = "fake-newer-token";
const KEY = "klyro.signin";

let calls: Call[] = [];
let routes: Record<string, unknown> = {};
let kept: Map<string, string>;

beforeEach(() => {
  calls = [];
  routes = {};
  kept = new Map();
  vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v), removeItem: (k: string) => kept.delete(k) });
  stubFetch(
    () => routes,
    () => calls,
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Opens the event stream and closes it once its first request was answered. */
async function stream(): Promise<void> {
  const before = calls.length;
  const stop = onChange(() => {});
  await vi.waitFor(() => expect(calls.length).toBeGreaterThan(before));
  await new Promise((done) => setTimeout(done));
  stop();
}

describe("the sign-in token on requests", () => {
  it("goes with api() and the event stream when one is stored, and no Authorization without", async () => {
    routes["GET /api/now"] = {};
    routes["POST /api/away"] = {};
    await api("/api/now");
    await stream();
    expect(calls).toHaveLength(2);
    for (const c of calls) expect(c.headers).not.toHaveProperty("Authorization");

    storeToken(TOKEN);
    await api("/api/now");
    await api("/api/away", { on: true });
    await stream();
    expect(calls.slice(2).map((c) => c.path)).toEqual(["/api/now", "/api/away", "/api/events"]);
    for (const c of calls.slice(2)) expect(c.headers).toMatchObject({ Authorization: `Bearer ${TOKEN}`, "X-Klyro": "1" });
  });

  it("never goes to another origin, whose 401 changes nothing", async () => {
    const asked = vi.fn();
    const stop = onAskIdentity(asked);
    kept.set(KEY, TOKEN);
    for (const path of ["http://localhost:3000/api/now", "//127.0.0.1:6767/api/now", "https://localhost:6767/api/now"]) {
      routes[`GET ${path}`] = fail(401, "sign in first");
      await expect(api(path)).rejects.toThrow("sign in first");
      expect(calls.at(-1)?.headers).not.toHaveProperty("Authorization");
    }
    expect(storedToken()).toBe(TOKEN);
    expect(asked).not.toHaveBeenCalled();
    stop();
  });

  it("is cleared by a 401 from api() and from the event stream, and App is asked", async () => {
    const asked = vi.fn();
    const stop = onAskIdentity(asked);
    routes["GET /api/now"] = fail(401, "sign in first");
    routes["GET /api/events"] = fail(401, "sign in first");
    kept.set(KEY, TOKEN);
    const error = await api("/api/now").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ message: "sign in first", status: 401 });
    expect(storedToken()).toBeUndefined();
    expect(asked).toHaveBeenCalledTimes(1);

    kept.set(KEY, TOKEN);
    await stream();
    expect(storedToken()).toBeUndefined();
    expect(asked).toHaveBeenCalledTimes(2);
    // With no token stored App is asked too: sign-in may have been turned on.
    await expect(api("/api/now")).rejects.toThrow();
    expect(asked).toHaveBeenCalledTimes(3);
    stop();
  });

  it("stays when a late 401 was for an older one", async () => {
    let answer: (r: Response) => void = () => {};
    vi.stubGlobal("fetch", () => new Promise<Response>((done) => (answer = done)));
    kept.set(KEY, TOKEN);
    const late = api("/api/now");
    kept.set(KEY, NEWER);
    answer(new Response("{}", { status: 401 }));
    await expect(late).rejects.toThrow("request failed (401)");
    expect(storedToken()).toBe(NEWER);
  });

  it("is left out when it could not be a header", async () => {
    routes["GET /api/now"] = {};
    for (const bad of ["", "two words", "line\nbreak", "tökén"]) {
      kept.set(KEY, bad);
      await api("/api/now");
      expect(calls.at(-1)?.headers).not.toHaveProperty("Authorization");
    }
  });
});

describe("the token's storage", () => {
  it.each([
    ["missing", undefined],
    [
      "throwing",
      {
        getItem: () => {
          throw new Error("denied");
        },
        setItem: () => {
          throw new Error("denied");
        },
        removeItem: () => {
          throw new Error("denied");
        },
      },
    ],
  ])("%s: requests go out without a token and nothing throws", async (_name, storage) => {
    vi.stubGlobal("localStorage", storage);
    routes["GET /api/now"] = { ok: true };
    routes["GET /api/health"] = fail(401, "sign in first");
    expect(storeToken(TOKEN)).toBe(false);
    expect(storageWorks()).toBe(false);
    expect(await api("/api/now")).toEqual({ ok: true });
    await stream();
    await expect(api("/api/health")).rejects.toThrow("sign in first");
    for (const c of calls) expect(c.headers).not.toHaveProperty("Authorization");
  });

  it("is apart from the last shown session's name, and the check leaves the token", () => {
    storeToken(TOKEN);
    kept.set(STORED_SESSION, "klyro-triage");
    expect(storedToken()).toBe(TOKEN);
    storeToken(NEWER);
    expect(kept.get(STORED_SESSION)).toBe("klyro-triage");
    expect(storageWorks()).toBe(true);
    expect(storedToken()).toBe(NEWER);
    expect([...kept.keys()].sort()).toEqual([STORED_SESSION, KEY].sort());
  });
});
