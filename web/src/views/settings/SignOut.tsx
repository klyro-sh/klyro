import { Button, Card } from "../../components";
import { isSignedIn, useIdentity } from "../../identity";

/** Ends this browser's session, in Settings > Access and, where the Tailscale page has no Settings, on More. Shown only while the page is signed in. */
export function SignOut() {
  const { view, signOut } = useIdentity();
  if (!isSignedIn(view)) return null;
  return (
    <Card title="Sign-in">
      <p>This browser is signed in with your passkey. Sign out ends its session; your passkey stays registered.</p>
      <Button variant="secondary" onClick={signOut}>
        Sign out
      </Button>
    </Card>
  );
}
