import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { EventBus } from "../src/events/bus.js";
import { parseTicketRef } from "../src/refs.js";
import { FakeClock, tempPaths } from "./helpers.js";

const TRACK = parseTicketRef("o/r#1");

/** A line as a newer Klyro would write it: a type and a field this build does not know. */
const newer = (id: number) => JSON.stringify({ id, at: "2026-12-10T12:00:00.000Z", type: "from-a-newer-klyro", track: "o/r#1", detail: "do this", extra: 7 });

async function setup() {
  const paths = await tempPaths();
  const clock = new FakeClock();
  const dir = join(paths.stateDir, "events");
  const bus = new EventBus({ dir, clock });
  const file = join(dir, "o__r__1.jsonl");
  await bus.append(TRACK, [{ type: "claimed", detail: "one" }]);
  return { paths, clock, bus, file };
}

describe("events of a newer Klyro", () => {
  it("are printed by a wait that runs on the older build, and not counted as trimmed", async () => {
    const { paths, clock, bus, file } = await setup();
    await bus.setCursor(TRACK, 1);
    await appendFile(file, `${newer(2)}\n${newer(3)}\n`);
    await bus.append(TRACK, [{ type: "merged", detail: "four" }]);
    let output = "";
    const deps = {
      env: {},
      paths,
      clock,
      run: async () => ({ code: 127, stdout: "", stderr: "" }),
      out: (t: string) => {
        output += t;
      },
      fail: () => {},
      interactive: async () => 0,
    };
    await buildProgram(deps).parseAsync(["node", "klyro", "events", "wait", "o/r#1"]);
    expect(output).not.toContain("TRIMMED");
    expect(output).toContain("2 2026-12-10T12:00:00.000Z FROM-A-NEWER-KLYRO do this");
    expect(output).toContain("4 2026-12-10T12:00:00.000Z MERGED four");
    expect(output).toContain("ACK with: klyro events ack o/r#1 4");
  });

  it("keep their ids: the next event gets a new one", async () => {
    const { bus, file } = await setup();
    await appendFile(file, `${newer(2)}\n`);
    expect((await bus.append(TRACK, [{ type: "merged", detail: "three" }])).map((e) => e.id)).toEqual([3]);
  });

  it("stay whole when the log is trimmed", async () => {
    const { bus, file } = await setup();
    await appendFile(file, `${newer(2)}\n`);
    await bus.append(TRACK, Array.from({ length: 999 }, () => ({ type: "claimed" as const, detail: "x" })));
    await appendFile(file, `${newer(1002)}\n`);
    await bus.append(TRACK, Array.from({ length: 999 }, () => ({ type: "claimed" as const, detail: "x" })));
    const lines = (await readFile(file, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(1000);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ id: 1002, type: "from-a-newer-klyro", extra: 7 });
  });

  it("are still skipped when the line is torn or its type is no plain word", async () => {
    const { bus, file } = await setup();
    await appendFile(file, `{"id":2,"at"\n${newer(3).replace("from-a-newer-klyro", "a b\\u001b")}\n`);
    expect((await bus.read(TRACK)).map((e) => e.id)).toEqual([1]);
  });
});
