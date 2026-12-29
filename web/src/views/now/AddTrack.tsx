import { useActions } from "../../action-dialog";
import { Button } from "../../components";

/** Runs a parent issue as a track, as `klyro track add` does. */
export function AddTrack() {
  const { ask, canAct } = useActions();
  if (!canAct) return null;
  return (
    <Button
      variant="secondary"
      onClick={() =>
        ask({
          title: "Add a track",
          text: "Labels the issue klyro:track and runs its sub-issues as tickets here. Once Linear is connected in Settings, it takes a Linear issue too, as linear:workspace:owner/repo:APP-1.",
          fields: [{ name: "issue", label: "Issue", type: "text", placeholder: "owner/repo#123 or the issue's URL" }],
          build: ({ issue }) => (typeof issue === "string" && issue.trim() !== "" ? { kind: "track-add", issue: issue.trim() } : undefined),
          runLabel: "Add track",
        })
      }
    >
      Add a track
    </Button>
  );
}
