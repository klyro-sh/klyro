/**
 * Runs `load` on the first call and gives every later call the same result.
 * A failure is not kept, so the next call loads again.
 */
export function retryingOnce<T>(load: () => Promise<T>): () => Promise<T> {
  let kept: Promise<T> | undefined;
  return () => {
    if (kept !== undefined) return kept;
    kept = load().catch((error: unknown) => {
      kept = undefined;
      throw error;
    });
    return kept;
  };
}
