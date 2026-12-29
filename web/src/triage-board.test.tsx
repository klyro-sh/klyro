// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
// The triage's pull requests on the Board (klyro-sh/klyro#847), wide and on a phone.
import { act, cleanup, configure, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NowView, TrackBoard, TriagePull } from "../../src/web/shared";
import { App } from "./App";
import { changed } from "./live";
import { at, type Call, stubFetch } from "./test-fetch";
import { stubWidth } from "./test-media";
import { choose } from "./test-select";

configure({ asyncUtilTimeout: 3_000 });

const ABOUT = "Klyro's own fixes, on no track";
const NO_TRACKS = "No tracks yet. Add a parent issue to run it as a track.";
const track = (n: number): TrackBoard => ({
  ref: `o/r#${n}`,
  title: `Track ${n}`,
  url: `https://github.com/o/r/issues/${n}`,
  paused: false,
  requireSignature: false,
  fresh: true,
  columns: { new: [], ready: [], working: [], review: [], held: [], done: [{ ref: `o/r#${n}0`, title: "Done", url: "https://github.com/o/r/issues/10", askBeforeMerge: false, blocked: false, urgent: false }] },
});
const pull = (n: number, extra: Partial<TriagePull> = {}): TriagePull => ({ ref: `o/k#${n}`, url: `https://github.com/o/k/pull/${n}`, title: `Fix ${n}`, standing: "ready", ...extra });
const view = (tracks: readonly TrackBoard[], triage?: NowView["triage"]): NowView => ({ at: "2026-12-10T12:00:00Z", needsYou: [], tracks, sessions: [], health: [], ...(triage !== undefined ? { triage } : {}) });

let calls: Call[];
let routes: Record<string, unknown>;

