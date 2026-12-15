import { type ReactNode, useState } from "react";
import * as components from "../components";
import {
  Badge,
  Button,
  Card,
  Checkbox,
  Dialog,
  EmptyState,
  ErrorState,
  IconButton,
  ListField,
  type ListFieldProps,
  LoadingState,
  Menu,
  Select,
  Table,
  type TableColumn,
  Tabs,
  TextField,
  ToastHost,
  Toggle,
  useToast,
} from "../components";

/**
 * One state of a component on /design. `force` wraps the example in .k-demo-hover
 * or .k-demo-focus, whose twin selectors in components.css show that state without
 * a pointer or focus.
 */
export type Demo = { state: string; force?: "hover" | "focus" | undefined; Example: () => ReactNode };

/** Helpers and hooks shown by another export's demo, by the export that shows them. */
export const SHOWN_WITH: Readonly<Record<string, string>> = { placePopover: "Menu", useToast: "ToastHost" };

const THEMES = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const;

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
];
const noSpaces = (item: string) => (item.includes(" ") ? "Must be a host, with no spaces." : undefined);

function ListDemo({ initial, ...rest }: Omit<ListFieldProps, "items" | "onChange"> & { initial: readonly string[] }) {
  const [items, setItems] = useState<readonly string[]>(initial);
  return <ListField {...rest} items={items} onChange={setItems} />;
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

function MenuDemo({ label, icon }: { label: string; icon?: ReactNode }) {
  const toast = useToast();
  const choose = (item: string) => () => toast.show(`${item} chosen`);
  const items = [
    { label: "Pause", onSelect: choose("Pause") },
    { label: "Resume", onSelect: choose("Resume"), disabled: true },
    { label: "Remove", onSelect: choose("Remove"), tone: "danger" as const },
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

/** Every component export's states, by export name. design-components.test.tsx checks each key against the index. */
export const DEMOS: Readonly<Record<string, readonly Demo[]>> = {
  Button: [
    { state: "default", Example: () => <Button>Save</Button> },
    { state: "secondary", Example: () => <Button variant="secondary">Edit</Button> },
    { state: "danger", Example: () => <Button variant="danger">Delete</Button> },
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
    { state: "multiline", Example: () => <TextField label="Notes (multiline)" multiline /> },
  ],
  Select: [
    { state: "default", Example: () => <SelectDemo state="default" /> },
    { state: "focus", force: "focus", Example: () => <SelectDemo state="focus" /> },
    { state: "disabled", Example: () => <SelectDemo state="disabled" disabled /> },
    { state: "error", Example: () => <SelectDemo state="error" error="Pick a theme." /> },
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
  Dialog: [{ state: "default", Example: () => <DialogDemo /> }],
  Menu: [
    { state: "default", Example: () => <MenuDemo label="Actions" /> },
    { state: "icon", Example: () => <MenuDemo label="More actions" icon="⋯" /> },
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
              {demos.map(({ state, force, Example }) => (
                <figure key={state} className="design-demo">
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
