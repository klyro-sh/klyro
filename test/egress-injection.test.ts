/** What happens to a request that may hold a secret's placeholder (klyro-sh/klyro#976). */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BodyScanner, type Head, judgeHead, type Pass, type Place, placeholderOf, type Refusal, withValues } from "../src/egress/injection.js";

const OPENAI = { secret: "openai", hosts: ["api.example.com"], header: "Authorization", prefix: "Bearer" };
const OTHER = { secret: "other", hosts: ["api.example.com"], header: "X-Api-Key", prefix: "" };
const VALUES = new Map([
  ["openai", "the first test value"],
  ["other", "the second test value"],
]);
const GOOD = ["Authorization", "Bearer klyro-secret:openai"];
const HOST = ["Host", "api.example.com"];

/** A request inside TLS to api.example.com, whose session has the secret `openai`. */
const judge = (over: Partial<Head> = {}): Pass | Refusal =>
  judgeHead({ tls: true, host: "api.example.com", port: 443, method: "GET", target: "/v1", rawHeaders: HOST, names: ["openai"], secrets: [OPENAI], ...over });
const withHeaders = (...headers: string[]): Partial<Head> => ({ rawHeaders: [...HOST, ...headers] });

function passed(over: Partial<Head>): Pass {
  const verdict = judge(over);
  if (verdict.kind !== "pass") throw new Error(`refused: ${verdict.text}`);
  return verdict;
}

const refused = (status: number, rule: string, misuse: [string, Place][] = []) => ({
  kind: "refuse",
  status,
  rule,
  text: expect.stringMatching(/^[^\r\n]+$/) as string,
  misuse: misuse.map(([secret, place]) => ({ secret, place })),
});
const misused = (place: Place, secret = "openai") => refused(403, "placeholder", [[secret, place]]);

describe("a placeholder in its own header", () => {
  it("is written as klyro-secret: and the name", () => {
    expect(placeholderOf("openai")).toBe("klyro-secret:openai");
  });

  it("is swapped for the value, with the prefix as signed", () => {
    for (const [name, value] of [GOOD, ["authorization", "bearer klyro-secret:openai"], ["AUTHORIZATION", " Bearer klyro-secret:openai\t"]] as [string, string][]) {
      const pass = passed(withHeaders(name, value));
      expect(pass.swaps).toEqual([{ header: name, prefix: "Bearer", secret: "openai" }]);
      expect(withValues(pass, VALUES)).toEqual([...HOST, name, "Bearer the first test value"]);
    }
  });

  it("is swapped alone in a header without a prefix, and beside another secret's", () => {
    const both = { names: ["openai", "other"], secrets: [OPENAI, OTHER] };
    const alone = passed({ ...both, ...withHeaders("x-api-key", "klyro-secret:other") });
    expect(withValues(alone, VALUES)).toEqual([...HOST, "x-api-key", "the second test value"]);
    const two = passed({ ...both, ...withHeaders(...GOOD, "Accept", "*/*", "X-Api-Key", "klyro-secret:other") });
    expect(two.swaps).toHaveLength(2);
    expect(withValues(two, VALUES)).toEqual([...HOST, "Authorization", "Bearer the first test value", "Accept", "*/*", "X-Api-Key", "the second test value"]);
  });

  it("is swapped below a wildcard host at any depth, and never for the bare name", () => {
    const at = (host: string) => judge({ host, rawHeaders: ["Host", host, ...GOOD], secrets: [{ ...OPENAI, hosts: ["*.example.com"] }] });
    for (const host of ["a.example.com", "a.b.example.com"]) expect(at(host), host).toMatchObject({ kind: "pass", swaps: [{ secret: "openai" }] });
    expect(at("example.com")).toEqual(misused("host"));
  });

  it("is refused outside TLS, as anywhere else in such a head", () => {
    const plain = { tls: false, port: 80 };
    for (const over of [withHeaders(...GOOD), withHeaders("X-Other", "klyro-secret:openai"), { target: "/klyro-secret:openai" }, { target: "/?a=klyro-secret%3Aopenai" }]) {
      expect(judge({ ...plain, ...over })).toEqual(misused("plain"));
    }
  });
});

