import type { Command } from "commander";
import { type ContextDeps, draftsService } from "../context.js";
import { DRAFT_OWNER_ONLY, refuseInSession } from "../owner-only.js";

/** `klyro draft`: what the owner does with the draft of a track, in a terminal. */
export function registerDraftCommands(program: Command, deps: ContextDeps, io: { out: (text: string) => void }): void {
  const group = program.command("draft").description("The drafts of tracks that do not exist yet; no command makes one yet");
  group
    .command("return")
    .argument("<draft>")
    .description("Send a draft in review back to its author, with a reason")
    .requiredOption("--reason <text>", "what has to change")
    .action(async (id: string, options: { reason: string }) => {
      refuseInSession(deps.env, DRAFT_OWNER_ONLY);
      const revision = await draftsService(deps).sendBackNewest(id, options.reason);
      io.out(`Sent draft ${id}, revision ${revision}, back.\n`);
    });
}
