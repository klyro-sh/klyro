// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemoryFactRow, MemoryView } from "../../src/web/shared-admin";
import { App } from "./App";
import { dayOf, fullDay } from "./day";
import { factLine } from "./views/Memory";

configure({ asyncUtilTimeout: 3_000 });

interface Call {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
}

/** Each route's answer: a body, or a status with its body. */
type Answer = { readonly status: number; readonly body: unknown; readonly after?: Promise<void> };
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
    await answer.after;
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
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
const rowOf = (id: string) => screen.getByText(id).closest("li") as HTMLElement;
const groups = () => [...document.querySelectorAll("main h2")].map((h) => h.textContent);
const idsIn = (group: string) => within(screen.getByRole("list", { name: group })).getAllByRole("listitem").map((li) => li.querySelector("dd code")?.textContent);
const search = () => screen.getByLabelText<HTMLInputElement>("Search facts");
const type = (text: string) => fireEvent.change(search(), { target: { value: text } });
const enter = () => act(async () => void fireEvent.submit(search().form as HTMLFormElement));
const addButton = () => screen.getByRole<HTMLButtonElement>("button", { name: "Add a ruling" });
const hiddenStatus = () => document.querySelector('main .k-sr-only[role="status"]')?.textContent;
/** An answer that arrives only once `open` is called. */
function gate(answer: Answer): { answer: Answer; open: () => Promise<void> } {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { answer: { ...answer, after: promise }, open: () => act(async () => resolve()) };
}

