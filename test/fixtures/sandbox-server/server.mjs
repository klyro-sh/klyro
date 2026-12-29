import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { ask, refusals } from "./attempts.mjs";

const task = JSON.parse(process.argv[2]);
writeFileSync(join(task.write, "server"), String(process.pid));
process.on("SIGTERM", () => undefined);
const found = { ...(await refusals(task)), ...(task.servicePort === undefined ? {} : { service: await ask(task.servicePort) }) };
const server = createServer((socket) => {
  socket.once("data", (question) => socket.end(JSON.stringify({ question: String(question), found })));
});
server.listen(task.ownPort, "127.0.0.1", () => console.log("ready"));
