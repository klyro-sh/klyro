import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseChange, readEntry } from "../src/changelog.js";
import { buildProgram } from "../src/cli.js";
import { SETTINGS_HELP } from "../src/web/shared-settings-help.js";
import { renderWebsite } from "../website/docs.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const LOG = [">2026-12-02 feat: later (#12)", "", "changes/branding.md", ">2026-12-01 feat: first (#3)", "", "changes/branding.md", "changes/ai-review.md"].join("\n");
const render = (root: string): Map<string, string> => renderWebsite({ root, program: buildProgram(), settings: SETTINGS_HELP, readEntry, changelogLog: LOG });

describe("the website's docs, from this repository", () => {
  const files = render(ROOT);
  const json = (name: string): unknown => JSON.parse(files.get(name) ?? "null");

  it("has a page per README section and docs file, and none left without a place", () => {
    const pages = [...files.keys()].filter((name) => name.startsWith("docs/"));
    expect(pages).toEqual(expect.arrayContaining(["docs/installation.md", "docs/mcp.md", "docs/security/threat-model.md", "docs/report-a-vulnerability.md"]));
    expect(pages).not.toContain("docs/design.md");
    // A page under "More" is published, but nobody chose its place: add it to README_PAGES or FILE_PAGES in website/docs.ts.
    expect(pages.filter((name) => files.get(name)?.includes('\ngroup: "More"\n'))).toEqual([]);
    expect(files.get("docs/runtimes/mixing.md")).toContain('title: "Mix AI runtimes"\ngroup: "AI, tracker and code host"\norder: 215\n');
  });

  it("leaves a nested section out of the page around it", () => {
    expect(files.get("docs/mcp.md")).toContain("klyro mcp");
    expect(files.get("docs/web-app.md")).not.toContain("Connect an MCP client\n");
  });

  it("points links at the site's own pages, and at GitHub for the rest", () => {
    const all = [...files].filter(([name]) => name.startsWith("docs/")).map(([, text]) => text.replace(/```[\s\S]*?```/g, "")).join("\n");
    const targets = [...all.matchAll(/\]\(([^)\s]+)\)/g)].map((match) => match[1] ?? "");
    expect(targets.length).toBeGreaterThan(50);
    expect(targets.filter((target) => !/^(https?:\/\/|\/docs\/|mailto:)/.test(target))).toEqual([]);
    expect(all).toContain("](/docs/security/threat-model/");
    expect(all).toContain("](https://github.com/klyro-sh/klyro/blob/main/SPEC.md");
  });

  it("lists the commands, the settings and the API", () => {
    const names = (json("cli.json") as { name: string }[]).map((command) => command.name);
    expect(names).toContain("klyro track");
    expect(names).not.toContain("klyro outside-commands"); // hidden from --help
    expect((json("settings.json") as { key: string }[]).map((setting) => setting.key)).toEqual(Object.keys(SETTINGS_HELP));
    expect(json("openapi.json")).toEqual(JSON.parse(readFileSync(join(ROOT, "api/openapi.json"), "utf8")));
  });

  /** changes.json with `source` as the entry changes/branding.md. */
  const withEntry = (source: string) => {
    const root = mkdtempSync(join(tmpdir(), "klyro-website-"));
    try {
      for (const name of readdirSync(ROOT)) if (name !== "changes") symlinkSync(join(ROOT, name), join(root, name));
      cpSync(join(ROOT, "changes"), join(root, "changes"), { recursive: true });
      writeFileSync(join(root, "changes", "branding.md"), source);
      return render(root).get("changes.json");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it("gives an entry marked as a security fix the output of one without the marker", () => {
    const plain = withEntry("---\ntype: fix\n---\nA text.\n");
    expect(plain).toContain("A text.");
    for (const marked of ["type: fix\nsecurity: true", "security: true\ntype: fix"]) expect(withEntry(`---\n${marked}\n---\nA text.\n`)).toBe(plain);
  });

  it("gives every entry the type and the text of its file, line breaks included", () => {
    const changes = json("changes.json") as { file: string; type: string; text: string }[];
    expect(changes.length).toBeGreaterThan(100);
    for (const { file, type, text } of changes) {
      const [, header = "", ...rest] = readFileSync(join(ROOT, file), "utf8").split(/^---\r?\n/m);
      expect({ file, type, text }).toEqual({ file, type: /^type:(.*)$/m.exec(header)?.[1]?.trim(), text: rest.join("---\n").trim() });
    }
    expect(JSON.parse(withEntry("---\ntype: fix\n---\nOne line,\nand a second.\n") ?? "")).toContainEqual(expect.objectContaining({ file: "changes/branding.md", text: "One line,\nand a second." }));
  });

  it.each(["type: other", "type: fix\nsecurity: yes", "type: fix\nurgent: true", "security: true"])("refuses the header parseChange refuses, for the same reason: %j", (header) => {
    const source = `---\n${header}\n---\nA text.\n`;
    let reason = "";
    try {
      parseChange(source);
    } catch (error) {
      reason = (error as Error).message;
    }
    expect(reason).not.toBe("");
    expect(() => withEntry(source)).toThrow(`changes/branding.md is not in the form changes/README.md gives: ${reason}`);
  });

  it("dates each changelog entry by the newest commit that added it", () => {
    const changes = json("changes.json") as { file: string; date: string; pull?: number }[];
    expect(changes[0]).toMatchObject({ file: "changes/branding.md", date: "2026-12-02", pull: 12 });
    expect(changes[1]).toMatchObject({ file: "changes/ai-review.md", date: "2026-12-01", pull: 3 });
    expect(changes.some((change) => change.file === "changes/README.md")).toBe(false);
  });

  it("holds nothing of the machine it was made on", () => {
    const home = process.env.HOME;
    if (home !== undefined && home.length > 1) expect([...files.values()].some((text) => text.includes(home))).toBe(false);
  });
});

describe("a change to the docs", () => {
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "klyro-website-docs-"));
    for (const name of readdirSync(ROOT)) if (name !== "README.md") symlinkSync(join(ROOT, name), join(root, name));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const withReadme = (change: (text: string) => string): Map<string, string> => {
    writeFileSync(join(root, "README.md"), change(readFileSync(join(ROOT, "README.md"), "utf8")));
    return render(root);
  };

  it("gives a new README section a page under More", () => {
    expect(withReadme((text) => `${text}\n## A new thing\n\nIts text.\n`).get("docs/a-new-thing.md")).toBe(
      '---\ntitle: "A new thing"\ngroup: "More"\norder: 900\nsource: "README.md"\n---\nIts text.\n',
    );
  });

  it("rewrites links and reference definitions, and leaves inline code as it is", () => {
    const text = "[`a`](docs/providers.md) and `[b](docs/gone.md)` and ``c ` [d](docs/gone.md)`` and [e][ref]\n\n[ref]: SPEC.md";
    expect(withReadme((readme) => `${readme}\n## Links\n\n${text}\n`).get("docs/links.md")).toContain(
      "[`a`](/docs/add-a-provider/) and `[b](docs/gone.md)` and ``c ` [d](docs/gone.md)`` and [e][ref]\n\n[ref]: https://github.com/klyro-sh/klyro/blob/main/SPEC.md",
    );
  });

  it("fails when a heading a page is made of is gone, and on a link to a file that is not there", () => {
    expect(() => withReadme((text) => text.replace("\n## Quick start\n", "\n## Fast start\n"))).toThrow('README.md has no heading "Quick start"');
    expect(() => withReadme((text) => `${text}\n## New\n\n[Gone](docs/gone.md)\n`)).toThrow("README.md links to docs/gone.md, which does not exist");
  });
});
