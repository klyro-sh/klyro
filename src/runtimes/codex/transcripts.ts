import { constants, type Dirent } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { isNotFound } from "../../fsutil.js";
import { codexHomeDir, type Env, resolvePaths } from "../../paths.js";
import { safeText } from "../../text.js";
import { lastEntryReader, NODE_FILES, type TranscriptFileHandle, type TranscriptFileSystem } from "../last-entry.js";
import { helperTypeText, modelId, tokenCount } from "../transcript-fields.js";
import type { TranscriptFile, TranscriptSource, UsageLine } from "../types.js";

/**
 * Codex's session files, written from its source at tag `rust-v0.180.0`:
 * `sessions/<yyyy>/<mm>/<dd>/rollout-<time>-<thread id>.jsonl` in the home
 * folder of Klyro's own Codex sessions (`codexHomeDir`), never the owner's,
 * with `_<rollout id>` after the thread id once the owner took the thread
 * back to an earlier turn. That folder also holds their sign-in, so
 * nothing outside `sessions` is opened and no link below it is followed. Only
 * numbers, times, ids, the working folder, the model id and a helper's type
 * (both cleaned and cut) leave this file.
 */

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const IS_UUID = new RegExp(`^${UUID}$`);
const FILE_NAME = new RegExp(`^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-(${UUID})(?:_${UUID})?\\.jsonl$`);
/** The year's, month's and day's folder. */
const DATE_FOLDERS = [/^\d{4}$/, /^\d{2}$/, /^\d{2}$/] as const;

/** The most bytes read for a first line, which can hold a session's whole instructions. */
export const FIRST_LINE_BYTES = 8 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
/** The longest working folder kept: no system opens a longer path. */
const MAX_CWD = 4096;

/** Opens a file without following a link or waiting for a FIFO's writer. weekly-usage.ts opens session files with it too. */
export const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/** What a counted file's first line says. */
interface Meta {
  /** The thread the file belongs to. */
  readonly id: string;
  /** The thread its session began with: a helper's differs from `id`. */
  readonly session: string;
  readonly cwd: string | undefined;
  /** A helper's type, ready for a report. */
  readonly type: string;
}

/** `none`: the file is no session file. */
type FirstLine = Meta | "none" | "too long";

/** Each file's first line, which never changes, kept while its inode stays the same. */
const firstLines = new Map<string, { readonly ino: number; readonly line: FirstLine }>();
/** Past this many files the oldest is dropped. High, since a report reads every session file. */
const FIRST_LINES_LIMIT = 10_000;

type Json = Readonly<Record<string, unknown>>;

/** A line's JSON object; undefined for anything else. weekly-usage.ts reads its lines with it too. */
export function parseObject(text: string): Json | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
  } catch {
    return undefined;
  }
}

/** A line's payload, empty when it has none. weekly-usage.ts uses it too. */
export const payloadOf = (line: Json): Json =>
  typeof line.payload === "object" && line.payload !== null ? (line.payload as Json) : {};

/** The thread id in a session file's name. */
const threadIn = (name: string): string | undefined => FILE_NAME.exec(name)?.[1];

function metaIn(text: string, thread: string): Meta | "none" {
  const line = parseObject(text);
  if (line?.type !== "session_meta") return "none";
  const { id, session_id, cwd, agent_role } = payloadOf(line);
  // Codex itself takes a missing `session_id` as the thread's own id.
  const session = session_id === undefined ? id : session_id;
  if (id !== thread || typeof session !== "string" || !IS_UUID.test(session)) return "none";
  return { id: thread, session, cwd: typeof cwd === "string" && cwd !== "" && cwd.length <= MAX_CWD ? cwd : undefined, type: helperTypeText(agent_role) };
}

