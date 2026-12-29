/**
 * The rules of a download that a code host answers with a redirect to another
 * host, such as a CI job's log: the redirect is never followed by `fetch`, its
 * address must be `https`, the second request carries no token and follows no
 * redirect either, and reading stops at the limits. src/github/actions.ts uses
 * them for Klyro, and build.ts for the report of a failed `main`.
 * It imports nothing: build.ts loads this source as it is, with nothing built.
 */

/**
 * An artifact's or a job log's bytes were not read. Its message says why in words Klyro
 * wrote: never the host's answer, nor the download's address, which carries a
 * signature.
 */
export class ArtifactDownloadError extends Error {
  /** Set when the host no longer has it, or never had: it answered HTTP 404 or 410. */
  readonly gone?: true;

  constructor(detail: string, { gone = false }: { readonly gone?: boolean } = {}) {
    super(detail);
    this.name = "ArtifactDownloadError";
    if (gone) this.gone = true;
  }
}

/** Where a download stops. */
export interface DownloadLimits {
  readonly maxBytes: number;
  readonly signal: AbortSignal;
}

/** What an answer that is not the wanted one says: only its status, never its body. */
export function badAnswer(who: string, status: number): ArtifactDownloadError {
  return new ArtifactDownloadError(status === 410 ? "it has expired (HTTP 410)" : `${who} answered HTTP ${status}`, { gone: status === 404 || status === 410 });
}

/** The code of a network error, such as ` (ECONNRESET)`; its message may hold the address, so it is left out. */
export function networkCode(error: unknown): string {
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === "string" && /^[A-Z_]{1,40}$/.test(code) ? ` (${code})` : "";
}

/** The address of the redirect that `who` answered with. */
export function redirectAddress(who: string, status: number, location: string | null | undefined): URL {
  if (status < 300 || status > 399) throw badAnswer(who, status);
  if (location === null || location === undefined) throw new ArtifactDownloadError(`${who} answered HTTP ${status} without a download address`);
  let address: URL;
  try {
    address = new URL(location);
  } catch {
    throw new ArtifactDownloadError(`${who} gave a download address Klyro cannot read`);
  }
  if (address.protocol !== "https:") throw new ArtifactDownloadError(`${who} gave a download address that is not https`);
  return address;
}

/** Gives `take` the body's bytes, in the pieces they came in; stops reading, and drops the connection, once there are more than `maxBytes`. */
async function readUpTo(body: ReadableStream<Uint8Array>, maxBytes: number, take: (piece: Uint8Array) => void): Promise<void> {
  const reader = body.getReader();
  let length = 0;
  for (;;) {
    let next: Awaited<ReturnType<typeof reader.read>>;
    try {
      next = await reader.read();
    } catch (error) {
      throw new ArtifactDownloadError(`the download broke off${networkCode(error)}`);
    }
    if (next.done) return;
    length += next.value.byteLength;
    if (length > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ArtifactDownloadError(`the download is larger than ${maxBytes} bytes`);
    }
    take(next.value);
  }
}

/**
 * Reads the address of a redirect with `plainFetch`, never a client that has
 * the token, so the token goes only to the code host's API, and no second
 * redirect is followed. When it throws, `take` may have had some pieces.
 */
export async function downloadFrom(plainFetch: typeof fetch, address: URL, { maxBytes, signal }: DownloadLimits, take: (piece: Uint8Array) => void): Promise<void> {
  let response: Response;
  try {
    response = await plainFetch(address, { redirect: "manual", signal });
  } catch (error) {
    throw new ArtifactDownloadError(`the download did not start${networkCode(error)}`);
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    throw badAnswer("the download address", response.status);
  }
  if (response.body === null) throw new ArtifactDownloadError("the download was empty");
  await readUpTo(response.body, maxBytes, take);
}
