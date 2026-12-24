// Start an unattended feature run as a detached `codex exec` session, then exit.
//
//   node launch.js [--cwd DIR] [--codex EXE] [--model MODEL] [--effort LEVEL] [--codex-home DIR] [--log PATH] -- <feature arguments>
//
// A run gets a Codex home of its own (CODEX_HOME), built here, so none of the operator's Codex
// configuration reaches it: their config.toml, profiles, MCP servers, hooks, agents and plugins all live
// in ~/.codex, which the run never reads. Each setting below closes a trap found by trying it on Codex
// 0.179.0:
//
// - `approval_policy = "never"`: an unattended run is never asked anything. `-a never` placed before
//   `exec` is silently ignored, which is why it is configuration rather than a flag.
// - `sandbox_mode = "danger-full-access"`: the run's verify, test and publish commands are the
//   repository's own, as on Claude Code where Bash is unrestricted. Codex's workspace sandbox refuses a
//   `git commit` (.git is read-only), the network `gh` needs and the npm cache.
// - The role guard hook, trusted with `--dangerously-bypass-hook-trust`. Codex skips an untrusted hook
//   silently, and the only hook in this home is the one written here. The flag concerns hooks alone; the
//   approval and sandbox bypass is never used.
// - Each of the operator's own skills in ~/.agents/skills is disabled by path: Codex reads that directory
//   whatever CODEX_HOME is, and their descriptions would otherwise reach every run.
// - `remote_plugin = false`: a fresh home signed in to ChatGPT otherwise downloads the curated plugin
//   catalog, whose skills and app connectors then reach the run.
//
// Sign-in is shared, not copied: auth.json and its lock are symlinks to the operator's. Codex writes a
// refreshed token through a symlink to its target, and the shared lock serializes that write with the
// operator's own sessions, so a run never holds a stale copy of a rotated token.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tomlPairs, tomlTable } from "./toml.js";

export const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Written into every home this launcher builds; a directory that has files but not this one is not ours.
export const HOME_MARKER = ".feature-factory-codex-home";

// Codex features a run does not use. Each would put tools or instructions in front of the driver and its
// specialists that no role was given. Instruction-level hygiene, not a boundary.
export const DISABLED_FEATURES = Object.freeze(["apps", "browser_use", "computer_use", "goals", "image_generation",
  "in_app_browser", "memories", "plugins", "remote_plugin"]);

// The `.mcp.json` servers whose names match an `mcp_servers` entry of `.factory.json` in `cwd`, where `*`
// matches any run of characters and case is ignored, and a warning for each way a named server failed to
// load. The same selection the Claude Code launcher makes; the packages publish separately, so it is a copy.
// Instruction, not enforcement: the run still starts, because a missing server costs the specialists a tool,
// not the run its evidence.
export function projectMcpServers(cwd) {
  const read = (name) => {
    try { return { value: JSON.parse(readFileSync(join(cwd, name), "utf8")) }; } catch (error) {
      return error?.code === "ENOENT" ? { missing: true } : { error: `${name} is unreadable or not JSON (${error.message})` };
    }
  };
  const patterns = read(".factory.json").value?.mcp_servers;
  if (!Array.isArray(patterns) || !patterns.length) return { servers: {}, warnings: [] };
  const named = `.factory.json names ${patterns.map((entry) => `'${entry}'`).join(", ")}`;
  const project = read(".mcp.json");
  const defined = project.value?.mcpServers;
  if (!defined || typeof defined !== "object" || Array.isArray(defined)) {
    const why = project.missing ? "there is no .mcp.json" : project.error ?? ".mcp.json has no mcpServers object";
    return { servers: {}, warnings: [`${named} in mcp_servers, but ${why}; no MCP server was loaded`] };
  }
  const matcher = (entry) => new RegExp(`^${String(entry).split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join(".*")}$`, "iu");
  const servers = Object.fromEntries(Object.entries(defined).filter(([name]) => patterns.some((entry) => matcher(entry).test(name))));
  const warnings = patterns.filter((entry) => !Object.keys(defined).some((name) => matcher(entry).test(name)))
    .map((entry) => `mcp_servers entry '${entry}' matches no server in .mcp.json`);
  return { servers, warnings };
}

// One `.mcp.json` server as a Codex `[mcp_servers.<name>]` table: a stdio server keeps its command, args,
// env and cwd, and an HTTP server its url and headers. `approve` lets its tools run without a prompt, which
// `approval_policy = "never"` would otherwise refuse.
export function codexMcpServer(server) {
  const pick = (keys) => Object.fromEntries(keys.filter((key) => server[key] !== undefined).map((key) => [key, server[key]]));
  const transport = typeof server.command === "string"
    ? pick(["command", "args", "env", "cwd"])
    : { ...pick(["url"]), ...(server.headers ? { http_headers: server.headers } : {}) };
  return { ...transport, default_tools_approval_mode: "approve" };
}

