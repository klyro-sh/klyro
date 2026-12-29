/**
 * What klyro.sh shows of this repository: the guides (README.md, SECURITY.md
 * and docs/), the reference of commands, settings and the HTTP API, and the
 * changelog. `renderWebsite` returns it as files for klyro-sh.github.io;
 * website/sync.ts opens the pull request there. test/website-docs.test.ts runs
 * it on this repository, so a heading or a file the page list names cannot
 * move without that list following.
 *
 * Node runs this file with type stripping (build.ts loads it), so it imports
 * nothing of Klyro's own but types: build.ts passes the commands, the settings
 * and the reader of changelog entries in.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import type { RawChange, readEntry } from "../src/changelog.js";

const BLOB = "https://github.com/klyro-sh/klyro/blob/main/";
/** Where the files go in the website's repository. The whole folder is ours. */
export const GENERATED = "src/generated";

interface Place {
  slug: string;
  title: string;
  group: string;
  order: number;
}

/** The README's sections, by heading, as pages. A `nested` heading leaves the section around it. */
const README_PAGES: readonly (Place & { headings: readonly string[]; nested?: true })[] = [
  { slug: "installation", title: "Installation", group: "Get started", order: 10, headings: ["Requirements", "Install"] },
  { slug: "quick-start", title: "Quick start", group: "Get started", order: 20, headings: ["Quick start"] },
  { slug: "how-it-works", title: "How it works", group: "Get started", order: 30, headings: ["How it works"] },
  { slug: "features", title: "Features", group: "Get started", order: 40, headings: ["Features"] },
  { slug: "web-app", title: "The web app", group: "Use Klyro", order: 110, headings: ["The web app"] },
  { slug: "phone", title: "Your phone, over Tailscale", group: "Use Klyro", order: 120, headings: ["Your phone, over Tailscale"] },
  { slug: "mcp", title: "Connect an MCP client", group: "Use Klyro", order: 130, headings: ["Connect an MCP client"], nested: true },
  { slug: "configuration", title: "Configuration", group: "Use Klyro", order: 140, headings: ["Configuration"] },
  { slug: "update", title: "Update Klyro", group: "Use Klyro", order: 150, headings: ["Update"] },
  { slug: "providers", title: "Providers", group: "AI, tracker and code host", order: 210, headings: ["Providers"] },
  { slug: "safety", title: "Safety", group: "Security", order: 310, headings: ["Safety"] },
  { slug: "contributing", title: "Build and contribute", group: "Contribute", order: 410, headings: ["Build and contribute"] },
];
/** README sections that are no page: the index, the pitch and what the site's footer links to. */
const README_SKIPPED = ["Contents", "Why Klyro", "Documentation", "Acknowledgements", "License"];

/** Files with a place of their own; any other file in docs/ goes under "More". */
const FILE_PAGES: Readonly<Record<string, Partial<Place>>> = {
  "docs/runtimes/mixing.md": { title: "Mix AI runtimes", group: "AI, tracker and code host", order: 215 },
  "docs/runtimes/claude-code.md": { title: "Claude Code", group: "AI, tracker and code host", order: 220 },
  "docs/runtimes/codex.md": { title: "Codex CLI", group: "AI, tracker and code host", order: 230 },
  "docs/runtimes/local-pi.md": { title: "Local models", group: "AI, tracker and code host", order: 240 },
  "docs/runtimes/opencode.md": { title: "OpenCode", group: "AI, tracker and code host", order: 250 },
  "docs/security/threat-model.md": { title: "Threat model", group: "Security", order: 320 },
  "docs/security/evidence.md": { title: "Security evidence", group: "Security", order: 330 },
  "docs/security/crypto-policy.md": { title: "Cryptography policy", group: "Security", order: 340 },
  "docs/security/ci-audit.md": { title: "CI audit", group: "Security", order: 350 },
  "SECURITY.md": { slug: "report-a-vulnerability", title: "Report a vulnerability", group: "Security", order: 360 },
  "docs/runtimes.md": { slug: "add-a-runtime", title: "Add an AI runtime", group: "Contribute", order: 420 },
  "docs/providers.md": { slug: "add-a-provider", title: "Add a tracker or code host", group: "Contribute", order: 430 },
  "docs/releasing.md": { slug: "cut-a-release", title: "Cut a release", group: "Contribute", order: 440 },
};
/** Written for people who change the web app; it stays in this repository. */
const EXCLUDED_DOCS = ["docs/design.md"];

