import type { EnvironmentSecret } from "../environments/store.js";
import { isSecretValue } from "../secret-store/store.js";
import { hostKey, parseAllowlist } from "./allowlist.js";

/**
 * The rules on a request that may hold the placeholder of a secret (SPEC.md
 * "Injection"): pass it on, with these placeholders to swap for their values,
 * or refuse it. There is no connection, clock or file here: proxy.ts and
 * tls-end.ts have those.
 */

/** How the request's body is framed. A length stays text, so that a large one is not rounded. */
export type Framing = { kind: "none" } | { kind: "length"; length: string } | { kind: "chunked" };
/** Where a placeholder stood that may not stand there. */
export type Place = "plain" | "host" | "path" | "query" | "header";
export type Rule = "framing" | "method" | "target" | "upgrade" | "host" | "placeholder";

export type Head = {
  /** Whether the request came inside TLS that Klyro ended. */
  tls: boolean;
  /** Where the connection goes, already checked against the session's list. */
  host: string;
  port: number;
  /** These three as `node:http` gives them. */
  method: string;
  target: string;
  rawHeaders: readonly string[];
  /** The names of all the session's secrets. */
  names: readonly string[];
  /** The secrets that count now. */
  secrets: readonly Pick<EnvironmentSecret, "secret" | "hosts" | "header" | "prefix">[];
};

export type Pass = {
  kind: "pass";
  /** Byte for byte as it came. */
  target: string;
  /** Name and value in turn, like `rawHeaders`, with the placeholders still in. */
  headers: readonly string[];
  /** Of a request inside TLS alone. Outside TLS it is always `none`, also with a body: the proxy library checks and sends that one. */
  framed: Framing;
  /** Each `header` is spelled as in `headers`; each `prefix` as the owner signed it. */
  swaps: readonly { header: string; prefix: string; secret: string }[];
};

export type Refusal = {
  kind: "refuse";
  status: 400 | 403;
  rule: Rule;
  /** One line for the client: it holds nothing of the request but a secret's name. */
  text: string;
  /** Each secret whose placeholder was misused, once. */
  misuse: readonly { secret: string; place: Place }[];
};

const MARK = "klyro-secret:";

/** Headers between a client and its proxy, in lower case, and those Klyro writes itself. */
const NOT_PASSED_ON = [
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authorization",
  "proxy-authenticate",
  "te",
  "trailer",
  "expect",
];

const RULE_TEXTS: Record<Exclude<Rule, "placeholder">, string> = {
  framing: "the length of its body may be said only once, by a Content-Length of digits or by Transfer-Encoding: chunked",
  method: "CONNECT and TRACE are not allowed here",
  target: "its target must be a path that starts with /, or * for OPTIONS",
  upgrade: "an upgrade is not allowed",
  host: "its Host header must be there once and name the host and port of the connection, where port 443 may be left out",
};

const PLACE_TEXTS: Record<Place, string> = {
  plain: "goes out over HTTPS only",
  host: "is not for this host, or may not be used now",
  path: "may not stand in a path",
  query: "may not stand in a query",
  header: "may only be the whole value of its own header, after its prefix, and that header may be there only once and not be named by Connection",
};

/** What a worker writes where a secret's value goes. */
export function placeholderOf(name: string): string {
  return MARK + name;
}

/** The names whose placeholder `text` holds. A run of name characters never holds a colon, so this reads each run at most once. */
export function namesIn(text: string, names: ReadonlySet<string>): string[] {
  return [...text.matchAll(/klyro-secret:(?=([A-Za-z0-9-]*))/g)].map((match) => match[1]!).filter((name) => names.has(name));
}

/** Decodes each valid `%XX` by itself, once, and leaves the rest: a malformed one neither throws nor hides what follows. */
function decodedOnce(text: string): string {
  return text.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** A header as the rules compare it. */
interface Header {
  readonly name: string;
  readonly key: string;
  /** As it came. */
  readonly raw: string;
  /** Without the spaces and tabs around it, which are no part of a value in HTTP. */
  readonly value: string;
}

/** A loop, since a pattern for the space at the end takes quadratic time on a value full of spaces. */
function withoutSpaceAround(text: string): string {
  const isSpace = (at: number): boolean => text[at] === " " || text[at] === "\t";
  let [start, stop] = [0, text.length];
  while (start < stop && isSpace(start)) start++;
  while (stop > start && isSpace(stop - 1)) stop--;
  return text.slice(start, stop);
}

export function headersOf(rawHeaders: readonly string[]): Header[] {
  const headers: Header[] = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const [name, raw] = [rawHeaders[i]!, rawHeaders[i + 1]!];
    headers.push({ name, key: name.toLowerCase(), raw, value: withoutSpaceAround(raw) });
  }
  return headers;
}

const valuesOf = (headers: readonly Header[], key: string): string[] => headers.filter((h) => h.key === key).map((h) => h.value);

