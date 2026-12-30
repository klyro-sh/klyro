// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SbomRepoRow } from "../../../src/web/shared-admin";
import { type Call, fail, stubFetch } from "../test-fetch";
import { sbomFileName, Sboms } from "./Sboms";

const PATH = "/api/admin/sboms";
const COMMIT = `1a2b3c4${"0".repeat(33)}`;
const DOCUMENT = { bomFormat: "CycloneDX", components: [{ name: "left" }] };
type Made = Extract<SbomRepoRow, { state: "made" }>;
const made = (extra: Partial<Made> = {}): Made => ({ repo: "klyro-sh/klyro", state: "made", branch: "main", commit: COMMIT, at: "2026-12-30T04:35:00.000Z", lockfiles: [{ file: "web/package-lock.json", packages: 12 }], leftOut: [], ...extra });
const documentOf = (format: string, lockfile = 0) => `GET ${PATH}/document?repo=klyro-sh%2Fklyro&commit=${COMMIT}&lockfile=${lockfile}&format=${format}`;

let calls: Call[] = [];
let routes: Record<string, unknown> = {};
let saved: { name: string; blob: Blob | undefined }[] = [];

beforeEach(() => {
  vi.stubEnv("TZ", "Europe/Sofia");
  calls = [];
  routes = {};
  saved = [];
  stubFetch(() => routes, () => calls);
  const blobs = new Map<string, Blob>();
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
    const address = `blob:x/${blobs.size}`;
    blobs.set(address, blob as Blob);
    return address;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    saved.push({ name: this.download, blob: blobs.get(this.href) });
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
async function show(...repos: SbomRepoRow[]): Promise<void> {
  routes[`GET ${PATH}`] = { repos };
  render(<Sboms />);
  await settle();
}
const press = async (name: string | RegExp) => {
  fireEvent.click(screen.getByRole("button", { name }));
  await settle();
};
const rows = () => [...document.querySelectorAll(".sboms-lockfiles > li")].map((li) => [...li.querySelectorAll("p")].map((p) => p.textContent));

describe("the SBOMs tab", () => {
  it("shows what each SBOM is of, its lockfiles and what is left out", async () => {
    const names = Array.from({ length: 12 }, (_, i) => `part-${i + 1}/go.sum`);
    await show(
      made({
        lockfiles: [
          { file: "web/package-lock.json", packages: 1, incomplete: ["one", "two", "three", "four", "five"] },
          { file: "yarn.lock", packages: 12, incomplete: [] },
          { file: "requirements.txt", problem: "out of time" },
        ],
        leftOut: names,
        leftOutMore: 3,
      }),
      { repo: "o/none", state: "none" },
      { repo: "o/unread", state: "unread" },
    );
    const sections = screen.getAllByRole("region").map((s) => within(s).getByRole("heading").textContent);
    expect(sections).toEqual(["klyro-sh/klyro", "o/none", "o/unread"]);
    expect(document.querySelector("time")?.textContent).toMatch(/2026, 06:35/);
    expect(screen.getByRole("region", { name: "klyro-sh/klyro" }).querySelector("p")?.textContent).toMatch(/^main at 1a2b3c4, made .*December.* 2026|^main at 1a2b3c4, made December 30, 2026/);
    expect(rows()).toEqual([["web/package-lock.json 1 package", "May be incomplete: one, two, three and 2 more"], ["yarn.lock 12 packages", "May be incomplete."], ["requirements.txt out of time"]]);
    expect(screen.getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual([
      "Reload",
      "CycloneDX of web/package-lock.json in klyro-sh/klyro",
      "SPDX of web/package-lock.json in klyro-sh/klyro",
      "CycloneDX of yarn.lock in klyro-sh/klyro",
      "SPDX of yarn.lock in klyro-sh/klyro",
    ]);
    expect(document.querySelector(".sboms-left-out")?.textContent).toBe(`Partial: these lockfiles are not in it: ${names.slice(0, 10).join(", ")} and 5 more`);
    expect(screen.getByRole("region", { name: "o/none" }).textContent).toContain("No SBOM yet. Klyro looks again every hour.");
    expect(screen.getByRole("region", { name: "o/unread" }).textContent).toContain("Its SBOM could not be read.");
  });

  it("says when there is no repo at all, and when the list cannot be read", async () => {
    await show();
    expect(document.querySelector(".k-empty")?.textContent).toBe("No SBOM yet.Klyro makes one once a pull request changes a JavaScript or Python lockfile and cve-lite is installed.");
    routes[`GET ${PATH}`] = fail(500, "it broke");
    await press("Reload");
    expect(screen.getByRole("alert").textContent).toContain("it broke");
  });

  it("saves the document of the button pressed, and sends nothing for a second press while it loads", async () => {
    let give: (document: unknown) => void = () => {};
    routes[documentOf("cyclonedx")] = () => new Promise((resolve) => (give = resolve));
    routes[documentOf("spdx")] = { spdxVersion: "SPDX-2.3" };
    await show(made());
    const button = screen.getByRole("button", { name: /^CycloneDX/ });
    act(() => {
      button.click();
      button.click();
    });
    await settle();
    expect(button.textContent).toBe("Loading CycloneDX");
    expect(screen.getAllByRole("button").slice(1).map((b) => (b as HTMLButtonElement).disabled)).toEqual([true, true]);
    expect(calls.map((c) => c.path)).toEqual([PATH, documentOf("cyclonedx").slice(4)]);
    give(DOCUMENT);
    await settle();
    await press(/^SPDX/);
    expect(saved.map((s) => s.name)).toEqual(["klyro-sh-klyro-1a2b3c4-web-package-lock.json.cdx.json", "klyro-sh-klyro-1a2b3c4-web-package-lock.json.spdx.json"]);
    expect(await saved[0]?.blob?.text()).toBe(`${JSON.stringify(DOCUMENT, null, 2)}\n`);
  });

  it("shows why a download failed and leaves the list until Reload", async () => {
    const text = "Klyro made a newer SBOM meanwhile; reload the list";
    routes[documentOf("cyclonedx")] = fail(409, text);
    await show(made());
    await press(/^CycloneDX/);
    expect(screen.getByRole("alert").textContent).toBe(text);
    expect([rows()[0]?.[0], calls.length, saved]).toEqual(["web/package-lock.json 12 packages", 2, []]);
    routes[`GET ${PATH}`] = { repos: [made({ commit: "b".repeat(40) })] };
    await press("Reload");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.body.textContent).toContain("main at bbbbbbb");
  });

  it("shows other people's text as text, with hidden characters visible", async () => {
    const files = ["<img src=x onerror=1>/yarn.lock", "a\u202eb/yarn.lock", "a\nb/yarn.lock"];
    await show(made({ branch: "x\u200b", lockfiles: files.map((file) => ({ file, packages: 1 })), leftOut: ["c\u202ed"] }));
    expect(document.querySelector(".sboms-repo img")).toBeNull();
    expect(rows().map(([text]) => text)).toEqual(["<img src=x onerror=1>/yarn.lock 1 package", "a\\u202eb/yarn.lock 1 package", "a\\u000ab/yarn.lock 1 package"]);
    expect(document.body.textContent).toContain("x\\u200b at 1a2b3c4");
    expect(document.body.textContent).toContain("c\\u202ed");
    expect(screen.getByRole("button", { name: "SPDX of a\\u202eb/yarn.lock in klyro-sh/klyro" })).toBeTruthy();
    for (const file of files) expect(sbomFileName(made(), file, "spdx")).toMatch(/^[A-Za-z0-9._-]+$/);
  });

  it("names a file with no dot at its start and at most 120 characters before the ending", () => {
    expect(sbomFileName(made({ repo: "..x/.github" }), "../../a b.lock", "cyclonedx")).toBe("x-.github-1a2b3c4-..-..-a-b.lock.cdx.json");
    expect(sbomFileName(made(), "x".repeat(300), "spdx")).toHaveLength(120 + ".spdx.json".length);
  });
});
