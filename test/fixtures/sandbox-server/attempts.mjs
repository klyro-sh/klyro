import { readFileSync } from "node:fs";
import { connect } from "node:net";

/** What `port` of 127.0.0.1 says once `text` was sent and the connection ended, or the error's code. */
export function ask(port, text = "") {
  return new Promise((resolve) => {
    let answer = "";
    const socket = connect(port, "127.0.0.1", () => socket.write(text));
    socket.on("data", (part) => (answer += part));
    socket.on("end", () => resolve(answer));
    socket.on("error", (error) => resolve(error.code));
  });
}

/** What came of the two things the sandbox must refuse, and what each service says. */
export async function findings({ beside, otherPort, servicePorts }) {
  let file;
  try {
    file = readFileSync(beside, "utf8");
  } catch (error) {
    file = error.code;
  }
  return { file, port: await ask(otherPort), services: await Promise.all(servicePorts.map((port) => ask(port))) };
}