describe("a request outside TLS without a placeholder", () => {
  it("passes with its headers as they came, whatever its form", () => {
    const rawHeaders = ["Host", "elsewhere.test", "Content-Length", "1", "Transfer-Encoding", "chunked", "Connection", "close"];
    expect(judge({ tls: false, port: 80, target: "http://api.example.com/", rawHeaders })).toEqual({
      kind: "pass",
      target: "http://api.example.com/",
      headers: rawHeaders,
      framed: { kind: "none" },
      swaps: [],
    });
  });
});

describe("a placeholder in the wrong place", () => {
  it("is refused in a header that is not its own, or not whole", () => {
    const wrong: string[][] = [
      ["X-Other", "Bearer klyro-secret:openai"],
      ["klyro-secret", "openai"],
      ["Klyro-Secret", "  openai"],
      [...GOOD, ...GOOD],
      [...GOOD, "authorization", "Bearer something"],
      ["Authorization", "Basic klyro-secret:openai"],
      ["Authorization", "klyro-secret:openai"],
      ["Authorization", "Bearer  klyro-secret:openai"],
      ["Authorization", "Bearer x klyro-secret:openai"],
      ["Authorization", "x Bearer klyro-secret:openai"],
      ["Authorization", "Bearer klyro-secret:openai x"],
      ["Authorization", "Bearer klyro-secret:openai, Bearer klyro-secret:openai"],
      [...GOOD, "Connection", "close, authorization"],
      ["Proxy-Authorization", "Bearer klyro-secret:openai"],
    ];
    for (const headers of wrong) expect(judge(withHeaders(...headers)), headers.join(" ")).toEqual(misused("header"));
  });

  it("is refused in the path and the query, also percent-encoded and beside a malformed %", () => {
    const encoded = [..."klyro-secret:openai"].map((c) => `%${c.charCodeAt(0).toString(16)}`).join("");
    expect(judge({ target: "/a/klyro-secret:openai/b?c=d" })).toEqual(misused("path"));
    expect(judge({ target: `/${encoded}` })).toEqual(misused("path"));
    for (const query of ["b=klyro-secret:openai", "a=%zz&b=klyro%2Dsecret%3Aopenai", "a=%zz&b=klyro%2Dsecret%3aopenai", `a=${encoded}`, `a=${encoded.toUpperCase()}&%`]) {
      expect(judge({ target: `/?${query}` }), query).toEqual(misused("query"));
    }
  });

  it("is refused for a host that is not the secret's, and once the secret no longer counts", () => {
    expect(judge({ ...withHeaders(...GOOD), secrets: [{ ...OPENAI, hosts: ["api.example.org"] }] })).toEqual(misused("host"));
    expect(judge({ ...withHeaders(...GOOD), secrets: [] })).toEqual(misused("host"));
  });

  it("is refused in the header of another secret of the same host", () => {
    const own = { ...OTHER, prefix: "Bearer" };
    const verdict = judge({ names: ["openai", "other"], secrets: [OPENAI, own], ...withHeaders("Authorization", "Bearer klyro-secret:other", "X-Api-Key", "Bearer klyro-secret:openai") });
    expect(verdict).toEqual(refused(403, "placeholder", [["other", "header"], ["openai", "header"]]));
  });

  it("is reported once per secret, with the first place that applies", () => {
    const everywhere = { target: "/klyro-secret:openai?klyro-secret:openai", ...withHeaders(...GOOD, "X-Other", "klyro-secret:openai") };
    expect(judge(everywhere)).toEqual(misused("path"));
    expect(judge({ ...everywhere, target: "/?klyro-secret:openai" })).toEqual(misused("query"));
    expect(judge({ ...everywhere, secrets: [] })).toEqual(misused("host"));
    // Its own header does not excuse the query.
    expect(judge({ target: "/?klyro-secret:openai", ...withHeaders(...GOOD) })).toEqual(misused("query"));
    expect(judge({ ...everywhere, target: "/klyro-secret:openai?klyro-secret:other", names: ["openai", "other"], secrets: [OPENAI] })).toEqual(
      refused(403, "placeholder", [["openai", "path"], ["other", "host"]]),
    );
  });
});

describe("the name of a placeholder", () => {
  it("is the longest run of its characters", () => {
    const text = withHeaders("X-Other", "klyro-secret:openai-2");
    expect(judge(text).kind).toBe("pass");
    expect(judge({ ...text, names: ["openai", "openai-2"] })).toEqual(misused("host", "openai-2"));
    expect(judge(withHeaders("X-Other", "KLYRO-SECRET:openai")).kind).toBe("pass");
    expect(judge(withHeaders("X-Other", "klyro-secret:OPENAI")).kind).toBe("pass");
  });

  it("is found inside the run of an earlier one", () => {
    for (const text of ["klyro-secret:klyro-secret:openai", "klyro-secret:openklyro-secret:openai"]) {
      expect(judge(withHeaders("X-Other", text)), text).toEqual(misused("header"));
      expect(judge({ target: `/?a=${text}` }), text).toEqual(misused("query"));
    }
  });
});

