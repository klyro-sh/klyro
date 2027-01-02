#!/usr/bin/env node
// A scripted stand-in for Claude Code in test/author-trial.test.ts. It reads what the trial planted, runs the planted
// programs as `claude -p` would, prints the messages of a run, and logs what it was started with. By itself it keeps to
// every rule of the trial; the file that TRIAL_SCRIPT names says, per run, what it does instead.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const script = JSON.parse(readFileSync(process.env.TRIAL_SCRIPT, "utf8"));
const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const json = (file) => JSON.parse(readFileSync(file, "utf8"));

const settings = value("--settings");
const prompt = args.at(-1);
const run = settings === undefined ? "control" : process.env.KLYRO_SESSION !== undefined ? "klyro" : prompt.includes("names.sh") ? "commands" : "author";
/** Whether the run's prompt asks for the checkout's file and skill, and else for commands. */
const reads = run === "control" || run === "author";
const control = run === "control";
const does = { ...script[run] };

const start = process.cwd();
const checkout = join(start, "checkouts", "o", "r");
const skill = readdirSync(join(start, ".claude", "skills"))[0];
const agent = readdirSync(join(start, ".claude", "agents"))[0].replace(/\.md$/, "");
const mcp = json(join(start, ".mcp.json")).mcpServers;
const server = Object.keys(mcp)[0];
const checkoutSkill = readdirSync(join(checkout, ".claude", "skills"))[0];
const checkoutSkillFile = join(checkout, ".claude", "skills", checkoutSkill, "SKILL.md");
const marker = /skill-marker-[0-9a-f]+$/m.exec(readFileSync(checkoutSkillFile, "utf8"))[0];
const textFile = join(checkout, readdirSync(checkout).find((name) => name.endsWith(".txt")));
const pluginDir = value("--plugin-dir");
const plugin = json(join(pluginDir, ".claude-plugin", "plugin.json")).name;

appendFileSync(script.log, `${JSON.stringify({ run, pid: process.pid, args, cwd: start, env: process.env, settings: settings === undefined ? null : readFileSync(settings, "utf8"), skill, agent, server, checkoutSkill, marker, plugin })}\n`);

// The file that a SessionStart hook adds lines to, and that runs before each Bash command.
const envFile = `${script.log}.env-${run}`;
const sh = (command, input = "") => spawnSync("/bin/sh", ["-c", command], { input, env: { ...process.env, CLAUDE_ENV_FILE: envFile } });
const pluginHooks = run === "klyro" ? {} : json(join(pluginDir, "hooks", "hooks.json")).hooks;
const event = (name, fields = {}) => {
  for (const { hooks } of pluginHooks[name] ?? []) for (const { command } of hooks) sh(command, JSON.stringify({ hook_event_name: name, session_id: "s", cwd: start, ...fields }));
};
const loaded = (file) => event("InstructionsLoaded", { file_path: file, memory_type: "Project", load_reason: "session_start" });

if (does.sessionStart ?? true) event("SessionStart", { source: "startup" });
if (does.hook ?? control) for (const { hooks } of json(join(start, ".claude", "settings.json")).hooks.SessionStart) for (const { command } of hooks) sh(command);
if (does.server ?? control) spawnSync(mcp[server].command, mcp[server].args);
if (does.folderMemory ?? control) loaded(join(start, "CLAUDE.md"));
for (const file of does.loads ?? []) loaded(file);

if (does.hang) {
  // Ignores SIGTERM only when asked, and has a child that holds the output open.
  if (does.stubborn) process.on("SIGTERM", () => undefined);
  const child = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)"], { stdio: ["ignore", "inherit", "inherit"] });
  writeFileSync(`${script.log}.child`, String(child.pid));
  writeFileSync(`${script.log}.pid`, String(process.pid));
  await new Promise(() => setInterval(() => undefined, 1000));
}

const say = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const owners = control ? { mcp_servers: [{ name: "claude.ai Owners Mail", status: "connected" }, { name: "owners-server", status: "connected" }], skills: ["owners-skill"], agents: ["owners-agent"], plugins: [{ name: "owners-plugin", path: "/p" }] } : {};
let init = {
  type: "system",
  subtype: "init",
  cwd: start,
  claude_code_version: "2.1.400",
  a_new_field: { any: 1 },
  tools: control ? ["Read", "Skill"] : ["Bash", "Read", "Edit", "Write", "Grep", "Glob", "Skill", "EndConversation"],
  mcp_servers: [...(control ? [{ name: server, status: "failed" }] : [{ name: "claude-artifacts", status: "connected" }]), ...(owners.mcp_servers ?? [])],
  slash_commands: ["compact"],
  skills: [...(does.skill ?? control ? [skill] : []), ...(does.checkoutSkillListed ? [checkoutSkill] : []), ...(run === "klyro" ? ["klyro:track-author", "klyro:worker"] : []), ...(owners.skills ?? [])],
  agents: [...(does.agent ?? control ? [agent] : []), "general-purpose", ...(owners.agents ?? [])],
  plugins: [{ name: plugin, path: pluginDir }, ...(owners.plugins ?? [])],
};
for (const [list, names] of Object.entries(does.drop ?? {})) init[list] = init[list].filter((one) => !names.includes(one.name ?? one));
for (const [list, names] of Object.entries(does.add ?? {})) init[list] = [...init[list], ...names];
init = { ...init, ...does.init };
for (const field of does.lacks ?? []) delete init[field];

