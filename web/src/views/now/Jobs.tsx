import { useId } from "react";
import type { NowView } from "../../../../src/web/shared";
import { useActions } from "../../action-dialog";
import { Button } from "../../components";

/** What Klyro does by itself, with how often once the answer says it. */
function sentence(jobs: NowView["jobs"]): string {
  const every = (minutes: number | undefined) => (minutes === undefined ? "" : ` every ${minutes} minutes`);
  return `By itself, Klyro starts ready tickets${every(jobs?.runnerMinutes)}, and checks the pull requests and merges those that are ready${every(jobs?.clerkMinutes)}. These buttons only do it now.`;
}

/** The runner and the clerk, which run by themselves: each button shows what its job would do first, then runs it on the owner's word. */
export function Jobs({ jobs }: { readonly jobs: NowView["jobs"] }) {
  const { ask, canAct } = useActions();
  const id = useId();
  if (!canAct) return null;
  return (
    <div className="now-jobs" role="group" aria-label="Jobs Klyro runs by itself" aria-describedby={id}>
      <p id={id}>{sentence(jobs)}</p>
      <div className="now-jobs-buttons">
        <Button
          variant="secondary"
          onClick={() =>
            ask({
              title: "Start ready tickets now",
              text: "First, what Klyro would start now. Running it restarts sessions that a reboot ended, claims those tickets and starts their workers. Klyro calls this job the runner.",
              preview: { kind: "runner", peek: true },
              build: () => ({ kind: "runner", peek: false }),
              runLabel: "Start them now",
            })
          }
        >
          Start ready tickets
        </Button>
        <Button
          variant="secondary"
          onClick={() =>
            ask({
              title: "Check and merge pull requests now",
              text: "First, what Klyro would do now (a dry run). Running it moves tickets, merges what is ready and writes events. Klyro calls this job the clerk.",
              preview: { kind: "clerk", dryRun: true },
              build: () => ({ kind: "clerk", dryRun: false }),
              runLabel: "Do it now",
            })
          }
        >
          Check and merge pull requests
        </Button>
      </div>
    </div>
  );
}
