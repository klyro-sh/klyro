import { readFileSync } from "node:fs";

/** Klyro's version, from package.json: what `klyro --version` prints. Read once, so a server that runs through an update keeps naming its own. */
export const KLYRO_VERSION: string = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
