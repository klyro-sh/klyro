import type { MouseEvent } from "react";
import type { CommandRow, EnvironmentsView } from "../../../../src/web/shared-environments";
import { FactList } from "../../components";
import { visibleLine } from "../../visible-text";
import { Arguments, Exact, Variable } from "./Exact";
import { NoValue, type OnValue, Row, RowButton, Warning } from "./rows";
import { signedOn } from "./words";

type OnCommand = (event: MouseEvent<HTMLElement>, command: CommandRow) => void;

export interface CommandsProps {
  readonly environment: string;
  readonly commands: readonly CommandRow[];
  readonly stored: EnvironmentsView["stored"];
  /** Nothing can be signed. */
  readonly off: boolean;
  /** No value can be stored on the page. */
  readonly valueOff: boolean;
  readonly onValue: OnValue;
  readonly onEdit: OnCommand;
  readonly onSign: OnCommand;
  readonly onRemove: OnCommand;
}

/** The broker commands of an environment, each with everything its signature covers. */
export function Commands({ environment, commands, stored, off, valueOff, onValue, onEdit, onSign, onRemove }: CommandsProps) {
  const now = new Date();
  return (
    <>
      <h3 className="environments-commands">Broker commands</h3>
      <p className="muted small environments-bound">Programs Klyro runs outside the sandbox, with a secret in their environment. A worker runs one with <code>klyro worker run</code>.</p>
      <ul className="environments-list">
        {commands.map((row) => {
          const about = `${visibleLine(row.command)} in ${environment}`;
          const secrets = [...new Set(row.variables.map(({ secret }) => secret))];
          return (
            <Row
              key={row.command}
              actions={
                <>
                  {row.why !== undefined && <RowButton label="Sign again" about={about} disabled={off} onClick={(e) => onSign(e, row)} />}
                  <RowButton label="Edit" about={about} disabled={off} onClick={(e) => onEdit(e, row)} />
                  <RowButton label="Remove" about={about} onClick={(e) => onRemove(e, row)} />
                </>
              }
            >
              <h4>{visibleLine(row.command)}</h4>
              <Warning why={row.why} />
              <FactList
                facts={[
                  { label: "Program", value: <Exact text={row.program} /> },
                  { label: "Arguments", value: <Arguments args={row.args} /> },
                  {
                    label: "Variables",
                    value: (
                      <ul className="environments-hosts">
                        {row.variables.map((variable, i) => (
                          <li key={i}>
                            <Variable {...variable} />
                          </li>
                        ))}
                      </ul>
                    ),
                  },
                ]}
              />
              <p className="muted small">{signedOn(row.at, now)}</p>
              {stored !== undefined && secrets.filter((secret) => !stored.includes(secret)).map((secret) => <NoValue key={secret} secret={secret} about={`${visibleLine(secret)}, for ${about}`} off={valueOff} onValue={onValue} />)}
            </Row>
          );
        })}
      </ul>
    </>
  );
}
