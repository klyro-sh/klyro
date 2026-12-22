/** The longest reading of a command (see withoutQuoted in hooks.ts), where a heredoc the reading recognises counts as `<<HEREDOC`. */
export const MAX_READING_LENGTH = 8_000;
/** The longest command, heredoc file text included. */
export const MAX_COMMAND_LENGTH = 64_000;
