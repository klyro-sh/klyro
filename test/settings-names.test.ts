import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { unwrap } from "../src/markdown-lines.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

/** The files under `folder` whose name `wanted` takes, by their path from the repository's root. */
const filesIn = (folder: string, wanted: (name: string) => boolean): string[] =>
  readdirSync(`${ROOT}${folder}`, { recursive: true, encoding: "utf8" })
    .filter(wanted)
    .map((name) => `${folder}/${name}`);

/** Each file that holds one of the texts, with the text. */
const found = (files: readonly string[], texts: readonly string[]): string[] =>
  files.flatMap((file) => {
    const text = readFileSync(`${ROOT}${file}`, "utf8");
    const content = file.endsWith(".md") ? unwrap(text) : text;
    return texts.filter((text) => content.includes(text)).map((text) => `${file}: ${text}`);
  });

describe("the sections of Settings before they were tabs", () => {
  it("are named nowhere in the web app", () => {
    const files = filesIn("web/src", (name) => /\.(?:tsx?|css)$/.test(name) && !/\.test\.tsx?$/.test(name));
    expect(files).toContain("web/src/views/Settings.tsx");
    expect(found(files, ["Sessions & roles", "Sessions &amp; roles", "Recent changes", "Settings, Feedback", "settings-nav", "settings-layout"])).toEqual([]);
  });

  it("are named nowhere in the documents", () => {
    const files = ["SPEC.md", "AGENTS.md", ...filesIn("docs", (name) => name.endsWith(".md"))];
    expect(files).toContain("docs/runtimes/codex.md");
    expect(found(files, ["Sessions & roles", "Recent changes"])).toEqual([]);
  });
});
