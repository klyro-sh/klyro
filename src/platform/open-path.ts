import { readlink } from "node:fs/promises";

/**
 * The path an open file descriptor names, where the OS tells it: on Linux,
 * `/proc/self/fd/<fd>`. Undefined on other platforms, which have no such
 * lookup Node can reach.
 */
export async function openedPathOf(fd: number, platform: NodeJS.Platform = process.platform): Promise<string | undefined> {
  return platform === "linux" ? readlink(`/proc/self/fd/${fd}`) : undefined;
}