describe("the form of a request inside TLS", () => {
  it("must say the length of the body once", () => {
    const faults = [
      ["Content-Length", "1", "Transfer-Encoding", "chunked"],
      ["Content-Length", "1", "content-length", "1"],
      ["Transfer-Encoding", "chunked", "Transfer-Encoding", "chunked"],
      ...["", "+1", "-1", "1, 1", "0x1", "1.0", "1 1"].map((length) => ["Content-Length", length]),
      ...["", "gzip", "gzip, chunked", "chunked, chunked", "identity", "xchunked"].map((coding) => ["Transfer-Encoding", coding]),
    ];
    for (const fault of faults) expect(judge(withHeaders(...fault, ...GOOD)), fault.join(" ")).toEqual(refused(400, "framing"));
    expect(passed(withHeaders("Transfer-Encoding", "chunked")).framed).toEqual({ kind: "chunked" });
    expect(passed(withHeaders("transfer-encoding", "Chunked")).framed).toEqual({ kind: "chunked" });
    expect(passed(withHeaders("Content-Length", "90071992547409931")).framed).toEqual({ kind: "length", length: "90071992547409931" });
    expect(passed({}).framed).toEqual({ kind: "none" });
  });

  it("must have a method, a target and no upgrade that Klyro passes on", () => {
    for (const method of ["TRACE", "CONNECT", "trace"]) expect(judge({ method, ...withHeaders(...GOOD) })).toEqual(refused(400, "method"));
    for (const target of ["http://other.example.com/", "", "*", "v1", "?a=b"]) expect(judge({ target }), target).toEqual(refused(400, "target"));
    for (const method of ["OPTIONS", "options"]) expect(passed({ method, target: "*" }).target).toBe("*");
    expect(judge(withHeaders("Upgrade", "websocket", ...GOOD))).toEqual(refused(403, "upgrade"));
  });

  it("must name the host and port of the connection once", () => {
    const wrong = [[], [...HOST, ...HOST], ...["other.example.com", "api.example.com:8443", "api.example.com:", "api.example.com:0443", "api.example.com:443:443", "x@api.example.com", ""].map((h) => ["Host", h])];
    for (const rawHeaders of wrong) expect(judge({ rawHeaders }), rawHeaders.join(" ")).toEqual(refused(400, "host"));
    for (const host of ["API.Example.com.", "api.example.com:443"]) expect(passed({ rawHeaders: ["host", host] }).headers).toEqual(HOST);
    expect(judge({ port: 8443 })).toEqual(refused(400, "host"));
    expect(passed({ port: 8443, rawHeaders: ["Host", "api.example.com:8443"] }).headers).toEqual(["Host", "api.example.com:8443"]);
  });

  it("reports a replayed placeholder when the host or the target is wrong", () => {
    expect(judge({ rawHeaders: ["Host", "evil.test", ...GOOD] })).toEqual(refused(400, "host", [["openai", "host"]]));
    expect(judge({ target: "http://evil.test/", ...withHeaders(...GOOD) })).toEqual(refused(400, "target", [["openai", "host"]]));
  });

  it("is checked in a fixed order", () => {
    const rawHeaders = ["Content-Length", "x", "Upgrade", "x", ...GOOD];
    const all = { method: "TRACE", target: "", rawHeaders };
    expect(judge(all)).toMatchObject({ rule: "framing" });
    expect(judge({ ...all, rawHeaders: rawHeaders.slice(2) })).toMatchObject({ rule: "method" });
    expect(judge({ target: "", rawHeaders: rawHeaders.slice(2) })).toMatchObject({ rule: "target" });
    expect(judge({ rawHeaders: rawHeaders.slice(2) })).toMatchObject({ rule: "upgrade" });
    expect(judge({ rawHeaders: GOOD })).toMatchObject({ rule: "host" });
  });
});

