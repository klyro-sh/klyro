import type { Command } from "commander";
import { loadConfig } from "../config.js";
import { type ContextDeps, draftsService } from "../context.js";
import { approvalSummary, notInReviewReport } from "../drafts/summary.js";
import { DRAFT_OWNER_ONLY, refuseInSession } from "../owner-only.js";
import { Refusal } from "../refusal.js";

/** `klyro draft`: what the owner does with the draft of a track, in a terminal. */
export function registerDraftCommands(program: Command, deps: ContextDeps, io: { out: (text: string) => void; fail: () => void }): void {
  const print = (lines: readonly string[]): void => io.out(`${lines.join("\n")}\n`);
  const group = program.command("draft").description("The drafts of tracks that do not exist yet; no command makes one yet");
  group
    .command("approve")
    .argument("<draft>")
    .description("Print what waits for your approval, and the address of the page where you sign it; it signs nothing itself")
    .action(async (id: string) => {
      refuseInSession(deps.env, DRAFT_OWNER_ONLY);
      const drafts = draftsService(deps);
      const view = await drafts.view(id);
      const { state, revision, approval } = view;
      if (state === "published" || state === "abandoned") throw new Refusal(`draft ${id} is ${state}, so there is nothing to approve`);
      if (state === "approved" && approval?.counts === true) return print([`Revision ${revision.number} of draft ${id} is approved, and there is nothing to sign.`]);
      const checks = await drafts.checks(id);
      if (checks.hash !== revision.hash) throw new Refusal(`draft ${id} changed while Klyro checked it; run the command again`);
      if (state === "draft") {
        print(notInReviewReport(view, checks));
        return io.fail();
      }
      const { config } = await loadConfig(deps.paths.configFile);
      print(approvalSummary(view, checks, `http://localhost:${config.inbox.port}/studio?draft=${id}&step=approve`));
    });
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
