/**
 * The folders in which OpenCode keeps its keys and sign-ins, home-relative,
 * from the source of OpenCode v2.6.7. Each is denied whole, because the
 * secrets are in more than one file and some file names vary:
 * - `~/.local/share/opencode`: the database with the keys, sign-ins and
 *   conversations, its `-wal` and `-shm` files, and an older `auth.json`;
 * - `~/.local/state/opencode`: `service.json` with the password of the
 *   background server, and a private key for paired machines;
 * - `~/.config/opencode`: the settings, which can hold keys and that password;
 * - `~/.local/share/opentunnel`: the token and private key of remote access.
 *
 * Every session denies them (src/runtimes/credentials.ts).
 * A leaf file: it imports nothing.
 */
export const OPENCODE_CREDENTIAL_PATHS: readonly string[] = ["~/.local/share/opencode", "~/.local/state/opencode", "~/.config/opencode", "~/.local/share/opentunnel"];
