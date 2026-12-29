import { useEffect, useRef, useState } from "react";
import { linearRef } from "../../../../src/linear/refs";
import type { LinearConnectionAction, LinearConnectView, LinearDisconnectView, LinearTeamsView } from "../../../../src/web/shared-admin";
import { connectStops, mayStop, stoppedTracks, type TeamMapping } from "../../../../src/web/shared-linear-connect";
import { useActions } from "../../action-dialog";
import { ApiError, apiOrNoAnswer } from "../../api";
import { Button, Select, TextField } from "../../components";
import { PromptError } from "../../passkey";
import { signChange } from "../../signed-config";
import type { ConfigSource } from "../Admin";
import { ActionRow } from "./ActionRow";
import type { SettingResult } from "./bar-state";
import { CHANGE_ON_MAC } from "./on-mac";
import { MAPPING_FIELDS } from "./validate";

const TEAMS = "/api/admin/linear-teams";
const PLAN = "/api/admin/linear-plan";
const CONNECTION = "/api/admin/linear-connection";
const ROW = { name: "Linear connection", about: "Linear connection", sentence: "The Linear team whose issues Klyro takes as tickets, and the GitHub repo they are worked on in." } as const;
const CONNECT = <code>klyro linear connect</code>;
const DISCONNECT = <code>klyro linear disconnect</code>;
const NOT_CONNECTED = "Linear is not connected.";
/** The choice of a repo Klyro does not know; no repo's name lacks a slash. */
const OTHER_REPO = "other";

/** An open connect flow: what the server offered, what the owner gave, and the test of exactly that. */
interface Flow {
  readonly offered: LinearTeamsView;
  /** The picked team's id; empty until one is picked. */
  readonly team: string;
  /** The picked repo or OTHER_REPO; empty until one is picked. */
  readonly choice: string;
  /** What is in the text field for another repo. */
  readonly typed: string;
  /** Dropped with every change of the team or the repo. */
  readonly plan?: LinearConnectView | undefined;
}

const typesRepo = ({ offered, choice }: Flow) => offered.repos.length === 0 || choice === OTHER_REPO;
const repoOf = (flow: Flow) => (typesRepo(flow) ? flow.typed.trim() : flow.choice);

const isMapping = (value: unknown): value is TeamMapping => typeof value === "object" && value !== null && MAPPING_FIELDS.every((name) => typeof (value as Record<string, unknown>)[name] === "string");

/** `providers.tracker` and `providers.linear` as the config view has them; a value that is no mapping counts as none. */
function savedConnection(config: ConfigSource): { readonly linear: boolean; readonly mapping: TeamMapping | null } {
  const valueOf = (key: string): unknown => {
    try {
      return JSON.parse(config.view?.fields.find((f) => f.key === key)?.value ?? "null");
    } catch {
      return null;
    }
  };
  const mapping = valueOf("providers.linear");
  return { linear: valueOf("providers.tracker") === "linear", mapping: isMapping(mapping) ? mapping : null };
}

const notChanged = (e: unknown): SettingResult => ({ text: `Not changed: ${(e as Error).message}`, error: true });

export interface LinearConnectionRowProps {
  /** Whether General shows. Settings hides a section and keeps it mounted, so the row cannot tell by itself. */
  readonly shown: boolean;
  readonly config: ConfigSource;
}

/** Connects a Linear team in one save and disconnects it, on the localhost page only. It holds no config key, so it is never one of the page's unsaved changes. */
export function LinearConnectionRow(props: LinearConnectionRowProps) {
  // The Tailscale page asks the server nothing: the three routes are not served there.
  if (useActions().remote) return <ActionRow {...ROW} lines={[{ key: "mac", text: CHANGE_ON_MAC }]} />;
  return <LocalConnectionRow {...props} />;
}

