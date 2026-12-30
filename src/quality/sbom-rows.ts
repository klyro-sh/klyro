/**
 * What a list of the default branches' SBOMs says of each repo: the one place
 * these shapes are written, for `sbom-default.ts`, the API and the web app. It
 * imports nothing, so the browser can load it.
 */

/** One lockfile of an SBOM. Its texts are other people's: the page shows them through `visibleLine`. */
export type SbomLockfileRow =
  | {
      readonly file: string;
      /** How many packages it has. */
      readonly packages: number;
      /** There when the tool could not look at all of it: its reasons, which may be none. */
      readonly incomplete?: readonly string[];
    }
  | { readonly file: string; readonly problem: string };

/** A repo and the SBOM of its default branch: made, none yet, or with files that could not be read. */
export type SbomRepoRow =
  | {
      readonly repo: string;
      readonly state: "made";
      readonly branch: string;
      readonly commit: string;
      readonly at: string;
      /** In the record's order: a download names one by its place. */
      readonly lockfiles: readonly SbomLockfileRow[];
      /** The lockfiles that are not in it. */
      readonly leftOut: readonly string[];
      /** How many more there are than `leftOut` names. */
      readonly leftOutMore?: number;
    }
  | { readonly repo: string; readonly state: "none" | "unread" };