beforeEach(() => {
  calls = [];
  routes = { "GET /api/tracks/names": { names: [] } };
  stubFetch(
    () => routes,
    () => calls,
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function show(now: NowView): Promise<void> {
  routes["GET /api/now"] = now;
  at("/board");
  render(<App />);
  await screen.findByRole("region", { name: "Board" });
  await act(async () => {});
}

async function answer(now: NowView): Promise<void> {
  routes["GET /api/now"] = now;
  const reads = () => calls.filter((c) => c.path === "/api/now").length;
  const before = reads();
  changed();
  await waitFor(() => expect(reads()).toBeGreaterThan(before));
  await act(async () => {});
}

/** The triage's part of the page: an article on a wide window, a region on a phone. */
const part = (phone: boolean) => screen.queryByRole(phone ? "region" : "article", { name: /^Triage/ });
const links = (phone: boolean) => within(part(phone)!).getAllByRole<HTMLAnchorElement>("link");
const state = (link: HTMLElement) => link.querySelector(".now-ticket-state")?.textContent;
const numbers = (link: HTMLElement) => link.querySelector(".now-ticket-numbers")?.textContent;
const follows = (before: Element, after: Element) => (before.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

describe.each([["wide", false], ["on a phone", true]] as const)("the triage's pull requests, %s", (_, phone) => {
  beforeEach(() => void stubWidth(phone));

  it("stand after everything of the tracks, each a link that opens on GitHub in a new tab", async () => {
    await show(view([track(1), track(5)], { pulls: [pull(7, { needsYou: true }), pull(8, { standing: "waiting" })] }));
    const triage = part(phone)!;
    const tracks = phone ? [screen.getByRole("region", { name: /^Shipped/ })] : screen.getAllByRole("article").filter((a) => a !== triage);
    expect(tracks).toHaveLength(phone ? 1 : 2);
    for (const block of tracks) expect(follows(block, triage)).toBe(true);
    if (phone) expect(follows(triage, screen.getByRole("region", { name: "Tracks" }))).toBe(true);
    else expect(triage.className).toBe("now-board track-block");
    expect(within(triage).getByRole("heading", { level: 2 }).textContent).toBe(phone ? "Triage 2" : "Triage");
    expect(within(triage).getByText(ABOUT)).toBeTruthy();
    expect(within(triage).queryAllByRole("button")).toEqual([]);
    expect(links(phone).map((a) => [a.getAttribute("href"), a.target, a.rel, a.title, a.className, a.querySelector(".now-ticket-title")?.textContent, state(a)])).toEqual([
      ["https://github.com/o/k/pull/7", "_blank", "noreferrer", "o/k#7", "now-ticket now-ticket-needs", "Fix 7", "Needs you: Ready to merge"],
      ["https://github.com/o/k/pull/8", "_blank", "noreferrer", "o/k#8", "now-ticket", "Fix 8", "In review"],
    ]);
  });

  it("say where each stands in words, and never more than that when one needs the owner", async () => {
    const standings = ["not-followed", "draft", "held", "conflict", "checks-failed", "changes", "checks-running", "waiting", "ready"] as const;
    const odd = "toString" as never;
    await show(view([track(1)], { pulls: [...standings.map((standing, i) => pull(i + 1, { standing })), pull(20, { standing: odd }), pull(21, { standing: "checks-failed", needsYou: true }), pull(22, { standing: "draft", needsYou: true }), { ref: "o/k#23", url: "https://github.com/o/k/pull/23", needsYou: true }] }));
    expect(links(phone).map(state)).toEqual([
      ...["Klyro does not follow it", "Draft", "On hold", "Conflicts with its base branch", "Checks failed", "Review asks for changes", "Checks run", "In review", "Ready to merge"],
      ...["Not checked yet", "Needs you: Checks failed", "Needs you: Draft", "Needs you: Not checked yet"],
    ]);
    expect(links(phone).at(-1)?.querySelector(".now-ticket-title")?.textContent).toBe("o/k#23");
  });

  it("show their numbers, and the repository's name once there are two", async () => {
    const other = (ref: string, n: number): TriagePull => ({ ...pull(n), ref });
    await show(view([track(1)], { pulls: [pull(7), other("O/K#8", 8), { ref: "o/k#23", url: "https://github.com/o/k/pull/23" }] }));
    expect(links(phone).map(numbers)).toEqual(["PR #7", "PR #8", "PR #23"]);
    expect(links(phone).map((a) => a.textContent)).toEqual(["Fix 7 Ready to merge PR #7", "Fix 8 Ready to merge PR #8", "o/k#23 Not checked yet PR #23"]);
    expect(links(phone).map((a) => [...a.querySelectorAll("svg")].map((i) => i.getAttribute("aria-hidden")))).toEqual([["true"], ["true"], ["true"]]);
    await answer(view([track(1)], { pulls: [pull(7), other("o/other#9", 9)] }));
    await waitFor(() => expect(links(phone).map(numbers)).toEqual(["PR k#7", "PR other#9"]));
  });

  it("show without a number when a ref does not parse, which names no repository on the others", async () => {
    await show(view([track(1)], { pulls: [{ ...pull(7), ref: "nonsense" }, pull(8)] }));
    expect(links(phone).map((a) => a.textContent)).toEqual(["Fix 7 Ready to merge", "Fix 8 Ready to merge PR #8"]);
  });

  it("are not there, heading and line included, without the field", async () => {
    await show(view([track(1)]));
    expect(part(phone)).toBeNull();
    expect(screen.queryByText(ABOUT)).toBeNull();
    expect(document.body.textContent).not.toContain("Triage");
  });

  it("show the error in place of the cards", async () => {
    await show(view([track(1)], { pulls: [], error: "Klyro could not read which pull requests the triage opened." }));
    expect(within(part(phone)!).getByRole("alert").textContent).toContain("Klyro could not read which pull requests the triage opened.");
    expect(within(part(phone)!).getByRole("heading", { level: 2 }).textContent).toBe("Triage");
    expect(within(part(phone)!).queryAllByRole("link")).toEqual([]);
  });

  it("stay, with their refs, when where they stand cannot be read, and the block says so once", async () => {
    const sentence = "Klyro could not read where these pull requests stand.";
    const bare = (n: number): TriagePull => ({ ref: `o/k#${n}`, url: `https://github.com/o/k/pull/${n}` });
    await show(view([track(1)], { pulls: [{ ...bare(7), needsYou: true }, bare(8)], standingError: sentence }));
    expect(screen.getAllByText(sentence)).toHaveLength(1);
    expect(within(part(phone)!).getByText(ABOUT).nextElementSibling?.textContent).toBe(sentence);
    expect(within(part(phone)!).queryByRole("alert")).toBeNull();
    expect(within(part(phone)!).getByRole("heading", { level: 2 }).textContent).toBe(phone ? "Triage 2" : "Triage");
    expect(links(phone).map((a) => [a.querySelector(".now-ticket-title")?.textContent, state(a)])).toEqual([["o/k#7", "Needs you: Not known"], ["o/k#8", "Not known"]]);
  });

  it("show under the sentence that says there is no track", async () => {
    await show(view([], { pulls: [pull(7)] }));
    expect(follows(screen.getByText(NO_TRACKS), part(phone)!)).toBe(true);
    expect(links(phone)).toHaveLength(1);
  });

  it("show a title with HTML as text", async () => {
    await show(view([track(1)], { pulls: [pull(7, { title: "<img src=x>" })] }));
    expect(links(phone)[0]?.querySelector(".now-ticket-title")?.textContent).toBe("<img src=x>");
    expect(part(phone)!.querySelector("img")).toBeNull();
  });

  it.each([["tracks", [track(1)]], ["no track", []]] as const)("give the focus on when the card that has it goes, with %s", async (_with, tracks) => {
    await show(view(tracks, { pulls: [pull(7), pull(8)] }));
    links(phone)[0]!.focus();
    await answer(view(tracks, { pulls: [pull(8)] }));
    await waitFor(() => expect(links(phone)).toHaveLength(1));
    const wanted = phone && tracks.length > 0 ? screen.getByRole("combobox", { name: "Track" }) : screen.getByRole("heading", { level: 1, name: "Board" });
    expect(document.activeElement).toBe(wanted);
  });
});

it("goes from a phone while one track is picked, and comes back with all of them", async () => {
  stubWidth(true);
  await show(view([track(1), track(5)], { pulls: [pull(7)] }));
  const pick = (ref: string) => act(async () => choose(screen.getByRole("combobox", { name: "Track" }), ref));
  await pick("o/r#1");
  expect(part(true)).toBeNull();
  await pick("");
  expect(part(true)).not.toBeNull();
});
