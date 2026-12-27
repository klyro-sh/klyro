import { request } from "node:http";
import type { Clock } from "../clock.js";

/**
 * Whether a session's egress proxy answers on its port (SPEC.md "The egress
 * proxy"). Another program could hold the port, so nothing here gets or sends
 * the session's token. A worker's start, restore and restart wait for it
 * (src/sessions/service.ts).
 */

const TRY_MS = 1_000;
const PAUSE_MS = 250;
const WAIT_MS = 10_000;

/** What an instance of `startEgressProxy` sends with its 407. */
const CHALLENGE = 'Basic realm="Klyro"';

/** Asks once, for at most a second, and never rejects for what listens on the port, or does not. */
export function proxyAnswers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const asked = request({
      host: "127.0.0.1",
      port,
      path: "http://klyro.invalid/",
      headers: { Host: "klyro.invalid" },
      agent: false,
      signal: AbortSignal.timeout(TRY_MS),
    });
    asked.once("response", (response) => {
      resolve(response.statusCode === 407 && response.headers["proxy-authenticate"] === CHALLENGE);
      asked.destroy();
    });
    // Also after the answer: a later error of the connection must not end the process.
    asked.on("error", () => resolve(false));
    asked.once("close", () => resolve(false));
    asked.end();
  });
}

export interface WaitForProxyOptions {
  readonly port: number;
  readonly clock: Clock;
  /** `proxyAnswers`, unless a test passes its own. */
  readonly answers?: (port: number) => Promise<boolean>;
}

/** Asks until the proxy answers; false once 10 seconds are over. */
export async function waitForProxy({ port, clock, answers = proxyAnswers }: WaitForProxyOptions): Promise<boolean> {
  const end = clock.now() + WAIT_MS;
  while (clock.now() < end) {
    if (await answers(port)) return true;
    await clock.sleep(PAUSE_MS);
  }
  return false;
}
