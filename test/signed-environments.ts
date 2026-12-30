import { mkdir, readFile, writeFile } from "node:fs/promises";
import { type EnvironmentBindingContent, environmentBindingChallenge, environmentCommandChallenge, environmentSecretChallenge, ownerKeyFile, type OwnerSignature, passkeyFile, PasskeyStore } from "../src/decisions/passkey.js";
import { type EnvironmentCommand, type EnvironmentSecret, EnvironmentStore } from "../src/environments/store.js";
import type { KlyroPaths } from "../src/paths.js";
import { FakeClock } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

const AT = "2026-12-10T12:00:00.000Z";
const NONCE = Buffer.from("0123456789abcdef");

/** The owner's real `environments.json` in the folders of `paths`, each entry and binding signed with a passkey in software. */
export async function signedEnvironments(paths: KlyroPaths) {
  await mkdir(paths.configDir, { recursive: true });
  const key = new SoftAuthenticator();
  await new PasskeyStore(passkeyFile(paths.stateDir), ownerKeyFile(paths.stateDir)).save({ id: key.id, publicKey: key.publicKey, counter: 0, transports: ["internal"], registeredAt: AT });
  const store = new EnvironmentStore({ configDir: paths.configDir, passkeys: new PasskeyStore(passkeyFile(paths.stateDir)), clock: new FakeClock() });
  const signed = (challenge: Uint8Array): OwnerSignature => ({
    credentialId: key.id,
    nonce: NONCE.toString("base64url"),
    assertion: key.sign({ challenge: Buffer.from(challenge).toString("base64url") }) as unknown as Record<string, unknown>,
  });
  return {
    store,
    put: async (environment: string, secret: EnvironmentSecret): Promise<void> => {
      const content = { ...secret, environment, at: AT };
      await store.putSecret(content, signed(environmentSecretChallenge(NONCE, content)), await store.version());
    },
    putCommand: async (environment: string, command: EnvironmentCommand): Promise<void> => {
      const content = { ...command, environment, at: AT };
      await store.putCommand(content, signed(environmentCommandChallenge(NONCE, content)), await store.version());
    },
    /** Binds the track of `part()` in egress-serve-fakes.ts, unless told another. */
    bind: async (environment: string, to: Pick<EnvironmentBindingContent, "kind" | "target"> = { kind: "track", target: "acme/app#1" }): Promise<void> => {
      const content: EnvironmentBindingContent = { ...to, environment, at: AT };
      await store.bind(content, signed(environmentBindingChallenge(NONCE, content)), await store.version());
    },
    /** Changes the file by hand. */
    edit: async (change: (json: any) => void): Promise<void> => {
      const json = JSON.parse(await readFile(store.file, "utf8"));
      change(json);
      await writeFile(store.file, JSON.stringify(json));
    },
  };
}
