import type { DraftContent } from "./model.js";

/** One thing the check of a draft says. It never repeats a text of the draft, which may hold a secret. */
export interface CheckProblem {
  /** A fixed name, such as `required`. */
  readonly rule: string;
  /** A path in the content counted from 0, then the id of the ticket or requirement: `tickets[2].acceptance[0] (store)`. */
  readonly where: string;
  /** One line that says what to change. */
  readonly message: string;
}

/**
 * Which ids and repository names of a draft may be shown. An id or a name can
 * be a pasted token too, so one in which the secret check found something, and
 * every one when it could not tell, is left out: its place names it by index.
 */
export class DraftNames {
  private readonly ids: ReadonlyMap<string, string>;

  /** `hidden` holds values in lowercase, or is `all`. */
  constructor(
    content: DraftContent,
    private readonly hidden: ReadonlySet<string> | "all",
  ) {
    const holders = (["tickets", "requirements"] as const).flatMap((list) => content[list].map(({ id }, i) => [`${list}[${i}]`, id] as const));
    this.ids = new Map(holders);
  }

  /** The id or repository name, or undefined when it may not be shown. */
  shown(name: string): string | undefined {
    return this.hidden === "all" || this.hidden.has(name.toLowerCase()) ? undefined : name;
  }

  /** Whether no name may be shown. */
  get noneShown(): boolean {
    return this.hidden === "all";
  }

  /** The place at `path`, with the id of the ticket or requirement `holder` when it may be shown. */
  place(path: string, holder: string | undefined): string {
    const id = holder === undefined ? undefined : this.ids.get(holder);
    const shown = id === undefined ? undefined : this.shown(id);
    return shown === undefined ? path : `${path} (${shown})`;
  }
}