/** The headers that `Connection` names, in lower case: they are only for the next hop. */
export function namedByConnection(headers: readonly Header[]): string[] {
  return valuesOf(headers, "connection").flatMap((value) => value.split(",").map((name) => name.trim().toLowerCase()));
}

/** Undefined when two servers could read the end of the body in two places. */
function framingOf(headers: readonly Header[]): Framing | undefined {
  const lengths = valuesOf(headers, "content-length");
  const codings = valuesOf(headers, "transfer-encoding");
  if (lengths.length + codings.length > 1) return undefined;
  const [length] = lengths;
  if (length !== undefined) return /^[0-9]+$/.test(length) ? { kind: "length", length } : undefined;
  const [coding] = codings;
  if (coding !== undefined) return coding.toLowerCase() === "chunked" ? { kind: "chunked" } : undefined;
  return { kind: "none" };
}

/** Whether the one `Host` names this host and port. The port is compared as text, so an empty one and `0443` do not. */
function namesHost(headers: readonly Header[], host: string, port: number): boolean {
  const values = valuesOf(headers, "host");
  if (values.length !== 1) return false;
  const [, name, portText] = /^([^:]*)(?::(.*))?$/.exec(values[0]!) ?? [];
  return name !== undefined && hostKey(name) === host && (portText ?? "443") === String(port);
}

/** Whether `value` is the placeholder after the prefix. Only the prefix may differ in case. */
function isWhole(value: string, prefix: string, placeholder: string): boolean {
  const before = prefix === "" ? "" : `${prefix} `;
  return (
    value.length === before.length + placeholder.length &&
    value.endsWith(placeholder) &&
    value.slice(0, before.length).toLowerCase() === before.toLowerCase()
  );
}

const refuse = (status: 400 | 403, rule: Exclude<Rule, "placeholder">, misuse: Refusal["misuse"] = []): Refusal => ({
  kind: "refuse",
  status,
  rule,
  text: `Klyro's egress proxy refused this request (${rule}): ${RULE_TEXTS[rule]}.`,
  misuse,
});

const refuseMisuse = (misuse: Refusal["misuse"]): Refusal => ({
  kind: "refuse",
  status: 403,
  rule: "placeholder",
  text: `Klyro's egress proxy refused this request (placeholder): the secret ${misuse[0]!.secret} ${PLACE_TEXTS[misuse[0]!.place]}.`,
  misuse,
});

/** Says what happens to a request, from its head alone. */
export function judgeHead(head: Head): Pass | Refusal {
  const names = new Set(head.names);
  const headers = headersOf(head.rawHeaders);
  const host = hostKey(head.host);
  const method = head.method.toUpperCase();

  const queryAt = head.target.indexOf("?");
  const path = queryAt === -1 ? head.target : head.target.slice(0, queryAt);
  const query = queryAt === -1 ? "" : head.target.slice(queryAt);
  const inTarget = (part: string): Set<string> => new Set([...namesIn(part, names), ...namesIn(decodedOnce(part), names)]);
  const inPath = inTarget(path);
  const inQuery = inTarget(query);
  // As one line, so that a header called klyro-secret is found too.
  const inHeaders = headers.map((header) => ({ header, found: namesIn(`${header.key}:${header.value}`, names) }));

  /** Every secret whose placeholder the head holds, right or wrong, at one place. */
  const allAt = (place: Place): Refusal["misuse"] => {
    const found = new Set([...inPath, ...inQuery, ...inHeaders.flatMap((line) => line.found)]);
    return [...found].map((secret) => ({ secret, place }));
  };

  if (!head.tls) {
    const misuse = allAt("plain");
    if (misuse.length > 0) return refuseMisuse(misuse);
    return { kind: "pass", target: head.target, headers: head.rawHeaders, framed: { kind: "none" }, swaps: [] };
  }

  const framed = framingOf(headers);
  if (framed === undefined) return refuse(400, "framing");
  if (["CONNECT", "TRACE"].includes(method)) return refuse(400, "method");
  if (!head.target.startsWith("/") && !(head.target === "*" && method === "OPTIONS")) return refuse(400, "target", allAt("host"));
  if (headers.some((h) => h.key === "upgrade")) return refuse(403, "upgrade");
  if (!namesHost(headers, host, head.port)) return refuse(400, "host", allAt("host"));

  const dropped = new Set([...NOT_PASSED_ON, ...namedByConnection(headers)]);
  const here = new Map(head.secrets.filter((s) => parseAllowlist(s.hosts).allows(host, head.port)).map((s) => [s.secret, s]));

  const swaps: Pass["swaps"][number][] = [];
  const wrongHeader = new Set<string>();
  for (const { header, found } of inHeaders) {
    for (const name of found) {
      const secret = here.get(name);
      const right =
        secret !== undefined &&
        header.key === secret.header.toLowerCase() &&
        !dropped.has(header.key) &&
        valuesOf(headers, header.key).length === 1 &&
        isWhole(header.value, secret.prefix, placeholderOf(name));
      if (right) swaps.push({ header: header.name, prefix: secret.prefix, secret: name });
      else wrongHeader.add(name);
    }
  }

  const misuse = [...new Set([...inPath, ...inQuery, ...wrongHeader])].map((secret) => {
    const place: Place = !here.has(secret) ? "host" : inPath.has(secret) ? "path" : inQuery.has(secret) ? "query" : "header";
    return { secret, place };
  });
  if (misuse.length > 0) return refuseMisuse(misuse);

  const passedOn = headers.filter((h) => !dropped.has(h.key)).flatMap((h) => [h.name, h.raw]);
  return { kind: "pass", target: head.target, headers: ["Host", head.port === 443 ? host : `${host}:${head.port}`, ...passedOn], framed, swaps };
}

