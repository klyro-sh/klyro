/**
 * Pi's own credential file and the one of the Pi that Rec runs, home-relative:
 * the API keys and OAuth tokens `/login` saves. Every session denies both
 * (src/runtimes/credentials.ts).
 * A leaf file: it imports nothing.
 */
export const LOCAL_PI_CREDENTIAL_PATHS: readonly string[] = ["~/.pi/agent/auth.json", "~/.local/share/rec/clients/pi/user/auth.json"];