function LocalConnectionRow({ shown, config }: LinearConnectionRowProps) {
  const [flow, setFlow] = useState<Flow>();
  const [result, setResult] = useState<SettingResult>();
  // A read is dropped when General is hidden; a change goes on and still shows its result.
  const [busy, setBusy] = useState<"reading" | "changing">();
  /** The newest read of the teams or of a plan: an older one's answer changes nothing. */
  const turn = useRef(0);

  // During the render, so that no hidden section holds a typed repo, which may be the key pasted by mistake.
  const [wasShown, setWasShown] = useState(shown);
  if (wasShown !== shown) {
    setWasShown(shown);
    setFlow(undefined);
    if (busy === "reading") setBusy(undefined);
  }
  useEffect(() => {
    if (!shown) turn.current++;
  }, [shown]);

  /** Asks the server for the teams or a plan. Undefined when it refused, which the row then says, or when the answer came too late. */
  const read = async <T,>(ask: () => Promise<T>): Promise<T | undefined> => {
    const mine = ++turn.current;
    setBusy("reading");
    setResult(undefined);
    try {
      const answer = await ask();
      return mine === turn.current ? answer : undefined;
    } catch (e) {
      if (mine === turn.current) setResult(notChanged(e));
      return undefined;
    } finally {
      if (mine === turn.current) setBusy(undefined);
    }
  };

  /** Signs and sends one change, then says what came of it; `done` is what the row says after the command of one that was made. */
  const change = async (action: LinearConnectionAction, done: string) => {
    setBusy("changing");
    setResult(undefined);
    let sent = false;
    try {
      const assertion = await signChange({ kind: "admin", action }, false);
      sent = true;
      const { command, warning } = await apiOrNoAnswer<{ command: string; warning?: string }>(CONNECTION, { action, assertion }, (answer) => typeof answer.command === "string");
      setFlow(undefined);
      setResult({ text: `Ran: ${command}. ${warning === undefined ? "" : `${warning.replace(/\.$/, "")}. `}${done}`, error: false });
      await config.reload();
    } catch (e) {
      // Only a closed prompt leaves the test as it was: anything else may mean that it no longer holds.
      if (!(e instanceof PromptError && e.dismissed)) setFlow((open) => open && { ...open, plan: undefined });
      if (!sent || (e instanceof ApiError && e.status < 500)) return setResult(notChanged(e));
      setResult({ text: `It is not clear whether the connection was changed: ${(e as Error).message}`, error: true });
      await config.reload();
    } finally {
      setBusy(undefined);
    }
  };

  const start = async () => {
    setFlow(undefined);
    const offered = await read(() => apiOrNoAnswer<LinearTeamsView>(TEAMS, undefined, ({ teams, repos }) => Array.isArray(teams) && Array.isArray(repos)));
    if (offered === undefined) return;
    if (offered.teams.length === 0) return setResult({ text: "The key can read no team. Give it access to one in Linear, or set another key above.", error: true });
    setFlow({ offered, team: "", choice: "", typed: "" });
  };

  /** What the owner gives; a test of something else goes with it. */
  const give = (given: Partial<Pick<Flow, "team" | "choice" | "typed">>) => {
    setFlow((open) => open && { ...open, ...given, plan: undefined });
    setResult(undefined);
  };

  const test = async (tested: Flow) => {
    setFlow({ ...tested, plan: undefined });
    const body = { action: "linear-connect", team: tested.team, repo: repoOf(tested) };
    const plan = await read(() => apiOrNoAnswer<LinearConnectView>(PLAN, body, ({ changes, mapping, seen }) => typeof changes === "boolean" && mapping !== undefined && seen !== undefined));
    if (plan !== undefined) setFlow({ ...tested, plan });
  };

  const save = ({ mapping, seen }: LinearConnectView) =>
    change({ id: "linear-connect", mapping, seen }, `"Add a track" on the Board takes an issue of this team as ${linearRef(mapping, `${mapping.prefix}-1`).key}.`);

  const disconnect = async () => {
    setFlow(undefined);
    const plan = await read(() => apiOrNoAnswer<LinearDisconnectView>(PLAN, { action: "linear-disconnect" }, ({ changes, seen }) => typeof changes === "boolean" && seen !== undefined));
    if (plan === undefined) return;
    if (!plan.changes) {
      setResult({ text: `${NOT_CONNECTED} Nothing was changed.`, error: false });
      return config.reload();
    }
    if (mayStop(plan.seen.stops) && !window.confirm(`${stoppedTracks(plan.seen.stops)}\nDisconnect Linear?`)) return;
    await change({ id: "linear-disconnect", seen: plan.seen }, "The team mapping and the key stay.");
  };

  const passkey = config.view?.passkey === true;
  const { linear, mapping } = savedConnection(config);
  const connected = linear && mapping !== null;
  const off = busy !== undefined;
  const state = connected ? `Connected to team ${mapping.prefix} of workspace ${mapping.workspace}, for ${mapping.repo}.` : NOT_CONNECTED;
  return (
    <ActionRow
      {...ROW}
      lines={[
        { key: "state", text: state },
        ...(!passkey ? [{ key: "how", text: <>A change here needs your passkey; register one under Access first. Or run {CONNECT} or {DISCONNECT}.</> }] : []),
      ]}
      under={(describedBy) => (
        <>
          {passkey && (
            <Button variant="secondary" aria-describedby={describedBy} disabled={off} onClick={() => void start()}>
              {connected ? "Connect another team" : "Connect Linear"}
            </Button>
          )}
          {passkey && linear && (
            <Button variant="secondary" aria-label="Disconnect Linear" disabled={off} onClick={() => void disconnect()}>
              Disconnect
            </Button>
          )}
          {passkey && flow !== undefined && <FlowFields flow={flow} disabled={off} give={give} test={() => void test(flow)} save={(plan) => void save(plan)} />}
          <p className={result?.error === true ? "status error" : "status"} role="status">
            {result?.text ?? ""}
          </p>
        </>
      )}
      more={
        <>
          <p>
            Save does what {CONNECT} does{linear && <>, and Disconnect what {DISCONNECT} does</>}. It saves the tracker and the team mapping together.
          </p>
          <p>Klyro asks Linear only when you press a button here. Test and Save use the key that is set at that moment.</p>
        </>
      }
    />
  );
}

