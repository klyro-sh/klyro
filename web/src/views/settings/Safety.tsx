import { useActions } from "../../action-dialog";
import type { ConfigSource } from "../Admin";
import { SAFETY_GROUPS } from "./areas";
import { ConfigGroups } from "./ConfigSection";

/**
 * The settings that hold the sandbox, Claude Code and the merge checks. A change
 * asks the catalogue's question, if it has one for that value, and is signed with
 * the passkey.
 */
export function Safety({ config }: { config: ConfigSource }) {
  const { view } = config;
  const onTailscale = useActions().remote;
  return (
    <section aria-labelledby="safety">
      <h2 id="safety">Safety</h2>
      <p className="muted small setting-note">
        The Claude Code settings here are those of the runtime <code>claude-code</code>. Another runtime has its own, set in All settings under <code>runtimes</code>.
      </p>
      {onTailscale ? (
        <p className="notice">These settings change only on the localhost page on Klyro's machine.</p>
      ) : (
        view?.passkey === false && <p className="notice">A change here needs your passkey. Register one under Access, or run the command a row shows in a terminal.</p>
      )}
      <ConfigGroups groups={SAFETY_GROUPS} config={config} />
    </section>
  );
}
