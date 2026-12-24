import { klyroFiles } from "../src/context.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { portalActions } from "../src/web/actions.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

/** The page's own actions over a tmux with one running worker `w`, whose capture with styles gives `styled`; `typed` lists the tmux commands that typed into it. */
export async function pageActions(styled: string) {
  const paths = await tempPaths();
  await new SessionRegistry(klyroFiles.sessions(paths.stateDir)).put({ name: "w", role: "worker", ref: "o/r#2", cwd: "/w", startedAt: "2026-12-10T10:00:00.000Z" });
  const runner = fakeRunner((_program, args) => {
    if (args.includes("list-panes")) return { stdout: "w|0||1765360800\n" };
    if (args.includes("capture-pane")) return { stdout: args.includes("-e") ? styled : "all good\n" };
    return {};
  });
  const typed = () => runner.calls.flatMap((c) => c.args).filter((arg) => ["set-buffer", "paste-buffer", "send-keys"].includes(arg));
  return { actions: portalActions({ env: {}, paths, run: runner.run, clock: new FakeClock() }), typed };
}
