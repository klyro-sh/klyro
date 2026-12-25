import { ArtifactDownloadError } from "../codehost/codehost.js";

/**
 * Runs a download of `what` under a total time limit, even if the host ignores
 * the signal. A download that failed or took too long throws an error that
 * names `what` and why, with the ArtifactDownloadError as its cause.
 */
export async function withinTime(what: string, limitMs: number, download: (signal: AbortSignal) => Promise<readonly Uint8Array[]>): Promise<readonly Uint8Array[]> {
  const limit = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Rejected before the abort, so the time limit is the reason given and not the broken read.
      reject(new ArtifactDownloadError(`it took longer than ${limitMs / 60_000} minutes`));
      limit.abort();
    }, limitMs);
  });
  try {
    return await Promise.race([late, download(limit.signal)]);
  } catch (error) {
    if (!(error instanceof ArtifactDownloadError)) throw error;
    throw new Error(`${what} was not downloaded: ${error.message}`, { cause: error });
  } finally {
    clearTimeout(timer);
  }
}