interface FlowFieldsProps {
  readonly flow: Flow;
  readonly disabled: boolean;
  readonly give: (given: Partial<Pick<Flow, "team" | "choice" | "typed">>) => void;
  readonly test: () => void;
  readonly save: (plan: LinearConnectView) => void;
}

/** The team, the repo and the test, then what the save would do and Save. */
function FlowFields({ flow, disabled, give, test, save }: FlowFieldsProps) {
  const { offered, plan } = flow;
  return (
    <div className="setting-under" role="group" aria-label="Connect a Linear team">
      <Select label="Team" options={offered.teams.map(({ id, prefix, name }) => ({ value: id, label: `${prefix}: ${name}` }))} value={flow.team} disabled={disabled} onChange={(team) => give({ team })} />
      {offered.repos.length > 0 && (
        <Select
          label="Repo"
          options={[...offered.repos.map((repo) => ({ value: repo, label: repo })), { value: OTHER_REPO, label: "Another repo" }]}
          value={flow.choice}
          disabled={disabled}
          onChange={(choice) => give({ choice, typed: "" })}
        />
      )}
      {typesRepo(flow) && (
        <TextField
          label="GitHub repo, as owner/repo"
          // The browser keeps and checks nothing typed here: it may be the key pasted by mistake.
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={flow.typed}
          disabled={disabled}
          onChange={(e) => give({ typed: e.target.value })}
        />
      )}
      <Button variant="secondary" aria-label="Test the Linear connection" disabled={disabled || flow.team === "" || repoOf(flow) === ""} onClick={test}>
        Test
      </Button>
      {/* Always there, so that a screen reader says what the test found. */}
      <div className="setting-plan" aria-live="polite">
        {plan !== undefined && <PlanText plan={plan} />}
      </div>
      {plan?.changes === true && (
        <Button aria-label="Save the Linear connection" disabled={disabled} onClick={() => save(plan)}>
          Save
        </Button>
      )}
    </div>
  );
}

function PlanText({ plan: { mapping, teamName, note, changes, replaces, seen } }: { plan: LinearConnectView }) {
  const stops = connectStops({ saved: seen.linear, replaces, stops: seen.stops });
  return (
    <>
      <p>
        Workspace {mapping.workspace}, team {mapping.prefix} ({teamName}), repo {mapping.repo}. The test passed: the key reaches this team.
      </p>
      {note !== undefined && <p>Note: {note}</p>}
      {!changes && <p>Linear is connected to this team already.</p>}
      {changes && stops !== undefined && <p>{stops}</p>}
    </>
  );
}
