import type { ClientRow, SigningKeyRow } from "../../../../src/web/shared-admin";
import { PUSH_PLATFORM_WORDS } from "../../../../src/web/shared-push";
import { ago } from "../../api";
import { shownName } from "../../client-name";
import { Badge, Button, ErrorState } from "../../components";
import { ActionRow } from "./ActionRow";
import { PAGE_WORDS } from "./page-words";
import { KeyOfClient, LoneKey } from "./SigningKey";
import "./devices.css";

const KIND = { app: "Mobile app", mcp: "MCP client" } as const;

/** The start of a client's id, as `klyro identity clients revoke` takes it. */
export const shortId = (client: ClientRow) => client.id.slice(0, 8);

/** What the page calls a client: its name with its spaces as the browser draws them, so that names that look the same are the same, or that it has none. */
export const clientName = (client: ClientRow) => shownName(client.name)?.replace(/ +/g, " ").trim() ?? "(no name)";

/** The signing key of a client; undefined when it has none, and when the keys could not be read. */
export const keyOf = (client: ClientRow, signingKeys: readonly SigningKeyRow[] | undefined) => signingKeys?.find((k) => k.client === client.id);

interface RowProps {
  /** Undefined when Klyro could not read them: then no client says anything of a key. */
  readonly signingKeys: readonly SigningKeyRow[] | undefined;
  /** Whether the Mac is known to have no passkey, which registering a key needs. */
  readonly noPasskey: boolean;
  /** Whether this is the Tailscale page, where no key is registered. */
  readonly remote: boolean;
  readonly busy: boolean;
  readonly onRevoke: (client: ClientRow) => void;
  readonly onRegister: (client: ClientRow) => void;
}

/** The OAuth clients the owner approved and the app's signing keys, in Settings > Access; `clients` is undefined when Klyro could not read them. */
export function Clients({ clients, ...row }: RowProps & { clients: readonly ClientRow[] | undefined }) {
  const { signingKeys } = row;
  // Without the clients nobody can say that a key's client is gone.
  const lone = clients === undefined ? [] : (signingKeys ?? []).filter((k) => !clients.some((c) => c.id === k.client));
  return (
    <section aria-labelledby="approved-clients" className="setting-block">
      <h2 id="approved-clients">Approved clients</h2>
      <p className="muted small">The programs you approved to use Klyro.</p>
      {clients === undefined ? (
        <ErrorState
          title="The clients could not be read"
          message={
            <>
              Run <code>klyro identity clients</code> in a terminal on Klyro's machine: it says why.
            </>
          }
        />
      ) : clients.length === 0 ? (
        <p>No client is approved.</p>
      ) : (
        <ul className="devices-list" aria-label="Approved clients">
          {clients.map((client) => (
            <li key={client.id}>
              <Client client={client} alike={clients.filter((c) => clientName(c) === clientName(client)).length > 1} {...row} />
            </li>
          ))}
        </ul>
      )}
      {lone.length > 0 && (
        <ul className="devices-list" aria-label="Signing keys without a client">
          {lone.map((k) => (
            <li key={k.id}>
              <LoneKey signingKey={k} />
            </li>
          ))}
        </ul>
      )}
      {signingKeys === undefined && (
        <ErrorState
          title="The signing keys could not be read"
          message={
            <>
              Run <code>klyro remote keys</code> in a terminal on Klyro's machine: it says why.
            </>
          }
        />
      )}
    </section>
  );
}

/** One client. `alike` when another shows the same name: the names a screen reader hears then hold the id too. */
function Client({ client, alike, signingKeys, noPasskey, remote, busy, onRevoke, onRegister }: RowProps & { client: ClientRow; alike: boolean }) {
  const name = clientName(client);
  const about = alike || shownName(client.name) === undefined ? `${name} (${shortId(client)})` : name;
  const signingKey = keyOf(client, signingKeys);
  const mayRegister = signingKeys !== undefined && signingKey === undefined && client.kind === "app";
  const keyLine = signingKey !== undefined ? <KeyOfClient signingKey={signingKey} /> : !mayRegister ? undefined : remote ? "It has no signing key yet. Its key is registered on Klyro's Mac, on this page there." : undefined;
  const seen = client.lastSeenAt === undefined ? "never seen" : `last seen ${ago(client.lastSeenAt)}`;
  return (
    <ActionRow
      name={
        <>
          <bdi>{name}</bdi> <Badge>{KIND[client.kind]}</Badge>
        </>
      }
      about={about}
      sentence={`${PAGE_WORDS[client.page]} · ${client.scopes.join(", ")} · approved ${ago(client.approvedAt)} · ${seen}`}
      lines={[
        ...(keyLine === undefined ? [] : [{ key: "key", text: keyLine }]),
        ...(client.push === undefined ? [] : [{ key: "push", text: `Registered for push notifications: ${PUSH_PLATFORM_WORDS[client.push.platform]}, ${ago(client.push.registeredAt)}` }]),
      ]}
      under={
        !mayRegister || remote
          ? undefined
          : (describedBy) =>
              noPasskey ? (
                <p role="status" className="muted">
                  To register its signing key, first register a passkey on this Mac, under Passkey on this page.
                </p>
              ) : (
                <Button variant="secondary" disabled={busy} aria-label={`Register its signing key: ${about}`} aria-describedby={describedBy} onClick={() => onRegister(client)}>
                  Register its signing key
                </Button>
              )
      }
      action={(describedBy) => (
        <Button variant="danger" disabled={busy} aria-label={`Revoke ${about}`} aria-describedby={describedBy} onClick={() => onRevoke(client)}>
          Revoke
        </Button>
      )}
      more={
        <>
          <p>
            Its id: <code>{client.id}</code>
          </p>
          <p>Its redirect addresses:</p>
          <ul>
            {client.redirectUris.map((uri, i) => (
              <li key={i}>
                <code>{uri}</code>
              </li>
            ))}
          </ul>
          <p>The client chose its name. Klyro did not check it.</p>
        </>
      }
    />
  );
}