// The operator's own skills, as the canonical SKILL.md paths Codex selects them by.
export function userSkills(home = homedir()) {
  const root = join(home, ".agents", "skills");
  if (!existsSync(root)) return [];
  return readdirSync(root).map((name) => join(root, name, "SKILL.md")).filter((file) => existsSync(file)).map((file) => realpathSync(file)).sort();
}

export function configToml({ model, effort, mcpServers = {}, skills = [] }) {
  return [
    tomlPairs({ approval_policy: "never", sandbox_mode: "danger-full-access", web_search: "disabled", model, model_reasoning_effort: effort }),
    tomlTable(["features"], Object.fromEntries(DISABLED_FEATURES.map((feature) => [feature, false]))),
    tomlTable(["skills", "bundled"], { enabled: false }),
    ...skills.map((path) => tomlTable(["skills", "config"], { path, enabled: false }, { array: true })),
    ...Object.entries(mcpServers).map(([name, server]) => tomlTable(["mcp_servers", name], codexMcpServer(server))),
  ].join("\n");
}

const quote = (text) => `'${String(text).replace(/'/gu, "'\\''")}'`;

export function hooksJson(node = process.execPath, pluginRoot = PLUGIN_ROOT) {
  return { hooks: { PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: `${quote(node)} ${quote(join(pluginRoot, "hooks", "role-guard.js"))}`, timeout: 30 }] }] } };
}

// The home and its files are private: config.toml carries the env and headers of the project's MCP
// servers, which can be credentials. A create mode does not repair an existing path, so the reused home is
// set to its mode, and each file is a new one, created 0600 beside its target and renamed over it. An
// in-place rewrite would keep a readable file's mode and the handles already open on it, and a Codex
// reading the config mid-write would see half of it.
function writePrivate(path, text) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, text, { flag: "wx", mode: 0o600 });
  renameSync(temporary, path);
}

// Build or refresh a run's Codex home. It refuses the operator's own home, and any non-empty directory
// this launcher did not build, because it rewrites config.toml, hooks.json and agents/ there.
export function prepareHome(home, { sourceHome, model, effort, mcpServers = {}, skills = [], pluginRoot = PLUGIN_ROOT, node = process.execPath }) {
  const auth = join(sourceHome, "auth.json");
  if (!existsSync(auth)) throw new Error(`no Codex sign-in at ${auth}; run \`codex login\` first`);
  if (existsSync(home) && realpathSync(home) === realpathSync(sourceHome)) throw new Error(`--codex-home ${home} is the operator's own Codex home`);
  if (existsSync(home) && readdirSync(home).length && !existsSync(join(home, HOME_MARKER))) throw new Error(`${home} is not a feature-factory Codex home; choose an empty or new directory`);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  mkdirSync(join(home, "skills"), { recursive: true });
  writePrivate(join(home, HOME_MARKER), "Built by codex-feature-factory's launcher; rewritten on every launch.\n");
  for (const name of ["auth.json", "auth.lock"]) {
    const link = join(home, name);
    if (existsSync(link) || isLink(link)) rmSync(link);
    if (name === "auth.lock" && !existsSync(join(sourceHome, name))) writeFileSync(join(sourceHome, name), "");
    symlinkSync(join(sourceHome, name), link);
  }
  const skill = join(home, "skills", "feature");
  if (existsSync(skill) || isLink(skill)) rmSync(skill, { recursive: true, force: true });
  symlinkSync(join(pluginRoot, "skills", "feature"), skill, "dir");
  rmSync(join(home, "agents"), { recursive: true, force: true });
  cpSync(join(pluginRoot, "agents"), join(home, "agents"), { recursive: true });
  writePrivate(join(home, "hooks.json"), `${JSON.stringify(hooksJson(node, pluginRoot), null, 2)}\n`);
  writePrivate(join(home, "config.toml"), configToml({ model, effort, mcpServers, skills }));
  return home;
}

function isLink(path) {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
}

export function parseArgs(argv) {
  const split = argv.indexOf("--");
  if (split < 0 || split === argv.length - 1) throw new Error("usage: launch.js [options] -- <feature arguments>");
  const options = { cwd: process.cwd(), codex: "codex", model: null, effort: null, codexHome: null, log: null };
  const flags = argv.slice(0, split);
  for (let index = 0; index < flags.length; index += 2) {
    const [flag, value] = [flags[index], flags[index + 1]];
    if (value === undefined) throw new Error(`missing value for ${flag}`);
    if (flag === "--cwd") options.cwd = resolve(value);
    else if (flag === "--codex") options.codex = value;
    else if (flag === "--model") options.model = value;
    else if (flag === "--effort") options.effort = value;
    else if (flag === "--codex-home") options.codexHome = resolve(value);
    else if (flag === "--log") options.log = resolve(value);
    else throw new Error(`unknown option ${flag}`);
  }
  return { ...options, request: argv.slice(split + 1).join(" ") };
}

