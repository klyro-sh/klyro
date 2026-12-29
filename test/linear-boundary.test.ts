import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

const root = join(import.meta.dirname, "../src");

/** The .ts files under `dir` of src whose text matches. */
async function filesWith(dir: string, pattern: RegExp): Promise<string[]> {
  const found = [];
  for (const file of await readdir(join(root, dir), { recursive: true })) {
    if (file.endsWith(".ts") && pattern.test(await readFile(join(root, dir, file), "utf8"))) found.push(file);
  }
  return found;
}

it("keeps the Linear GraphQL endpoint inside its transport", async () => {
  expect(await filesWith("", /api\.linear\.app/)).toEqual([join("linear", "client.ts")]);
});

it("keeps Linear's rules out of the GitHub modules: src/github imports nothing from src/linear", async () => {
  const LINEAR = /["'][^"'\n]*\/linear\/[^"'\n]*["']|providers\.linear/;
  expect(await filesWith("github", LINEAR)).toEqual([]);
  expect(await filesWith("codehost", LINEAR)).toEqual(["registry.ts"]);
});

it("names Linear only where a provider is chosen or its settings are described", async () => {
  const named = (await filesWith("", /"linear[":]|LINEAR_API_KEY/)).filter((file) => !file.startsWith(join("linear", "")));
  // The provider list and codecs, the settings' own check and help, doctor's row, the environment a session never gets,
  // the owner's command and page row for the key with the guard's rule for it, which registered tracks a change of the
  // mapping stops, the one write that saves the mapping and the tracker together, and the name of the `klyro linear`
  // command in the list of those a track author is refused.
  expect(named.sort()).toEqual([join("commands", "linear.ts"), "config.ts", "doctor.ts", join("plugin", "hooks.ts"), "refs.ts", join("sessions", "author-commands.ts"), join("sessions", "tmux.ts"), "settings.ts", join("web", "shared-linear-connect.ts"), join("web", "shared-linear-key.ts"), join("web", "shared-settings-help.ts")]);
});
