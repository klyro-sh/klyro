import { readFile } from "node:fs/promises";
import type { NpmAuditSettings } from "@zuke/npm";
import { describe, expect, it, vi } from "vitest";

/**
 * Klyro's dependency policy, checked against the repo's own files: exact pins
 * in package.json, allowed licences and registry provenance in
 * package-lock.json, install scripts off in the launchers, and the registry
 * signature check in the build's audit target.
 */

/**
 * build.ts runs the build when imported (`await run(KlyroBuild)`), so the
 * mock makes run do nothing, and npm's audit records the argv each call would
 * run instead of running npm.
 */
const harness = vi.hoisted(() => ({ audits: [] as string[][] }));

vi.mock("@zuke/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@zuke/core")>()),
  run: async () => {},
}));

vi.mock("@zuke/npm", async (importOriginal) => {
  const original = await importOriginal<typeof import("@zuke/npm")>();
  return {
    ...original,
    NpmTasks: {
      audit: async (configure?: (s: NpmAuditSettings) => unknown) => {
        const settings = new original.NpmAuditSettings();
        configure?.(settings);
        harness.audits.push(settings.argv().slice(1));
      },
    },
  };
});

/** Runs build.ts's audit body with GITHUB_ACTIONS as given, and returns the npm audits it ran and what it printed. */
async function runAudit(githubActions: string | undefined): Promise<{ audits: string[][]; printed: string[] }> {
  const { auditDependencies } = await import("../build.js");
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  harness.audits = [];
  try {
    await auditDependencies(githubActions);
    return { audits: harness.audits, printed: log.mock.calls.map((c) => c.map(String).join(" ")) };
  } finally {
    log.mockRestore();
  }
}

const CI_ONLY_LINE = /signatures.*CI only/;

const ALLOWED_LICENSES = new Set(["MIT", "ISC", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "0BSD", "MPL-2.0"]);
const REGISTRY = "https://registry.npmjs.org/";

const EXACT_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const ALIAS = /^npm:(@[^@/\s]+\/[^@\s]+|[^@/\s]+)@(.+)$/;

/** Whether a package.json spec is an exact version or an npm alias to one. */
function isExactSpec(spec: string): boolean {
  const alias = ALIAS.exec(spec);
  return EXACT_VERSION.test(alias === null ? spec : (alias[2] ?? ""));
}

type Manifest = { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; overrides?: Record<string, Record<string, string>> };
type LockEntry = { version?: string; license?: string; resolved?: string; integrity?: string };
type Lockfile = { packages: Record<string, LockEntry> };

/** One message per dependency whose spec is a range, a tag or anything but an exact version. */
function pinProblems(manifest: Manifest): string[] {
  const problems: string[] = [];
  for (const group of ["dependencies", "devDependencies"] as const) {
    for (const [name, spec] of Object.entries(manifest[group] ?? {})) {
      if (!isExactSpec(spec)) problems.push(`${name} in ${group} is "${spec}", not an exact version`);
    }
  }
  return problems;
}

/** One message per installed package with no licence or one outside the allowlist. */
function licenseProblems(lock: Lockfile): string[] {
  const problems: string[] = [];
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (path === "") continue;
    if (entry.license === undefined) problems.push(`${path} has no license`);
    else if (!ALLOWED_LICENSES.has(entry.license)) problems.push(`${path} has license ${entry.license}, which is not allowed`);
  }
  return problems;
}

/** One message per node_modules entry not fetched from the npm registry with a sha512 integrity. */
function provenanceProblems(lock: Lockfile): string[] {
  const problems: string[] = [];
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!path.startsWith("node_modules/")) continue;
    if (!(entry.resolved ?? "").startsWith(REGISTRY)) {
      problems.push(`${path} resolves from ${entry.resolved ?? "nowhere"}, not ${REGISTRY}`);
    }
    if (!(entry.integrity ?? "").startsWith("sha512-")) problems.push(`${path} has no sha512 integrity`);
  }
  return problems;
}

/**
 * One message per certificate package installed more than once. Each copy of
 * @peculiar/asn1-schema keeps its own list of types, and two copies of
 * @peculiar/x509 share tsyringe's one container, so a second copy of either
 * breaks the passkey checks and the egress proxy's authority.
 */