/** The headers of `pass` with the values in. Throws, with nothing of the value, when one is missing or is not a secret's value, or when its header is not in `pass`. */
export function withValues(pass: Pass, values: ReadonlyMap<string, string>): readonly string[] {
  const headers = [...pass.headers];
  for (const { header, prefix, secret } of pass.swaps) {
    const value = values.get(secret);
    if (value === undefined || !isSecretValue(value)) {
      throw new Error(`The value of the secret ${secret} is missing or breaks the rules for a value, so the request was not sent`);
    }
    // A swap's header stands in the request once.
    const at = headers.findIndex((text, i) => i % 2 === 0 && text === header);
    // Without this, the value would take the place of the first header's name, `Host`.
    if (at === -1) throw new Error(`The header for the secret ${secret} is not in the request, so the request was not sent`);
    headers[at + 1] = prefix === "" ? value : `${prefix} ${value}`;
  }
  return headers;
}

const isNameByte = (byte: number): boolean =>
  (byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a) || byte === 0x2d;

/**
 * Finds a placeholder in a body as it streams, also one cut between chunks. It
 * holds back only the bytes at the end that could still become one, and once
 * it found one it gives out nothing more.
 */
export class BodyScanner {
  private readonly names: ReadonlySet<string>;
  private readonly placeholders: readonly string[];
  private readonly longest: number;
  private held: Buffer = Buffer.alloc(0);
  private done = false;

  constructor(names: readonly string[]) {
    this.names = new Set(names);
    this.placeholders = names.map(placeholderOf);
    this.longest = Math.max(0, ...this.placeholders.map((p) => p.length));
  }

  /** The bytes that may go on, and the secret whose placeholder is complete. */
  push(chunk: Buffer): { bytes: Buffer; found?: string } {
    return this.read(chunk, false);
  }

  /** The rest of the body, or the secret whose placeholder only the body's end completed. */
  end(): { bytes: Buffer; found?: string } {
    return this.read(Buffer.alloc(0), true);
  }

  private read(chunk: Buffer, ended: boolean): { bytes: Buffer; found?: string } {
    if (this.done) return { bytes: Buffer.alloc(0) };
    const bytes = this.held.length === 0 ? chunk : Buffer.concat([this.held, chunk]);
    const hit = this.find(bytes, ended);
    this.done = ended || hit !== undefined;
    if (hit !== undefined) {
      this.held = Buffer.alloc(0);
      return { bytes: bytes.subarray(0, hit.at), found: hit.name };
    }
    const keep = ended ? 0 : this.unfinished(bytes);
    // A copy: the caller may use its chunk's memory again.
    this.held = Buffer.from(bytes.subarray(bytes.length - keep));
    return { bytes: bytes.subarray(0, bytes.length - keep) };
  }

  /** The first complete placeholder. One that reaches the end of `bytes` is complete only when the body ended: its name could go on. */
  private find(bytes: Buffer, ended: boolean): { at: number; name: string } | undefined {
    for (let at = bytes.indexOf(MARK); at !== -1; at = bytes.indexOf(MARK, at + 1)) {
      const start = at + MARK.length;
      let stop = start;
      while (stop < bytes.length && isNameByte(bytes[stop]!)) stop++;
      if (stop === bytes.length && !ended) return undefined;
      const name = bytes.toString("latin1", start, stop);
      if (this.names.has(name)) return { at, name };
    }
    return undefined;
  }

  /** How many bytes at the end are the beginning of a placeholder, or a whole one. */
  private unfinished(bytes: Buffer): number {
    const tail = bytes.toString("latin1", Math.max(0, bytes.length - this.longest));
    for (let at = tail.indexOf("k"); at !== -1; at = tail.indexOf("k", at + 1)) {
      const rest = tail.slice(at);
      if (this.placeholders.some((p) => p.startsWith(rest))) return rest.length;
    }
    return 0;
  }
}
