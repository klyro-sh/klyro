/**
 * How many times a CI run of a PR is re-run: Klyro's rules allow re-running a
 * CI failure up to three times. Two uses share it: the clerk's re-run of a
 * macOS job that got no runner (MACOS_RERUNS in src/pipeline/macos-rerun.ts,
 * counted per head), and a worker's `klyro change rerun`
 * (src/sessions/own-change.ts, counted per run by the attempt GitHub gives).
 */
export const CI_RUN_RERUNS = 3;
