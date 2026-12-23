import { realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";

/** Whether a real path is the real folder `root` or inside it. */
export function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** `isInside` with both paths' links resolved first; false when either does not exist. */
export async function isReallyInside(root: string, path: string): Promise<boolean> {
  const [realRoot, real] = await Promise.all([root, path].map((p) => realpath(p).catch(() => undefined)));
  return realRoot !== undefined && real !== undefined && isInside(realRoot, real);
}
