import { CLAUDE_CODE_NAME, CLAUDE_CODE_SCREEN } from "./claude-code/screen.js";
import type { RuntimeScreen, ScreenReader } from "./types.js";

/**
 * The `claude-code` kind's screen reader, for a caller that passes no reader
 * of its own. Its own module, so the activity hooks load it without the
 * runtime registry or the config.
 */
export const DEFAULT_SCREEN_READER: ScreenReader = CLAUDE_CODE_SCREEN;

/** The same with its name and kind, for a session whose runtime the caller does not name. */
export const DEFAULT_RUNTIME_SCREEN: RuntimeScreen = { reader: DEFAULT_SCREEN_READER, runtimeName: CLAUDE_CODE_NAME, kind: "claude-code" };
