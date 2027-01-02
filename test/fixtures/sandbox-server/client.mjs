import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ask, findings } from "./attempts.mjs";

const task = JSON.parse(process.argv[2]);
const found = await findings(task);
const answer = await ask(task.ownPort, "a question");
writeFileSync(join(task.write, "client"), String(process.pid));
console.log(JSON.stringify({ found, answer: JSON.parse(answer) }));
if (task.stay) setInterval(() => undefined, 1_000);
