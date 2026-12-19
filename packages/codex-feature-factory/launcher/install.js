// Install the specialist agents into an operator's own Codex home, for interactive use.
//
//   node install.js [--codex-home DIR]
//
// A Codex plugin cannot carry agents, so the skill alone would stop at its install-context check. This
// copies the ten `feature-factory-*.toml` files into <home>/agents, replacing only files of that name, and
// prints the role-guard hook entry. It never edits the operator's hooks.json or config.toml: the hook is
// theirs to add, and Codex runs it only after they trust it with /hooks. Until then the specialists' role
// tools are instruction, as the skill says. The launcher needs none of this; it builds its own home.
import { copyFileSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { AGENT_PREFIX } from "../hooks/roles.js";
import { PLUGIN_ROOT, hooksJson } from "./launch.js";

export function installAgents(home, pluginRoot = PLUGIN_ROOT) {
  const target = join(home, "agents");
  mkdirSync(target, { recursive: true });
  const shipped = readdirSync(join(pluginRoot, "agents")).filter((name) => name.startsWith(AGENT_PREFIX) && name.endsWith(".toml"));
  // A specialist a later release retired would otherwise stay registered.
  for (const name of readdirSync(target)) if (name.startsWith(AGENT_PREFIX) && name.endsWith(".toml") && !shipped.includes(name)) rmSync(join(target, name));
  for (const name of shipped) copyFileSync(join(pluginRoot, "agents", name), join(target, name));
  return shipped.map((name) => join(target, name));
}

function isEntryPoint(script) {
  try { return Boolean(script) && import.meta.url === pathToFileURL(realpathSync(script)).href; } catch { return false; }
}

if (isEntryPoint(process.argv[1])) {
  try {
    const [flag, value] = process.argv.slice(2);
    if (flag !== undefined && (flag !== "--codex-home" || !value)) throw new Error("usage: install.js [--codex-home DIR]");
    const home = resolve(value ?? process.env.CODEX_HOME ?? join(homedir(), ".codex"));
    const installed = installAgents(home);
    process.stdout.write(`Installed ${installed.length} agents in ${join(home, "agents")}.\n\n`
      + `To enforce each specialist's role tools, add this PreToolUse entry to ${join(home, "hooks.json")} and trust it with /hooks:\n\n`
      + `${JSON.stringify(hooksJson().hooks.PreToolUse[0], null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
