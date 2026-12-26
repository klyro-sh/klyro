import { useMemo } from "react";
import { configCommand } from "../../../../src/web/shared-admin";
import { ListField, Select } from "../../components";
import type { RowProps } from "./ConfigSection";
import { useResult } from "./drafts";
import { confirmed, SettingRow, settingLabel, useDraft } from "./SettingRow";
import { invalidItem, invalidList, jsonValue, type RepoHosts, repoHosts } from "./validate";

/** The line under the list, where the repos need no choice of their own. */
function hostsLine(hosts: RepoHosts, choices: readonly string[], codeHost: string | undefined): string | undefined {
  const used = Object.values(hosts);
  if (used.length === 0) return codeHost === undefined ? undefined : `Every repo is on ${codeHost}, the default.`;
  const [only, second] = choices;
  return only !== undefined && second === undefined && used.every((host) => host === only) ? `All on ${only}.` : undefined;
}

/** The code host of single repos: a list of repos, and a choice for each that needs one, saved and reset as one value of `providers.repoCodeHosts`. */
export function RepoCodeHostsRow({ field, fields, saved, fallback, save }: RowProps) {
  const { key } = field;
  const [result, send] = useResult(save);
  const [draft, setDraft] = useDraft(saved);
  const before = repoHosts(field.value);
  const hosts = useMemo(() => repoHosts(draft) ?? {}, [draft]);
  // ListField places the focus when the array changes, so it changes only with the draft.
  const repos = useMemo(() => Object.keys(hosts), [hosts]);
  const byDefault = fields.find((f) => f.key === "providers.codeHost");
  const choices = byDefault?.choices ?? [];
  const byDefaultHost = jsonValue(byDefault?.value ?? "");
  const codeHost = typeof byDefaultHost === "string" && byDefaultHost !== "" ? byDefaultHost : undefined;
  // With no choice at all the server refuses the empty name.
  const newHost = choices.find((host) => host === codeHost) ?? choices[0] ?? "";
  const error = invalidList(key, draft);
  const put = (next: RepoHosts) => setDraft(JSON.stringify(next));
  /** The host a repo is saved with when that is no choice: it is offered until another one is saved. */
  const unknownHost = (repo: string): string | undefined => {
    const host = before?.[repo];
    return host === undefined || choices.includes(host) ? undefined : host;
  };
  const line = hostsLine(hosts, choices, codeHost);
  return (
    <SettingRow
      setting={key}
      shape="parts"
      saved={saved}
      fallback={fallback}
      draft={draft}
      error={error}
      onReset={() => setDraft(fallback)}
      edit={{ command: configCommand(key, draft), onSave: async () => (error !== undefined || !confirmed(key, draft) ? undefined : send(draft)), onUndo: setDraft }}
      result={result}
    >
      {(describedBy, busy) =>
        before === undefined ? (
          <span className="setting-value">{field.value}</span>
        ) : (
          <div className="setting-form">
            <ListField
              label={settingLabel(key)}
              labelHidden
              describedBy={describedBy}
              items={repos}
              onChange={(next) => put(Object.fromEntries(next.map((repo) => [repo, hosts[repo] ?? newHost])))}
              validate={(repo) => invalidItem(key, repo)}
              error={error}
              disabled={busy}
            />
            {line !== undefined && <p className="setting-line setting-hosts">{line}</p>}
            {Object.entries(hosts).map(([repo, host]) => {
              const unknown = unknownHost(repo);
              if (choices.length < 2 && unknown === undefined) return null;
              const options = unknown === undefined ? choices : [unknown, ...choices];
              return (
                <Select
                  key={repo}
                  label={`Code host of ${repo}`}
                  describedBy={describedBy}
                  options={options.map((value) => ({ value, label: value }))}
                  value={host}
                  disabled={busy}
                  onChange={(next) => put({ ...hosts, [repo]: next })}
                />
              );
            })}
          </div>
        )
      }
    </SettingRow>
  );
}
