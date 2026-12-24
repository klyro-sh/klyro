/**
 * The fewest columns a session's window is ever given. A narrower one would be resized for every viewer, to a width
 * its program cannot draw well. The terminal stays this wide and scrolls sideways in its own box: terminal.css holds one
 * column more, in `ch`, and test/design.test.ts compares the two. It imports nothing, so ./zuke webcheck reads it too.
 */
export const MIN_COLS = 80;
