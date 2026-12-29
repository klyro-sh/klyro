import { type ReactNode, useState } from "react";
import * as components from "../components";
import {
  Badge,
  Banner,
  Button,
  Card,
  Checkbox,
  Dialog,
  EmptyState,
  ErrorState,
  FactList,
  IconButton,
  LinkButton,
  LinkRow,
  ListDetail,
  ListField,
  type ListFieldProps,
  ListRow,
  LoadingState,
  Menu,
  NumberField,
  type NumberFieldProps,
  SaveBar,
  type SaveBarProps,
  Select,
  SidePanel,
  Table,
  type TableColumn,
  Tabs,
  TextField,
  ToastHost,
  Toggle,
  useChosen,
  useToast,
} from "../components";
import { SelectList } from "../components/select";

/**
 * One state of a component on /design. `force` wraps the example in .k-demo-hover
 * or .k-demo-focus, whose twin selectors in components.css show that state without
 * a pointer or focus. `wide` gives the example the gallery's whole row.
 */
export type Demo = { state: string; wide?: boolean | undefined; force?: "hover" | "focus" | undefined; Example: () => ReactNode };

/** Helpers and hooks shown by another export's demo, by the export that shows them. */
export const SHOWN_WITH: Readonly<Record<string, string>> = { placePopover: "Menu", useChosen: "ListDetail", useToast: "ToastHost" };

/** An unbroken ref of 60 characters, so each new part shows that long text wraps. */
export const LONG_REF = "klyro/a-branch-name-with-no-space-to-wrap-at-that-never-ends";

const THEMES = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const;

const LONG_OPTIONS = [
  { value: "long", label: `The track of ${LONG_REF}` },
  { value: "short", label: "Another track" },
];

function LongSelectDemo() {
  const [value, setValue] = useState("long");
  return <Select label="Track (long label)" options={LONG_OPTIONS} value={value} onChange={setValue} />;
}

const OPEN_OPTIONS = [
  { value: "low", label: "Low" },
  { value: "high", label: "High" },
  { value: "long", label: LONG_REF },
  { value: "none", label: "No priority", disabled: true },
];

function SelectDemo({ state, disabled, error }: { state: string; disabled?: boolean; error?: string }) {
  const [value, setValue] = useState("system");
  return <Select label={`Theme (${state})`} options={THEMES} value={value} onChange={setValue} disabled={disabled} error={error} />;
}

function CheckDemo({ toggle, state, checked = false, disabled }: { toggle: boolean; state: string; checked?: boolean; disabled?: boolean }) {
  const [value, setValue] = useState(checked);
  const props = { label: `${toggle ? "Auto-merge" : "Notify me"} (${state})`, checked: value, onChange: setValue, disabled };
  return toggle ? <Toggle {...props} /> : <Checkbox {...props} />;
}

type Row = { ticket: string; status: string };
const ROW_COLUMNS: TableColumn<Row>[] = [
  { key: "ticket", header: "Ticket", render: (r) => r.ticket },
  { key: "status", header: "Status", render: (r) => r.status },
];

function TableDemo({ state, rows }: { state: string; rows: readonly Row[] }) {
  return <Table caption={`Tickets (${state})`} columns={ROW_COLUMNS} rows={rows} rowKey={(r) => r.ticket} />;
}

const HOSTS = ["github.com", "*.npmjs.org"];
const SCANNERS = [
  { value: "gitleaks", label: "gitleaks" },
  { value: "osv-scanner", label: "osv-scanner" },
  { value: "semgrep", label: "semgrep" },
  { value: "cve-lite", label: "cve-lite" },
];
const noSpaces = (item: string) => (item.includes(" ") ? "Must be a host, with no spaces." : undefined);

function ListDemo({ initial, ...rest }: Omit<ListFieldProps, "items" | "onChange"> & { initial: readonly string[] }) {
  const [items, setItems] = useState<readonly string[]>(initial);
  return <ListField {...rest} items={items} onChange={setItems} />;
}

function NumberDemo({ initial, ...rest }: Omit<NumberFieldProps, "value" | "onChange" | "min" | "max"> & { initial: string }) {
  const [value, setValue] = useState(initial);
  return <NumberField {...rest} min={1} max={20} value={value} onChange={setValue} />;
}

function RetryDemo() {
  const toast = useToast();
  return <ErrorState message="The track could not be read." onRetry={() => toast.show("Try again chosen")} />;
}

