// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FindingRow, ImproveView } from "../../../../src/web/shared-admin";
import { App } from "../../App";
import { changed } from "../../live";
import { at, type Call, stubFetch } from "../../test-fetch";
import { choose, chosen, optionsOf } from "../../test-select";

configure({ asyncUtilTimeout: 3_000 });

let calls: Call[] = [];
let routes: Record<string, unknown> = {};

beforeEach(() => {
  calls = [];
  routes = { "GET /api/improve/memory-digest": { enabled: true, at: "09:00" } };
  stubFetch(
    () => routes,
    () => calls,
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const AT = "2026-12-23T12:00:00.000Z";
const finding = (id: string, extra: Partial<FindingRow> = {}): FindingRow => ({ id, repo: "o/r", priority: "low", where: "src/a.ts:12", what: `text of ${id}`, seen: 1, firstSeen: AT, lastSeen: AT, tracks: ["o/r#1"], ...extra });
/** N-0, N-1 and so on, in `files` files in turn. */
const many = (count: number, files = 1, extra: Partial<FindingRow> = {}) => Array.from({ length: count }, (_, i) => finding(`N-${i}`, { where: `src/f${i % files}.ts:${i}`, ...extra }));
const view = (findings: readonly FindingRow[], extra: Partial<ImproveView> = {}): ImproveView => ({ enabled: true, friction: [], pending: 0, runs: [], triage: { paused: false, idleRuns: 0, stopAfter: 3 }, findings, ...extra });

const heading = () => screen.getByRole("heading", { level: 3, name: "Small problems noticed" });
const section = () => heading().closest("section") as HTMLElement;
const rows = () => [...section().querySelectorAll<HTMLElement>("li.improve-row")];
const ids = () => rows().map((li) => /^More about (.*)$/.exec(li.querySelector("summary")?.getAttribute("aria-label") ?? "")?.[1]);
const paths = () => [...section().querySelectorAll("h4")].map((h) => h.textContent);
const button = (name: string | RegExp) => within(section()).getByRole("button", { name });
const showMore = () => within(section()).queryByRole("button", { name: /^Show more/ });
const select = (name: string) => within(section()).getByLabelText(name);
const search = () => select("Search the problems") as HTMLInputElement;
const type = (value: string) => fireEvent.change(search(), { target: { value } });
const status = () => within(section()).queryByRole("status");
const moreOf = (id: string) => section().querySelector(`summary[aria-label="More about ${id}"]`)?.parentElement as HTMLDetailsElement;

async function show(findings: readonly FindingRow[], extra?: Partial<ImproveView>) {
  routes["GET /api/improve"] = view(findings, extra);
  at("/system?tab=improve");
  render(<App />);
  await screen.findByRole("heading", { level: 3, name: "Small problems noticed" });
}
async function readAgain(findings: readonly FindingRow[], extra?: Partial<ImproveView>) {
  routes["GET /api/improve"] = view(findings, extra);
  const reads = () => calls.filter((c) => c.path === "/api/improve").length;
  const before = reads();
  await act(async () => changed());
  await waitFor(() => expect(reads()).toBe(before + 1));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
}

describe("the list", () => {
  it("shows 10 of 200, then 20 more a press with the focus on the first new one, until none are left", async () => {
    await show(many(200, 60));
    expect(rows()).toHaveLength(10);
    expect(section().textContent).toContain("200 open: 200 low");
    for (const [before, after] of [[10, 30], [30, 50]] as const) {
      fireEvent.click(button(`Show more (${200 - before} left)`));
      expect(rows()).toHaveLength(after);
      expect(document.activeElement).toBe(rows()[before]);
    }
    for (let shown = 50; shown < 190; shown += 20) fireEvent.click(button(/^Show more/));
    // The last press takes its own button away while it has the focus.
    button("Show more (10 left)").focus();
    fireEvent.click(button("Show more (10 left)"));
    expect(rows()).toHaveLength(200);
    expect(new Set(ids()).size).toBe(200);
    expect(document.activeElement).toBe(rows()[190]);
    expect(showMore()).toBeNull();
  });

  it("has no button and no filter with 10", async () => {
    await show(many(10));
    expect(rows()).toHaveLength(10);
    expect(showMore()).toBeNull();
    expect(section().querySelector(".improve-filters")).toBeNull();
    expect(status()).toBeNull();
  });

  it("goes on with a cut group under the same heading", async () => {
    await show([...many(8), ...many(6).map((f) => ({ ...f, id: `M-${f.id}`, where: "src/z.ts" }))]);
    expect(paths()).toEqual(["src/f0.ts", "src/z.ts"]);
    const list = within(section()).getByRole("list", { name: "src/z.ts" });
    expect(list.children).toHaveLength(2);
    fireEvent.click(button("Show more (4 left)"));
    expect(paths()).toEqual(["src/f0.ts", "src/z.ts"]);
    expect(within(section()).getByRole("list", { name: "src/z.ts" })).toBe(list);
    expect(list.children).toHaveLength(6);
    expect(document.activeElement).toBe(list.children[2]);
  });

  it("names the repo in a heading only with several repos, and groups a file with and without a line", async () => {
    await show([finding("A", { where: "src/a.ts" }), finding("B", { repo: "o/s", where: "src/a.ts" }), finding("C")]);
    expect(paths()).toEqual(["src/a.ts in o/r", "src/a.ts in o/s"]);
    expect(ids()).toEqual(["A", "C", "B"]);
    await readAgain([finding("A", { where: "src/a.ts" }), finding("C")]);
    expect(paths()).toEqual(["src/a.ts"]);
  });

  it("does not move the focus when a read brings rows", async () => {
    await show(many(12));
    fireEvent.click(button("Show more (2 left)"));
    const summary = moreOf("N-3").querySelector("summary") as HTMLElement;
    summary.focus();
    await readAgain([finding("X", { where: "src/f0.ts" }), ...many(12)]);
    expect(rows()).toHaveLength(13);
    expect(document.activeElement).toBe(summary);
  });
});

describe("the filters", () => {
  const two = [...many(12), ...many(3).map((f) => ({ ...f, id: `S-${f.id}`, repo: "o/s", priority: "unrated" }))];

  it("show what matches with its count, start again at 10, and Clear the filters brings all back", async () => {
    await show(two);
    expect(status()?.textContent).toBe("");
    expect(optionsOf(select("Repo")).map((o) => o.label)).toEqual(["All repos (15)", "o/r (12)", "o/s (3)"]);
    expect(optionsOf(select("Priority")).map((o) => o.label)).toEqual(["All priorities (15)", "Low (12)", "Not rated (3)"]);
    fireEvent.click(button("Show more (5 left)"));
    expect(rows()).toHaveLength(15);
    choose(select("Repo"), "o/r");
    expect(status()?.textContent).toBe("12 of 15 problems");
    expect(rows()).toHaveLength(10);
    expect(ids().every((id) => id?.startsWith("N-"))).toBe(true);
    expect(button("Show more (2 left)")).toBeTruthy();
    const said = status()?.firstElementChild;
    choose(select("Priority"), "low");
    expect(status()?.textContent).toBe("12 of 15 problems");
    expect(status()?.firstElementChild).not.toBe(said);
    type("nowhere");
    expect(status()?.textContent).toBe("0 of 15 problems");
    expect(rows()).toHaveLength(0);
    expect(within(section()).getByText("Nothing matches these filters.")).toBeTruthy();
    fireEvent.click(button("Clear the filters"));
    expect(document.activeElement).toBe(select("Repo"));
    expect([chosen(select("Repo")), chosen(select("Priority")), search().value, status()?.textContent]).toEqual(["", "", "", ""]);
    expect(rows()).toHaveLength(10);
  });

  it("have no Repo with one repo, unless another one is chosen", async () => {
    await show(two);
    choose(select("Repo"), "o/s");
    await readAgain(many(12));
    expect(optionsOf(select("Repo")).map((o) => o.label)).toEqual(["All repos (12)", "o/r (12)", "o/s (0)"]);
    expect(rows()).toHaveLength(0);
    choose(select("Repo"), "");
    expect(within(section()).queryByLabelText("Repo")).toBeNull();
    // The dropdown went with the choice, so the next filter has the focus.
    expect(document.activeElement).toBe(select("Priority"));
  });

  it("stay with the number shown and an open More when a read brings one more", async () => {
    await show(two);
    choose(select("Repo"), "o/r");
    fireEvent.click(button("Show more (2 left)"));
    const more = moreOf("N-11");
    more.open = true;
    await readAgain([...two, finding("N-12", { where: "src/f0.ts" })]);
    expect(chosen(select("Repo"))).toBe("o/r");
    expect(status()?.textContent).toBe("13 of 16 problems");
    expect(rows()).toHaveLength(13);
    expect(moreOf("N-11")).toBe(more);
    expect(more.open).toBe(true);
  });

  it("stay with fewer findings left, and give the focus on a clear and keep it on a search emptied by hand", async () => {
    await show(many(11));
    type("nowhere");
    await readAgain(many(9));
    expect(status()?.textContent).toBe("0 of 9 problems");
    fireEvent.click(button("Clear the filters"));
    expect(document.activeElement).toBe(select("Priority"));
    search().focus();
    type("N-3");
    expect(rows()).toHaveLength(1);
    type("");
    expect(rows()).toHaveLength(9);
    expect(document.activeElement).toBe(search());
  });

  it("are kept while there is no open finding or no findings.json to read, and gone after the tab was left", async () => {
    await show(two);
    choose(select("Repo"), "o/s");
    await readAgain([]);
    expect(within(section()).getByText("No open findings.")).toBeTruthy();
    expect(section().querySelector(".improve-filters")).toBeNull();
    await readAgain([], { findingsError: "findings.json: not valid JSON" });
    expect(within(section()).getByText("findings.json: not valid JSON")).toBeTruthy();
    expect(within(section()).queryByText("No open findings.")).toBeNull();
    expect(section().querySelector(".improve-filters")).toBeNull();
    await readAgain(two);
    expect(chosen(select("Repo"))).toBe("o/s");
    expect(rows()).toHaveLength(3);
    fireEvent.click(screen.getByRole("tab", { name: "Activity" }));
    fireEvent.click(screen.getByRole("tab", { name: "Improve" }));
    await screen.findByRole("heading", { level: 3, name: "Small problems noticed" });
    expect(chosen(select("Repo"))).toBe("");
    expect(rows()).toHaveLength(10);
  });
});

describe("the dialogs", () => {
  /** Dismisses a finding through its dialog; the page then reads `left`. */
  async function dismiss(id: string, left: readonly FindingRow[]) {
    const opener = button(`Dismiss: ${id}`);
    opener.focus();
    fireEvent.click(opener);
    const dialog = screen.getByRole("dialog", { name: `Dismiss ${id}` });
    fireEvent.change(within(dialog).getByLabelText("Why it needs no work"), { target: { value: "fixed" } });
    routes["POST /api/findings/dismiss"] = { command: "klyro finding dismiss", text: `Dismissed ${id}.` };
    routes["GET /api/improve"] = view(left);
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Dismiss" })));
    await waitFor(() => expect(ids()).not.toContain(id));
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  }

  it("take a finding off the list and its counts, with the focus on the one in its place, else the last, else the heading", async () => {
    const all = many(12);
    const without = (...gone: string[]) => all.filter((f) => !gone.includes(f.id));
    await show(all);
    choose(select("Priority"), "low");
    await dismiss("N-4", without("N-4"));
    expect(section().textContent).toContain("11 open: 11 low");
    expect(optionsOf(select("Priority"))[1]?.label).toBe("Low (11)");
    expect(status()?.textContent).toBe("11 of 11 problems");
    expect(ids()[4]).toBe("N-5");
    expect(document.activeElement).toBe(rows()[4]);
    const two = all.slice(0, 2);
    await readAgain(two);
    await dismiss("N-1", two.slice(0, 1));
    expect(document.activeElement).toBe(rows()[0]);
    await dismiss("N-0", []);
    expect(document.activeElement).toBe(heading());
  });

  it("do so for a finding made a ticket", async () => {
    await show(many(3));
    button("Make a ticket: N-0").focus();
    fireEvent.click(button("Make a ticket: N-0"));
    const dialog = screen.getByRole("dialog", { name: "Make a ticket from N-0" });
    routes["POST /api/findings/promote"] = { command: "klyro finding promote", text: "Opened o/r#9." };
    routes["GET /api/improve"] = view(many(3).slice(1));
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Make a ticket" })));
    await waitFor(() => expect(ids()).toEqual(["N-1", "N-2"]));
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(document.activeElement).toBe(rows()[0]);
    expect(section().textContent).toContain("2 open: 2 low");
  });

  it("quote the text of their own finding, first", async () => {
    await show(many(3));
    for (const [name, title] of [["Make a ticket: N-1", "Make a ticket from N-1"], ["Dismiss: N-2", "Dismiss N-2"]] as const) {
      fireEvent.click(button(name));
      const dialog = screen.getByRole("dialog", { name: title });
      expect(dialog.querySelector("p")?.textContent).toBe(`The finding: "text of ${name.slice(-3)}"`);
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    }
  });
});

it("shows markup in a text, a path and a repo as text, everywhere they stand", async () => {
  const bad = "<img src=x onerror=alert(1)>";
  await show([finding("N-x", { what: bad, where: `${bad}:3`, repo: bad }), ...many(10)]);
  const row = rows()[0] as HTMLElement;
  expect(row.querySelector("p")?.textContent).toBe(bad);
  expect(paths()[0]).toBe(`${bad} in ${bad}`);
  expect([...moreOf("N-x").querySelectorAll("dd")].slice(1, 3).map((d) => d.textContent)).toEqual([`${bad}:3`, bad]);
  expect(optionsOf(select("Repo")).map((o) => o.label)).toContain(`${bad} (1)`);
  for (const name of ["Make a ticket: N-x", "Dismiss: N-x"]) {
    fireEvent.click(button(name));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(`The finding: "${bad}"`)).toBeTruthy();
    expect(dialog.querySelector("img")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  }
  expect(section().querySelector("img")).toBeNull();
});
