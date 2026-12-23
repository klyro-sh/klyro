// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChosen } from "./index";

/** The tab's history: entries as [address, state], and the current one. happy-dom's own back() reloads the page. */
let entries: Array<{ address: string; state: unknown }>;
let at: number;
let back: ReturnType<typeof vi.fn>;

const here = () => location.pathname + location.search + location.hash;
const addresses = () => entries.map((e) => e.address);

beforeEach(() => {
  const push = history.pushState.bind(history);
  const replace = history.replaceState.bind(history);
  vi.spyOn(history, "pushState").mockImplementation((state, unused, url) => {
    push(state, unused, url);
    entries = [...entries.slice(0, at + 1), { address: here(), state }];
    at = entries.length - 1;
  });
  vi.spyOn(history, "replaceState").mockImplementation((state, unused, url) => {
    replace(state, unused, url);
    entries[at] = { address: here(), state };
  });
  back = vi.fn();
  vi.spyOn(history, "back").mockImplementation(back as () => void);
  entries = [];
  at = 0;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** Opens the page at `address`, as a link or a reload would. */
function start(address: string, state: unknown = null) {
  history.replaceState(state, "", address);
  return renderHook(() => useChosen("item")).result;
}

/** What the browser does some time after back(): the entry before becomes the current one, then popstate. */
function arrive(): void {
  at -= 1;
  const entry = entries[at];
  if (entry === undefined) throw new Error("no entry to go back to");
  history.replaceState(entry.state, "", entry.address);
  act(() => {
    dispatchEvent(new PopStateEvent("popstate", { state: entry.state }));
  });
}

describe("useChosen", () => {
  it("adds one history entry for three items opened in turn, and closes with one step back", () => {
    const chosen = start("/work");
    expect(chosen.current.id).toBeUndefined();
    for (const id of ["a", "b", "c"]) {
      act(() => chosen.current.choose(id));
      expect(chosen.current.id).toBe(id);
    }
    expect(addresses()).toEqual(["/work", "/work?item=c"]);
    expect(history.state).toEqual({ klyroChosen: true });

    act(() => {
      chosen.current.close();
      chosen.current.close();
    });
    expect(back).toHaveBeenCalledTimes(1);
    arrive();
    expect(chosen.current.id).toBeUndefined();
    expect(here()).toBe("/work");

    // Open again: the next close steps back again.
    act(() => chosen.current.choose("a"));
    act(() => chosen.current.close());
    expect(back).toHaveBeenCalledTimes(2);
  });

  it("keeps the last item chosen after close until the browser has gone back", () => {
    const chosen = start("/work");
    act(() => chosen.current.choose("a"));
    act(() => {
      chosen.current.close();
      chosen.current.choose("b");
      chosen.current.choose("c");
    });
    expect(addresses()).toEqual(["/work", "/work?item=a"]);
    arrive();
    expect(chosen.current.id).toBe("c");
    expect(addresses()).toEqual(["/work", "/work?item=c"]);
    expect(back).toHaveBeenCalledTimes(1);
  });

  it("on a linked address, close removes only its parameter and adds no entry", () => {
    const chosen = start("/work?tab=2&item=a#notes", { from: "link" });
    expect(chosen.current.id).toBe("a");
    act(() => chosen.current.close());
    expect(chosen.current.id).toBeUndefined();
    expect(entries).toEqual([{ address: "/work?tab=2#notes", state: { from: "link" } }]);
    expect(back).not.toHaveBeenCalled();
  });

  it("on a linked address, choose leaves an entry without the parameter before the marked one", () => {
    const chosen = start("/work?item=a&tab=2#notes", { from: "link" });
    act(() => chosen.current.choose("b"));
    expect(entries).toEqual([
      { address: "/work?tab=2#notes", state: { from: "link" } },
      { address: "/work?tab=2&item=b#notes", state: { from: "link", klyroChosen: true } },
    ]);
    arrive();
    expect(chosen.current.id).toBeUndefined();
  });

  it("keeps the state's other fields when it replaces a marked entry", () => {
    const chosen = start("/work?item=a", { klyroChosen: true, scroll: 7 });
    act(() => chosen.current.choose("b"));
    expect(entries).toEqual([{ address: "/work?item=b", state: { klyroChosen: true, scroll: 7 } }]);
  });

  it("does not take a marker of another value for its own", () => {
    const chosen = start("/work?item=a", { klyroChosen: "yes" });
    act(() => chosen.current.close());
    expect(back).not.toHaveBeenCalled();
    expect(here()).toBe("/work");
  });

  it("gives an id with the address's own characters back as it was, and keeps the rest", () => {
    const chosen = start("/work?tab=2#notes");
    act(() => chosen.current.choose("a&b=c#d"));
    expect(chosen.current.id).toBe("a&b=c#d");
    expect(location.pathname).toBe("/work");
    expect(location.hash).toBe("#notes");
    expect([...new URL(location.href).searchParams]).toEqual([
      ["tab", "2"],
      ["item", "a&b=c#d"],
    ]);
    act(() => chosen.current.close());
    arrive();
    expect(here()).toBe("/work?tab=2#notes");
  });

  it("follows popstate, and takes an empty parameter for none", () => {
    const chosen = start("/work?item=");
    expect(chosen.current.id).toBeUndefined();
    history.replaceState(null, "", "/work?item=b");
    act(() => {
      dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(chosen.current.id).toBe("b");
  });
});