function certificateCopyProblems(lock: Lockfile): string[] {
  const copies = new Map<string, string[]>();
  for (const path of Object.keys(lock.packages)) {
    const name = path.split("node_modules/").at(-1) ?? "";
    if (name.startsWith("@peculiar/") || name === "asn1js" || name === "tsyringe") copies.set(name, [...(copies.get(name) ?? []), path]);
  }
  return [...copies].filter(([, paths]) => paths.length > 1).map(([name, paths]) => `${name} is installed ${paths.length} times: ${paths.join(", ")}`);
}

/**
 * One message per override that names a version itself instead of the one in
 * `dependencies` (`$name`), and one when the @peculiar/asn1-* packages, which
 * are released together, are locked at different versions.
 */
function certificateVersionProblems({ dependencies = {}, overrides = {} }: Manifest, lock: Lockfile): string[] {
  const problems = Object.entries(overrides).flatMap(([owner, specs]) =>
    Object.entries(specs)
      .filter(([, spec]) => !spec.startsWith("$") || dependencies[spec.slice(1)] === undefined)
      .map(([name, spec]) => `the override of ${name} under ${owner} is "${spec}", not a $ and a name in dependencies`),
  );
  const family = Object.entries(lock.packages).filter(([path]) => path.includes("node_modules/@peculiar/asn1-"));
  const versions = [...new Set(family.map(([, { version }]) => version))];
  if (versions.length !== 1) problems.push(`the @peculiar/asn1-* packages are locked at ${versions.join(", ")}: give them one version in package.json`);
  return problems;
}

