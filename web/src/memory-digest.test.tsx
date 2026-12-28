// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { cleanup, configure, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ImproveView, MemoryDigestRepo, MemoryDigestView } from "../../src/web/shared-admin";
import { App } from "./App";

configure({ asyncUtilTimeout: 3_000 });

/** Each route's answer: a body, or a status with its body. */
type Answer = { readonly status: number; readonly body: unknown };
let routes: Record<string, Answer> = {};

beforeEach(() => {
  routes = {};
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    const answer = routes[`${method} ${path}`] ?? { status: 404, body: { error: `no route ${method} ${path}` } };
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ok = (body: unknown): Answer => ({ status: 200, body });
const FILE = "/state/reports/memory-2026-12-10.md";
const improve: ImproveView = { enabled: true, friction: [], pending: 0, runs: [], triage: { paused: false, idleRuns: 0, stopAfter: 3 }, findings: [] };

function repo(name: string, extra: Partial<MemoryDigestRepo> = {}): MemoryDigestRepo {
  return { repo: name, since: "2026-12-09 10:00 UTC", added: 0, retired: 0, recalls: 0, lines: [], moreAdded: 0, moreRetired: 0, ...extra };
}

function digest(repos: readonly MemoryDigestRepo[]): MemoryDigestView["digest"] {
  return { file: FILE, date: "2026-12-10", repos };
}

/** Opens the Improve page with `answer` for the digest route; returns the Memory digest section once it has left Loading. */
async function show(answer: Answer, view = improve) {
  history.replaceState(null, "", "/system?tab=improve");
  routes["GET /api/improve"] = ok(view);
  routes["GET /api/improve/memory-digest"] = answer;
  render(<App />);
  const section = (await screen.findByRole("heading", { level: 4, name: "Memory digest" })).closest("section") as HTMLElement;
  await vi.waitFor(() => expect(within(section).queryByText("Loading…")).toBeNull());
  return section;
}

describe("the Improve page's memory digest", () => {
  it("shows each repo's counts, lines and the rest to list", async () => {
    const a = repo("o/a", { added: 2, recalls: 1, lines: ["added     M-000001  first", "added     M-000002  second"] });
    const b = repo("o/b", { added: 23, moreAdded: 3 });
    const section = await show(ok({ enabled: true, at: "09:00", digest: digest([a, b]) }));
    expect(within(section).getByText(FILE)).toBeTruthy();
    expect(within(section).getAllByRole("heading", { level: 5 }).map((h) => h.textContent)).toEqual(["o/a", "o/b"]);
    expect(within(section).getByText("Since 2026-12-09 10:00 UTC: 2 added, 0 retired, 1 recall.")).toBeTruthy();
    expect(section.querySelector("pre")?.textContent).toBe("added     M-000001  first\nadded     M-000002  second");
    expect(within(section).getByText("No facts to list.")).toBeTruthy();
    expect(within(section).getByText(/And 3 more added;/)).toBeTruthy();
    expect(within(section).getByText("klyro recall o/b --all").tagName).toBe("CODE");
  });

  it("shows HTML and markdown in a line as text", async () => {
    const line = "<img src=x onerror=alert(1)> **bold**";
    const section = await show(ok({ enabled: true, at: "09:00", digest: digest([repo("o/a", { added: 1, lines: [line] })]) }));
    expect(section.querySelector("pre")?.textContent).toBe(line);
    expect(section.querySelector("img")).toBeNull();
    expect(section.querySelector("strong")).toBeNull();
  });

  it("says when there is no digest yet", async () => {
    const section = await show(ok({ enabled: true, at: "09:00" }));
    expect(within(section).getByText("No memory digest yet; the daily job writes one after 09:00 on a day a repo's memory changed enough.")).toBeTruthy();
  });

  it("notes the digest is off, and still shows one that exists", async () => {
    const section = await show(ok({ enabled: false, at: "09:00", digest: digest([repo("o/a")]) }));
    const notice = within(section).getByText(/The memory digest is off \(memoryDigest\.enabled\)/);
    expect(notice.querySelector("a")?.getAttribute("href")).toBe("/settings?setting=memoryDigest.enabled");
    expect(within(section).getByRole("heading", { level: 5, name: "o/a" })).toBeTruthy();
  });

  it("links the triage's own off notice to its setting", async () => {
    await show(ok({ enabled: true, at: "09:00" }), { ...improve, enabled: false });
    expect(screen.getByText(/The triage and the scorecard are off/).querySelector("a")?.getAttribute("href")).toBe("/settings?setting=selfImprovement.enabled");
  });

  it("shows only the off notice when it is off with nothing to show", async () => {
    const section = await show(ok({ enabled: false, at: "09:00" }));
    expect(within(section).getByText(/The memory digest is off/)).toBeTruthy();
    expect(within(section).queryByText(/No memory digest yet/)).toBeNull();
  });

  it("shows the off notice, then the error", async () => {
    const section = await show(ok({ enabled: false, at: "09:00", error: `${FILE} could not be shown: line 3: unexpected line` }));
    const notice = within(section).getByText(/The memory digest is off/);
    const error = within(section).getByText(`${FILE} could not be shown: line 3: unexpected line`);
    expect(error.closest(".k-error-state")).not.toBeNull();
    expect(notice.compareDocumentPosition(error) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows the digest's error", async () => {
    const section = await show(ok({ enabled: true, at: "09:00", error: "the reports could not be listed: EACCES" }));
    expect(within(section).getByText("the reports could not be listed: EACCES").closest(".k-error-state")).not.toBeNull();
    expect(within(section).queryByText(/No memory digest yet/)).toBeNull();
  });

  it("shows a failed route in its own section and the rest of the page", async () => {
    const section = await show({ status: 500, body: { error: "boom" } });
    expect(within(section).getByText(/Could not load the memory digest:/)).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Small problems noticed" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Weekly scorecard" })).toBeTruthy();
  });
});
