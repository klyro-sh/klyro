import { type RefObject, useEffect, useRef, useState } from "react";
import { safeText } from "../../../../src/text";
import { type CommandFields, type CommandRow, PLACE_KINDS, type PlaceKind, type SignedChange } from "../../../../src/web/shared-environments";
import { Button, Select, TextField } from "../../components";
import { visibleLine } from "../../visible-text";
import { ChangeForm, type FormProps } from "./Forms";
import { isPlaceKind, PLAIN, placeWords, variableOf } from "./words";

type Argument = CommandFields["args"][number];
/** `kind` is "" for a place whose kind the page does not know: the owner picks one. */
interface ArgumentRow {
  readonly kind: "fixed" | PlaceKind | "";
  readonly text: string;
}
/** `variable` is undefined until the owner edits it: it follows the secret's name. */
interface VariableRow {
  readonly secret: string;
  readonly variable?: string;
}

const argumentRow = (arg: Argument): ArgumentRow => (typeof arg === "string" ? { kind: "fixed", text: arg } : { kind: isPlaceKind(arg.kind) ? arg.kind : "", text: arg.prefix });

/** The argument a row stands for, exactly as typed; undefined while the row is not complete. */
function argumentOf({ kind, text }: ArgumentRow): Argument | undefined {
  if (kind === "") return undefined;
  if (kind === "fixed") return text === "" ? undefined : text;
  return { prefix: text, kind };
}

function variableRowOf({ secret, variable }: VariableRow): CommandFields["variables"][number] {
  const name = secret.trim();
  return { secret: name, variable: (variable ?? variableOf(name)).trim() };
}

interface Rows<T> {
  readonly rows: readonly (T & { readonly id: number })[];
  readonly list: RefObject<HTMLDivElement | null>;
  add(row: T): void;
  edit(id: number, change: Partial<T>): void;
  remove(id: number): void;
  up(id: number): void;
}

/** A list of rows that moves the focus with what the owner does: to a new row, to the list's Add button after a removal, and along with a moved row. */
function useRows<T extends object>(first: readonly T[]): Rows<T> {
  const [rows, setRows] = useState(() => first.map((row, id) => ({ ...row, id })));
  const next = useRef(first.length);
  const list = useRef<HTMLDivElement>(null);
  /** What gets the focus once the rows are drawn: the first selector that finds something. */
  const wanted = useRef<readonly string[]>([]);
  useEffect(() => {
    const selectors = wanted.current;
    wanted.current = [];
    for (const selector of selectors) {
      const target = list.current?.querySelector<HTMLElement>(selector);
      if (target != null) {
        target.focus();
        break;
      }
    }
  }, [rows]);
  const firstField = (id: number) => `[data-row="${id}"] :is(input, .k-select)`;
  return {
    rows,
    list,
    add(row) {
      const id = next.current++;
      wanted.current = [firstField(id)];
      setRows((now) => [...now, { ...row, id }]);
    },
    edit: (id, change) => setRows((now) => now.map((row) => (row.id === id ? { ...row, ...change } : row))),
    remove(id) {
      wanted.current = [".environments-add"];
      setRows((now) => now.filter((row) => row.id !== id));
    },
    up(id) {
      wanted.current = [`[data-row="${id}"] .environments-up`, firstField(id)];
      setRows((now) => {
        const at = now.findIndex((row) => row.id === id);
        const [above, row] = [now[at - 1], now[at]];
        return above === undefined || row === undefined ? now : [...now.slice(0, at - 1), row, above, ...now.slice(at + 1)];
      });
    },
  };
}

const CHOOSE = { value: "", label: "Choose…" };
const KINDS = [{ value: "fixed", label: "Fixed text" }, ...PLACE_KINDS.map((kind) => ({ value: kind, label: `The worker gives ${placeWords(kind)}` }))];