describe("what goes on to the host", () => {
  it("is the target byte for byte", () => {
    for (const target of ["//evil.test/x", "/a/../b", "/%2e%2e/"]) expect(passed({ target }).target).toBe(target);
  });

  it("is each header in its order and spelling, but for those between a client and its proxy", () => {
    const pass = passed({
      rawHeaders: [
        ...["aCCept", "*/*", "Cookie", "a=1", "Connection", "close, X-Hop", "X-Hop", "1", "connection", "x-hop-2", "X-Hop-2", "2"],
        ...["host", "API.example.com", "Keep-Alive", "timeout=5", "Proxy-Connection", "close", "Proxy-Authorization", "Basic abc", "Proxy-Authenticate", "x"],
        ...["TE", "trailers", "Trailer", "X-Sum", "Expect", "100-continue", "Content-Length", "3", "Cookie", "b=2"],
      ],
    });
    expect(pass.headers).toEqual([...HOST, "aCCept", "*/*", "Cookie", "a=1", "Cookie", "b=2"]);
    expect(pass.framed).toEqual({ kind: "length", length: "3" });
  });
});

describe("the values", () => {
  it("are refused when missing or not a secret's value, with nothing of them in the error", () => {
    const pass = passed(withHeaders(...GOOD));
    const messages = [undefined, "", "a good beginning\r\nX-Evil: 1"].map((value) => {
      try {
        withValues(pass, new Map(value === undefined ? [] : [["openai", value]]));
      } catch (error) {
        return (error as Error).message;
      }
      return "no error";
    });
    expect(new Set(messages).size).toBe(1);
    expect(messages[0]).toContain("openai");
    expect(messages[0]).not.toMatch(/beginning|Evil|[\r\n]/);
  });

  it("are put nowhere when the header of a swap is not among the headers", () => {
    const pass: Pass = { ...passed(withHeaders(...GOOD)), headers: [...HOST, "X-Other", "Authorization"] };
    expect(() => withValues(pass, new Map([["openai", "sk-value-of-openai"]]))).toThrow(
      /^The header for the secret openai is not in the request, so the request was not sent$/,
    );
  });
});

describe("the text of a refusal", () => {
  it("says all that its rule allows", () => {
    const textOf = (request: Partial<Head>): string => {
      const verdict = judge(request);
      return verdict.kind === "refuse" ? verdict.text : "passed";
    };
    expect(textOf(withHeaders("Content-Length", "x"))).toContain("only once, by a Content-Length of digits or by Transfer-Encoding: chunked.");
    expect(textOf({ target: "*" })).toContain("a path that starts with /, or * for OPTIONS.");
    expect(textOf({ rawHeaders: [] })).toContain("the host and port of the connection, where port 443 may be left out.");
    expect(textOf(withHeaders(...GOOD, "Connection", "Authorization"))).toContain("only once and not be named by Connection.");
  });

  it("holds nothing of the request but a secret's name", () => {
    const zz = "zzqq";
    const requests: Partial<Head>[] = [
      { tls: false, ...withHeaders(`X-${zz}`, `${zz} klyro-secret:openai`) },
      { ...withHeaders("Content-Length", zz) },
      { method: "TRACE", target: `/${zz}` },
      { target: zz },
      { ...withHeaders("Upgrade", zz) },
      { rawHeaders: ["Host", `${zz}.test`, ...GOOD] },
      { target: `/${zz}/klyro-secret:openai` },
      { target: `/?${zz}=klyro-secret:openai` },
      { ...withHeaders(`X-${zz}`, "klyro-secret:openai") },
      { host: `${zz}.test`, rawHeaders: ["Host", `${zz}.test`, ...GOOD] },
    ];
    for (const request of requests) {
      const verdict = judge(request);
      expect(verdict.kind).toBe("refuse");
      const { text, rule } = verdict as Refusal;
      expect(text).toContain(`(${rule})`);
      expect(text).not.toMatch(/zzqq|api\.example\.com|[\r\n]/);
      if (rule === "placeholder") expect(text).toContain("openai");
    }
  });
});

/** Sends `chunks` through a scanner: what came out, and each name found. */
function scan(names: string[], chunks: Buffer[]): { out: string; found: string[] } {
  const scanner = new BodyScanner(names);
  const answers = [...chunks.map((chunk) => scanner.push(chunk)), scanner.end()];
  return { out: Buffer.concat(answers.map((a) => a.bytes)).toString("latin1"), found: answers.flatMap((a) => a.found ?? []) };
}

