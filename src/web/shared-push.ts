/** The platforms of the mobile app's phone: the one list of them, for the server and the page. */
export const PUSH_PLATFORMS = ["ios", "android"] as const;
export type PushPlatform = (typeof PUSH_PLATFORMS)[number];

/** Each in the words the owner reads on the page. */
export const PUSH_PLATFORM_WORDS: Readonly<Record<PushPlatform, string>> = { ios: "iOS", android: "Android" };

/** What the owner sees of a phone that registered for push notifications: never its push token. */
export interface ShownPhone {
  readonly platform: PushPlatform;
  readonly registeredAt: string;
}