const MESSAGE_LINE = /^\s*(echo|Write-Warning|Write-Host|#)/;
const INSTALL_LINE = /^\s*(& )?npm (ci|install|\$install)\b/;

/** The launcher's install command lines, with their 1-based line numbers. */
function installLines(text: string): { line: number; text: string }[] {
  return text
    .split("\n")
    .map((t, i) => ({ line: i + 1, text: t }))
    .filter(({ text: t }) => !MESSAGE_LINE.test(t) && INSTALL_LINE.test(t));
}

/**
 * One message per install command line that does not pass --ignore-scripts,
 * and one when the launcher holds a different number of them than expected,
 * so a refactor cannot hide one from this check.
 */
function scriptProblems(file: string, text: string, expected: number): string[] {
  const lines = installLines(text);
  const problems = lines
    .filter(({ text: t }) => !/(^|\s)--ignore-scripts(\s|$)/.test(t))
    .map(({ line, text: t }) => `${file}:${line} runs "${t.trim()}" without --ignore-scripts`);
  if (lines.length !== expected) problems.push(`${file} has ${lines.length} npm install command lines, expected ${expected}`);
  return problems;
}

const readJson = async <T>(file: string): Promise<T> => JSON.parse(await readFile(file, "utf8")) as T;

describe("dependency policy on the repo", () => {
  it("pins every dependency in package.json to an exact version", async () => {
    expect(pinProblems(await readJson<Manifest>("package.json"))).toEqual([]);
  });

  it("allows only listed licences in package-lock.json", async () => {
    expect(licenseProblems(await readJson<Lockfile>("package-lock.json"))).toEqual([]);
  });

  it("resolves every locked package from the npm registry with a sha512 integrity", async () => {
    const lock = await readJson<Lockfile>("package-lock.json");
    expect(Object.keys(lock.packages).filter((p) => p.startsWith("node_modules/")).length).toBeGreaterThan(0);
    expect(provenanceProblems(lock)).toEqual([]);
  });

  it("installs one copy of each certificate package", async () => {
    const lock = await readJson<Lockfile>("package-lock.json");
    expect(Object.keys(lock.packages)).toContain("node_modules/@peculiar/asn1-schema");
    expect(certificateCopyProblems(lock)).toEqual([]);
    const second = "node_modules/@simplewebauthn/server/node_modules/@peculiar/asn1-schema";
    expect(certificateCopyProblems({ packages: { ...lock.packages, [second]: {} } })).toEqual([
      `@peculiar/asn1-schema is installed 2 times: node_modules/@peculiar/asn1-schema, ${second}`,
    ]);
  });

  it("keeps the certificate packages on one version, which the overrides take from dependencies", async () => {
    const manifest = await readJson<Manifest>("package.json");
    const lock = await readJson<Lockfile>("package-lock.json");
    expect(certificateVersionProblems(manifest, lock)).toEqual([]);
    const literal = { ...manifest, overrides: { owner: { "@peculiar/asn1-ecc": "3.3.0" } } };
    expect(certificateVersionProblems(literal, lock)).toEqual(['the override of @peculiar/asn1-ecc under owner is "3.3.0", not a $ and a name in dependencies']);
    const mixed = { packages: { "node_modules/@peculiar/asn1-schema": { version: "3.4.0" }, "node_modules/@peculiar/asn1-ecc": { version: "3.3.0" } } };
    expect(certificateVersionProblems(manifest, mixed)).toEqual(["the @peculiar/asn1-* packages are locked at 3.4.0, 3.3.0: give them one version in package.json"]);
  });

  it("installs with --ignore-scripts on every launcher command line", async () => {
    const zuke = await readFile("zuke", "utf8");
    const ps1 = await readFile("zuke.ps1", "utf8");
    expect([...scriptProblems("zuke", zuke, 2), ...scriptProblems("zuke.ps1", ps1, 1)]).toEqual([]);
  });

  it("audits only high-severity vulnerabilities outside CI, and says the signature check runs on CI only", async () => {
    const { audits, printed } = await runAudit(undefined);
    expect(audits).toEqual([["audit", "--audit-level=high"]]);
    expect(printed.filter((line) => CI_ONLY_LINE.test(line))).toHaveLength(1);
  });

  it("also checks registry signatures on CI, after the high-severity audit", async () => {
    const { audits, printed } = await runAudit("true");
    expect(audits).toEqual([["audit", "--audit-level=high"], ["audit", "signatures"]]);
    expect(printed.filter((line) => CI_ONLY_LINE.test(line))).toHaveLength(0);
  });
});

describe("dependency policy rules on bad input", () => {
  it("refuses a caret range", () => {
    expect(pinProblems({ dependencies: { left: "^1.0.0" } })).toEqual([
      'left in dependencies is "^1.0.0", not an exact version',
    ]);
  });

  it("refuses an npm alias to a range", () => {
    expect(pinProblems({ devDependencies: { y: "npm:x@^1" } })).toEqual([
      'y in devDependencies is "npm:x@^1", not an exact version',
    ]);
  });

  it("accepts exact versions, prereleases and aliases to them", () => {
    expect(
      pinProblems({ dependencies: { a: "1.2.3", b: "1.0.0-rc.1", c: "npm:@scope/c@2.0.0", d: "npm:d@0.1.0" } }),
    ).toEqual([]);
  });

  it("refuses a GPL-3.0 licence", () => {
    expect(licenseProblems({ packages: { "": {}, "node_modules/x": { license: "GPL-3.0" } } })).toEqual([
      "node_modules/x has license GPL-3.0, which is not allowed",
    ]);
  });

  it("refuses a package with no licence", () => {
    expect(licenseProblems({ packages: { "node_modules/x": {} } })).toEqual(["node_modules/x has no license"]);
  });

  it("refuses a package resolved from git", () => {
    const lock = { packages: { "node_modules/y": { resolved: "git+https://github.com/x/y.git", integrity: "sha512-a" } } };
    expect(provenanceProblems(lock)).toEqual([
      `node_modules/y resolves from git+https://github.com/x/y.git, not ${REGISTRY}`,
    ]);
  });

  it("refuses a package with no integrity", () => {
    const lock = { packages: { "node_modules/y": { resolved: `${REGISTRY}y/-/y-1.0.0.tgz` } } };
    expect(provenanceProblems(lock)).toEqual(["node_modules/y has no sha512 integrity"]);
  });

  it("refuses an npm ci line without --ignore-scripts", () => {
    const text = ["#!/bin/sh", 'echo "running npm install"', "      npm ci", "      npm install --ignore-scripts"].join("\n");
    expect(scriptProblems("zuke", text, 2)).toEqual(['zuke:3 runs "npm ci" without --ignore-scripts']);
  });

  it("refuses a launcher with no install command line, only messages that mention npm", () => {
    const text = ['echo "zuke: running npm install"', 'Write-Warning "npm ci failed"', "# npm install"].join("\n");
    expect(scriptProblems("zuke.ps1", text, 1)).toEqual(["zuke.ps1 has 0 npm install command lines, expected 1"]);
  });
});