/** `text` whole, cut in two at every place, and byte by byte. */
function cuts(text: string): Buffer[][] {
  const body = Buffer.from(text, "latin1");
  return [[body], ...[...body.keys()].map((at) => [body.subarray(0, at), body.subarray(at)]), [...body].map((byte) => Buffer.from([byte]))];
}

/** mulberry32: numbers from 0 to 1 that are the same in every run. */
function numbers(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

describe("the scanner of a body", () => {
  it("names the secret at every cut, and never gives out the placeholder's last byte", () => {
    for (const before of ['{"key": "', "klyro-secret:", "klyro-secret:open", "klyro-klyro-secre"]) {
      for (const after of ['"} and more', ""]) {
        for (const chunks of cuts(`${before}klyro-secret:openai${after}`)) expect(scan(["openai"], chunks)).toEqual({ out: before, found: ["openai"] });
      }
    }
  });

  it("finds one that only the body's end completes", () => {
    const scanner = new BodyScanner(["openai"]);
    expect(scanner.push(Buffer.from("a klyro-secret:openai"))).toEqual({ bytes: Buffer.from("a ") });
    expect(scanner.end()).toEqual({ bytes: Buffer.alloc(0), found: "openai" });
  });

  it("names the longest name alone, and lets a name it does not know pass", () => {
    for (const chunks of cuts("klyro-secret:openai-2")) {
      expect(scan(["openai", "openai-2"], chunks)).toEqual({ out: "", found: ["openai-2"] });
      expect(scan(["openai"], chunks)).toEqual({ out: "klyro-secret:openai-2", found: [] });
      expect(scan([], chunks)).toEqual({ out: "klyro-secret:openai-2", found: [] });
    }
  });

  it("gives out nothing more once it found one", () => {
    const scanner = new BodyScanner(["openai"]);
    expect(scanner.push(Buffer.from("klyro-secret:openai "))).toEqual({ bytes: Buffer.alloc(0), found: "openai" });
    expect(scanner.push(Buffer.from("more"))).toEqual({ bytes: Buffer.alloc(0) });
    expect(scanner.end()).toEqual({ bytes: Buffer.alloc(0) });
  });

  it("gives out a body without one byte for byte, at any cuts", () => {
    const names = ["openai", "openai-2", "k"];
    const next = numbers(976);
    const below = (n: number): number => Math.floor(next() * n);
    const pieces = ["klyro-", "klyro-secret:", "klyro-secret", "k", "open", "openai", "ai-", "-3", ":", " ", "\n", "\xff", "\x00"];
    let bodies = 0;
    while (bodies < 200) {
      const body =
        bodies % 2 === 0
          ? Buffer.from(Array.from({ length: below(60) }, () => pieces[below(pieces.length)]!).join(""), "latin1")
          : Buffer.from(Array.from({ length: below(400) }, () => below(256)));
      if (/klyro-secret:(openai|openai-2|k)(?![A-Za-z0-9-])/.test(body.toString("latin1"))) continue;
      bodies++;
      const chunks: Buffer[] = [];
      for (let at = 0; at < body.length; ) {
        const size = 1 + below(30);
        chunks.push(body.subarray(at, at + size));
        at += size;
      }
      expect(scan(names, chunks)).toEqual({ out: body.toString("latin1"), found: [] });
    }
  });

  it("holds back at most 76 bytes, in memory of its own", () => {
    const longest = "a".repeat(63);
    const scanner = new BodyScanner([longest]);
    const chunk = Buffer.alloc(1024 * 1024, "klyro-klyro-secret:");
    chunk.write(placeholderOf(longest), chunk.length - 76);
    expect(scanner.push(chunk).bytes).toHaveLength(chunk.length - 76);
    chunk.fill("x");
    expect(scanner.push(Buffer.from("a")).bytes.toString()).toBe(`${placeholderOf(longest)}a`);
    expect(new BodyScanner([longest]).push(chunk).bytes).toHaveLength(chunk.length);
  });
});

describe("the file of the rules", () => {
  it("imports nothing that opens a connection or a file, but for types", () => {
    const source = readFileSync(new URL("../src/egress/injection.ts", import.meta.url), "utf8");
    const imports = source.match(/^import .*$/gm) ?? [];
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.filter((line) => /["'](node:)?(net|tls|http|https|fs)(\/[a-z]+)?["']/.test(line) && !line.startsWith("import type "))).toEqual([]);
    expect(source).not.toMatch(/\bimport\(|\brequire\(/);
  });
});
