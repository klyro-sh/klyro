import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import type { Clock } from "../src/clock.js";
import { checkEgressProxy } from "../src/doctor-store.js";
import { startEgressProxy } from "../src/egress/proxy.js";
import { content, put, tokenOf } from "./egress-serve-fakes.js";
import { tempDir } from "./helpers.js";

// These bind a local port, which a worker's sandbox refuses (test/local-port-suites.json).

const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Real time, ten times as fast, so that the wait for a port takes a second. */
const fast: Clock = { now: () => performance.now() * 10, sleep: (ms) => delay(ms / 10) };

const check = (stateDir: string) => checkEgressProxy({ env: {}, stateDir, logsDir: "/klyro-test/logs", egressProxy: true, clock: fast });

/** Another program on a port, which keeps the headers of each request. */
async function otherServer(seen: string[][]): Promise<number> {
  const server = createServer((request, response) => {
    seen.push(request.rawHeaders);
    response.writeHead(200).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

it("is ok for a session whose proxy answers", async () => {
  const stateDir = await tempDir();
  const proxy = await startEgressProxy({ port: 0, token: tokenOf("a"), hosts: [] });
  cleanups.push(() => proxy.close());
  await put(stateDir, "a", content("a", proxy.port));
  expect(await check(stateDir)).toEqual({ status: "ok", detail: "on; answers for 1 sessions" });
});

it("fails for two sessions with another program on their ports after one wait, and sends it no token", async () => {
  const stateDir = await tempDir();
  const seen: string[][] = [];
  for (const session of ["a", "b"]) await put(stateDir, session, content(session, await otherServer(seen)));
  const from = fast.now();
  const { status, detail } = await check(stateDir);
  expect(fast.now() - from).toBeLessThan(18_000);
  expect(status).toBe("fail");
  expect(detail).toMatch(/^the proxy does not answer for a, .+; the proxy does not answer for b, /);
  expect(seen.length).toBeGreaterThan(2);
  const sent = JSON.stringify(seen);
  expect(sent).not.toMatch(/proxy-authorization/i);
  expect(sent).not.toContain("MARKER");
});