function DialogDemo() {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>Open the dialog</Button>
      <Dialog
        open={open}
        title="Rename the track"
        onClose={close}
        actions={
          <>
            <Button variant="secondary" onClick={close}>
              Cancel
            </Button>
            <Button onClick={close}>Save</Button>
          </>
        }
      >
        <TextField label="Title (dialog)" />
      </Dialog>
    </>
  );
}

function MenuDemo({ label, icon, hints = false }: { label: string; icon?: ReactNode; hints?: boolean }) {
  const toast = useToast();
  const choose = (item: string) => () => toast.show(`${item} chosen`);
  const items = [
    { label: "Pause", hint: hints ? "Starts no new worker until you resume it." : undefined, onSelect: choose("Pause") },
    { label: "Resume", hint: hints ? "Starts workers again." : undefined, onSelect: choose("Resume"), disabled: true },
    { label: "Remove", hint: hints ? "Klyro stops following it. Its issue stays." : undefined, onSelect: choose("Remove"), tone: "danger" as const },
  ];
  return icon === undefined ? <Menu label={label} items={items} /> : <Menu label={label} icon={icon} items={items} />;
}

function TabsDemo({ state }: { state: string }) {
  const [selected, setSelected] = useState("second");
  const tabs = [
    { id: "first", label: "First", panel: "The first panel." },
    { id: "second", label: "Second", panel: "The second panel." },
    { id: "third", label: "Third", panel: "The third panel." },
  ];
  return <Tabs label={`Views (${state})`} tabs={tabs} selected={selected} onSelect={setSelected} />;
}

function ToastDemo() {
  const toast = useToast();
  return (
    <>
      <Button size="sm" variant="secondary" onClick={() => toast.show("A neutral toast", "neutral")}>
        Show neutral toast
      </Button>
      <Button size="sm" variant="secondary" onClick={() => toast.show("A good toast", "good")}>
        Show good toast
      </Button>
      <Button size="sm" variant="secondary" onClick={() => toast.show("A bad toast", "bad")}>
        Show bad toast
      </Button>
    </>
  );
}

function SaveBarDemo(props: Omit<SaveBarProps, "onUndo" | "onSave">) {
  const toast = useToast();
  return <SaveBar {...props} onUndo={() => toast.show("Undo chosen")} onSave={() => toast.show("Save chosen")} />;
}

const ITEMS = [
  { id: "runner", title: "The runner claims a ticket", meta: "Portal redesign", dot: "good" as const, status: "running" },
  { id: "clerk", title: "The clerk waits for a review", meta: "Portal redesign", dot: "warn" as const, status: "needs you" },
  { id: "long", title: LONG_REF, meta: LONG_REF, dot: "idle" as const, status: "idle" },
];

/** The rows, the open item's text and what opens or closes one, the same for each ListDetail demo. */
function ListDetailExample({ state, panel, id, choose, close }: { state: string; panel?: boolean | undefined; id: string | undefined; choose: (id: string) => void; close: () => void }) {
  const list = ITEMS.map((item) => <ListRow key={item.id} title={item.title} meta={item.meta} dot={item.dot} status={item.status} chosen={item.id === id} onClick={() => choose(item.id)} />);
  // The id may come from the address: an unknown one opens nothing.
  const item = ITEMS.find((i) => i.id === id);
  const listLabel = `Work (${state})`;
  const body = item && (
    <>
      <p>{`Branch ${LONG_REF}`}</p>
      <Button variant="secondary">Show the log</Button>
    </>
  );
  if (panel === true) {
    return (
      <ListDetail
        shape="panel"
        list={list}
        listLabel={listLabel}
        onClose={close}
        detail={
          item && (
            <SidePanel title={item.title} level={3} onClose={close}>
              {body}
            </SidePanel>
          )
        }
      />
    );
  }
  return <ListDetail shape="detail" list={list} listLabel={listLabel} detailLabel={`Chosen work (${state})`} empty={<EmptyState title="Choose a row to see it here" />} onClose={close} detail={body} />;
}

function ListDetailDemo({ state, panel, initial }: { state: string; panel?: boolean; initial?: string }) {
  const [id, setId] = useState(initial);
  return <ListDetailExample state={state} panel={panel} id={id} choose={setId} close={() => setId(undefined)} />;
}

function AddressDemo() {
  const { id, choose, close } = useChosen("design-item");
  return <ListDetailExample state="nothing chosen" id={id} choose={choose} close={close} />;
}

