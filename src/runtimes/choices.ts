/**
 * What the pages may offer a role, from its runtime. This file imports
 * nothing, so src/web/shared.ts, which the browser bundle uses, can name it.
 */

/** What the pages offer a role, from the runtime it runs on (src/runtimes/catalog.ts builds it; src/web/shared.ts re-exports it for the pages). */
export interface RoleChoices {
  /** The runtime id. */
  readonly runtime: string;
  /** The models offered; a helper agent's are those every runtime that runs helpers lists. */
  readonly models: readonly string[];
  /** True when a model outside `models`, such as a full model id, may also be typed. */
  readonly acceptsOtherModels: boolean;
  /** Empty when the runtime has no effort setting. */
  readonly effortLevels: readonly string[];
  /** Whether the runtime has `auto-compact`. */
  readonly autoCompact: boolean;
  /** Whether the runtime has `remote-control`. */
  readonly remoteControl: boolean;
}
