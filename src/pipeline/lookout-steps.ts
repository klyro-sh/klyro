/**
 * The next steps the lookout may name (SPEC.md "Lookout"), who acts on each and its fixed words. The model picks an id;
 * the words and the command are filled only with the signal's own refs. No Node import, so the web app can load it.
 */

interface Step {
  readonly actor: "owner" | "manager" | "nobody";
  /** `{ticket}` and `{track}` stand for the signal's refs. */
  readonly words: string;
  readonly command?: string;
}

const STEPS = {
  "answer-question": { actor: "owner", words: "Answer the open question about {ticket} in the Inbox." },
  "start-manager": { actor: "owner", words: "Start the manager of {track}.", command: "klyro session start manager {track}" },
  "brief-ticket": { actor: "manager", words: "Write the brief of {ticket}, so that a worker can start." },
  "check-hold": { actor: "manager", words: "Look at why {ticket} is on hold, and whether that still applies." },
  "ask-worker": { actor: "manager", words: "Ask the worker of {ticket} what it waits for." },
  "order-tickets": { actor: "manager", words: "Let the tickets that change the same files as {ticket} run one after the other." },
  "split-ticket": { actor: "manager", words: "Split {ticket} into smaller tickets." },
  wait: { actor: "nobody", words: "Nothing to do: this should clear up by itself." },
  look: { actor: "owner", words: "Open {ticket} and look: no fixed step fits." },
} as const satisfies Readonly<Record<string, Step>>;

export type LookoutStep = keyof typeof STEPS;
export const LOOKOUT_STEPS = Object.keys(STEPS) as [LookoutStep, ...LookoutStep[]];

/** The refs of the signal a step is about. */
export interface StepRefs {
  readonly ticket: string;
  readonly track?: string | undefined;
}

/** A step as it is shown: who acts, what to do, and the command where there is one. */
export function lookoutStep(id: LookoutStep, refs: StepRefs): Step {
  const { actor, words, command }: Step = STEPS[id];
  // Only `start-manager` names the track, and it is offered only for a signal with one.
  const fill = (text: string) => text.replace(/\{(ticket|track)\}/g, (_, name: "ticket" | "track") => refs[name] ?? "its track");
  return { actor, words: fill(words), ...(command !== undefined && refs.track !== undefined ? { command: fill(command) } : {}) };
}