/** Every component export's states, by export name. design-components.test.tsx checks each key against the index. */
export const DEMOS: Readonly<Record<string, readonly Demo[]>> = {
  Button: [
    { state: "default", Example: () => <Button>Save</Button> },
    { state: "secondary", Example: () => <Button variant="secondary">Edit</Button> },
    { state: "danger", Example: () => <Button variant="danger">Delete</Button> },
    { state: "text", Example: () => <Button variant="text">Show the brief</Button> },
    { state: "text danger", Example: () => <Button variant="text-danger">Stop the worker</Button> },
    { state: "small", Example: () => <Button size="sm">Save</Button> },
    { state: "hover", force: "hover", Example: () => <Button variant="secondary">Edit</Button> },
    { state: "focus", force: "focus", Example: () => <Button>Save</Button> },
    { state: "disabled", Example: () => <Button disabled>Save</Button> },
    { state: "loading", Example: () => <Button busy>Save</Button> },
  ],
  IconButton: [
    { state: "default", Example: () => <IconButton label="Star (default)">★</IconButton> },
    {
      state: "small",
      Example: () => (
        <IconButton label="Star (small)" size="sm">
          ★
        </IconButton>
      ),
    },
    { state: "hover", force: "hover", Example: () => <IconButton label="Star (hover)">★</IconButton> },
    { state: "focus", force: "focus", Example: () => <IconButton label="Star (focus)">★</IconButton> },
    {
      state: "pressed",
      Example: () => (
        <IconButton label="Star (pressed)" pressed>
          ★
        </IconButton>
      ),
    },
    {
      state: "disabled",
      Example: () => (
        <IconButton label="Star (disabled)" disabled>
          ★
        </IconButton>
      ),
    },
  ],
  TextField: [
    { state: "default", Example: () => <TextField label="Title (default)" /> },
    { state: "hint", Example: () => <TextField label="Title (hint)" hint="Shown on the track's card." /> },
    { state: "focus", force: "focus", Example: () => <TextField label="Title (focus)" /> },
    { state: "disabled", Example: () => <TextField label="Title (disabled)" disabled /> },
    { state: "error", Example: () => <TextField label="Title (error)" error="Give the track a title." /> },
    { state: "label hidden", Example: () => <TextField label="Title (label hidden)" labelHidden placeholder="Title (label hidden)" /> },
    { state: "multiline", Example: () => <TextField label="Notes (multiline)" multiline /> },
  ],
  Select: [
    { state: "default", Example: () => <SelectDemo state="default" /> },
    { state: "focus", force: "focus", Example: () => <SelectDemo state="focus" /> },
    { state: "disabled", Example: () => <SelectDemo state="disabled" disabled /> },
    { state: "error", Example: () => <SelectDemo state="error" error="Pick a theme." /> },
    { state: "long label", Example: () => <LongSelectDemo /> },
    { state: "open", Example: () => <SelectList inPage id="design-select-open" aria-label="Priority (open)" options={OPEN_OPTIONS} value="low" active="high" /> },
  ],
  NumberField: [
    { state: "default", Example: () => <NumberDemo label="Workers (default)" initial="3" /> },
    { state: "focus", force: "focus", Example: () => <NumberDemo label="Workers (focus)" initial="3" /> },
    { state: "at an end", Example: () => <NumberDemo label="Workers (at an end)" initial="20" /> },
    { state: "disabled", Example: () => <NumberDemo label="Workers (disabled)" initial="3" disabled /> },
    { state: "error", Example: () => <NumberDemo label="Workers (error)" initial="21" error="Must be a whole number from 1 to 20." /> },
  ],
  Checkbox: [
    { state: "default", Example: () => <CheckDemo toggle={false} state="default" /> },
    { state: "checked", Example: () => <CheckDemo toggle={false} state="checked" checked /> },
    { state: "focus", force: "focus", Example: () => <CheckDemo toggle={false} state="focus" /> },
    { state: "disabled", Example: () => <CheckDemo toggle={false} state="disabled" disabled /> },
  ],
  Toggle: [
    { state: "default", Example: () => <CheckDemo toggle state="default" /> },
    { state: "checked", Example: () => <CheckDemo toggle state="checked" checked /> },
    { state: "focus", force: "focus", Example: () => <CheckDemo toggle state="focus" /> },
    { state: "disabled", Example: () => <CheckDemo toggle state="disabled" disabled /> },
  ],
  ListField: [
    { state: "empty", Example: () => <ListDemo label="Allowed hosts (empty)" initial={[]} /> },
    { state: "items", Example: () => <ListDemo label="Allowed hosts (items)" initial={HOSTS} validate={noSpaces} /> },
    { state: "choices", Example: () => <ListDemo label="Required scanners (choices)" initial={["gitleaks"]} choices={SCANNERS} /> },
    { state: "error", Example: () => <ListDemo label="Allowed hosts (error)" initial={HOSTS} error="The server refused this list." /> },
    { state: "disabled", Example: () => <ListDemo label="Allowed hosts (disabled)" initial={HOSTS} disabled /> },
  ],
  Badge: (["neutral", "accent", "good", "warn", "bad"] as const).map((tone) => ({ state: tone, Example: () => <Badge tone={tone}>{tone}</Badge> })),
  Card: [
    {
      state: "default",
      Example: () => (
        <Card
          title="Track"
          level={3}
          actions={
            <Button size="sm" variant="secondary">
              Edit
            </Button>
          }
        >
          A titled card with an action.
        </Card>
      ),
    },
    { state: "untitled", Example: () => <Card>A card without a title.</Card> },
  ],
  Table: [
    {
      state: "default",
      Example: () => (
        <TableDemo
          state="default"
          rows={[
            { ticket: "#1", status: "ready" },
            { ticket: "#2", status: "working" },
          ]}
        />
      ),
    },
    { state: "empty", Example: () => <TableDemo state="empty" rows={[]} /> },
  ],
  EmptyState: [
    {
      state: "default",
      Example: () => (
        <EmptyState
          title="No tracks yet"
          action={
            <Button size="sm" variant="secondary">
              Add a track
            </Button>
          }
        >
          Add one to start.
        </EmptyState>
      ),
    },
  ],
  LoadingState: [{ state: "loading", Example: () => <LoadingState /> }],
  ErrorState: [
    { state: "error", Example: () => <RetryDemo /> },
    { state: "no retry", Example: () => <ErrorState message="The track could not be read." /> },
  ],
  FactList: [
    {
      state: "default",
      wide: true,
      Example: () => (
        <FactList
          facts={[
            { label: "Track", value: "Portal redesign" },
            { label: "Branch", value: LONG_REF },
            { label: LONG_REF, value: "A long label" },
          ]}
        />
      ),
    },
  ],
  Banner: [
    {
      state: "default",
      wide: true,
      Example: () => (
        <Banner title={`One check fails on ${LONG_REF}`} level={3} action={<Button variant="secondary">Open Health</Button>}>
          {`The runner could not read ${LONG_REF}.`}
        </Banner>
      ),
    },
    {
      state: "no action",
      wide: true,
      Example: () => (
        <Banner title="The runner stopped" level={3}>
          It starts again on its own within 15 minutes.
        </Banner>
      ),
    },
  ],
  SaveBar: [
    {
      state: "default",
      wide: true,
      Example: () => <SaveBarDemo change={`Base branch: main to ${LONG_REF}`} command={`klyro config set base ${LONG_REF}`} />,
    },
    { state: "loading", wide: true, Example: () => <SaveBarDemo change="Workers at once: 8 to 9" command="klyro config set runner.maxWorkers 9" busy /> },
    {
      state: "several",
      wide: true,
      Example: () => (
        <SaveBarDemo change="Workers at once: 8 to 9" command="klyro config set runner.maxWorkers 9">
          <details>
            <summary>All 2 changes</summary>
            <Button variant="text">Time zone: UTC to Europe/Sofia</Button> <Button variant="text">Workers at once: 8 to 9</Button>
          </details>
        </SaveBarDemo>
      ),
    },
    { state: "not valid", wide: true, Example: () => <SaveBarDemo change="Workers at once: not valid" error="Must be a whole number from 1 to 20." canSave={false} /> },
  ],
  LinkButton: [
    { state: "new tab", Example: () => <LinkButton to="https://example.com/pull/12">Pull request</LinkButton> },
    {
      state: "small",
      Example: () => (
        <LinkButton size="sm" to="https://example.com/pull/12">
          Pull request
        </LinkButton>
      ),
    },
    { state: "app", Example: () => <LinkButton to="/board">Board</LinkButton> },
    { state: "hover", force: "hover", Example: () => <LinkButton to="/board">Board</LinkButton> },
    { state: "focus", force: "focus", Example: () => <LinkButton to="/board">Board</LinkButton> },
  ],
  LinkRow: [
    { state: "app", Example: () => <LinkRow label={LONG_REF} value={LONG_REF} to="/board" /> },
    { state: "new tab", Example: () => <LinkRow label="Pull request" value="#12" to="https://example.com/pull/12" /> },
    { state: "hover", force: "hover", Example: () => <LinkRow label="Health" value="All good" to="/system?tab=health" /> },
    { state: "focus", force: "focus", Example: () => <LinkRow label="Sessions" value="3 running" to="/sessions" /> },
    { state: "unsafe", Example: () => <LinkRow label="Pull request" value="#12" to="javascript:alert(1)" /> },
  ],
  ListDetail: [
    { state: "nothing chosen", wide: true, Example: () => <AddressDemo /> },
    { state: "chosen", wide: true, Example: () => <ListDetailDemo state="chosen" initial="clerk" /> },
    { state: "panel closed", wide: true, Example: () => <ListDetailDemo state="panel closed" panel /> },
    { state: "panel open", wide: true, Example: () => <ListDetailDemo state="panel open" panel initial="clerk" /> },
  ],
  ListRow: [
    { state: "default", Example: () => <ListRow title={LONG_REF} meta={LONG_REF} chosen={false} /> },
    { state: "status", Example: () => <ListRow lead="10:24" title="Merged" meta="Portal redesign" status={<Badge tone="good">done</Badge>} chosen={false} /> },
    {
      state: "dots",
      Example: () => (
        <>
          <ListRow dot="good" title="Runner" status="running" chosen={false} />
          <ListRow dot="warn" title="Clerk" status="needs you" chosen={false} />
          <ListRow dot="bad" title="Janitor" status="failed" chosen={false} />
          <ListRow dot="idle" title="Daily job" status="idle" chosen={false} />
        </>
      ),
    },
    { state: "chosen", Example: () => <ListRow title="Portal redesign" meta="3 tickets" status={<Badge tone="warn">needs you</Badge>} chosen /> },
    { state: "hover", force: "hover", Example: () => <ListRow title="Portal redesign" meta="3 tickets" chosen={false} /> },
    { state: "focus", force: "focus", Example: () => <ListRow title="Portal redesign" meta="3 tickets" chosen={false} /> },
    { state: "disabled", Example: () => <ListRow title="Portal redesign" meta="3 tickets" chosen={false} disabled /> },
  ],
  SidePanel: [
    {
      state: "default",
      Example: () => (
        <SidePanel title={LONG_REF} level={3} onClose={() => {}}>
          <p>{`Merged from ${LONG_REF}.`}</p>
        </SidePanel>
      ),
    },
  ],
  Dialog: [{ state: "default", Example: () => <DialogDemo /> }],
  Menu: [
    { state: "default", Example: () => <MenuDemo label="Actions" /> },
    { state: "icon", Example: () => <MenuDemo label="More actions" icon="⋯" /> },
    { state: "hints", Example: () => <MenuDemo label="Actions (hints)" hints /> },
    { state: "focus", force: "focus", Example: () => <MenuDemo label="Actions (focus)" /> },
  ],
  Tabs: [
    { state: "default", Example: () => <TabsDemo state="default" /> },
    { state: "hover", force: "hover", Example: () => <TabsDemo state="hover" /> },
    { state: "focus", force: "focus", Example: () => <TabsDemo state="focus" /> },
  ],
  ToastHost: [{ state: "default", Example: () => <ToastDemo /> }],
};

