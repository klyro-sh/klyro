import { Button } from "../../components";
import { isSignedIn, useIdentity } from "../../identity";
import { ActionRow } from "./ActionRow";

/** Ends this browser's session, in Settings > Access and, where the Tailscale page has no Settings, on More. Shown only while the page is signed in. `className` is the look its page gives it: a block on Access, none on More. */
export function SignOut({ className }: { className?: string }) {
  const { view, signOut } = useIdentity();
  if (!isSignedIn(view)) return null;
  return (
    <section aria-labelledby="sign-in" className={className}>
      <h2 id="sign-in">Sign-in</h2>
      <ActionRow
        name="This browser"
        about="This browser"
        sentence="This browser is signed in with your passkey. Sign out ends its session; your passkey stays registered."
        action={(describedBy) => (
          <Button variant="secondary" aria-describedby={describedBy} onClick={signOut}>
            Sign out
          </Button>
        )}
      />
    </section>
  );
}
