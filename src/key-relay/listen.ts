import { chmod, lstat } from "node:fs/promises";
import type { Server } from "node:http";
import { dirname } from "node:path";

/** Where the key relay listens: a port on 127.0.0.1, where 0 takes a free one, or the path of a Unix socket. */
export type RelayAddress = { readonly port: number } | { readonly socket: string };

async function checkSocketPath(path: string): Promise<void> {
  const folder = await lstat(dirname(path));
  if (!folder.isDirectory()) throw new Error("The key relay's socket needs a folder that is not a link");
  if (folder.uid !== process.getuid?.()) throw new Error("The folder of the key relay's socket belongs to another user");
  if ((folder.mode & 0o077) !== 0) throw new Error("The folder of the key relay's socket is open to other users: it needs mode 0700");
  const there = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (there !== undefined) throw new Error("The path of the key relay's socket is already taken");
}

/** Starts `server` there, and gives its port when it has one. A socket that stays is removed when the server closes. */
export async function listen(server: Server, address: RelayAddress): Promise<number | undefined> {
  if ("socket" in address) await checkSocketPath(address.socket);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen("socket" in address ? { path: address.socket } : { port: address.port, host: "127.0.0.1" }, () => {
      server.off("error", reject);
      resolve();
    });
  });
  if ("socket" in address) {
    try {
      await chmod(address.socket, 0o600);
    } catch (error) {
      server.close();
      throw error;
    }
  }
  const bound = server.address();
  return typeof bound === "object" && bound !== null ? bound.port : undefined;
}