/** The names that have neither a demo nor an entry in SHOWN_WITH, in the order given. */
export function missingDemos(names: readonly string[]): string[] {
  return names.filter((name) => !Object.hasOwn(DEMOS, name) && !Object.hasOwn(SHOWN_WITH, name));
}

function Forced({ force, children }: { force: Demo["force"]; children: ReactNode }) {
  if (force === "hover") return <div className="k-demo-hover">{children}</div>;
  if (force === "focus") return <div className="k-demo-focus">{children}</div>;
  return <div>{children}</div>;
}

/** Every export of web/src/components/index.ts in each of its states, in alphabetical order. */
export function ComponentGallery() {
  // Sorted here too: a browser's module namespace lists its keys sorted, but Vitest's transform keeps export order.
  const names = Object.keys(components).sort();
  return (
    <ToastHost>
      {names.map((name) => {
        if (Object.hasOwn(SHOWN_WITH, name)) return null;
        const demos = Object.hasOwn(DEMOS, name) ? DEMOS[name] : undefined;
        if (demos === undefined) {
          return <ErrorState key={name} title={`No demo for ${name}`} message="Add its states to DEMOS in web/src/views/design-components.tsx." />;
        }
        return (
          <section key={name} className="design-component">
            <h3>{name}</h3>
            <div className="design-demos">
              {demos.map(({ state, wide, force, Example }) => (
                <figure key={state} className={wide === true ? "design-demo design-demo-wide" : "design-demo"}>
                  <figcaption>{state}</figcaption>
                  <Forced force={force}>
                    <Example />
                  </Forced>
                </figure>
              ))}
            </div>
          </section>
        );
      })}
    </ToastHost>
  );
}
