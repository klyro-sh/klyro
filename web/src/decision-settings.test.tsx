// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DecisionSetting, DecisionViewJson } from "../../src/web/shared";
import { SETTINGS_HELP } from "../../src/web/shared-settings-help";
import { App } from "./App";
import { at, type Call, stubFetch } from "./test-fetch";

let calls: Call[] = [];
let routes: Record<string, unknown> = {};

type State = "open" | "answered" | "past";

function decision(id: string, settings: readonly DecisionSetting[] | undefined, state: State = "open"): DecisionViewJson {
  const answer = { chosen: "yes", note: "", at: "2026-12-14T10:05:00Z", by: "page" };
  return {
    decision: {
      status: state === "open" ? "open" : "answered",
      postedAt: "2026-12-14T10:00:00Z",
      digest: `digest-${id}`,
      posted: {
        id,
        track: "o/r#1",
        session: "clerk",
        question: `Question ${id}?`,
        why: "Because.",
        evidence: [{ fact: "A fact", source: "a.ts:1" }],
        options: [
          { id: "yes", label: "Do it", effect: "It is done.", example: "Done." },
          { id: "no", label: "Leave it", effect: "Nothing.", example: "Nothing." },
        ],
        recommended: "yes",
        recommendedBecause: "It is safe.",
        meanwhile: "I wait.",
        important: false,
      },
      ...(state === "open" ? {} : { answer }),
      ...(state === "past" ? { acted: { chosen: "yes", at: "2026-12-14T10:06:00Z" } } : {}),
    },
    needsSignature: false,
    signOnPage: false,
    signature: { state: "unsigned" },
    settled: state !== "open",
    ...(settings === undefined ? {} : { settings }),
  };
}

beforeEach(() => {
  calls = [];
  routes = { "GET /api/tracks/names": { names: [] }, "GET /api/now": { at: "2026-12-14T10:10:00Z", needsYou: [], tracks: [], sessions: [], health: [] } };
  stubFetch(
    () => routes,
    () => calls,
  );
  Object.defineProperty(Element.prototype, "scrollIntoView", { value: vi.fn(), configurable: true, writable: true });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

const SETTINGS = ".inbox-settings";
const title = (key: string) => SETTINGS_HELP[key]?.title ?? "";
const links = (within_: ParentNode) => [...within_.querySelectorAll<HTMLAnchorElement>(`${SETTINGS} a`)].map((a) => [a.textContent, a.getAttribute("href")]);

/** Opens a decision at its own address; a past one is only in the last 100. */
async function open(view: DecisionViewJson): Promise<HTMLElement> {
  const past = view.decision.acted !== undefined;
  routes["GET /api/decisions"] = { decisions: past ? [] : [view], passkey: true };
  routes["GET /api/decisions?all=1"] = { decisions: [view], passkey: true };
  at(`/inbox?id=${view.decision.posted.id}`);
  render(<App />);
  return (await screen.findByRole("heading", { name: view.decision.posted.question })).closest("article") as HTMLElement;
}

const MERGE: readonly DecisionSetting[] = [{ key: "track.autoMerge", track: "o/r#1" }, { key: "gates.sensitiveExcept" }];

describe("the settings of an open decision", () => {
  it.each(["open", "answered", "past"] as const)("are links by title just before what Klyro checked, outside the options and the answer, while it is %s", async (state) => {
    const item = await open(decision("m", MERGE, state));
    expect(links(item)).toEqual([
      [`${title("track.autoMerge")} (o/r#1)`, "/settings?setting=track.autoMerge&in=o%2Fr%231"],
      [title("gates.sensitiveExcept"), "/settings?setting=gates.sensitiveExcept"],
    ]);
    const block = item.querySelector(SETTINGS) as HTMLElement;
    expect(block.textContent).toContain("These settings can change when Klyro asks this");
    expect(block.parentElement).toBe(item);
    expect(block.closest(".inbox-options, .inbox-answer, [role=status]")).toBeNull();
    expect(block.nextElementSibling?.textContent).toBe("What Klyro checked");
  });

  it("answer nothing when one is followed", async () => {
    const item = await open(decision("m", MERGE));
    await act(async () => void fireEvent.click(within(item).getByRole("link", { name: title("gates.sensitiveExcept") })));
    expect(calls.filter((c) => c.body !== undefined)).toEqual([]);
  });

  it.each([
    ["gates.messagePeople", true],
    ["gates.breakingChanges", true],
    ["gates.acceptResults", false],
    ["gates.upheldFindings", false],
    ["gates.folderTrust", false],
  ])("say for %s whether the gate covers managers only: %s", async (key, managers) => {
    const text = (await open(decision("g", [{ key }]))).querySelector(SETTINGS)?.textContent;
    expect(text).toContain("This setting can change when Klyro asks this");
    expect(text?.includes("a track's managers only")).toBe(managers);
  });

  it.each([
    ["none", undefined],
    ["an empty list", []],
    ["only a key this page has no help for", [{ key: "gates.fromLater" }, { key: "constructor" }]],
  ])("show no line for %s", async (_, settings) => {
    const item = await open(decision("n", settings));
    expect(item.querySelector(SETTINGS)).toBeNull();
    expect(within(item).getByRole("heading", { name: "What Klyro checked" })).toBeTruthy();
  });

  it("leave out a key this page has no help for, and keep the others", async () => {
    expect(links(await open(decision("n", [{ key: "gates.fromLater" }, { key: "gates.folderTrust" }])))).toEqual([[title("gates.folderTrust"), "/settings?setting=gates.folderTrust"]]);
  });

  it("stand in no row of the list", async () => {
    const item = await open(decision("m", MERGE));
    const outside = [...document.querySelectorAll(SETTINGS)].filter((e) => !item.contains(e));
    expect(outside).toEqual([]);
    const rows = document.querySelectorAll(".inbox-list a, .inbox .k-row");
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.textContent).not.toContain(title("gates.sensitiveExcept"));
  });
});
