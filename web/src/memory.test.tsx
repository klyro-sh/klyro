// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemoryFactRow, MemoryView } from "../../src/web/shared-admin";
import { App } from "./App";

configure({ asyncUtilTimeout: 3_000 });

interface Call {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
}

/** Each route's answer: a body, or a status with its body. */
type Answer = { readonly status: number; readonly body: unknown };
let calls: Call[] = [];
let routes: Record<string, Answer> = {};

beforeEach(() => {
  calls = [];
  routes = {};
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    const method = init.method ?? "GET";
    calls.push({ method, path, ...(body !== undefined ? { body } : {}) });
    const answer = routes[`${method} ${path}`] ?? { status: 404, body: { error: `no route ${method} ${path}` } };
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ok = (body: unknown): Answer => ({ status: 200, body });
const XSS = "<img src=x onerror=alert(1)>";

function fact(id: string, extra: Partial<MemoryFactRow> = {}): MemoryFactRow {
  return {
    id,
    text: `Run ./zuke test for ${id}`,
    savedAt: "2026-12-01T10:00:00.000Z",
    savedBy: "w1",
    lastSeenAt: "2026-12-05T10:00:00.000Z",
    lastSeenBy: "w2",
    seen: 3,
    ...extra,
  };
}

function view(facts: readonly MemoryFactRow[], extra: Partial<MemoryView> = {}): MemoryView {
  return {
    repos: [
      { repo: "a/b", live: 1, retired: 0 },
      { repo: "o/r", live: facts.length, retired: 0 },
    ],
    repo: "o/r",
    facts,
    ...extra,
  };
}

async function show(first: MemoryView | Answer) {
  history.replaceState(null, "", "/memory");
  routes["GET /api/memory"] = "status" in first ? first : ok(first);
  render(<App />);
  await screen.findByRole("heading", { name: "Memory" });
}

const gets = () => calls.filter((c) => c.method === "GET" && c.path.startsWith("/api/memory")).map((c) => c.path);
const rowOf = (id: string) => screen.getByText(id).closest("tr") as HTMLElement;

describe("the Memory page", () => {
  it("lists each fact's text, saved and last-seen dates and seen count, and asks for the repo and words picked", async () => {
    await show(view([fact("M-000001")]));
    await screen.findByText("M-000001");
    const row = rowOf("M-000001");
    expect(row.textContent).toContain("Run ./zuke test for M-000001");
    expect(row.textContent).toContain("2026-12-01");
    expect(row.textContent).toContain("2026-12-05");
    expect(within(row).getAllByRole("cell")[3]?.textContent).toBe("3");
    routes["GET /api/memory?repo=a%2Fb"] = ok(view([fact("M-00000a")], { repo: "a/b" }));
    await act(async () => fireEvent.change(screen.getByLabelText("Repo"), { target: { value: "a/b" } }));
    expect(await screen.findByText("M-00000a")).toBeTruthy();
    expect(gets()).toContain("/api/memory?repo=a%2Fb");
    routes["GET /api/memory?repo=a%2Fb&words=zuke+test"] = ok(view([], { repo: "a/b" }));
    fireEvent.change(screen.getByLabelText("Words"), { target: { value: " zuke test " } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Filter" })));
    expect(await screen.findByText("No facts for a/b match: zuke test.")).toBeTruthy();
    expect(gets().at(-1)).toBe("/api/memory?repo=a%2Fb&words=zuke+test");
  });

  it("asks for the shown repo when the owner filters before picking one", async () => {
    await show(view([fact("M-000001")]));
    await screen.findByText("M-000001");
    routes["GET /api/memory?repo=o%2Fr&words=run"] = ok(view([fact("M-000001")]));
    fireEvent.change(screen.getByLabelText("Words"), { target: { value: "run" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Filter" })));
    expect(gets().at(-1)).toBe("/api/memory?repo=o%2Fr&words=run");
  });

  it("keeps the words typed but not yet filtered when the owner picks another repo or shows retired facts", async () => {
    await show(view([fact("M-000001")], { repos: [{ repo: "o/r", live: 1, retired: 0 }, { repo: "a/b", live: 1, retired: 0 }] }));
    await screen.findByText("M-000001");
    fireEvent.change(screen.getByLabelText("Words"), { target: { value: " run " } });
    routes["GET /api/memory?repo=a%2Fb&words=run"] = ok(view([], { repo: "a/b" }));
    await act(async () => fireEvent.change(screen.getByLabelText("Repo"), { target: { value: "a/b" } }));
    expect(gets().at(-1)).toBe("/api/memory?repo=a%2Fb&words=run");
    fireEvent.change(screen.getByLabelText("Words"), { target: { value: "zuke" } });
    routes["GET /api/memory?repo=a%2Fb&words=zuke&all=1"] = ok(view([], { repo: "a/b" }));
    await act(async () => fireEvent.click(screen.getByLabelText("Show retired")));
    expect(gets().at(-1)).toBe("/api/memory?repo=a%2Fb&words=zuke&all=1");
  });

  it("shows retired facts with when, by whom and why, and no Retire button", async () => {
    const retired = fact("M-000002", { retired: { at: "2026-12-06T10:00:00.000Z", by: "m1", reason: "moved to vitest" } });
    await show(view([fact("M-000001")]));
    await screen.findByText("M-000001");
    routes["GET /api/memory?repo=o%2Fr&all=1"] = ok(view([retired, fact("M-000001")]));
    await act(async () => fireEvent.click(screen.getByLabelText("Show retired")));
    await screen.findByText("M-000002");
    const row = rowOf("M-000002");
    expect(row.textContent).toContain("Retired 2026-12-06 by m1: moved to vitest");
    expect(within(row).queryByRole("button", { name: /Retire/ })).toBeNull();
    expect(within(rowOf("M-000001")).getByRole("button", { name: "Retire M-000001" })).toBeTruthy();
  });

  it("retires a fact through the dialog, with the klyro forget command, and reloads the list", async () => {
    await show(view([fact("M-000001")]));
    await screen.findByText("M-000001");
    fireEvent.click(within(rowOf("M-000001")).getByRole("button", { name: "Retire M-000001" }));
    const dialog = screen.getByRole("dialog", { name: "Retire M-000001" });
    expect(dialog.textContent).toContain("Run ./zuke test for M-000001");
    expect((within(dialog).getByRole("button", { name: "Retire" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText("Why it no longer holds"), { target: { value: "it's gone" } });
    expect(within(dialog).getByText("klyro forget o/r M-000001 --reason 'it'\\''s gone'")).toBeTruthy();
    routes["POST /api/memory/forget"] = ok({ command: "klyro forget o/r M-000001 --reason 'it'\\''s gone'", text: "Retired M-000001 for o/r." });
    const before = gets().length;
    routes["GET /api/memory"] = ok(view([]));
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Retire" })));
    expect(calls.find((c) => c.method === "POST")).toEqual({ method: "POST", path: "/api/memory/forget", body: { repo: "o/r", id: "M-000001", reason: "it's gone" } });
    expect(await within(dialog).findByText("Retired M-000001 for o/r.")).toBeTruthy();
    await vi.waitFor(() => expect(gets().length).toBeGreaterThan(before));
    expect(await screen.findByText("No facts for o/r.")).toBeTruthy();
  });

  it("shows a refusal in the dialog", async () => {
    await show(view([fact("M-000001")]));
    await screen.findByText("M-000001");
    fireEvent.click(within(rowOf("M-000001")).getByRole("button", { name: "Retire M-000001" }));
    const dialog = screen.getByRole("dialog", { name: "Retire M-000001" });
    fireEvent.change(within(dialog).getByLabelText("Why it no longer holds"), { target: { value: "gone" } });
    routes["POST /api/memory/forget"] = { status: 409, body: { error: "no fact M-000001 for o/r" } };
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Retire" })));
    expect(await within(dialog).findByText("Result: no fact M-000001 for o/r")).toBeTruthy();
  });

  it("shows text sessions wrote, and errors, only as text", async () => {
    const retired = fact("M-000002", { text: XSS, retired: { at: "2026-12-06T10:00:00.000Z", by: XSS, reason: XSS } });
    await show(
      view([fact("M-000001", { text: XSS, savedBy: XSS }), retired], {
        repos: [
          { repo: "a/b", error: XSS },
          { repo: "o/r", live: 1, retired: 1 },
        ],
      }),
    );
    await screen.findByText("M-000001");
    expect(document.querySelector("main img")).toBeNull();
    const main = document.querySelector("main") as HTMLElement;
    expect(main.textContent).toContain(`a/b: ${XSS}`);
    expect(rowOf("M-000001").textContent).toContain(XSS);
    expect(rowOf("M-000002").textContent).toContain(`by ${XSS}: ${XSS}`);
    fireEvent.click(within(rowOf("M-000001")).getByRole("button", { name: "Retire M-000001" }));
    const dialog = screen.getByRole("dialog", { name: "Retire M-000001" });
    expect(dialog.textContent).toContain(XSS);
    fireEvent.change(within(dialog).getByLabelText("Why it no longer holds"), { target: { value: "gone" } });
    routes["POST /api/memory/forget"] = { status: 409, body: { error: XSS } };
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Retire" })));
    expect(await within(dialog).findByText(`Result: ${XSS}`)).toBeTruthy();
    expect(document.querySelector("main img")).toBeNull();
  });

  it("shows the view's error as text in an alert", async () => {
    await show({ repos: [], facts: [], error: XSS });
    expect((await screen.findByRole("alert")).textContent).toContain(XSS);
    expect(document.querySelector("main img")).toBeNull();
  });

  it("says when there are no facts yet, when a repo has none, and when a GET fails", async () => {
    await show({ repos: [], facts: [] });
    expect(await screen.findByText("No facts yet. Sessions save them with klyro remember.")).toBeTruthy();
    cleanup();
    await show(view([]));
    expect(await screen.findByText("No facts for o/r.")).toBeTruthy();
    cleanup();
    await show({ status: 500, body: { error: "memory exploded" } });
    expect((await screen.findByRole("alert")).textContent).toContain("memory exploded");
  });
});

describe("owner rulings on the Memory page", () => {
  let get: ReturnType<typeof vi.fn>;
  /** Every call in order, with the passkey prompt as `sign`. */
  const order: string[] = [];

  beforeEach(() => {
    order.length = 0;
    vi.stubGlobal("PublicKeyCredential", { parseCreationOptionsFromJSON: (o: unknown) => o, parseRequestOptionsFromJSON: (o: unknown) => o });
    get = vi.fn(async () => {
      order.push("sign");
      return { toJSON: () => ({ id: "cred" }) };
    });
    Object.defineProperty(navigator, "credentials", { value: { get }, configurable: true });
  });

  afterEach(() => {
    Reflect.deleteProperty(navigator, "credentials");
  });

  const AT = "2026-12-10T12:00:00.000Z";
  const posts = () => calls.filter((c) => c.method === "POST");
  const trace = () => {
    for (const c of posts()) if (!order.includes(c.path)) order.splice(order.length, 0, c.path);
  };

  it("shows the Ruling badge only on rows with ruling, and Make ruling only on the others", async () => {
    await show(view([fact("M-000001", { ruling: { at: AT } }), fact("M-000002", { rulingProblem: "the signature does not verify over this fact" })]));
    await screen.findByText("M-000001");
    expect(within(rowOf("M-000001")).getByText("Ruling")).toBeTruthy();
    expect(within(rowOf("M-000001")).queryByRole("button", { name: "Make ruling M-000001" })).toBeNull();
    expect(within(rowOf("M-000002")).queryByText("Ruling")).toBeNull();
    expect(rowOf("M-000002").textContent).toContain("its signature does not hold");
    expect(within(rowOf("M-000002")).getByRole("button", { name: "Make ruling M-000002" })).toBeTruthy();
  });

  it("Add owner ruling asks for the challenge, shows its content, signs it, then posts it", async () => {
    await show(view([fact("M-000001")]));
    await screen.findByText("M-000001");
    const ruling = { repo: "o/r", id: "M-0000aa", text: "Never skip the guard", at: AT };
    routes["POST /api/memory/ruling/challenge"] = ok({ options: { challenge: "abc" }, ruling });
    routes["POST /api/memory/ruling"] = ok({ id: "M-0000aa", text: "M-0000aa is an owner ruling for o/r." });
    fireEvent.click(screen.getByRole("button", { name: "Add owner ruling" }));
    const dialog = screen.getByRole("dialog", { name: "Owner ruling" });
    fireEvent.change(within(dialog).getByLabelText("The ruling, in one short line"), { target: { value: "Never skip the guard" } });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Next" })));
    expect(await within(dialog).findByText("“Never skip the guard”")).toBeTruthy();
    expect(get).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Sign with passkey" })));
    await vi.waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()).toEqual([
      { method: "POST", path: "/api/memory/ruling/challenge", body: { repo: "o/r", text: "Never skip the guard" } },
      { method: "POST", path: "/api/memory/ruling", body: { ...ruling, assertion: { id: "cred" } } },
    ]);
    expect(get).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("M-0000aa is an owner ruling for o/r.")).toBeTruthy();
  });

  it("Make ruling asks for the fact's challenge, then signs, then posts", async () => {
    await show(view([fact("M-000001")]));
    await screen.findByText("M-000001");
    const ruling = { repo: "o/r", id: "M-000001", text: "Run ./zuke test for M-000001", at: AT };
    routes["POST /api/memory/ruling/challenge"] = ok({ options: { challenge: "abc" }, ruling });
    routes["POST /api/memory/ruling"] = ok({ id: "M-000001", text: "M-000001 is an owner ruling for o/r." });
    await act(async () => fireEvent.click(within(rowOf("M-000001")).getByRole("button", { name: "Make ruling M-000001" })));
    const dialog = await screen.findByRole("dialog", { name: "Owner ruling" });
    expect(posts()).toEqual([{ method: "POST", path: "/api/memory/ruling/challenge", body: { repo: "o/r", text: "Run ./zuke test for M-000001" } }]);
    trace();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Sign with passkey" })));
    await vi.waitFor(() => expect(posts()).toHaveLength(2));
    trace();
    expect(order).toEqual(["/api/memory/ruling/challenge", "sign", "/api/memory/ruling"]);
  });

  it("shows how to enroll a passkey, in the dialog and in the status line, when the server refuses the challenge", async () => {
    const error = "an owner ruling needs a passkey of this page, and none is registered; get a code with `klyro remote enroll`";
    await show(view([fact("M-000001"), fact("M-000002", { ruling: { at: AT } })]));
    await screen.findByText("M-000001");
    routes["POST /api/memory/ruling/challenge"] = { status: 409, body: { error } };
    routes["POST /api/memory/forget/challenge"] = { status: 409, body: { error } };
    await act(async () => fireEvent.click(within(rowOf("M-000001")).getByRole("button", { name: "Make ruling M-000001" })));
    expect((await screen.findByText(error)).getAttribute("role")).toBe("status");
    for (const [button, name, field] of [
      ["Add owner ruling", "Owner ruling", "The ruling, in one short line"],
      ["Retire M-000002", "Retire owner ruling", "Why it no longer holds"],
    ] as const) {
      fireEvent.click(screen.getByRole("button", { name: button }));
      const dialog = screen.getByRole("dialog", { name });
      fireEvent.change(within(dialog).getByLabelText(field), { target: { value: "x" } });
      await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Next" })));
      expect(within(dialog).getByRole("alert").textContent).toBe(error);
      await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" })));
    }
  });

  it("Retire on a ruling asks why, signs the retire challenge, then posts the retirement with it", async () => {
    await show(view([fact("M-000001", { ruling: { at: AT } })]));
    await screen.findByText("M-000001");
    const retire = { repo: "o/r", id: "M-000001", reason: "moved on", at: AT };
    routes["POST /api/memory/forget/challenge"] = ok({ options: { challenge: "abc" }, retire });
    routes["POST /api/memory/forget"] = ok({ command: "klyro forget o/r M-000001 --reason 'moved on'", text: "Retired M-000001 for o/r." });
    fireEvent.click(within(rowOf("M-000001")).getByRole("button", { name: "Retire M-000001" }));
    const dialog = screen.getByRole("dialog", { name: "Retire owner ruling" });
    fireEvent.change(within(dialog).getByLabelText("Why it no longer holds"), { target: { value: "moved on" } });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Next" })));
    await within(dialog).findByText("“moved on”");
    trace();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Sign with passkey" })));
    await vi.waitFor(() => expect(posts()).toHaveLength(2));
    trace();
    expect(order).toEqual(["/api/memory/forget/challenge", "sign", "/api/memory/forget"]);
    expect(posts()[1]).toEqual({ method: "POST", path: "/api/memory/forget", body: { ...retire, assertion: { id: "cred" } } });
  });
});
