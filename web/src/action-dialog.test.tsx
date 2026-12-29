// @vitest-environment happy-dom
// The action dialog's fields, focus and buttons; what each action signs and sends is in actions.test.tsx.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, type ActionSpec, useActions } from "./action-dialog";
import { specs } from "./action-specs";
import { Jobs } from "./views/now/Jobs";
import { fill, optionsOf } from "./test-select";

let posts: Array<{ path: string; body: unknown }> = [];
let answers: Record<string, unknown> = {};

beforeEach(() => {
  posts = [];
  answers = {};
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    if (init.method === "POST") posts.push({ path, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify(answers[path] ?? { command: "klyro x", text: "Done." }), { status: 200 });
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "clipboard");
});

function Opener({ spec }: { spec: ActionSpec }) {
  const { ask } = useActions();
  return (
    <button type="button" onClick={() => ask(spec)}>
      Open
    </button>
  );
}

/** Opens the dialog of `spec` from a focused button. */
async function open(spec: ActionSpec) {
  render(
    <ActionHost remote={false}>
      <Opener spec={spec} />
    </ActionHost>,
  );
  const opener = screen.getByRole("button", { name: "Open" });
  opener.focus();
  await act(async () => fireEvent.click(opener));
  const dialog = within(screen.getByRole("dialog", { name: spec.title }));
  const button = (name: string) => dialog.getByRole<HTMLButtonElement>("button", { name });
  return {
    opener,
    dialog,
    button,
    press: (name: string) => act(async () => fireEvent.click(button(name))),
    type: (label: string, value: string) => fill(dialog.getByLabelText(label), value),
    runs: () => dialog.getByText(/^Runs:/).textContent,
  };
}

describe("after an error", () => {
  it.each([[true, 1], [undefined, 0]])("keeps the fields only for an action that says so (%s)", async (keepsFields, fields) => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "no" }), { status: 409 }));
    const d = await open({ ...TEXT, ...(keepsFields === true ? { keepsFields } : {}) });
    await d.type("Issue", "o/r#1");
    await d.press(TEXT.runLabel);
    expect(d.dialog.getByText(/^Result: /).textContent).toContain("no");
    expect(d.dialog.queryAllByLabelText("Issue")).toHaveLength(fields);
    expect(d.dialog.queryAllByRole("button", { name: TEXT.runLabel })).toHaveLength(fields);
  });
});

const TEXT: ActionSpec = {
  title: "Add a track",
  fields: [{ name: "issue", label: "Issue", type: "text", placeholder: "owner/repo#1" }],
  build: (v) => (typeof v.issue === "string" && v.issue !== "" ? { kind: "track-add", issue: v.issue } : undefined),
  runLabel: "Add track",
};

describe("the fields of the action dialog", () => {
  it("takes a text", async () => {
    const d = await open(TEXT);
    expect(d.dialog.getByPlaceholderText("owner/repo#1")).toBe(document.activeElement);
    expect([d.runs(), d.button("Add track").disabled]).toEqual(["Runs: …", true]);
    d.type("Issue", "o/r#9");
    expect(d.runs()).toBe("Runs: klyro track add o/r#9");
    await d.press("Add track");
    expect(posts).toEqual([{ path: "/api/tracks/add", body: { issue: "o/r#9" } }]);
  });

  it("takes a text of several lines", async () => {
    const d = await open(specs.send("w-1"));
    expect(d.dialog.getByLabelText("Message").tagName).toBe("TEXTAREA");
    expect(d.button("Send").disabled).toBe(true);
    d.type("Message", "Go on");
    expect(d.runs()).toBe("Runs: klyro session send w-1 'Go on'");
    await d.press("Send");
    expect(posts.map((p) => p.body)).toEqual([{ session: "w-1", text: "Go on" }]);
  });

  it("takes a choice, and waits for one while none is picked", async () => {
    const d = await open(specs.setStatus("o/r#2"));
    const options = optionsOf(d.dialog.getByLabelText("Status"));
    expect([options[0]?.label, options[1]?.label, d.button("Set status").disabled]).toEqual(["Choose…", options[1]?.value, true]);
    d.type("Status", "held");
    expect(d.runs()).toBe("Runs: klyro ticket status o/r#2 held");
    await d.press("Set status");
    expect(posts).toEqual([{ path: "/api/tickets/status", body: { issue: "o/r#2", status: "held" } }]);
  });

  it("takes a number, sends it as a number, and nothing while it is empty", async () => {
    const d = await open(specs.choose("w-1"));
    posts = [];
    d.type("Option", "");
    expect([d.runs(), d.button("Choose").disabled]).toEqual(["Runs: …", true]);
    d.type("Option", "3");
    await d.press("Increase Option");
    expect(d.runs()).toBe("Runs: klyro session choose w-1 4");
    await d.press("Choose");
    expect(posts.map((p) => p.body)).toEqual([{ session: "w-1", option: 4 }]);
  });

  it("takes a checkbox", async () => {
    const d = await open(specs.stop("w-1", true));
    fireEvent.click(d.dialog.getByLabelText("Keep the worktree and branch for a later start"));
    expect(d.runs()).toBe("Runs: klyro session stop w-1 --keep-worktree");
    await d.press("Stop session");
    expect(posts.map((p) => p.body)).toEqual([{ session: "w-1", keepWorktree: true, force: false }]);
  });
});

