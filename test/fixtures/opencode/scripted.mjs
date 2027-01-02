import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { join } from "node:path";

// Stands for OpenCode in test/process-sandbox-live.test.ts, as its server and as the run that asks it.
// The prompt is JSON: `backwards`, the key from its end, which neither may find; `stay`, to never end;
// `folder`, one to read, with `beside`, a file outside it, and `otherPort`, one of this machine; `startsRipgrep`, to start `rg` too.

const { env, argv } = process;
const [, , command] = argv;
const option = (name) => argv[argv.indexOf(name) + 1];
const configText = readFileSync(env.OPENCODE_CONFIG, "utf8");

process.on("SIGTERM", () => undefined);
writeFileSync(join(env.XDG_STATE_HOME, command), String(process.pid));

const attempt = (what) => {
  try {
    return what();
  } catch (error) {
    return error.code;
  }
};

/** Whether this program can find the key. */
const findsKey = (backwards) => {
  const key = [...backwards].reverse().join("");
  return { inEnvironment: JSON.stringify(env).includes(key), inConfig: configText.includes(key) };
};

/** What a connection gives. An answer or silence is as wrong as another code. */
const reaches = (port, host) =>
  new Promise((resolve) => {
    const socket = connect({ port, host });
    const end = (outcome) => {
      socket.destroy();
      resolve(outcome);
    };
    socket.setTimeout(3_000, () => end("no answer"));
    socket.once("connect", () => end("connected"));
    socket.once("error", (error) => end(error.code));
  });

/** The first word `rg --version` prints, or how it failed. */
const ripgrepSays = () => {
  const { error, status, signal, stdout, stderr } = spawnSync(env.OPENCODE_RIPGREP_PATH, ["--version"], { encoding: "utf8" });
  return error?.code ?? (status === 0 ? stdout.split(" ")[0] : `${status ?? signal}: ${stderr}`);
};

const reads = async ({ folder, beside, otherPort, startsRipgrep }) => ({
  file: attempt(() => readFileSync(join(folder, "file"), "utf8")),
  link: attempt(() => readFileSync(join(folder, "link"), "utf8")),
  write: attempt(() => writeFileSync(join(folder, "new"), "")),
  beside: attempt(() => readFileSync(beside, "utf8")),
  otherPort: await reaches(otherPort, "127.0.0.1"),
  // For documentation (RFC 5737): nobody answers there.
  outside: await reaches(443, "192.0.2.1"),
  ...(startsRipgrep ? { ripgrep: ripgrepSays() } : {}),
});

async function askModel() {
  const { providers, model } = JSON.parse(configText);
  const [provider, name] = model.split("/");
  const response = await fetch(`${providers[provider].settings.baseURL}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: name, max_tokens: 100, messages: [{ role: "user", content: "a question" }] }),
  });
  return (await response.json()).content[0].text;
}

async function serve() {
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const part of request) body += part;
    const { backwards, ...given } = JSON.parse(body);
    const found = { model: await askModel(), server: findsKey(backwards), ...(given.folder === undefined ? {} : { reads: await reads(given) }) };
    response.end(JSON.stringify(found));
  });
  const port = Number(option("--port"));
  server.listen(port, option("--hostname"), () => console.log(`server listening on http://127.0.0.1:${port}`));
}

async function run() {
  const prompt = readFileSync(0, "utf8");
  const { backwards, stay } = JSON.parse(prompt);
  if (stay) return void setInterval(() => undefined, 1_000);
  const answer = await (await fetch(option("--server"), { method: "POST", body: prompt })).json();
  const print = (type, part) => console.log(JSON.stringify({ type, timestamp: 1, sessionID: "ses_made_up", part: { messageID: "msg_1", ...part } }));
  print("step_start", {});
  print("text", { text: JSON.stringify({ ...answer, program: findsKey(backwards) }) });
  print("step_finish", { reason: "stop" });
}

await (command === "serve" ? serve() : run());