/** The parts of a commander command the reference shows. */
export interface CommandLike {
  name(): string;
  description(): string;
  usage(): string;
  readonly registeredArguments: readonly { name(): string; description: string; required: boolean }[];
  readonly options: readonly { flags: string; description: string; hidden: boolean; defaultValue?: unknown }[];
  createHelp(): { visibleCommands(command: CommandLike): CommandLike[] };
}

export interface WebsiteInput {
  /** This repository's folder. */
  root: string;
  /** The program `buildProgram` in src/cli.ts returns. */
  program: CommandLike;
  /** `SETTINGS_HELP` of src/web/shared-settings-help.ts. */
  settings: Readonly<Record<string, object>>;
  /** `readEntry` of src/changelog.ts, which holds the rules of a changelog entry. */
  readEntry: typeof readEntry;
  /** What `git log` prints with CHANGELOG_LOG, on the full history. */
  changelogLog: string;
}

/** The `git log` arguments that say which commit added each changelog entry, newest first. */
export const CHANGELOG_LOG = ["--diff-filter=A", "--name-only", "--format=>%cs %s", "--", "changes"] as const;

interface Section {
  level: number;
  title: string;
  slug: string;
  lines: string[];
  /** The slugs of the headings below level 3, which stay in `lines`. */
  deeper: string[];
}

