/**
 * Whether a session's last message asks something: a sentence that ends in a
 * question mark, outside code, quotes and links, on a line that does not say
 * it is posted (see POSTED). Plain matching, no model call: a
 * wrong yes costs one short extra turn, and a question put without a question
 * mark is missed.
 */
export function asksInChat(message: string): boolean {
  const prose = message
    .replace(/^[ \t]*(```|~~~)[\s\S]*?(?:^[ \t]*\1|$(?![\s\S]))/gm, " ")
    .replace(/^[ \t]*>.*$/gm, " ")
    .replace(POSTED, " ")
    // What stands in a question keeps its place: "Close `#59`?" still asks.
    .replace(/`[^`\n]*`/g, "x")
    .replace(/["“„][^"“”„\n]*["”“]/g, "x")
    .replace(/https?:\/\/[^\s)>\]]*[^\s)>\]?!.,:;*_]/g, "x");
  return /[^\s?][?？]+["'”’)*_\].,!]*(?=\s|$)/.test(prose);
}

/** A line that says its question is posted: a link to the inbox page (not a file path such as `src/decisions/store.ts`), "in your inbox", or a decision's id. */
const POSTED = /^.*(?:(?:https?:\/\/[^\s\/]+|\blocalhost:\d+)\/(?:inbox|decisions)\b|\bin (?:your|the) (?:decision )?inbox\b|\bdecision `?[a-z0-9]+(?:-[a-z0-9]+)+).*$/gim;

/** Why a manager's turn goes on when its last message asks something: the owner answers in the inbox. */
export const CHAT_QUESTION_REASON =
  "Klyro: your last message asks a question in chat, where the owner does not look for one. For each question to the owner: " +
  "if the evidence or the rules decide it, decide, act and say so in one line; else post it to the decision inbox (load `klyro:decision-brief`, then `klyro decision post`), " +
  "unless an open decision already asks it, and write `decision <id>` on its line. If nothing was a question to the owner, end your turn with one line.";

/** Why a question tool call is refused while the owner is here: a question belongs in the inbox. */
export const INBOX_ASK_REASON =
  "A question for the owner goes to the decision inbox, never into chat. When the evidence decides it, decide, and report the choice in one line with its evidence. " +
  "Otherwise post it (load `klyro:decision-brief`, then `klyro decision post`) and keep working on what does not depend on it.";

/** Why a worker's question tool call is refused: the manager answers workers. */
export const WORKER_ASK_REASON =
  "A worker never asks in chat: nobody watches it. Ask your manager with `klyro worker ask '<question, what you checked, your recommendation>'`, " +
  "then keep working on what does not depend on the answer, or end your turn. The answer arrives as a message in this session.";

/** Why a question to the owner is refused while away; the session decides or posts a decision instead. */
export const AWAY_ASK_REASON =
  "The owner is away. Do not ask in chat. When the evidence decides it, decide, and report the choice in one line with its evidence. " +
  "Otherwise post the question to the decision inbox (load `klyro:decision-brief`, then `klyro decision post`) and keep working on what does not depend on it.";

/** Why a track author's question tool call is refused, with the owner here or away: its questions go into the conversation. */
export const AUTHOR_ASK_REASON =
  "Ask the owner in plain text in this conversation, one question at a time, and go on with what does not depend on the answer. " +
  "While the owner is away, go on with what needs no answer, and ask when they are back.";

/** Why a session's question tool call is refused. An away state that cannot be read counts as not away. */
export async function questionReason(role: string | undefined, away: () => Promise<{ readonly away: boolean }>): Promise<string> {
  // The owner never answers a worker in its own chat: the manager does.
  if (role === "worker") return WORKER_ASK_REASON;
  if (role === "track-author") return AUTHOR_ASK_REASON;
  const state = await away().catch(() => ({ away: false }));
  return state.away ? AWAY_ASK_REASON : INBOX_ASK_REASON;
}
