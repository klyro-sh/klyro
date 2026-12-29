import { copyFile, mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { createEgressFile, egressFile } from "../src/egress/session-file.js";
import { runProcess } from "../src/exec.js";
import { takeSnapshot } from "../src/snapshot.js";
import { FakeClock, tempDir, tempPaths } from "./helpers.js";

// The temporary file of a write to egress.json stays beside it, as when a snapshot runs in the middle of the write.
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  const rename: typeof original.rename = (from, to) => (String(to).endsWith("/egress.json") ? copyFile(from, to) : original.rename(from, to));
  return { ...original, rename };
});

it("leaves out the temporary file that writing a session's egress file really makes", async () => {
  const paths = await tempPaths();
  const { stateDir } = paths;
  const clock = new FakeClock();
  await createEgressFile({ stateDir, session: "a", hosts: ["example.com"], clock, portFree: async () => true });
  const names = await readdir(dirname(egressFile(stateDir, "a")));
  expect(names).toHaveLength(2);
  expect(names).toContain("egress.json");

  const home = await tempDir();
  const { file } = await takeSnapshot({ paths, config: parseConfig({ timeZone: "UTC", snapshots: { dir: join(home, "snaps") } }), run: runProcess, clock, home });
  const listing = await runProcess("tar", ["-tzf", file ?? ""]);
  expect(listing.stdout.split("\n").filter(Boolean)).toEqual(["state/sessions/", "state/sessions/a/"]);
});

it("leaves out Klyro's short-lived folders and the egress proxy's certificates", async () => {
  const paths = await tempPaths();
  await mkdir(join(paths.stateDir, "run", "verify-abc123"), { recursive: true });
  await writeFile(join(paths.stateDir, "run", "verify-abc123", "package.json"), "{}\n");
  await mkdir(join(paths.stateDir, "egress-ca", "a"), { recursive: true });
  await writeFile(join(paths.stateDir, "egress-ca", "a", "ca.pem"), "x\n");
  await writeFile(join(paths.stateDir, "clerk.json"), "{}\n");
  const home = await tempDir();
  const { file } = await takeSnapshot({ paths, config: parseConfig({ timeZone: "UTC", snapshots: { dir: join(home, "snaps") } }), run: runProcess, clock: new FakeClock(), home });
  const listing = await runProcess("tar", ["-tzf", file ?? ""]);
  expect(listing.stdout.split("\n").filter(Boolean)).toEqual(["state/clerk.json"]);
});
