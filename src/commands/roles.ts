import { readFile } from "node:fs/promises";
import type { Command } from "commander";
import { loadConfig, parseConfig } from "../config.js";
import { type ContextDeps, settingsService } from "../context.js";
import { pluginDir } from "../plugin/hooks.js";
import { checkRole, effectivePrompt, isSessionRole, readAdditions, RoleError, rolesView, rulesAppendix, shippedPrompt, SMALL_WORKER } from "../roles.js";
import { blindPickRuntime } from "../runtimes/index.js";
import { BLIND_PICK, roleHelp, type RoleHelp, roleHelpParts } from "../web/shared-role-help.js";
import { type RoleView, unsetModel } from "../web/shared.js";
import type { CommandIo } from "./tracks.js";

/** The model `klyro role list` names while the owner set none. */
function unsetModelText(role: RoleView): string {
  if (role.kind === "session") return "default";
  const model = unsetModel(role);
  return model === null ? "runtime's default" : `${model} (shipped)`;
}

/** A role's help as `klyro role show` prints it: what it does, then the four parts the Roles page has. */
function helpText(help: RoleHelp): string {
  const parts = roleHelpParts(help).map(({ label, text, example }) => `${label}: ${text}${example === undefined ? "" : ` Example: "${example}"`}`);
  return [help.does, ...parts, ...(help.small === undefined ? [] : [`Small tickets: ${help.small}`])].join("\n");
}

/** `klyro role …`: each role's settings and the owner's prompt additions (SPEC "Roles"). */
export function registerRoleCommands(program: Command, deps: ContextDeps, io: CommandIo): void {
  const print = (text: string) => io.out(`${text}\n`);
  const plugin = deps.pluginDir ?? pluginDir();
  const role = program.command("role").description("Tune each role: its model, effort, auto-compact, Remote Control and your prompt additions; changes apply to sessions started after them");

  role
    .command("list")
    .description("List the roles: what each one does, its settings and how long your additions are")
    .action(async () => {
      const printHelp = (text: string | undefined) => {
        if (text !== undefined) print(`  ${text}`);
      };
      const { config } = await loadConfig(deps.paths.configFile);
      const view = await rolesView({ pluginDir: plugin, configDir: deps.paths.configDir, config, passkey: false });
      for (const r of view.roles) {
        const runtime = typeof r.runtime === "string" ? `  runtime ${r.runtime}` : "";
        const model = r.model ?? unsetModelText(r);
        const effort = r.kind === "session" ? `  effort ${r.effort ?? "default"}` : "";
        const compact = r.autoCompactPercent === undefined ? "" : `  auto-compact ${r.autoCompactPercent === null ? "claude-default" : `${r.autoCompactPercent}%`}`;
        const remote = r.remoteControl === undefined ? "" : `  remote-control ${r.remoteControl}`;
        const additions = r.additions === "" ? "no additions" : `additions ${r.additions.length} characters`;
        print(`${r.name}  ${r.kind}${runtime}  model ${model}${effort}${compact}${remote}  ${additions}`);
        printHelp(roleHelp(r.name)?.does);
        if (r.name === "worker") {
          const small = config.sessions.worker.small;
          print(`${SMALL_WORKER}  variant  model ${small.model ?? "worker's"}  effort ${small.effort ?? "worker's"}`);
          printHelp(roleHelp(r.name)?.small);
        }
      }
      print(`${BLIND_PICK}  one-shot  runtime ${blindPickRuntime(config)}  model ${config.inbox.blindPickModel ?? "default"}`);
      printHelp(roleHelp(BLIND_PICK)?.does);
    });

  role
    .command("show <role>")
    .description("Print what a role does and when to change its settings, then its effective prompt: what Klyro ships, then your additions")
    .action(async (name: string) => {
      const help = roleHelp(name);
      // The blind pick has no prompt, and checkRole refuses it.
      if (name === BLIND_PICK && help !== undefined) return print(helpText(help));
      await checkRole(plugin, name);
      // A session role's rules end with its runtime's appendix; a helper agent's file has none.
      // A config that does not load falls back to the default runtime's, so the prompt still shows.
      const config = isSessionRole(name) ? await loadConfig(deps.paths.configFile).then((c) => c.config, () => parseConfig({})) : undefined;
      const appendix = config !== undefined && isSessionRole(name) ? rulesAppendix(config, name) : null;
      const prompt = effectivePrompt(await shippedPrompt(plugin, name, appendix), name, await readAdditions(deps.paths.configDir, name));
      print(help === undefined ? prompt : `${helpText(help)}\n\nEffective prompt:\n${prompt}`);
    });

  role
    .command("set <role> <key> <value>")
    .description("Set a session role's model, effort, autoCompactPercent (1-100, or `claude` for Claude Code's own threshold) or remoteControl (off, owner), or a helper agent's model (haiku, sonnet, opus, fable), or worker.small's model or effort (null uses the worker's); `default` or an empty value unsets it, which for autoCompactPercent and remoteControl brings back the role's own default")
    .action(async (name: string, key: string, value: string) => {
      const result = await settingsService({ ...deps, pluginDir: plugin }).setRole(name, key, value, "cli");
      print(`Ran: ${result.command}. It applies to sessions started from now on.`);
    });

  role
    .command("prompt <role>")
    .description("Set your additions to a role's prompt from a file, or clear them")
    .option("--file <file>", "a markdown file with the additions")
    .option("--clear", "remove the additions")
    .action(async (name: string, options: { file?: string; clear?: boolean }) => {
      if ((options.file === undefined) === (options.clear !== true)) throw new RoleError("give either --file <file> or --clear");
      const text = options.file !== undefined ? await readFile(options.file, "utf8") : "";
      const result = await settingsService({ ...deps, pluginDir: plugin }).setPrompt(name, text, "cli");
      print(`Ran: ${result.command} (+${result.added}/-${result.removed} characters). It applies to sessions started from now on.`);
    });
}