describe("the Memory page", () => {
  it("keeps a fact's id, dates, sessions and counts in its closed Details, for a live fact, a ruling and a retired one", async () => {
    const recalled = { count: 4, at: "2026-12-07T10:00:00.000Z" };
    await show(
      view([
        fact("M-000001", { recalled }),
        fact("M-000002", { recalled, ruling: { at: "2026-12-10T12:00:00.000Z" } }),
        fact("M-000003", { recalled, retired: { at: "2026-12-06T10:00:00.000Z", by: "m1", reason: "gone" } }),
        fact("M-000004"),
      ]),
    );
    await screen.findByText("M-000001");
    for (const id of ["M-000001", "M-000002", "M-000003", "M-000004"]) {
      const row = rowOf(id);
      expect(row.querySelector("p")?.textContent).toBe(`Run ./zuke test for ${id}`);
      const details = row.querySelector("details") as HTMLDetailsElement;
      expect(details.open).toBe(false);
      expect(details.querySelector("summary")?.getAttribute("aria-label")).toBe(`Details of ${id}`);
      expect([...details.querySelectorAll("dl > div")].map((f) => [f.querySelector("dt")?.textContent, f.querySelector("dd")?.textContent])).toEqual([
        ["Id", id],
        ["Saved", `${fullDay("2026-12-01T10:00:00.000Z")}, by w1`],
        ["Last seen", `${fullDay("2026-12-05T10:00:00.000Z")}, by w2`],
        ["Seen", "3 times"],
        ["Recalled", id === "M-000004" ? "never" : `4 times, last on ${fullDay(recalled.at)}`],
      ]);
    }
  });

  it("puts rulings, saved facts and retired ones in groups, each in the server's order", async () => {
    const live = [
      fact("M-000009", { ruling: { at: "2026-12-10T12:00:00.000Z" } }),
      fact("M-000005"),
      fact("M-000007", { rulingProblem: "the signature does not verify over this fact" }),
      fact("M-000001"),
    ];
    await show(view(live));
    await screen.findByText("M-000001");
    expect(groups()).toEqual(["Your rulings", "Saved by sessions"]);
    expect(idsIn("Your rulings")).toEqual(["M-000009"]);
    expect(idsIn("Saved by sessions")).toEqual(["M-000005", "M-000007", "M-000001"]);
    routes["GET /api/memory?repo=o%2Fr&all=1"] = ok(view([...live, fact("M-000002", { retired: { at: "2026-12-06T10:00:00.000Z", by: "m1", reason: "gone" } })]));
    await act(async () => fireEvent.click(screen.getByLabelText("Retired")));
    await screen.findByText("M-000002");
    expect(groups()).toEqual(["Your rulings", "Saved by sessions", "Retired"]);
    expect(idsIn("Retired")).toEqual(["M-000002"]);
  });

  it("asks for the repo and words picked", async () => {
    await show(view([fact("M-000001")]));
    await screen.findByText("M-000001");
    routes["GET /api/memory?repo=a%2Fb"] = ok(view([fact("M-00000a")], { repo: "a/b" }));
    await act(async () => fireEvent.change(screen.getByLabelText("Repo"), { target: { value: "a/b" } }));
    expect(await screen.findByText("M-00000a")).toBeTruthy();
    expect(gets()).toContain("/api/memory?repo=a%2Fb");
    routes["GET /api/memory?repo=a%2Fb&words=zuke+test"] = ok(view([], { repo: "a/b" }));
    type(" zuke test ");
    await enter();
    expect(await screen.findAllByText("No fact matches that. Try fewer words.")).toHaveLength(2);
    expect(gets().at(-1)).toBe("/api/memory?repo=a%2Fb&words=zuke+test");
  });

  it("asks for the shown repo when the owner filters before picking one", async () => {
    await show(view([fact("M-000001")]));
    await screen.findByText("M-000001");
    routes["GET /api/memory?repo=o%2Fr&words=run"] = ok(view([fact("M-000001")]));
    type("run");
    await enter();
    expect(gets().at(-1)).toBe("/api/memory?repo=o%2Fr&words=run");
  });

  it("keeps the words typed but not yet filtered when the owner picks another repo or shows retired facts", async () => {
    await show(view([fact("M-000001")], { repos: [{ repo: "o/r", live: 1, retired: 0 }, { repo: "a/b", live: 1, retired: 0 }] }));
    await screen.findByText("M-000001");
    type(" run ");
    routes["GET /api/memory?repo=a%2Fb&words=run"] = ok(view([], { repo: "a/b" }));
    await act(async () => fireEvent.change(screen.getByLabelText("Repo"), { target: { value: "a/b" } }));
    expect(gets().at(-1)).toBe("/api/memory?repo=a%2Fb&words=run");
    type("zuke");
    routes["GET /api/memory?repo=a%2Fb&words=zuke&all=1"] = ok(view([], { repo: "a/b" }));
    await act(async () => fireEvent.click(screen.getByLabelText("Retired")));
    expect(gets().at(-1)).toBe("/api/memory?repo=a%2Fb&words=zuke&all=1");
  });

  it("shows retired facts with when, by whom and why, and no Retire button", async () => {
    const retired = fact("M-000002", { retired: { at: "2026-12-06T10:00:00.000Z", by: "m1", reason: "moved to vitest" } });
    await show(view([fact("M-000001")]));
    await screen.findByText("M-000001");
    routes["GET /api/memory?repo=o%2Fr&all=1"] = ok(view([retired, fact("M-000001")]));
    await act(async () => fireEvent.click(screen.getByLabelText("Retired")));
    await screen.findByText("M-000002");
    const row = rowOf("M-000002");
    expect(row.textContent).toContain(`Retired ${dayOf("2026-12-06T10:00:00.000Z", new Date())} by m1: moved to vitest`);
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

  it("shows a refused repo's reason as text in an alert, with no group and no Add a ruling", async () => {
    await show(view([], { error: XSS }));
    expect((await screen.findByRole("alert")).textContent).toContain(XSS);
    expect(groups()).toEqual([]);
    expect(screen.queryByRole("button", { name: "Add a ruling" })).toBeNull();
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
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("memory exploded");
    routes["GET /api/memory"] = ok(view([fact("M-000001")]));
    await act(async () => fireEvent.click(within(alert).getByRole("button", { name: "Try again" })));
    expect(await screen.findByText("M-000001")).toBeTruthy();
  });

  it("asks once, 300 ms after the last key, or at once on Enter, and says the result to a screen reader", async () => {
    await show(view([fact("M-000001")]));
    await screen.findByText("M-000001");
    expect(hiddenStatus()).toBe("");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
    routes["GET /api/memory?repo=o%2Fr&words=semgrep"] = ok(view([fact("M-000001"), fact("M-000002")]));
    const before = gets().length;
    for (const text of ["s", "sem", "semgrep"]) {
      type(text);
      await wait(200);
    }
    await wait(99);
    expect(gets()).toHaveLength(before);
    await wait(1);
    expect(gets().slice(before)).toEqual(["/api/memory?repo=o%2Fr&words=semgrep"]);
    expect(hiddenStatus()).toBe("2 facts");
    // The same words again, with a space more: nothing is sent.
    type("semgrep ");
    await wait(300);
    await enter();
    expect(gets()).toHaveLength(before + 1);
    routes["GET /api/memory?repo=o%2Fr&words=none"] = ok(view([]));
    type("none");
    await enter();
    expect(gets().slice(before + 1)).toEqual(["/api/memory?repo=o%2Fr&words=none"]);
    expect(hiddenStatus()).toBe("No fact matches that. Try fewer words.");
    await wait(300);
    expect(gets()).toHaveLength(before + 2);
    routes["GET /api/memory?repo=o%2Fr&words=one"] = ok(view([fact("M-000001")]));
    type("one");
    await enter();
    expect(hiddenStatus()).toBe("One fact");
  });

  it("keeps the last list until the answer, and drops an older answer that arrives after a newer one", async () => {
    await show(view([fact("M-000001")]));
    await screen.findByText("M-000001");
    const slow = gate(ok(view([fact("M-00000a")])));
    const fast = gate(ok(view([fact("M-00000b")])));
    routes["GET /api/memory?repo=o%2Fr&words=sem"] = slow.answer;
    routes["GET /api/memory?repo=o%2Fr&words=semgrep"] = fast.answer;
    search().focus();
    type("sem");
    await enter();
    type("semgrep");
    await enter();
    expect(screen.getByText("M-000001")).toBeTruthy();
    expect(document.activeElement).toBe(search());
    expect(search().value).toBe("semgrep");
    await fast.open();
    expect(await screen.findByText("M-00000b")).toBeTruthy();
    await slow.open();
    expect(screen.getByText("M-00000b")).toBeTruthy();
    expect(screen.queryByText("M-00000a")).toBeNull();
  });

  it("disables what acts on the old list between picking a repo and its answer", async () => {
    await show(view([fact("M-000001")]));
    await screen.findByText("M-000001");
    const other = gate(ok(view([fact("M-00000a")], { repo: "a/b" })));
    routes["GET /api/memory?repo=a%2Fb"] = other.answer;
    const disabled = () => ["Add a ruling", /^Make ruling/, /^Retire M/].map((name) => screen.getByRole<HTMLButtonElement>("button", { name }).disabled);
    expect(disabled()).toEqual([false, false, false]);
    await act(async () => fireEvent.change(screen.getByLabelText("Repo"), { target: { value: "a/b" } }));
    expect(screen.getByLabelText<HTMLSelectElement>("Repo").value).toBe("a/b");
    expect(screen.getByText("M-000001")).toBeTruthy();
    expect(disabled()).toEqual([true, true, true]);
    await other.open();
    await screen.findByText("M-00000a");
    expect(disabled()).toEqual([false, false, false]);
  });
});

describe("a fact's quiet line and its day", () => {
  const now = new Date("2026-12-23T12:00:00.000Z");
  const place = { locale: "en-GB", timeZone: "UTC" };

  it("says when a fact was signed, saved or retired, and how often it was seen", () => {
    const at = "2026-12-18T10:00:00.000Z";
    expect(factLine(fact("M-1", { ruling: { at }, seen: 1 }), now, place)).toBe("Signed 18 December, seen once");
    expect(factLine(fact("M-1", { savedAt: at, seen: 1 }), now, place)).toBe("Saved 18 December, seen once");
    expect(factLine(fact("M-1", { savedAt: at, seen: 2 }), now, place)).toBe("Saved 18 December, seen twice");
    expect(factLine(fact("M-1", { savedAt: now.toISOString(), seen: 3 }), now, place)).toBe("Saved today, seen 3 times");
    expect(factLine(fact("M-1", { retired: { at: "2026-12-22T10:00:00.000Z", by: "m1", reason: "moved on" } }), now, place)).toBe("Retired yesterday by m1: moved on");
  });

  it("names the day in the given language and time zone", () => {
    expect(dayOf("2026-12-23T00:00:00.000Z", now, place)).toBe("today");
    expect(dayOf("2026-12-22T23:59:00.000Z", now, place)).toBe("yesterday");
    expect(dayOf("2026-12-18T10:00:00.000Z", now, place)).toBe("18 December");
    expect(dayOf("2026-12-18T10:00:00.000Z", now, { ...place, locale: "de" })).toBe("18. Dezember");
    expect(dayOf("2025-12-18T10:00:00.000Z", now, place)).toBe("18 December 2025");
    // 23:30 UTC on the 22nd is already the 23rd in Sofia, and still the 22nd in New York.
    expect(dayOf("2026-12-22T23:30:00.000Z", now, { locale: "en-GB", timeZone: "Europe/Sofia" })).toBe("today");
    expect(dayOf("2026-12-22T23:30:00.000Z", now, { locale: "en-GB", timeZone: "America/New_York" })).toBe("yesterday");
    // New Year's Eve is yesterday on the 1st, and has its year on the 2nd.
    expect(dayOf("2026-12-31T10:00:00.000Z", new Date("2027-01-01T10:00:00.000Z"), place)).toBe("yesterday");
    expect(dayOf("2026-12-31T10:00:00.000Z", new Date("2027-01-02T10:00:00.000Z"), place)).toBe("31 December 2026");
    expect(fullDay("2026-12-22T23:30:00.000Z", { locale: "en-GB", timeZone: "Europe/Sofia" })).toBe("23 December 2026");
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

  it("groups a fact as a ruling only by the server's ruling field, and shows Make ruling only on the others", async () => {
    await show(view([fact("M-000001", { ruling: { at: AT } }), fact("M-000002", { rulingProblem: "the signature does not verify over this fact" })]));
    await screen.findByText("M-000001");
    expect(idsIn("Your rulings")).toEqual(["M-000001"]);
    expect(within(rowOf("M-000001")).queryByRole("button", { name: "Make ruling M-000001" })).toBeNull();
    expect(idsIn("Saved by sessions")).toEqual(["M-000002"]);
    expect(rowOf("M-000002").textContent).toContain("its signature does not hold");
    expect(within(rowOf("M-000002")).getByRole("button", { name: "Make ruling M-000002" })).toBeTruthy();
  });

  const FIELD = "The ruling, in one short line";
  const field = () => screen.getByLabelText<HTMLInputElement>(FIELD);
  const openForm = (text: string) => {
    fireEvent.click(addButton());
    fireEvent.change(field(), { target: { value: text } });
  };
  const next = () => act(async () => fireEvent.click(screen.getByRole("button", { name: "Next" })));
  const press = (dialog: HTMLElement, name: string) => act(async () => fireEvent.click(within(dialog).getByRole("button", { name })));
  const ruling = { repo: "o/r", id: "M-0000aa", text: "Never skip the guard", at: AT };

  it("Add a ruling opens a form; Next asks for the challenge, the dialog shows its content, signs it, then posts it", async () => {
    await show(view([fact("M-000001")]));
    await screen.findByText("M-000001");
    routes["POST /api/memory/ruling/challenge"] = ok({ options: { challenge: "abc" }, ruling });
    routes["POST /api/memory/ruling"] = ok({ id: "M-0000aa", text: "M-0000aa is an owner ruling for o/r." });
    expect(addButton().getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(addButton());
    expect(addButton().getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(field());
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.change(field(), { target: { value: "  " } });
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Next" }).disabled).toBe(true);
    fireEvent.change(field(), { target: { value: " never skip the guard " } });
    await next();
    const dialog = await screen.findByRole("dialog", { name: "Owner ruling" });
    // What the server answered, not what was typed: that is what the passkey signs.
    for (const part of ["“Never skip the guard”", "M-0000aa", AT]) expect(dialog.textContent).toContain(part);
    expect(get).not.toHaveBeenCalled();
    await press(dialog, "Sign with passkey");
    await vi.waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()).toEqual([
      { method: "POST", path: "/api/memory/ruling/challenge", body: { repo: "o/r", text: "never skip the guard" } },
      { method: "POST", path: "/api/memory/ruling", body: { ...ruling, assertion: { id: "cred" } } },
    ]);
    expect(get).toHaveBeenCalledTimes(1);
    expect((await screen.findByText("M-0000aa is an owner ruling for o/r.")).getAttribute("role")).toBe("status");
    expect(screen.queryByLabelText(FIELD)).toBeNull();
    expect(document.activeElement).toBe(addButton());
  });

  it("closes the form with Cancel or the button, and gives the focus to Add a ruling", async () => {
    await show(view([fact("M-000001")]));
    await screen.findByText("M-000001");
    for (const close of [() => screen.getByRole("button", { name: "Cancel" }), addButton]) {
      openForm("x");
      fireEvent.click(close());
      expect(screen.queryByLabelText(FIELD)).toBeNull();
      expect(document.activeElement).toBe(addButton());
    }
    expect(posts()).toEqual([]);
  });

  it("cancelling the dialog sends nothing, keeps the text and gives the focus to the field", async () => {
    await show(view([fact("M-000001")]));
    await screen.findByText("M-000001");
    routes["POST /api/memory/ruling/challenge"] = ok({ options: { challenge: "abc" }, ruling });
    openForm("Never skip the guard");
    await next();
    await press(await screen.findByRole("dialog", { name: "Owner ruling" }), "Cancel");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(posts()).toHaveLength(1);
    expect(get).not.toHaveBeenCalled();
    expect(field().value).toBe("Never skip the guard");
    expect(document.activeElement).toBe(field());
  });

  it("closes the form when another repo is picked, and then posts the new repo", async () => {
    await show(view([fact("M-000001")]));
    await screen.findByText("M-000001");
    routes["GET /api/memory?repo=a%2Fb"] = ok(view([fact("M-00000a")], { repo: "a/b" }));
    routes["POST /api/memory/ruling/challenge"] = ok({ options: { challenge: "abc" }, ruling: { ...ruling, repo: "a/b" } });
    openForm("for o/r");
    await act(async () => fireEvent.change(screen.getByLabelText("Repo"), { target: { value: "a/b" } }));
    await screen.findByText("M-00000a");
    expect(screen.queryByLabelText(FIELD)).toBeNull();
    openForm("for a/b");
    await next();
    expect(posts().map((c) => c.body)).toEqual([{ repo: "a/b", text: "for a/b" }]);
  });

  it("drops a challenge that is answered after the form closed or the repo changed", async () => {
    await show(view([fact("M-000001")]));
    await screen.findByText("M-000001");
    routes["GET /api/memory?repo=a%2Fb"] = ok(view([fact("M-00000a")], { repo: "a/b" }));
    const pickOther = () => act(async () => fireEvent.change(screen.getByLabelText("Repo"), { target: { value: "a/b" } }));
    const makeRuling = () => act(async () => fireEvent.click(screen.getByRole("button", { name: "Make ruling M-000001" })));
    const thereAndBack = async () => {
      await pickOther();
      await act(async () => fireEvent.change(screen.getByLabelText("Repo"), { target: { value: "o/r" } }));
      await screen.findByText("M-000001");
    };
    // Opened again: the answer belongs to the form that closed, not to the new one.
    const reopen = async () => {
      fireEvent.click(addButton());
      fireEvent.click(addButton());
    };
    const viaForm = async () => {
      openForm("Never skip the guard");
      await next();
      expect(screen.getByRole("button", { name: "Next" }).getAttribute("aria-busy")).toBe("true");
    };
    for (const [ask, leave] of [
      [viaForm, pickOther],
      [makeRuling, pickOther],
      [makeRuling, thereAndBack],
      [viaForm, reopen],
    ] as const) {
      routes["GET /api/memory?repo=o%2Fr"] = ok(view([fact("M-000001")]));
      await act(async () => fireEvent.change(screen.getByLabelText("Repo"), { target: { value: "o/r" } }));
      await screen.findByText("M-000001");
      const late = gate(ok({ options: { challenge: "abc" }, ruling }));
      routes["POST /api/memory/ruling/challenge"] = late.answer;
      const sent = posts().length;
      await ask();
      expect(posts()).toHaveLength(sent + 1);
      await leave();
      await late.open();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(get).not.toHaveBeenCalled();
    }
  });

  it("Make ruling asks for the fact's challenge, then signs, then posts", async () => {
    await show(view([fact("M-000001")]));
    await screen.findByText("M-000001");
    routes["POST /api/memory/ruling/challenge"] = ok({ options: { challenge: "abc" }, ruling: { repo: "o/r", id: "M-000001", text: "Run ./zuke test for M-000001", at: AT } });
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

  it("shows how to enroll a passkey, in the form, the dialog and the status line, when the server refuses the challenge", async () => {
    const error = "an owner ruling needs a passkey of this page, and none is registered; get a code with `klyro remote enroll`";
    await show(view([fact("M-000001"), fact("M-000002", { ruling: { at: AT } })]));
    await screen.findByText("M-000001");
    routes["POST /api/memory/ruling/challenge"] = { status: 409, body: { error } };
    routes["POST /api/memory/forget/challenge"] = { status: 409, body: { error } };
    await act(async () => fireEvent.click(within(rowOf("M-000001")).getByRole("button", { name: "Make ruling M-000001" })));
    expect((await screen.findByText(error)).getAttribute("role")).toBe("status");
    openForm("x");
    await next();
    expect(screen.getByRole("alert").textContent).toBe(error);
    expect(field().value).toBe("x");
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Retire M-000002" }));
    const dialog = screen.getByRole("dialog", { name: "Retire owner ruling" });
    fireEvent.change(within(dialog).getByLabelText("Why it no longer holds"), { target: { value: "x" } });
    await press(dialog, "Next");
    expect(within(dialog).getByRole("alert").textContent).toBe(error);
    expect(get).not.toHaveBeenCalled();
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