const plain = (text: string): string => text.replace(/[`*]/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
const FENCE = /^\s*(```|~~~)/;

/** Heading anchors as GitHub writes them: the second "Install" on a page is `install-1`. */
function slugger(): (title: string) => string {
  const seen = new Map<string, number>();
  return (title) => {
    const base = plain(title)
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "")
      .replace(/ /g, "-");
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}-${count}`;
  };
}

/** Splits Markdown at its headings of levels 1 to 3, reading no `#` inside a code fence as one. */
function split(markdown: string): Section[] {
  const slug = slugger();
  let current: Section = { level: 0, title: "", slug: "", lines: [], deeper: [] };
  const sections = [current];
  let fenced = false;
  for (const line of markdown.split("\n")) {
    if (FENCE.test(line)) fenced = !fenced;
    const heading = fenced ? null : /^(#{1,6}) (.+?)\s*#*$/.exec(line);
    const title = heading?.[2] ?? "";
    const level = heading?.[1]?.length ?? 0;
    if (level >= 1 && level <= 3) {
      current = { level, title, slug: slug(title), lines: [], deeper: [] };
      sections.push(current);
      continue;
    }
    if (level > 3) current.deeper.push(slug(title));
    current.lines.push(line);
  }
  return sections;
}

interface Page extends Place {
  source: string;
  body: string;
}

function guides(root: string): Page[] {
  const read = (file: string): string => readFileSync(join(root, file), "utf8");
  const pages: Page[] = [];
  /** Where a source file's headings are on the site: "file#anchor" to an address. */
  const addresses = new Map<string, string>([
    ["README.md#", "/docs/"],
    ["api/openapi.json#", "/docs/api/"],
    ["changes/README.md#", "/docs/changelog/"],
  ]);

  /** Adds a page. A single section gives its heading to the page's title, and those under it move up. */
  const add = (place: Place, source: string, sections: readonly Section[]): void => {
    const url = `/docs/${place.slug}/`;
    const slug = slugger();
    const first = sections[0];
    const led = first !== undefined && (first.level === 3 || (first.level === 2 && sections.filter((s) => s.level === 2).length === 1));
    const body = sections.map((section, index) => {
      const lead = led && index === 0;
      if (lead) addresses.set(`${source}#${section.slug}`, url);
      else if (section.level > 0) addresses.set(`${source}#${section.slug}`, `${url}#${slug(section.title)}`);
      for (const deep of section.deeper) addresses.set(`${source}#${deep}`, `${url}#${deep}`);
      const heading = lead || section.level === 0 ? "" : `${"#".repeat(Math.max(2, section.level - (led ? 1 : 0)))} ${section.title}\n`;
      return heading + section.lines.join("\n");
    });
    pages.push({ ...place, source, body: body.join("\n") });
  };

  const readme = split(read("README.md"));
  const taken = new Set<Section>();
  const pick = (title: string): Section[] => {
    const at = readme.findIndex((section) => section.title === title);
    const head = readme[at];
    if (head === undefined) throw new Error(`README.md has no heading "${title}": update README_PAGES in website/docs.ts`);
    const end = readme.findIndex((section, index) => index > at && section.level <= head.level);
    return readme.slice(at, end === -1 ? undefined : end).filter((section) => !taken.has(section));
  };
  // Nested headings first, so that the section around each leaves it out.
  for (const { headings, nested: _, ...place } of [...README_PAGES].sort((a, b) => Number(b.nested ?? false) - Number(a.nested ?? false))) {
    const sections = headings.flatMap(pick);
    for (const section of sections) taken.add(section);
    add(place, "README.md", sections);
  }
  // A new README section gets a page rather than going missing.
  for (const section of readme.filter((s) => s.level === 2 && !taken.has(s) && !README_SKIPPED.includes(s.title))) {
    add({ slug: section.slug, title: plain(section.title), group: "More", order: 900 }, "README.md", pick(section.title));
  }

  const docs = readdirSync(join(root, "docs"), { recursive: true, encoding: "utf8" })
    .map((file) => `docs/${file.replaceAll("\\", "/")}`)
    .filter((file) => file.endsWith(".md") && !EXCLUDED_DOCS.includes(file));
  const files = ["SECURITY.md", ...docs].sort();
  for (const file of Object.keys(FILE_PAGES)) {
    if (!files.includes(file)) throw new Error(`there is no ${file}: update FILE_PAGES in website/docs.ts`);
  }
  for (const file of files) {
    const sections = split(read(file));
    const h1 = sections.find((section) => section.level === 1);
    const slug = file.replace(/^docs\//, "").replace(/\.md$/, "").toLowerCase();
    const place: Place = { slug, title: h1 === undefined ? file : plain(h1.title), group: "More", order: 900, ...FILE_PAGES[file] };
    addresses.set(`${file}#`, `/docs/${place.slug}/`);
    if (h1 !== undefined) {
      addresses.set(`${file}#${h1.slug}`, `/docs/${place.slug}/`);
      h1.level = 0;
    }
    add(place, file, sections);
  }

  /** A link as GitHub reads it, to the site's own page when it has one, else to the file on GitHub. */
  const link = (target: string, from: string): string => {
    if (/^[a-z]+:/i.test(target)) return target;
    const [path = "", anchor = ""] = target.split("#");
    const file = path === "" ? from : posix.join(posix.dirname(from), path).replace(/\/$/, "");
    const address = addresses.get(`${file}#${anchor}`);
    if (address !== undefined) return address;
    if (!existsSync(join(root, file))) throw new Error(`${from} links to ${target}, which does not exist`);
    return `${BLOB}${file}${anchor === "" ? "" : `#${anchor}`}`;
  };
  return pages.map((page) => {
    let fenced = false;
    const lines = page.body.split("\n").map((line) => {
      if (FENCE.test(line)) fenced = !fenced;
      if (fenced) return line;
      // An inline code span is matched first, and stays as it is; then a link, or a reference's definition.
      return line.replace(/(`+)(?!`).*?(?<!`)\1(?!`)|(\]\(|^ {0,3}\[[^\]]+\]: +)([^)\s]+)/g, (all, _ticks, lead?: string, target?: string) =>
        lead === undefined || target === undefined ? all : `${lead}${link(target, page.source)}`,
      );
    });
    return { ...page, body: lines.join("\n").trim() };
  });
}

interface CommandHelp {
  name: string;
  description: string;
  usage: string;
  args: { name: string; description: string; required: boolean }[];
  options: { flags: string; description: string; default?: string }[];
  commands: CommandHelp[];
}

/** The commands under `parent` that `--help` lists. */
function commands(parent: CommandLike, path: string): CommandHelp[] {
  return parent
    .createHelp()
    .visibleCommands(parent)
    .filter((command) => command.name() !== "help")
    .map((command) => {
      const name = `${path} ${command.name()}`;
      return {
        name,
        description: command.description(),
        usage: command.usage(),
        args: command.registeredArguments.map((arg) => ({ name: arg.name(), description: arg.description, required: arg.required })),
        options: command.options
          .filter((option) => !option.hidden)
          .map((option) => ({
            flags: option.flags,
            description: option.description,
            ...(option.defaultValue === undefined ? {} : { default: String(option.defaultValue) }),
          })),
        commands: commands(command, name),
      };
    });
}

/** The changelog, newest first, dated by the commit that added each entry. */
function changelog({ root, readEntry: read, changelogLog: log }: WebsiteInput): object[] {
  const added = new Map<string, { date: string; pull?: number }>();
  let commit: { date: string; pull?: number } = { date: "" };
  for (const line of log.split("\n")) {
    if (line.startsWith(">")) {
      const pull = /\(#(\d+)\)$/.exec(line)?.[1];
      commit = { date: line.slice(1, 11), ...(pull === undefined ? {} : { pull: Number(pull) }) };
    } else if (line !== "" && !added.has(line)) added.set(line, commit);
  }
  return readdirSync(join(root, "changes"))
    .filter((name) => name.endsWith(".md") && name !== "README.md")
    .map((name) => {
      const file = `changes/${name}`;
      const { type, body } = entryOf(read, file, readFileSync(join(root, file), "utf8"));
      return { file, type, text: body, ...(added.get(file) ?? { date: "" }) };
    })
    .sort((a, b) => b.date.localeCompare(a.date) || (b.pull ?? 0) - (a.pull ?? 0) || a.file.localeCompare(b.file));
}

/** An entry as `read` gives it; one it refuses fails with the file's name. */
function entryOf(read: typeof readEntry, file: string, source: string): RawChange {
  try {
    return read(source);
  } catch (error) {
    throw new Error(`${file} is not in the form changes/README.md gives: ${(error as Error).message}`, { cause: error });
  }
}

/** Every file of the website's src/generated/, by its path in that folder. */
export function renderWebsite(input: WebsiteInput): Map<string, string> {
  const json = (value: unknown): string => `${JSON.stringify(value, null, 1)}\n`;
  const files = new Map<string, string>();
  for (const { slug, body, title, group, order, source } of guides(input.root)) {
    const front = Object.entries({ title, group, order, source }).map(([key, value]) => `${key}: ${JSON.stringify(value)}`);
    files.set(`docs/${slug}.md`, `---\n${front.join("\n")}\n---\n${body}\n`);
  }
  files.set("cli.json", json(commands(input.program, "klyro")));
  files.set("settings.json", json(Object.entries(input.settings).map(([key, help]) => ({ key, ...help }))));
  files.set("openapi.json", json(JSON.parse(readFileSync(join(input.root, "api/openapi.json"), "utf8"))));
  files.set("changes.json", json(changelog(input)));
  return files;
}
