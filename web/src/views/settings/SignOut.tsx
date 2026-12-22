import { Button, Card } from "../../components";
import { useIdentity } from "../../identity";

/** Settings > Access: ends this browser's session. Shown only while the page is signed in. */
export function SignOut() {
  const { view, signOut } = useIdentity();
  if (view?.signIn !== true || view.signedIn !== true) return null;
  return (
    <Card title="Sign-in">
      <p>This browser is signed in with your passkey. Sign out ends its session; your passkey stays registered.</p>
      <Button variant="secondary" onClick={signOut}>
        Sign out
      </Button>
    </Card>
  );
}
