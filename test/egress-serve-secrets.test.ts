import { setImmediate as turn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { countingSecrets, type EgressSecretSources, EgressSourceError, sessionSecrets, SharedStoreReader } from "../src/egress/serve-secrets.js";
import { entry, fakeSources, FakeEnvironments, part } from "./egress-serve-fakes.js";
import { FakeSecretStore } from "./fake-secret-store.js";
import { FakeClock } from "./helpers.js";

const VALUES = { openai: "value-of-openai", stripe: "value-of-stripe", github: "value-of-github" };

/** A session's secrets over the two fakes. */
function setup(own = part()) {
  const { environments, store } = fakeSources();
  const secrets = sessionSecrets(own, environments, new SharedStoreReader(store, new FakeClock()));
  return { environments, values: store.data.values, data: store.data, secrets };
}

/** A store whose reads end only when the test says so, and when each started and ended by the clock. */
function heldStore(clock: FakeClock) {
  const reads: { startedAt: number; endedAt?: number; end: (values?: Record<string, string>) => void; fail: (error: Error) => void }[] = [];
  const store: EgressSecretSources["store"] = {
    readAll: () =>
      new Promise((resolve, reject) => {
        const read: (typeof reads)[number] = {
          startedAt: clock.now(),
          end: (values = VALUES) => {
            read.endedAt = clock.now();
            resolve(new Map(Object.entries(values)));
          },
          fail: reject,
        };
        reads.push(read);
      }),
  };
  return { reads, reader: new SharedStoreReader(store, clock) };
}

describe("the secrets that count for a session", () => {
  it("are the signed entries of the file's environment whose names the file has", async () => {
    const { environments, secrets } = setup();
    const openai = entry("openai", { hosts: ["*.example.com", "example.org"], wildcard: true, header: "X-Api-Key", prefix: "" });
    environments.give("prod", openai, entry("added-later"));
    expect(secrets.names).toEqual(["openai"]);
    expect(await secrets.current()).toEqual([openai]);
    expect(environments.asked).toEqual(["acme/app#1 acme/app"]);
  });

  it("are none once an entry is removed, with no environment, a binding that does not count, or another environment with the same name in it", async () => {
    const { environments, secrets } = setup();
    environments.give("prod", entry("openai"));
    expect(await secrets.current()).toHaveLength(1);
    environments.give("prod");
    expect(await secrets.current()).toEqual([]);
    environments.give("other", entry("openai"));
    expect(await secrets.current()).toEqual([]);
    for (const answer of [{ kind: "none" }, { kind: "refused", why: "it is not signed", binding: { kind: "track", target: "acme/app#1" }, environment: "prod" }] as const) {
      environments.answer = answer;
      expect(await secrets.current()).toEqual([]);
    }
    expect(environments.asked).toHaveLength(5);
  });

  it("fail with a code alone when the environments cannot be read", async () => {
    const environments = new FakeEnvironments();
    environments.failure = Object.assign(new Error("MARKER"), { code: "MARKER" });
    const secrets = sessionSecrets(part(), environments, new SharedStoreReader(new FakeSecretStore(), new FakeClock()));
    const error: unknown = await secrets.current().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EgressSourceError);
    expect(error).toMatchObject({ code: "ENVIRONMENTS_UNREADABLE" });
    expect(`${(error as Error).stack} ${JSON.stringify(error)} ${String((error as Error).cause)}`).not.toContain("MARKER");
  });
});