function ArgumentRows({ rows, list, add, edit, remove, up }: Rows<ArgumentRow>) {
  return (
    <div ref={list} role="group" aria-label="Arguments" className="environments-rows">
      <p className="k-label">Arguments</p>
      <p className="k-hint">One argument per row, given to the program as it stands: no shell reads it, so quotes and $ mean nothing.</p>
      {rows.map(({ id, kind, text }, i) => {
        const n = i + 1;
        return (
          <div key={id} data-row={id} className="environments-item">
            <Select label={`Argument ${n}: kind`} value={kind} options={kind === "" ? [CHOOSE, ...KINDS] : KINDS} onChange={(v) => edit(id, { kind: isPlaceKind(v) ? v : "fixed" })} />
            <TextField {...PLAIN} label={`Argument ${n}: ${kind === "fixed" ? "text" : "text before it"}`} value={text} hint={kind === "fixed" ? undefined : "May be empty"} onChange={(e) => edit(id, { text: e.target.value })} />
            <div className="environments-actions">
              {i > 0 && (
                <Button variant="text" className="environments-up" aria-label={`Move up: argument ${n}`} onClick={() => up(id)}>
                  Move up
                </Button>
              )}
              <Button variant="text" aria-label={`Remove argument ${n}`} onClick={() => remove(id)}>
                Remove
              </Button>
            </div>
          </div>
        );
      })}
      <div>
        <Button variant="secondary" className="environments-add" onClick={() => add({ kind: "fixed", text: "" })}>
          Add an argument
        </Button>
      </div>
    </div>
  );
}

function VariableRows({ rows, list, add, edit, remove, stored }: Rows<VariableRow> & { stored: readonly string[] }) {
  return (
    <div ref={list} role="group" aria-label="Variables" className="environments-rows">
      <p className="k-label">Variables</p>
      <p className="k-hint">The secrets the program gets, each in an environment variable.{stored.length > 0 && ` Stored: ${stored.map(visibleLine).join(", ")}`}</p>
      {rows.map(({ id, secret, variable }, i) => {
        const n = i + 1;
        return (
          <div key={id} data-row={id} className="environments-item">
            <TextField {...PLAIN} label={`Variable ${n}: secret`} value={secret} onChange={(e) => edit(id, { secret: e.target.value })} />
            <TextField {...PLAIN} label={`Variable ${n}: name`} value={variable ?? variableOf(secret.trim())} onChange={(e) => edit(id, { variable: e.target.value })} />
            {rows.length > 1 && (
              <div className="environments-actions">
                <Button variant="text" aria-label={`Remove variable ${n}`} onClick={() => remove(id)}>
                  Remove
                </Button>
              </div>
            )}
          </div>
        );
      })}
      <div>
        <Button variant="secondary" className="environments-add" onClick={() => add({ secret: "" })}>
          Add a variable
        </Button>
      </div>
    </div>
  );
}

/** Adds a broker command to an environment, or edits the one of `entry`. It checks only for empty fields: the server has the rules. */
export function CommandForm({ environment, entry, ...form }: FormProps & { environment: string; entry?: CommandRow | undefined }) {
  const [name, setName] = useState(entry?.command ?? "");
  const [typedProgram, setProgram] = useState(entry?.program ?? "");
  const argumentRows = useRows<ArgumentRow>(entry?.args.map(argumentRow) ?? []);
  const variableRows = useRows<VariableRow>(entry?.variables ?? [{ secret: "" }]);

  // The name of an entry goes back as it is stored.
  const command = entry?.command ?? name.trim();
  const program = typedProgram.trim();
  const args = argumentRows.rows.map(argumentOf).filter((arg) => arg !== undefined);
  const variables = variableRows.rows.map(variableRowOf);
  const complete = command !== "" && program !== "" && args.length === argumentRows.rows.length && variables.every(({ variable, secret }) => variable !== "" && secret !== "");
  const change: SignedChange | undefined = complete ? { kind: "command", environment, command, program, args, variables } : undefined;

  const shownEnvironment = safeText(environment);
  return (
    <ChangeForm {...form} change={change} title={entry === undefined ? `Add a broker command to ${shownEnvironment}` : `Edit ${visibleLine(entry.command)} in ${shownEnvironment}`}>
      <p className="notice">
        Never put the key itself here, nor in an argument. Store it with <code>{"klyro secret set <name>"}</code> in a terminal.
      </p>
      {entry === undefined ? (
        <TextField {...PLAIN} label="Name" value={name} onChange={(e) => setName(e.target.value)} hint="The name a worker asks for it by, such as send-mail" />
      ) : (
        <p>
          The broker command <strong>{visibleLine(entry.command)}</strong> of the environment <strong>{shownEnvironment}</strong>. To rename it, remove it and add another.
        </p>
      )}
      <TextField {...PLAIN} label="Program" value={typedProgram} onChange={(e) => setProgram(e.target.value)} hint="The full path. Klyro refuses shells, interpreters and programs that start others" />
      <ArgumentRows {...argumentRows} />
      <VariableRows {...variableRows} stored={form.base.stored ?? []} />
    </ChangeForm>
  );
}
