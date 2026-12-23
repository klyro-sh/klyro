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
