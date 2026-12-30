import { constants as osConstants } from "node:os";

/**
 * What the reads of a session's egress file (src/egress/session-file.ts) and
 * of its certificate (src/egress/authority-files.ts) share. Each opens the
 * file itself, without following a link, and has a size limit of its own.
 */

export type OpenProblem = "no-access" | "link" | "not-in-a-folder" | "socket-or-device";

/** The part of an open file that a read needs. */
interface Readable {
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
}

/** What a failed open says about the file; undefined for an error of the machine, such as EMFILE. */
export function openProblem(error: unknown): OpenProblem | undefined {
  const { code, errno } = error as NodeJS.ErrnoException;
  if (code === "EACCES" || code === "EPERM") return "no-access";
  if (code === "ELOOP") return "link";
  if (code === "ENOTDIR") return "not-in-a-folder";
  // macOS answers EOPNOTSUPP for a socket, which Node has no code for.
  if (code === "ENXIO" || errno === -osConstants.errno.EOPNOTSUPP) return "socket-or-device";
  return undefined;
}

/** The handle's text, or undefined when it holds more than `maxBytes`, also when it grew since its stat. */
export async function readText(handle: Readable, maxBytes: number): Promise<string | undefined> {
  const buffer = Buffer.alloc(maxBytes + 1);
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  return length > maxBytes ? undefined : buffer.toString("utf8", 0, length);
}