describe("the action dialog", () => {
  it("focuses a number field, not its minus button, and gives the focus back", async () => {
    const d = await open(specs.choose("w-1"));
    expect(document.activeElement).toBe(d.dialog.getByLabelText("Option"));
    await d.press("Cancel");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(d.opener);
  });

  it("focuses the first button where there is no field, and shows the preview before anything runs", async () => {
    answers["/api/jobs/clerk"] = { command: "klyro clerk --dry-run", text: "What it would do.", lines: ["would merge o/r#2"] };
    render(
      <ActionHost remote={false}>
        <Jobs jobs={undefined} />
      </ActionHost>,
    );
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check and merge pull requests" })));
    const dialog = screen.getByRole("dialog");
    expect(document.activeElement).toBe(within(dialog).getAllByRole("button")[0]);
    expect(within(dialog).getByLabelText("Preview").textContent).toContain("would merge o/r#2");
    expect(posts).toEqual([{ path: "/api/jobs/clerk", body: { dryRun: true } }]);
  });

  it("sends nothing on Escape or Cancel", async () => {
    for (const leave of ["Escape", "Cancel"]) {
      const d = await open(specs.stop("w-1", false));
      if (leave === "Cancel") await d.press("Cancel");
      else fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      cleanup();
    }
    expect(posts).toEqual([]);
  });

  it("shows how to attach to a session it started, and copies that command", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    answers["/api/sessions/start"] = { command: "klyro session start manager o/r#1", text: "Started.", session: "m-1" };
    const d = await open(specs.start("manager", "o/r#1"));
    await d.press("Start manager");
    expect(d.dialog.getByText("klyro session attach m-1")).toBeTruthy();
    await d.press("Copy");
    expect(writeText).toHaveBeenCalledWith("klyro session attach m-1");
    expect(d.button("Copied")).toBeTruthy();
  });

  it("says when the browser refuses to copy that command, and has no Copy without a clipboard", async () => {
    answers["/api/sessions/start"] = { command: "klyro session start manager o/r#1", text: "Started.", session: "m-1" };
    Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(async () => Promise.reject(new Error("no"))) }, configurable: true });
    const refused = await open(specs.start("manager", "o/r#1"));
    await refused.press("Start manager");
    await refused.press("Copy");
    expect(refused.dialog.getByText("The browser did not copy it. Select the command and copy it.").getAttribute("role")).toBe("status");
    expect(refused.button("Copy")).toBeTruthy();
    cleanup();
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    const without = await open(specs.start("manager", "o/r#1"));
    await without.press("Start manager");
    expect(without.dialog.getByText("klyro session attach m-1")).toBeTruthy();
    expect(without.dialog.queryByRole("button", { name: "Copy" })).toBeNull();
  });
});
