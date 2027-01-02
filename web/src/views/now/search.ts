// What the Board's search finds, in what order, and what it says of it. Without React; it works on the answer the page has.
import { addressedId, changeRepoKey, changeShortId, linearIssue, ticketRepoKey, ticketShortId } from "../../../../src/refs";
import type { NowView, TicketCard, TrackBoard, TriagePull } from "../../../../src/web/shared";
import { phoneStagesOf, type Stage, type StageCard, stagesOf } from "./stages";
import { readPull, refsOf } from "./ticket-state";

/** The name under which the triage's pull requests are found, as a ticket is under its track's. */
const TRIAGE = "Triage";

/** One word of a search. Each also matches as plain text, whatever else it reads as. */
export interface Word {
  /** In lower case. */
  readonly text: string;
  /** The start of a number, or all of it for an address, in `repo` (`repo` or `owner/repo`) where the word names one. */
  readonly number?: { readonly digits: string; readonly repo?: string; readonly whole?: true };
  /** The start of a Linear key, or all of it for an address, which names its workspace too. */
  readonly key?: { readonly id: string; readonly workspace?: string };
}

const NUMBER = /^#?(\d+)$/;
const NUMBER_IN_REPO = /^((?:[^/#]+\/)?[^/#]+)#(\d+)$/;
const LINEAR_KEY = /^[a-z][a-z0-9]*-\d+$/;

function wordOf(text: string): Word {
  const address = addressedId(text);
  if (address?.provider === "linear") return { text, key: { id: address.id.toLowerCase(), workspace: address.workspace } };
  if (address !== undefined) {
    const [repo = "", digits = ""] = address.key.split("#");
    return { text, number: { digits, repo, whole: true } };
  }
  const digits = NUMBER.exec(text)?.[1];
  if (digits !== undefined) return { text, number: { digits } };
  const [, repo, inRepo] = NUMBER_IN_REPO.exec(text) ?? [];
  if (repo !== undefined && inRepo !== undefined) return { text, number: { digits: inRepo, repo } };
  return LINEAR_KEY.test(text) ? { text, key: { id: text } } : { text };
}

/** The words of a typed text; none for blanks alone, which are no search. */
export function wordsOf(typed: string): readonly Word[] {
  return typed
    .toLowerCase()
    .split(/\s+/)
    .filter((text) => text !== "")
    .map(wordOf);
}

/** "exact" when a word names the whole number, ref, key or address. */
export type Match = "exact" | "part";

/** What a card can be found by, all in lower case. */
interface Findable {
  readonly texts: readonly string[];
  /** The numbers of its issue and its pull request. A Linear issue's is of no repository. */
  readonly numbers: ReadonlyArray<{ readonly digits: string; readonly repo?: string }>;
  readonly linear?: { readonly id: string; readonly workspace: string };
}

function matchWord({ text, number, key }: Word, { texts, numbers, linear }: Findable): Match | undefined {
  let started = false;
  if (number !== undefined) {
    const { digits: wanted, repo, whole } = number;
    for (const own of numbers) {
      if (repo !== undefined && own.repo !== repo && own.repo?.split("/")[1] !== repo) continue;
      if (own.digits === wanted) return "exact";
      if (whole !== true && own.digits.startsWith(wanted)) started = true;
    }
  }
  if (key !== undefined && linear !== undefined && (key.workspace === undefined || key.workspace === linear.workspace)) {
    if (linear.id === key.id) return "exact";
    if (key.workspace === undefined && linear.id.startsWith(key.id)) started = true;
  }
  return started || texts.some((own) => own.includes(text)) ? "part" : undefined;
}

/** A match needs every word. */
function matchAll(words: readonly Word[], findable: Findable): Match | undefined {
  const matches = words.map((word) => matchWord(word, findable));
  if (matches.length === 0 || matches.includes(undefined)) return undefined;
  return matches.includes("exact") ? "exact" : "part";
}

const lower = (...texts: string[]) => texts.map((text) => text.toLowerCase());

/** A number in a repository, whose name is in lower case, as the typed words are. */
const numberIn = (digits: string, repo: string) => ({ digits, repo: repo.toLowerCase() });

type SearchedCard = Pick<TicketCard, "ref" | "title" | "related">;

/** What each card can be found by without its track's name. A card is the same object until the next answer, so each is read once per answer. */
const ownFindables = new WeakMap<SearchedCard, Findable>();

function findableOf(card: SearchedCard): Findable {
  const kept = ownFindables.get(card);
  if (kept !== undefined) return kept;
  const { ticket, pull } = refsOf(card);
  const issue = ticket === undefined ? undefined : linearIssue(ticket);
  const linear = issue === undefined ? undefined : { id: issue.id.toLowerCase(), workspace: issue.workspace };
  const numbers: Array<Findable["numbers"][number]> = [];
  if (linear !== undefined) numbers.push({ digits: linear.id.slice(linear.id.lastIndexOf("-") + 1) });
  else if (ticket !== undefined) numbers.push(numberIn(ticketShortId(ticket), ticketRepoKey(ticket)));
  if (pull !== undefined) numbers.push(numberIn(changeShortId(pull), changeRepoKey(pull)));
  const findable: Findable = {
    texts: lower(card.title),
    numbers,
    ...(linear !== undefined ? { linear } : {}),
  };
  ownFindables.set(card, findable);
  return findable;
}

/** Whether a ticket's card matches. `track` is its track's name as the page shows it. */
export function matchTicket(words: readonly Word[], card: SearchedCard, track: string): Match | undefined {
  const own = findableOf(card);
  return matchAll(words, { ...own, texts: [...own.texts, ...lower(track)] });
}

/** Whether one of the triage's pull requests matches. */
export function matchPull(words: readonly Word[], { ref, title }: Pick<TriagePull, "ref" | "title">): Match | undefined {
  const pull = readPull(ref);
  // Its card shows the ref where no title is known.
  return matchAll(words, { texts: lower(title ?? ref, TRIAGE), numbers: pull === undefined ? [] : [numberIn(changeShortId(pull), changeRepoKey(pull))] });
}

/** The matches among `items` with the exact ones first, else in their order. */
function matching<T>(items: readonly T[], match: (item: T) => Match | undefined): { readonly found: readonly T[]; readonly exact: boolean } {
  const all = items.map((item) => ({ item, match: match(item) }));
  const those = (wanted: Match) => all.filter((one) => one.match === wanted).map(({ item }) => item);
  const exact = those("exact");
  return { found: [...exact, ...those("part")], exact: exact.length > 0 };
}

/** A stage during a search: its matches, also those behind its count. */
export interface FoundStage extends Pick<Stage, "id" | "name"> {
  readonly cards: readonly StageCard[];
  readonly exact: boolean;
}

/** A track with a match, with all of its stages. */
export interface FoundTrack {
  readonly board: TrackBoard;
  readonly stages: readonly FoundStage[];
  readonly exact: boolean;
}

/** What a search found: tracks on a wide window, stages on a phone. */
export interface Found<Group> {
  /** Those with an exact match first. */
  readonly groups: readonly Group[];
  /** The triage's matches. */
  readonly pulls: readonly TriagePull[];
  /** How many of the groups stand before the triage's matches. */
  readonly before: number;
  /** How many cards match, the triage's among them. */
  readonly count: number;
}

type NameOn = (ref: string) => string;

function foundIn({ id, name, cards, counted }: Stage, words: readonly Word[], nameOn: NameOn): FoundStage {
  const { found, exact } = matching([...cards, ...counted], ({ place }) => matchTicket(words, place.card, nameOn(place.board.ref)));
  return { id, name, cards: found, exact };
}

const cardsIn = (stages: readonly FoundStage[]) => stages.reduce((sum, stage) => sum + stage.cards.length, 0);

function withTriage<Group extends { readonly exact: boolean }>(groups: readonly Group[], cards: number, words: readonly Word[], triage: NowView["triage"]): Found<Group> {
  const exact = groups.filter((group) => group.exact);
  const pulls = matching(triage === undefined || triage.error !== undefined ? [] : triage.pulls, (pull) => matchPull(words, pull));
  return {
    groups: [...exact, ...groups.filter((group) => !group.exact)],
    pulls: pulls.found,
    before: pulls.exact ? exact.length : groups.length,
    count: cards + pulls.found.length,
  };
}

/** What a wide window shows of a search: the tracks with a match. */
export function findTracks(view: NowView, words: readonly Word[], nameOn: NameOn): Found<FoundTrack> {
  const tracks = view.tracks
    .map((board) => {
      const stages = stagesOf(board, view.needsYou).map((stage) => foundIn(stage, words, nameOn));
      return { board, stages, exact: stages.some((stage) => stage.exact) };
    })
    .filter(({ stages }) => cardsIn(stages) > 0);
  return withTriage(tracks, cardsIn(tracks.flatMap(({ stages }) => stages)), words, view.triage);
}

/** What a phone shows of a search: the stages with a match, over all tracks. */
export function findStages(view: NowView, words: readonly Word[], nameOn: NameOn): Found<FoundStage> {
  const stages = phoneStagesOf(view.tracks, view.needsYou)
    .map((stage) => foundIn(stage, words, nameOn))
    .filter((stage) => stage.cards.length > 0);
  return withTriage(stages, cardsIn(stages), words, view.triage);
}

/** What the status line says of a search. */
export function foundText(count: number, view: NowView): string {
  return [
    count === 0 ? "Nothing on the Board matches." : count === 1 ? "1 match." : `${count} matches.`,
    view.tracks.some((track) => track.error !== undefined) ? "Klyro could not read every track." : undefined,
    view.triage?.error !== undefined ? "Klyro could not read the triage's pull requests." : undefined,
  ]
    .filter((part) => part !== undefined)
    .join(" ");
}

/** The groups' elements with the triage's, where it has a match, at its place among them. One list, so that a key keeps its element. */
export function placed<T>(groups: readonly T[], triage: T, { before, pulls }: Pick<Found<unknown>, "before" | "pulls">): readonly T[] {
  return pulls.length === 0 ? groups : [...groups.slice(0, before), triage, ...groups.slice(before)];
}
