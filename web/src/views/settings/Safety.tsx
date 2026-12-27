import { useActions } from "../../action-dialog";
import type { ConfigSource } from "../Admin";
import { RUNTIMES_GROUP, SAFETY_GROUPS } from "./areas";
import { ConfigGroups, SignedNotice } from "./ConfigSection";
import { Runtimes } from "./Runtimes";
import { SectionHeading } from "./SectionHeading";

/**
 * The settings that hold the sandbox, the AI runtimes, what Klyro asks the owner first and the merge checks. A change
 * asks the catalogue's question, if it has one for that value, and is signed with
 * the passkey. The Tailscale page shows what stays on the Mac without a control.
 * The section stays mounted while it is hidden; `shown` says whether the owner sees it.
 */
export function Safety({ config, shown }: { config: ConfigSource; shown: boolean }) {
  const { view } = config;
  const onTailscale = useActions().remote;
  return (
    <section aria-labelledby="safety">
      <SectionHeading id="safety">Safety</SectionHeading>
      <p className="muted small setting-note">
        Each AI runtime has its own settings under Runtimes, where you also add and remove one. Which runtime a role uses is under Roles.
      </p>
      {onTailscale ? (
        <SignedNotice groups={SAFETY_GROUPS} config={config} />
      ) : (
        view?.passkey === false && <p className="notice">A change here needs your passkey. Register one under Access, or run the command the page shows in a terminal.</p>
      )}
      <ConfigGroups groups={SAFETY_GROUPS} config={config} inPlace={view === undefined ? {} : { [RUNTIMES_GROUP]: <Runtimes fields={view.fields} save={config.save} shown={shown} /> }} />
    </section>
  );
}
