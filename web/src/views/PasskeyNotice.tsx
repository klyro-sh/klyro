/**
 * Takes the place of "Register a passkey" on the localhost page while sign-in is on: the server
 * then registers a first passkey only with a code, which only the sign-in screen asks for.
 * `linkToAccess` links to Settings > Access, where Sign out is.
 */
export function PasskeyNotice({ linkToAccess = false }: { linkToAccess?: boolean }) {
  return (
    <div className="notice">
      No passkey yet. While sign-in is on, you register one on the sign-in screen, with a code from <code>klyro identity code</code>. Sign out
      {linkToAccess && (
        <>
          {" "}
          in <a href="/settings?section=access">Settings, Access</a>
        </>
      )}{" "}
      leads there.
    </div>
  );
}
