import { z } from "zod";
import type { SessionScreen } from "./shared.js";

/**
 * The web terminal's schemas (SPEC "API"): the screen snapshot's answer and
 * the size message a terminal socket starts with. Kept apart from schemas.ts;
 * api.ts imports this file, which registers the ids for api/openapi.json.
 */

const iso = z.string().describe("ISO 8601 time");

export const screenSchema = z
  .strictObject({
    name: z.string(),
    /** The visible screen, one line per row; with ansi=1 colours and styles stay as escape sequences. */
    screen: z.string(),
    ansi: z.boolean(),
    at: iso,
  })
  .meta({ id: "SessionScreen" });

/** The first text message on a terminal socket, and every later resize. Only a gated terminal reads `token`, and only in the first message. */
export const terminalSizeMessage = z
  .strictObject({
    cols: z.number().int().min(1).max(1000),
    rows: z.number().int().min(1).max(1000),
    token: z.string().max(200).optional().describe("A sign-in session's token for the page that opens the terminal: the first message needs it while `identity.signIn` is on"),
  })
  .meta({ id: "TerminalSize", description: "Text message on the terminal WebSocket: the browser terminal's size in cells" });

/** What the WebSocket upgrade's 101 answer leads to, for the OpenAPI document. */
export const terminalSocketText =
  "A WebSocket (RFC 6455), served on the localhost page, and on the Tailscale page with `remote.full` on. The browser sends `Origin`, which must be the page's own. " +
  "The first message is text, a TerminalSize, within 10 seconds; while `identity.signIn` is on, it must hold the `token` of a sign-in session of that page (over Tailscale, one issued to the same tailnet address). Later text messages resize. Binary messages are keys typed into the session (at most 1 MiB each). " +
  'The server sends the pane\'s history and screen, then everything the session writes, as binary messages; on a refusal it sends one text message `{"error": "…"}` and closes. ' +
  "Closing the socket detaches; the session keeps running.";

type Assert<T extends true> = T;
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
export type TerminalSchemaChecks = [Assert<Same<z.infer<typeof screenSchema>, { name: string; screen: string; ansi: boolean; at: string }>>, Assert<Same<Readonly<z.infer<typeof screenSchema>>, SessionScreen>>];
