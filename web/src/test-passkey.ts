import { vi } from "vitest";

/** The passkey stand-in: each prompt answers a credential that names the options it was asked with; a suite may make one reject. */
export function stubPasskey() {
  const get = vi.fn(async (_options: unknown): Promise<unknown> => ({ toJSON: () => ({ id: "fake-assertion" }) }));
  const create = vi.fn(async (_options: unknown): Promise<unknown> => ({ toJSON: () => ({ id: "fake-registration" }) }));
  vi.stubGlobal("PublicKeyCredential", { parseCreationOptionsFromJSON: (o: unknown) => o, parseRequestOptionsFromJSON: (o: unknown) => o });
  Object.defineProperty(navigator, "credentials", { value: { get, create }, configurable: true });
  return { get, create };
}

/** Takes the stand-in away again; the global goes with vi.unstubAllGlobals(). */
export function removePasskey(): void {
  Reflect.deleteProperty(navigator, "credentials");
}

/** What a browser throws when the owner cancels the prompt or lets it time out. */
export function dismissed(): DOMException {
  return new DOMException("The operation either timed out or was not allowed.", "NotAllowedError");
}
