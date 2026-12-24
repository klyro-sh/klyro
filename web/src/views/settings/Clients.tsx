import type { ClientRow } from "../../../../src/web/shared-admin";
import { ago } from "../../api";
import { shownName } from "../../client-name";
import { Badge, Button, ErrorState } from "../../components";
import { ActionRow } from "./ActionRow";
import "./devices.css";

/** The two pages in the words of the devices and the clients. */
export const PAGE_WORDS = { localhost: "The page on Klyro's Mac", tailscale: "The page over Tailscale" } as const;
const KIND = { app: "Mobile app", mcp: "MCP client" } as const;

/** The start of a client's id, as `klyro identity clients revoke` takes it. */
export const shortId = (client: ClientRow) => client.id.slice(0, 8);

/** What the page calls a client: its name with its spaces as the browser draws them, so that names that look the same are the same, or that it has none. */
export const clientName = (client: ClientRow) => shownName(client.name)?.replace(/ +/g, " ").trim() ?? "(no name)";

/** The OAuth clients the owner approved, in Settings > Access; `clients` is undefined when Klyro could not read them. */
export function Clients({ clients, busy, onRevoke }: { clients: readonly ClientRow[] | undefined; busy: boolean; onRevoke: (client: ClientRow) => void }) {
  return (
    <section aria-labelledby="approved-clients">
      <h2 id="approved-clients">Approved clients</h2>
      <p>The programs you approved to use Klyro.</p>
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
              <Client client={client} alike={clients.filter((c) => clientName(c) === clientName(client)).length > 1} busy={busy} onRevoke={onRevoke} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** One client. `alike` when another shows the same name: the names a screen reader hears then hold the id too. */
function Client({ client, alike, busy, onRevoke }: { client: ClientRow; alike: boolean; busy: boolean; onRevoke: (client: ClientRow) => void }) {
  const name = clientName(client);
  const about = alike || shownName(client.name) === undefined ? `${name} (${shortId(client)})` : name;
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
