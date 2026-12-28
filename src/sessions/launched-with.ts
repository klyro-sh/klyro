import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { RUNTIME_ID } from "../config.js";
import { type AgentRuntime, DEFAULT_RUNTIME_ID } from "../runtimes/types.js";
import { hasUnsafeChar } from "../text.js";
import type { LaunchedWith } from "../web/shared.js";
import { SAFE_NAME } from "./activity.js";
import { type LaunchRecord, launchRecordSchema } from "./launch-record.js";
import { launchRecordFile } from "./service.js";

/** The largest launch record that is read. A real one is a few KiB, most of it the system prompt. */
const MAX_RECORD_BYTES = 256 * 1024;
/** The longest model or effort that is shown. */
const MAX_VALUE = 100;

/**
 * What a session started with, from its launch record, for display only: a
 * session without a sandbox can write that file, so nothing decides on it, and
 * a restore checks the record itself. The record also holds the session's
 * variables and prompt, so only these three values ever leave this function.
 *
 * It never throws: undefined when the record cannot be read, and the runtime
 * alone when that runtime cannot say what the model and the effort were.
 * `runtimeOf` gives the runtime configured under an id and may throw.
 */
export async function readLaunchedWith(
  stateDir: string,
  session: string,
  runtimeOf: (id: string) => Pick<AgentRuntime, "parseLaunchArgs">,
): Promise<LaunchedWith | undefined> {
  let record: LaunchRecord;
  try {
    const parsed = launchRecordSchema.safeParse(JSON.parse(await readRecord(stateDir, session)));
    if (!parsed.success) return undefined;
    record = parsed.data;
  } catch {
    return undefined;
  }
  const runtime = record.runtime ?? DEFAULT_RUNTIME_ID;
  if (!RUNTIME_ID.test(runtime)) return undefined;
  try {
    const launch = runtimeOf(runtime).parseLaunchArgs(record.argv);
    if (launch === undefined || !showable(launch.model) || !showable(launch.effort)) return { runtime };
    return { runtime, model: launch.model, effort: launch.effort };
  } catch {
    return { runtime };
  }
}

/** Whether a value may show: none, or a short text with no character that changes how a terminal or a page reads. */
function showable(value: string | null): boolean {
  return value === null || (value.trim() !== "" && value.length <= MAX_VALUE && !hasUnsafeChar(value));
}

/** The record's text. Throws for anything but a small regular file in the session's own folder, reached through no link. */
async function readRecord(stateDir: string, session: string): Promise<string> {
  if (!SAFE_NAME.test(session)) throw new Error("not a session's name");
  const file = launchRecordFile(stateDir, session);
  // O_NOFOLLOW covers only the last name, so the folders between the state folder and the file are compared.
  if ((await realpath(dirname(file))) !== join(await realpath(stateDir), "sessions", session)) throw new Error("its folder is a link");
  // Without O_NONBLOCK a FIFO would hold the list until something writes to it.
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_RECORD_BYTES) throw new Error("not a small regular file");
    // One byte past the limit, so a file that grew since is refused too.
    const buffer = Buffer.alloc(MAX_RECORD_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MAX_RECORD_BYTES) throw new Error("not a small regular file");
    return buffer.subarray(0, length).toString("utf8");
  } finally {
    await handle.close();
  }
}
