import { type OwnerAction, terminalLink } from "../../src/web/shared-actions";
import { type ActionSpec, useActions } from "./action-dialog";
import { specs } from "./action-specs";
import { Button } from "./components";
import "./views/sessions.css";

/** One button the server offered; open-terminal is a link to the Sessions page's terminal. `primary` makes it the main button of what it stands in. */
export function ActionButton({ action, primary = false }: { action: OwnerAction; primary?: boolean }) {
  const { ask, canAct } = useActions();
  const session = action.session ?? "";
  const issue = action.issue ?? "";
  const id = action.id;
  if (id === "open-terminal") {
    return (
      <a className="session-terminal-link" href={terminalLink(session)}>
        {action.label}
      </a>
    );
  }
  // Over Tailscale these routes are refused unless remote.full is on: they are run on the localhost page.
  if (!canAct) return null;
  /** What its dialog asks; undefined when the action does not name what it is about, so nobody signs for nothing. */
  const specOf = (): ActionSpec | undefined => {
    switch (id) {
      case "peek":
        return specs.peek(session);
      case "send":
        return specs.send(session);
      case "choose":
        return specs.choose(session);
      case "stop":
        return specs.stop(session, action.role === "worker");
      case "start-worker":
        return specs.start("worker", issue, action.track);
      case "start-manager":
        return specs.start("manager", issue);
      case "approve-merge":
        return specs.approveMerge(issue);
      case "set-status":
        return specs.setStatus(issue, action.status);
      case "settle-notice":
        return action.notice !== undefined ? specs.settleNotice(action.notice) : undefined;
      case "release-not-now":
        return action.commit !== undefined ? specs.releaseNotNow(action.commit) : undefined;
      case "settle-misuse":
        return action.session !== undefined && action.seen !== undefined ? specs.settleMisuse(action.session, action.seen) : undefined;
      case "settle-section-edit":
        return action.draft !== undefined && action.number !== undefined && issue !== "" ? specs.settleSectionEdit(action.draft, action.number, issue) : undefined;
    }
  };
  const spec = specOf();
  if (spec === undefined) return null;
  return (
    <Button variant={primary ? "primary" : "secondary"} size={primary ? "md" : "sm"} onClick={() => ask(spec)}>
      {action.label}
    </Button>
  );
}
