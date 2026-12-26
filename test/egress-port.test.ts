import { once } from "node:events";
import { type AddressInfo, createServer } from "node:net";
import { expect, it } from "vitest";
import { portFree } from "../src/egress/session-file.js";

// This binds a local port, which a worker's sandbox refuses (test/local-port-suites.json).

it("says no for a port something listens on, and yes once that closed", async () => {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  expect(await portFree(port)).toBe(false);
  server.close();
  await once(server, "close");
  expect(await portFree(port)).toBe(true);
  // Its own listener is gone too.
  expect(await portFree(port)).toBe(true);
});
