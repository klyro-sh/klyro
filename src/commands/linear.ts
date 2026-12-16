import type { Command } from "commander";
import type { ContextDeps } from "../context.js";
import { linearTracker } from "../tracker/registry.js";
import { linearRef } from "../linear/refs.js";
import { safeText } from "../text.js";
import { isTicketStatus } from "../tickets/status.js";

export function registerLinear(program: Command, deps: ContextDeps, print: (s: string) => void) {
  const cmd = program.command("linear").description("Issues on Linear");
  cmd.command("list").option("--state <name>", "Linear workflow state").option("--json")
    .action(async ({ state, json }: { state?: string; json?: boolean }) => {
      const tracker = linearTracker(deps);
      const { at, issues } = await tracker.list();
      const rows = issues.filter(r => !state || state.toLowerCase() === r.status.toLowerCase());
      if (json) return print(JSON.stringify({ at, live: tracker.live, issues: rows }, null, 2));
      print((tracker.live ? "Live " : "Cached ") + at + " · " + rows.length + " issues");
      for (const r of rows) print(safeText(r.id + "  " + r.status + "  " + r.title));
    });
  cmd.command("sync").description("Refresh the private team snapshot from Linear").action(async () => {
    const tracker = linearTracker(deps);
    if (!tracker.live) throw new Error("Set LINEAR_API_KEY to sync");
    print("Saved " + (await tracker.list()).issues.length + " issue summaries");
  });
  cmd.command("text <issue>").description("Read the current description from Linear").action(async (id: string) => {
    print((await linearTracker(deps).readText(linearRef(id))).body.split("\n").map(safeText).join("\n"));
  });
  cmd.command("move <issue> <status>").requiredOption("--from <status>", "Expected Klyro status")
    .description("Update Linear to new, working, review or done").action(async (id: string, status: string, opts: { from: string }) => {
      if (!isTicketStatus(status) || !isTicketStatus(opts.from)) throw new Error("Invalid Klyro status");
      if (status === "ready") throw new Error("Use klyro ticket status to check the brief");
      const ref = linearRef(id);
      await linearTracker(deps).setStatus(ref, status, { from: [opts.from] });
      print(ref.key + "  " + status + " (live, run linear sync to refresh the snapshot)");
    });
}