// No `-s`: a sandbox flag overrides the home's sandbox_mode. No `-m`: the model is in config.toml. Codex
// lists the linked skill under the plugin's name, since it finds .codex-plugin/plugin.json beside it.
export function codexArgs({ request, cwd }) {
  return ["exec", "--json", "--dangerously-bypass-hook-trust", "-C", cwd, `$feature-factory:feature ${request}`];
}

export function launch(options, pluginRoot = PLUGIN_ROOT) {
  // The skill runs the CLI the plugin bundles, and the home installs the agents it generates. A checkout
  // that never ran `npm run vendor` has neither, and the run would stop after it had started.
  const cli = join(pluginRoot, "skills", "feature", "vendor", "feature-factory", "bin", "factory.js");
  if (!existsSync(cli) || !existsSync(join(pluginRoot, "agents"))) throw new Error(`no bundled factory CLI or agents in ${pluginRoot}; run \`npm run vendor\` there`);
  const launchId = randomUUID();
  const home = options.codexHome ?? join(homedir(), ".feature-factory", "codex", launchId);
  const sourceHome = resolve(options.sourceHome ?? process.env.CODEX_HOME ?? join(homedir(), ".codex"));
  // ENFORCEMENT: each launch writes a transcript of its own, created here and never appended to. The
  // thread id is read back from it, so an earlier run's `thread.started` in a reused home or `--log` would
  // otherwise pair this pid with another run and print a resume command for that run.
  const log = options.log ?? join(home, `run-${launchId}.jsonl`);
  if (existsSync(log)) throw new Error(`--log ${log} already exists; each launch needs a new transcript`);
  const { servers: mcpServers, warnings } = projectMcpServers(options.cwd);
  prepareHome(home, { sourceHome, model: options.model ?? undefined, effort: options.effort ?? undefined, mcpServers,
    skills: userSkills(options.userHome), pluginRoot });
  mkdirSync(dirname(log), { recursive: true });
  const fd = openSync(log, "wx", 0o600);
  try {
    const child = spawn(options.codex, codexArgs(options), { cwd: options.cwd, detached: true, stdio: ["ignore", fd, fd],
      env: { ...process.env, CODEX_HOME: home } });
    child.once("error", () => {});
    child.unref();
    if (!child.pid) throw new Error(`could not start '${options.codex}'`);
    return { pid: child.pid, log, cwd: options.cwd, codexHome: home, mcp_servers: Object.keys(mcpServers),
      ...(warnings.length ? { mcp_warnings: warnings } : {}), stop: `kill -TERM -- -${child.pid}` };
  } finally {
    closeSync(fd);
  }
}

// Codex assigns the thread id, so it is read back from the run's first event rather than chosen here.
export async function threadId(log, timeoutMs = 30000) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await new Promise((done) => setTimeout(done, 200))) {
    for (const line of readFileSync(log, "utf8").split("\n")) {
      try { const event = JSON.parse(line); if (event.type === "thread.started" && event.thread_id) return event.thread_id; } catch { /* not an event */ }
    }
  }
  return null;
}

// `exec resume` takes no `-C`, so it runs from the repository, and it needs the hook flag again: without it
// Codex skips the untrusted role guard silently and the resumed specialists lose their role tools.
export function resumeCommand({ cwd, codexHome }, sessionId) {
  return `cd ${quote(cwd)} && CODEX_HOME=${quote(codexHome)} codex exec resume --json --dangerously-bypass-hook-trust ${sessionId} <prompt>`;
}

// Through the realpath: `import.meta.url` resolves symlinks and argv does not.
function isEntryPoint(script) {
  try { return Boolean(script) && import.meta.url === pathToFileURL(realpathSync(script)).href; } catch { return false; }
}

if (isEntryPoint(process.argv[1])) {
  try {
    const handle = launch(parseArgs(process.argv.slice(2)));
    for (const warning of handle.mcp_warnings ?? []) process.stderr.write(`warning: ${warning}\n`);
    const sessionId = await threadId(handle.log);
    if (!sessionId) process.stderr.write(`warning: no thread id in ${handle.log} yet; the run may have failed to start\n`);
    process.stdout.write(`${JSON.stringify({ sessionId, ...handle, resume: sessionId ? resumeCommand(handle, sessionId) : null })}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
