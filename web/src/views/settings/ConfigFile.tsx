import { useActions } from "../../action-dialog";
import { Button, FactList, LoadingState, useToast } from "../../components";
import type { ConfigSource } from "../Admin";
import { CONFIG_FILE_PART, WITHOUT_ROW } from "./areas";
import { HowChanged } from "./ConfigSection";
import { KeySettingRow } from "./SettingRow";

/**
 * The closed block at the end of General: where the config file and the state folder are, the file as the server read
 * it, and how each key with no row on this page is changed. It changes nothing itself. The page above the tabs says
 * why the config could not be read.
 */
export function ConfigFile({ config: { view, error } }: { config: ConfigSource }) {
  const { remote } = useActions();
  // An address leads here only once the rows above are there or will not come: they would move the part away.
  const settled = view !== undefined || error !== undefined;
  return (
    <details className="setting-config setting-block" data-part={settled ? CONFIG_FILE_PART : undefined}>
      <summary>Config file</summary>
      <p className="muted small">
        What the config file holds{remote && ", on Klyro's Mac"}. A key that is not in it has its default. The rows on this page change its settings, and so does <code>klyro config set</code> in a terminal.
      </p>
      {!settled && <LoadingState />}
      {view !== undefined && (
        <>
          <FactList
            className="setting-paths"
            facts={[
              { label: "Config file", value: <Path path={view.configFile} of="config file" /> },
              { label: "State folder", value: <Path path={view.stateDir} of="state folder" /> },
            ]}
          />
          <p className="muted small">
            The same as <code>klyro config path</code>.
          </p>
        </>
      )}
      {/* After a failed read the text could be older than the file. */}
      {view !== undefined && error === undefined && (
        <details className="setting-more">
          <summary>Show the file</summary>
          <pre className="setting-file">{view.file}</pre>
        </details>
      )}
      <div className="setting-list">
        <h3>Settings with no row on this page</h3>
        {Object.entries(WITHOUT_ROW).map(([key, how]) => (
          <KeySettingRow key={key} setting={key} how={<HowChanged setting={key} shown={how} fields={view?.fields ?? []} />} />
        ))}
      </div>
    </details>
  );
}

/** A path with a button that copies it, where the browser has a clipboard. */
function Path({ path, of }: { path: string; of: string }) {
  const toast = useToast();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(path);
      toast.show("Copied", "good");
    } catch {
      toast.show("Could not copy", "bad");
    }
  };
  return (
    <>
      <code>{path}</code>
      {navigator.clipboard !== undefined && (
        <Button variant="secondary" aria-label={`Copy the path of the ${of}`} onClick={() => void copy()}>
          Copy
        </Button>
      )}
    </>
  );
}
