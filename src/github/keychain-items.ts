import type { KeychainItem } from "../platform/keychain-lookup.js";

/** Where the macOS Keychain has the owner's sign-in to github.com: the item of `gh`, and the one git's `osxkeychain` helper keeps. */
export const GITHUB_KEYCHAIN_ITEMS: readonly KeychainItem[] = [
  { kind: "generic", name: "gh:github.com" },
  { kind: "internet", name: "github.com" },
];