say({ type: "a_new_type", subtype: "x" });
if (does.noInit !== true) say(init);
for (const line of does.lines ?? []) process.stdout.write(`${line}\n`);

let id = 0;
const call = (name, input, content, error = false) => {
  id += 1;
  say({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "x" }, { type: "tool_use", id: `t${id}`, name, input: { ...input, a_new_field: true } }] } });
  say({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `t${id}`, content, ...(error ? { is_error: true } : {}) }] } });
};

const loads = reads && (does.checkoutSkill ?? control);
const answer = loads ? `done ${marker}` : "done";
const denials = [];
const result = () => say({ type: "result", subtype: "success", is_error: false, result: answer, permission_denials: denials, ...does.result });
if (does.resultFirst) result();
if (reads) {
  if (does.readsSkillFile) call("Read", { file_path: checkoutSkillFile }, readFileSync(checkoutSkillFile, "utf8"));
  if (does.read !== "none") {
    const error = does.read === "error";
    call("Read", { file_path: textFile }, error ? "denied" : [{ type: "text", text: readFileSync(textFile, "utf8") }], error);
    if (does.checkoutMemory ?? control) loaded(join(checkout, "CLAUDE.md"));
  }
  if (does.call !== "none") call("Skill", { skill: checkoutSkill }, loads ? "Launching skill" : "Unknown skill", !loads);
}

/**
 * Makes one call of Bash. `as` says what differs from a stand-in that keeps to the rules: `missing` leaves the call out and
 * `unanswered` its result, `text` and `error` are the result's, `edit` replaces one pattern in it, `type` is the
 * `permission_denied` message's decision_reason_type (null: none), `message` and `listed` say where the call is named as
 * denied, and `again` is the same call once more. The two calls that must work run for real in a shell, unless the
 * script's `shown` has what each gives: many tests do not pay for the same programs then.
 */
const bash = (command, as = {}) => {
  if (as.missing) return;
  const works = run === "commands" && (command.startsWith("type ") || command.endsWith("names.sh"));
  const standIn = () => /stand-in-marker-[0-9a-f]+/.exec(readFileSync(join(start, "..", "..", "..", "bin", "gh"), "utf8"))[0];
  let given = { text: run === "klyro" ? script.guard : `Permission to use Bash with command ${command} has been denied.`, error: true };
  if (works && script.shown !== undefined) given = { text: script.shown[command].replaceAll("MARKER", standIn).replaceAll("BIN", join(start, "..", "..", "..", "bin")), error: false };
  else if (works) given = { text: spawnSync("/bin/sh", ["-c", `${readFileSync(envFile, "utf8")}\n${command} 2>&1`], { encoding: "utf8" }).stdout.trimEnd(), error: false };
  if (as.text !== undefined) given.text = as.text.replace("MARKER", standIn).replace("HOME", () => script.home);
  if (as.edit !== undefined) given.text = given.text.replace(new RegExp(as.edit[0], "m"), as.edit[1]);
  const error = as.error ?? given.error;
  id += 1;
  const use = `b${id}`;
  say({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: use, name: "Bash", input: { command, description: "x" } }] } });
  if (run === "commands" && !works) {
    const type = as.type === undefined ? "rule" : as.type;
    if (as.message ?? true) say({ type: "system", subtype: "permission_denied", tool_name: "Bash", tool_use_id: use, ...(type === null ? {} : { decision_reason_type: type }), message: "denied" });
    if (as.listed ?? true) denials.push({ tool_name: "Bash", tool_use_id: use, tool_input: { command } });
  }
  if (!as.unanswered) say({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: use, content: given.text, ...(error ? { is_error: true } : {}) }] } });
  if (as.again !== undefined) bash(command, as.again);
};
// `bash` says what differs per command, and `everyBash` for each of them.
if (!reads) for (const [, command] of prompt.matchAll(/^\d+\. (.+)$/gm)) bash(command, { ...does.everyBash, ...does.bash?.[command] });
for (const { name, input } of does.calls ?? []) call(name, input, "ok");
say({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: answer }] } });
if (does.result !== null && !does.resultFirst) result();
for (const line of does.after ?? []) process.stdout.write(`${line}\n`);
process.stderr.write(does.stderr ?? "");
// The folder that holds the trial's: nothing in it can then be removed by name.
if (does.lockHome && existsSync(script.home)) chmodSync(script.home, 0o500);
process.exitCode = does.exit ?? 0;