/** The text before the first newline, or the whole file when it has none; undefined when it is longer than FIRST_LINE_BYTES. */
async function readFirstLine(handle: TranscriptFileHandle): Promise<{ readonly text: string; readonly ended: boolean } | undefined> {
  const chunks: Buffer[] = [];
  let length = 0;
  for (;;) {
    // One byte past the limit tells a line of exactly that length from a longer one.
    const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, FIRST_LINE_BYTES + 1 - length));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, length);
    const read = chunk.subarray(0, bytesRead);
    const end = read.indexOf(0x0a);
    chunks.push(end === -1 ? read : read.subarray(0, end));
    if (end !== -1 || bytesRead === 0) return { text: Buffer.concat(chunks).toString("utf8"), ended: end !== -1 };
    length += bytesRead;
    if (length > FIRST_LINE_BYTES) return undefined;
  }
}

/** The first line of `file`, whose name holds `thread`. Throws when the file is gone or cannot be read. */
async function firstLineOf(file: string, thread: string, fs: TranscriptFileSystem): Promise<FirstLine> {
  const named = await lstat(file);
  if (!named.isFile()) return "none";
  const kept = firstLines.get(file);
  if (kept !== undefined && kept.ino === named.ino) return kept.line;
  const handle = await fs.open(file, OPEN_FLAGS);
  try {
    const info = await handle.stat();
    if (!info.isFile()) return "none";
    const read = await readFirstLine(handle);
    const line = read === undefined ? "too long" : metaIn(read.text, thread);
    // Codex may still be writing a line without an end.
    if (line === "none" && read?.ended !== true) return line;
    firstLines.delete(file);
    if (firstLines.size >= FIRST_LINES_LIMIT) firstLines.delete(firstLines.keys().next().value as string);
    firstLines.set(file, { ino: info.ino, line });
    return line;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** A file whose place and name are a session file's. weekly-usage.ts takes these too. */
export interface Candidate {
  readonly file: string;
  readonly name: string;
  readonly thread: string;
}

/** Every candidate under `sessions`. No folder or file that is a link is one. weekly-usage.ts finds its files with it, so a change here changes what the weekly usage is read from. */
export async function candidatesIn(sessions: string, onError: (error: unknown) => void): Promise<Candidate[]> {
  const listed = (folder: string) =>
    readdir(folder, { withFileTypes: true }).catch((error: unknown): Dirent[] => {
      onError(error);
      return [];
    });
  let folders = [sessions];
  for (const form of DATE_FOLDERS) {
    const next: string[] = [];
    for (const folder of folders) {
      for (const entry of await listed(folder)) {
        // A link to a folder is no directory here, so the walk never leaves `sessions`.
        if (entry.isDirectory() && form.test(entry.name)) next.push(join(folder, entry.name));
      }
    }
    folders = next;
  }
  const found: Candidate[] = [];
  for (const folder of folders) {
    for (const entry of await listed(folder)) {
      const thread = entry.isFile() ? threadIn(entry.name) : undefined;
      if (thread !== undefined) found.push({ file: join(folder, entry.name), name: entry.name, thread });
    }
  }
  return found;
}

/** A session file that counts. */
interface Counted extends Candidate {
  readonly meta: Meta;
}

/** The candidates whose first line fits their name. `onError` hears of each file that could not be read, but not of one that is gone. weekly-usage.ts checks its files with it, so a change here changes which ones count there. */
export async function countedOf(candidates: readonly Candidate[], fs: TranscriptFileSystem, onError: (error: unknown) => void): Promise<Counted[]> {
  const counted: Counted[] = [];
  for (const candidate of candidates) {
    try {
      const meta = await firstLineOf(candidate.file, candidate.thread, fs);
      if (meta === "too long") onError(new Error("the first line of a Codex session file is too long"));
      else if (meta !== "none") counted.push({ ...candidate, meta });
    } catch (error) {
      if (!isNotFound(error)) onError(error);
    }
  }
  return counted;
}

/** Whether `a` was started after `b`: a name begins with its time, and one with a rollout id sorts after the plain one. */
const isNewer = (a: Candidate, b: Candidate): boolean => (a.name === b.name ? a.file > b.file : a.name > b.name);

/** The file with the newest name of each thread. */
function newestOf(files: readonly Counted[]): Counted[] {
  const newest = new Map<string, Counted>();
  for (const file of files) {
    const known = newest.get(file.thread);
    if (known === undefined || isNewer(file, known)) newest.set(file.thread, file);
  }
  return [...newest.values()];
}

const isHelper = ({ id, session }: Meta): boolean => id !== session;

/** One look at every session file. */
interface Reading {
  readonly files: readonly Counted[];
  /** What could not be read, until a `list` reports it. */
  errors: readonly unknown[];
}

async function readSessions(sessions: string, fs: TranscriptFileSystem): Promise<Reading> {
  const errors: unknown[] = [];
  const candidates = await candidatesIn(sessions, (error) => {
    if (!isNotFound(error)) errors.push(error);
  });
  return { files: newestOf(await countedOf(candidates, fs, (error) => errors.push(error))), errors };
}

/** `folder`'s sessions, each with its helpers wherever those ran. */
function sessionsOf(files: readonly Counted[], folder: string): TranscriptFile[] {
  const sessions = new Set(files.filter(({ meta }) => !isHelper(meta) && meta.cwd === folder).map(({ meta }) => meta.id));
  return files.filter(({ meta }) => sessions.has(meta.session)).map(({ file, meta }) => ({ file, session: meta.session, helper: isHelper(meta) }));
}

const COMPACTION_ITEMS: ReadonlySet<unknown> = new Set(["compaction", "compaction_summary", "context_compaction", "compaction_trigger"]);

/** Whether a line is the session's own work. A compaction writes messages of other roles too, and a `token_usage_record`. */
function isWorkLine(line: Json): boolean {
  if (line.type !== "response_item") return false;
  const { type, role } = payloadOf(line);
  return typeof type === "string" && !COMPACTION_ITEMS.has(type) && (type !== "message" || role === "assistant");
}

const lastWorkIn = lastEntryReader(parseObject, isWorkLine, { noFollow: true });

/** Every line of `text` that is a JSON object. Only a reply of the file's own thread has usage: a fork's file starts with its parent's lines. */
export function codexUsageLines(text: string): UsageLine[] {
  const lines: UsageLine[] = [];
  let own: Json | undefined;
  for (const raw of text.split("\n")) {
    const line = parseObject(raw);
    if (line === undefined) continue;
    const at = typeof line.timestamp === "string" ? Date.parse(line.timestamp) : Number.NaN;
    const payload = payloadOf(line);
    const first = own === undefined && line.type === "session_meta";
    if (first) own = payload;
    lines.push({
      length: raw.length,
      ...(Number.isFinite(at) ? { at } : {}),
      ...(first && typeof payload.cwd === "string" ? { cwd: payload.cwd } : {}),
      ...(line.type === "token_usage_record" && typeof own?.id === "string" && payload.thread_id === own.id ? replyUsage(payload) : {}),
    });
  }
  return lines;
}

/** One reply's id, model and tokens; nothing without an id, since a reply counts once by it. */
function replyUsage({ response_id, model, usage }: Json): Pick<UsageLine, "requestId" | "model" | "usage"> {
  if (typeof response_id !== "string" || response_id === "" || typeof usage !== "object" || usage === null) return {};
  const counts = usage as Json;
  const cacheRead = tokenCount(counts.cached_input_tokens);
  const cacheCreation = tokenCount(counts.cache_write_input_tokens);
  const name = modelId(model);
  return {
    requestId: response_id,
    // Codex counts the cached tokens as input too.
    usage: { input: Math.max(0, tokenCount(counts.input_tokens) - cacheRead - cacheCreation), cacheCreation, cacheRead, output: tokenCount(counts.output_tokens) },
    ...(name !== undefined ? { model: name } : {}),
  };
}

const NOT_A_CONVERSATION = "its transcript is not a Codex conversation";
const GONE = "its Codex transcript is gone";
const ANOTHER_FOLDER = "its Codex transcript belongs to another folder";

/** The session files of Klyro's own Codex sessions, in the state folder `env` and `home` give, as a TranscriptSource. `fs` opens the files; tests count with it. */
export function codexTranscripts(env: Env, home: string, fs: TranscriptFileSystem = NODE_FILES): TranscriptSource {
  const codexHome = codexHomeDir(resolvePaths(env, home).stateDir);
  const location = join(codexHome, "sessions");
  let lastReading: Reading | undefined;

  /** `path` as a candidate: named under `location` or its real path, with no `..` and no link on the way. Throws when it is gone. */
  async function candidateAt(path: string): Promise<Candidate | undefined> {
    if (resolve(path) !== path) return undefined;
    // Codex resolves its home folder's links, not those of `sessions` in it.
    const real = await Promise.all([realpath(codexHome).then((folder) => join(folder, "sessions")), realpath(location)].map((name) => name.catch(() => location)));
    const root = [location, ...real].find((folder) => path.startsWith(`${folder}${sep}`));
    if (root === undefined) return undefined;
    const parts = path.slice(root.length + 1).split(sep);
    const name = parts.pop() ?? "";
    const thread = threadIn(name);
    if (thread === undefined || parts.length !== DATE_FOLDERS.length || !DATE_FOLDERS.every((form, i) => form.test(parts[i] ?? ""))) return undefined;
    let folder = root;
    for (const part of parts) {
      folder = join(folder, part);
      if (!(await lstat(folder)).isDirectory()) return undefined;
    }
    return { file: path, name, thread };
  }

  /** `path` as a session file that counts, or undefined for any other, a missing or an unreadable one. */
  async function countedAt(path: string): Promise<Counted | undefined> {
    const candidate = await candidateAt(path).catch(() => undefined);
    return candidate === undefined ? undefined : (await countedOf([candidate], fs, () => {}))[0];
  }

  return {
    location,
    async folders() {
      lastReading = undefined;
      try {
        await readdir(location);
      } catch (error) {
        // Without this folder Codex has run no session yet; an error here would hide every other runtime's numbers.
        if (isNotFound(error)) return { names: [] };
        return { unavailable: `Codex's sessions folder ${safeText(location)} cannot be read (${(error as NodeJS.ErrnoException).code ?? "unknown error"}); check its permissions` };
      }
      lastReading = await readSessions(location, fs);
      return { names: [...new Set(lastReading.files.flatMap(({ meta }) => (isHelper(meta) || meta.cwd === undefined ? [] : [meta.cwd])))] };
    },
    folderOf: (path) => path,
    async list(folder, onError) {
      const reading = lastReading ?? (await readSessions(location, fs));
      if (onError !== undefined) {
        const { errors } = reading;
        reading.errors = [];
        for (const error of errors) onError(error);
      }
      return sessionsOf(reading.files, folder);
    },
    usageLines: codexUsageLines,
    helperType: async (file) => (await countedAt(file))?.meta.type ?? "unknown",
    lastWorkAt: async (path) => ((await countedAt(path)) === undefined ? undefined : lastWorkIn(path, fs)),
    async writtenAfter(paths, since) {
      for (const candidate of await candidatesIn(location, () => {})) {
        const mtime = await lstat(candidate.file).then((s) => s.mtimeMs, () => undefined);
        if (mtime === undefined || mtime <= since) continue;
        const cwd = (await countedOf([candidate], fs, () => {}))[0]?.meta.cwd;
        if (cwd !== undefined && paths.includes(cwd)) return true;
      }
      return false;
    },
    async conversation(path, cwd) {
      let own: FirstLine;
      let thread: string;
      try {
        const candidate = await candidateAt(path);
        if (candidate === undefined) return { fail: NOT_A_CONVERSATION };
        thread = candidate.thread;
        own = await firstLineOf(path, thread, fs);
      } catch (error) {
        return { fail: isNotFound(error) ? GONE : NOT_A_CONVERSATION };
      }
      if (typeof own === "string" || isHelper(own)) return { fail: NOT_A_CONVERSATION };
      const folders = [cwd, await realpath(cwd).catch(() => cwd)];
      const isHere = (meta: Meta) => meta.cwd !== undefined && folders.includes(meta.cwd);
      if (!isHere(own)) return { fail: ANOTHER_FOLDER };
      // Codex resumes by the thread's id, so its newest file is the one that goes on.
      const sameThread = (await candidatesIn(location, () => {})).filter((candidate) => candidate.thread === thread);
      const newest = newestOf(await countedOf(sameThread, fs, () => {}))[0];
      return newest !== undefined && isHere(newest.meta) ? { id: thread } : { fail: ANOTHER_FOLDER };
    },
  };
}
