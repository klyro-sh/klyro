// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/runtime-sign-in?runtime=cx"}
// The terminal that opens one socket a single time, as a sign-in's does.
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Call, stubFetch } from "../../test-fetch";
import { stubStorage } from "../../test-passkey";
import { LiveTerminal } from "./LiveTerminal";
import { serverEnded, signInTerminalUrl } from "./protocol";
import { FakeSocket, socket, sockets } from "./test-socket";
import { made } from "./test-xterm";

vi.mock("@xterm/xterm", async () => (await import("./test-xterm")).xterm);
vi.mock("@xterm/addon-fit", async () => (await import("./test-xterm")).addonFit);
vi.mock("@xterm/addon-search", async () => (await import("./test-xterm")).addonSearch);
vi.mock("@xterm/addon-web-links", async () => (await import("./test-xterm")).addonWebLinks);

const URL_ONCE = "ws://localhost:6767/once";
let calls: Call[] = [];

beforeEach(() => {
  made.length = 0;
  sockets.length = 0;
  calls = [];
  stubStorage();
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", FakeSocket);
  stubFetch(
    () => ({}),
    () => calls,
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const terminal = (onEnd: (end: unknown) => void, url = URL_ONCE) => <LiveTerminal name="cx" label="the sign-in to Codex" once={{ url, onEnd }} />;
const minute = () => act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));

describe("a terminal that opens once", () => {
  it.each([1000, 1006, 1008, 1011, 4404])("never connects again after a close with %d, reads no screen and tells its end once", async (code) => {
    const onEnd = vi.fn();
    render(terminal(onEnd));
    expect(socket().url).toBe(URL_ONCE);
    act(() => socket().opened());
    expect(socket().sent).toEqual([{ cols: 80, rows: 24 }]);
    act(() => socket().screen());
    act(() => socket().closed(code));
    await minute();
    expect(sockets).toHaveLength(1);
    expect(onEnd).toHaveBeenCalledExactlyOnceWith({ error: `the server closed the terminal (${code})` });
    expect(calls.filter((c) => c.path.includes("/screen"))).toEqual([]);
    expect(screen.getByRole("status").textContent).toBe("The terminal is closed.");
  });

  it.each([
    ["the exit code", ['{"ended":3}'], { ended: 3 }],
    ["a program that was stopped", ['{"ended":null}'], { ended: null }],
    ["the server's error", ['{"error":"no such program"}'], { error: "no such program" }],
    ["the exit code before an error", ['{"ended":0}', '{"error":"late"}'], { ended: 0 }],
  ])("tells %s", (_, messages, end) => {
    const onEnd = vi.fn();
    render(terminal(onEnd));
    act(() => socket().opened());
    for (const text of messages) act(() => socket().text(text));
    expect(onEnd).not.toHaveBeenCalled();
    act(() => socket().closed(1000));
    expect(onEnd).toHaveBeenCalledExactlyOnceWith(end);
  });

  it("opens no socket for another onEnd, and calls the newest one", () => {
    const [first, second] = [vi.fn(), vi.fn()];
    const { rerender } = render(terminal(first));
    rerender(terminal(second));
    expect(sockets).toHaveLength(1);
    expect(socket().readyState).not.toBe(3);
    act(() => socket().closed(1000));
    expect([first.mock.calls.length, second.mock.calls.length]).toEqual([0, 1]);
  });

  it("closes the socket and tells no end when the page goes away", () => {
    const onEnd = vi.fn();
    const { unmount } = render(terminal(onEnd));
    act(() => socket().opened());
    unmount();
    expect(socket().readyState).toBe(3);
    act(() => socket().closed(1006));
    expect(onEnd).not.toHaveBeenCalled();
  });

  it("takes the focus at the first output, and not again", () => {
    render(terminal(vi.fn()));
    act(() => socket().opened());
    const area = made[0]?.textarea;
    expect(document.activeElement).not.toBe(area);
    act(() => socket().screen());
    expect(document.activeElement).toBe(area);
    act(() => area?.blur());
    act(() => socket().screen());
    expect(document.activeElement).not.toBe(area);
  });
});

describe("the sign-in's socket", () => {
  it("is on the page's own origin, with the run encoded", () => {
    expect(signInTerminalUrl({ protocol: "http:", host: "localhost:6767" }, "ab/c")).toBe("ws://localhost:6767/api/v1/admin/runtime-sign-in/ab%2Fc/terminal");
    expect(signInTerminalUrl({ protocol: "https:", host: "h" }, "a")).toBe("wss://h/api/v1/admin/runtime-sign-in/a/terminal");
  });

  it("reads an exit code only from the server's message", () => {
    expect([serverEnded('{"ended":0}'), serverEnded('{"ended":null}')]).toEqual([{ ended: 0 }, { ended: null }]);
    for (const text of ["", "null", "[]", "{}", '{"ended":"0"}', '{"error":"x"}']) expect(serverEnded(text), text).toBeUndefined();
  });
});
