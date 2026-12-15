import { type OwnerAction, terminalLink } from "../../src/web/shared-actions";
import { type ActionSpec, useActions } from "./action-dialog";
import { specs } from "./action-specs";
import { Button } from "./components";
import "./views/sessions.css";

/** One button the server offered; open-terminal is a link to the Sessions page's terminal. */
export function ActionButton({ action }: { action: OwnerAction }) {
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
  const spec = (): ActionSpec => {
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
    }
  };
  return (
    <Button variant="secondary" size="sm" onClick={() => ask(spec())}>
      {action.label}
    </Button>
  );
}
