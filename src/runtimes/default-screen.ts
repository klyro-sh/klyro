import { CLAUDE_CODE_SCREEN } from "./claude-code/screen.js";
import type { ScreenReader } from "./types.js";

/**
 * The `claude-code` kind's screen reader, for a caller that passes no reader
 * of its own. Its own module, so the activity hooks load it without the
 * runtime registry or the config.
 */
export const DEFAULT_SCREEN_READER: ScreenReader = CLAUDE_CODE_SCREEN;