describe("a secret's value", () => {
  it("is the one the store has now, and nothing for a name without one", async () => {
    const { values, secrets } = setup();
    values.set("openai", "the first value");
    expect(await secrets.value("openai")).toBe("the first value");
    values.set("openai", "the second value");
    expect(await secrets.value("openai")).toBe("the second value");
    expect(await secrets.value("stripe")).toBeUndefined();
  });

  it("comes from one read for all calls that wait together, of any session and name", async () => {
    const clock = new FakeClock();
    const { reads, reader } = heldStore(clock);
    const environments = new FakeEnvironments();
    const sessions = [sessionSecrets(part(), environments, reader), sessionSecrets(part({ environment: "test" }), environments, reader)];
    const names = Object.keys(VALUES) as (keyof typeof VALUES)[];
    const calls = Array.from({ length: 50 }, (_, i) => ({ name: names[i % 3]!, value: sessions[i % 2]!.value(names[i % 3]!) }));
    await turn();
    expect(reads).toHaveLength(1);
    reads[0]!.end();
    for (const { name, value } of calls) expect(await value).toBe(VALUES[name]);
    await turn();
    expect(reads).toHaveLength(1);
  });

  it("comes from a later read for a call that came while one ran", async () => {
    const { reads, reader } = heldStore(new FakeClock());
    const first = reader.value("openai");
    await turn();
    const second = reader.value("openai");
    reads[0]!.end({ openai: "old" });
    expect(await first).toBe("old");
    await turn();
    expect(reads).toHaveLength(2);
    reads[1]!.end({ openai: "new" });
    expect(await second).toBe("new");
  });

  it("does not wait behind a session that calls without a pause, and reads are a second apart", async () => {
    const clock = new FakeClock();
    const { reads, reader } = heldStore(clock);
    const flood: Promise<unknown>[] = [];
    const callOften = (): void => {
      for (let i = 0; i < 20; i++) flood.push(reader.value("stripe"));
    };
    callOften();
    await turn();
    const other = reader.value("openai");
    for (let i = 0; i < 5; i++) {
      callOften();
      clock.advance(300);
      reads[i]!.end();
      await turn();
      if (i === 1) expect(await Promise.race([other, "waits"])).toBe(VALUES.openai);
      callOften();
      await turn();
      expect(reads).toHaveLength(i + 2);
      expect(reads[i + 1]!.startedAt - reads[i]!.endedAt!).toBeGreaterThanOrEqual(1_000);
    }
    reads[5]!.end();
    await Promise.all(flood.slice(0, 100));
  });

  it("is not read for calls 10 seconds old, which end without a value or an error", async () => {
    const clock = new FakeClock();
    const { reads, reader } = heldStore(clock);
    const first = reader.value("openai");
    await turn();
    const waiting = [reader.value("openai"), reader.value("stripe")];
    clock.advance(10_000);
    reads[0]!.end();
    expect(await first).toBe(VALUES.openai);
    expect(await Promise.all(waiting)).toEqual([undefined, undefined]);
    await turn();
    expect(reads).toHaveLength(1);
  });

  it("is given to a younger call alone when an old one waits with it, also when the read fails", async () => {
    for (const fails of [false, true]) {
      const clock = new FakeClock();
      const { reads, reader } = heldStore(clock);
      const first = reader.value("openai");
      await turn();
      const old = reader.value("openai");
      clock.advance(9_500);
      const young = reader.value("openai").catch((error: unknown) => (error as EgressSourceError).code);
      reads[0]!.end();
      await first;
      await turn();
      expect(reads).toHaveLength(2);
      if (fails) reads[1]!.fail(new Error("MARKER"));
      else reads[1]!.end();
      expect(await old).toBeUndefined();
      expect(await young).toBe(fails ? "SECRET_STORE_UNREADABLE" : VALUES.openai);
    }
  });

  it("fails with a code alone when the store cannot be read, and is read again for the next call", async () => {
    const { reads, reader } = heldStore(new FakeClock());
    const call = reader.value("openai").catch((e: unknown) => e);
    await turn();
    reads[0]!.fail(Object.assign(new Error("MARKER"), { code: "MARKER" }));
    const error = await call;
    expect(error).toBeInstanceOf(EgressSourceError);
    expect(error).toMatchObject({ code: "SECRET_STORE_UNREADABLE" });
    expect(`${(error as Error).stack} ${JSON.stringify(error)} ${String((error as Error).cause)}`).not.toContain("MARKER");
    const next = reader.value("openai");
    await turn();
    reads[1]!.end();
    expect(await next).toBe(VALUES.openai);
  });
});

describe("the secrets of a part that count now", () => {
  it("leave out one that names no variable or no host, as one only broker commands use would", async () => {
    const environments = new FakeEnvironments();
    environments.give("prod", entry("openai"), entry("no-variable", { variable: "" }), entry("no-host", { hosts: [] }));
    const counting = await countingSecrets(part({ names: ["no-host", "no-variable", "openai"] }), environments);
    expect(counting.map(({ secret }) => secret)).toEqual(["openai"]);
  });
});
