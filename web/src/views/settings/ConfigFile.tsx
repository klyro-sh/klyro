import { useActions } from "../../action-dialog";
import { ErrorState, LoadingState } from "../../components";
import type { ConfigSource } from "../Admin";
import { WITHOUT_ROW } from "./areas";
import { HowChanged } from "./ConfigSection";
import { SectionHeading } from "./SectionHeading";
import { helpOf, settingLabel } from "./SettingRow";

/** The config file as the server read it, and how each key with no row on this page is changed. It changes nothing itself. */
export function ConfigFile({ config: { view, error } }: { config: ConfigSource }) {
  const { remote } = useActions();
  return (
    <section aria-labelledby="config-file">
      <SectionHeading id="config-file">Config file</SectionHeading>
      <p className="muted small">
        What the config file holds{remote && ", on Klyro's Mac"}. A key that is not in it has its default. The other sections change its settings, and so does <code>klyro config set</code> in a terminal.
      </p>
      {view !== undefined && (
        <div className="card setting-paths">
          <div className="row">
            <span>Config file</span>
            <code>{view.configFile}</code>
          </div>
          <div className="row">
            <span>State folder</span>
            <code>{view.stateDir}</code>
          </div>
          <p className="muted small">
            The same as <code>klyro config path</code>.
          </p>
        </div>
      )}
      {error !== undefined && <ErrorState title="Could not load the settings" message={error} />}
      {view === undefined && error === undefined && <LoadingState />}
      {/* After a failed read the text could be older than the file. */}
      {view !== undefined && error === undefined && (
        <div className="card">
          <pre className="setting-file">{view.file}</pre>
        </div>
      )}
      <div className="setting-list">
        <h3>Settings with no row on this page</h3>
        {Object.entries(WITHOUT_ROW).map(([key, how]) => (
          <div key={key} className="setting-row">
            <span className="k-label">{settingLabel(key)}</span>
            <p className="setting-help">
              {helpOf(key).what} {helpOf(key).when}
            </p>
            <HowChanged setting={key} shown={how} fields={view?.fields ?? []} />
          </div>
        ))}
      </div>
    </section>
  );
}
