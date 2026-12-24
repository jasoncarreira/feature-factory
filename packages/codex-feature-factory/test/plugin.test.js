import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DISABLED_FEATURES, HOME_MARKER, codexArgs, codexMcpServer, configToml, hooksJson, launch, parseArgs, prepareHome, projectMcpServers, resumeCommand, threadId, userSkills } from "../launcher/launch.js";
import { AGENTS_DIR, decide } from "../hooks/role-guard.js";
import { parseAgent } from "../hooks/roles.js";
import { MODELS, agentToml } from "../scripts/agent-toml.js";
import { tomlValue } from "../launcher/toml.js";
import { installAgents } from "../launcher/install.js";

const here = (path) => new URL(`../${path}`, import.meta.url);
const read = (path) => readFileSync(here(path), "utf8");
const pluginRoot = fileURLToPath(new URL("..", import.meta.url));
const manifest = JSON.parse(read("package.json"));
const plugin = JSON.parse(read(".codex-plugin/plugin.json"));
const marketplace = JSON.parse(readFileSync(new URL("../../../.agents/plugins/marketplace.json", import.meta.url), "utf8"));
const factoryRoot = new URL("../../feature-factory/", import.meta.url);
const factoryManifest = JSON.parse(readFileSync(new URL("package.json", factoryRoot), "utf8"));
const canonicalWorkflow = readFileSync(new URL("WORKFLOW.md", factoryRoot), "utf8");
const skill = read("skills/feature/SKILL.md");

function tree(url, prefix = "") {
  return readdirSync(url, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap((entry) =>
    entry.isDirectory() ? tree(new URL(`${entry.name}/`, url), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]);
}

// A minimal TOML reader for the files this package writes, so a test reads back what Codex will.
function parseToml(text) {
  const root = {}; let table = root;
  const value = (raw) => JSON.parse(raw.replace(/^\{\s*\}$/u, "{}").replace(/^\{ (.*) \}$/u, (_, body) => `{${body.replace(/ = /gu, ": ")}}`));
  for (const line of text.split("\n").filter(Boolean)) {
    const header = /^(\[\[?)(.+?)\]\]?$/u.exec(line);
    if (header) {
      const path = JSON.parse(`[${header[2].replace(/"\."/gu, "\",\"")}]`), last = path.pop();
      let node = root; for (const key of path) node = node[key] ??= {};
      if (header[1] === "[[") (node[last] ??= []).push(table = {}); else table = node[last] ??= {};
      continue;
    }
    const pair = /^("(?:[^"\\]|\\.)*") = (.*)$/u.exec(line);
    table[JSON.parse(pair[1])] = value(pair[2]);
  }
  return root;
}

describe("Codex plugin contract", () => {
  it("ships one version everywhere a marketplace or the CLI reads it, the CLI it was built with, and the ten agents", () => {
    // ENFORCEMENT: a half-applied bump is a marketplace entry that installs a package other than the one
    // released, or a plugin whose manifest names a version it does not carry.
    assert.equal(manifest.name, "codex-feature-factory");
    for (const [where, version] of [
      ["plugin.json", plugin.version],
      ["the marketplace entry", marketplace.plugins.find((entry) => entry.name === plugin.name)?.source.version],
      ["feature-factory", factoryManifest.version],
    ]) assert.equal(version, manifest.version, `${where} must carry ${manifest.version}`);
    assert.deepEqual(marketplace.plugins.find((entry) => entry.name === plugin.name).source,
      { source: "npm", package: manifest.name, version: manifest.version });
    assert.deepEqual(plugin, { name: "feature-factory", version: manifest.version, description: plugin.description, skills: "./skills/" });
    assert.equal(manifest.dependencies, undefined, "a marketplace install runs no npm install");

    // The vendored CLI is exactly what feature-factory publishes, byte for byte, beside the skill that names it.
    const vendored = here("skills/feature/vendor/feature-factory/");
    const published = [...factoryManifest.files, "package.json"].flatMap((entry) =>
      statSync(new URL(entry, factoryRoot)).isDirectory() ? tree(new URL(`${entry}/`, factoryRoot), `${entry}/`) : [entry]).sort();
    assert.deepEqual(tree(vendored).sort(), published);
    for (const file of published) {
      assert.equal(readFileSync(new URL(file, vendored), "utf8"), readFileSync(new URL(file, factoryRoot), "utf8"), `vendor/feature-factory/${file}`);
    }
    assert.equal(realpathSync(AGENTS_DIR), realpathSync(fileURLToPath(new URL("agents/", vendored))), "the role guard reads the vendored agents");

    // One generated TOML per shared agent: the prefixed name spawn_agent takes, the role's prompt and
    // effort, and the OpenAI counterpart of its Claude family, which Codex holds fixed for the role.
    const shared = tree(new URL("agents/", factoryRoot)).filter((name) => name.endsWith(".md"));
    assert.equal(shared.length, 10);
    assert.deepEqual(tree(here("agents/")), shared.map((name) => `feature-factory-${name.replace(/\.md$/u, ".toml")}`));
    for (const name of shared) {
      const source = readFileSync(new URL(`agents/${name}`, factoryRoot), "utf8"), { fields, body } = parseAgent(source);
      const text = read(`agents/feature-factory-${name.replace(/\.md$/u, ".toml")}`);
      assert.equal(text, agentToml(source, name));
      const agent = parseToml(text);
      assert.deepEqual(Object.keys(agent), ["name", "description", "model", "model_reasoning_effort", "developer_instructions"], name);
      assert.equal(agent.model, MODELS[fields.model], `${name} runs on its family's counterpart`);
      assert.equal(agent.name, `feature-factory-${fields.name}`);
      assert.equal(agent.developer_instructions, body);
      assert.equal(agent.model_reasoning_effort, fields.effort);
      assert.ok(agent.description.length > 40 && !agent.description.includes(">"), `${name} description is the folded text`);
    }
    assert.throws(() => parseAgent("---\nname: x\n---\nbody\n"), /must declare `name:` and `tools:`/u);
    assert.throws(() => agentToml("---\nname: x\ndescription: d\ntools: Read\neffort: turbo\n---\nbody\n", "x.md"), /effort 'turbo'/u);
    assert.throws(() => agentToml("---\nname: y\ndescription: d\ntools: Read\n---\nbody\n", "x.md"), /is named 'y'/u);
    assert.deepEqual(MODELS, { fable: "gpt-6.3-astra", opus: "gpt-6.2-sol", sonnet: "gpt-6.1-terra", haiku: "gpt-6-luna" });
    assert.throws(() => agentToml("---\nname: x\ndescription: d\ntools: Read\nmodel: gpt-x\n---\nbody\n", "x.md"), /model 'gpt-x', which has no Codex counterpart/u);
    for (const model of ["inherit", undefined]) {
      const front = model ? `model: ${model}\n` : "";
      assert.equal(parseToml(agentToml(`---\nname: x\ndescription: d\ntools: Read\n${front}---\nbody\n`, "x.md")).model, undefined, `${model} runs on the session's model`);
    }
    assert.equal(tomlValue("a\u007fb\"c\n"), "\"a\\u007fb\\\"c\\n\"", "TOML forbids a raw DEL, which JSON leaves");
  });

  it("binds the canonical workflow, session and CLI without substitution, and dispatches to the prefixed agents", () => {
    assert.equal(read("skills/feature/WORKFLOW.md"), canonicalWorkflow);
    assert.ok(skill.startsWith("---\nname: feature\ndescription: "));
    for (const [label, contract] of [
      ["skill dir", /`SKILL_DIR` is the absolute directory that holds this SKILL\.md/u],
      ["workflow path", /Read `\$SKILL_DIR\/WORKFLOW\.md` in full/u],
      ["cli", /^CLI=\$SKILL_DIR\/vendor\/feature-factory\/bin\/factory\.js$/mu],
      ["session", /^SESSION_ID=codex:<the output of printenv CODEX_THREAD_ID>$/mu],
      ["context check", /`test -r "\$CLI" && printenv CODEX_THREAD_ID`/u],
      ["agents installed", /`feature-factory-work-reviewer` must be among them/u],
      ["explicit delegation", /This skill explicitly requires delegation to sub-agents/u],
      ["prefixed dispatch", /`agent_type: "feature-factory-story-writer"`/u],
      ["unforked dispatch", /`fork_turns: "none"`/u],
      ["wait for every child", /wait until every\s+child of the wave has returned/u],
      ["no generic agents", /never to `default`, `worker`, `explorer`/u],
      ["role guard", /refuses every delegation tool to every specialist/u],
      ["mcp rule", /canonical \*Project MCP servers\* rule/u],
      ["background placement", /reject an exact case-sensitive first `--background`/u],
      ["retry refusal", /--max-retries must be a positive integer; no run created\./u],
      ["closed order", /closed pre-context order:\s+canonical workflow load; placement rejection/u],
      ["never PATH", /`node "\$CLI" init \.\.\.`, never from `PATH`/u],
      ["no hand-written state", /never\s+hand-write `run\.json`/u],
    ]) assert.match(skill, contract, label);
    // ENFORCEMENT, as on every host: an init assembled from flag fragments once dropped `--json` and
    // stranded a live sandbox, so the skill carries the canonical invocation and pre-init step verbatim.
    const init = canonicalWorkflow.split("\n").find((line) => line.startsWith("INIT_RESPONSE="));
    assert.ok(init?.endsWith("--json)\"") && skill.includes(init), "the canonical init invocation, verbatim");
    const start = canonicalWorkflow.slice(canonicalWorkflow.indexOf("**Start from the remote's base.**"), canonicalWorkflow.indexOf("An explicit `PR_BASE` wins.")).trim();
    assert.ok(start.length > 1500 && skill.includes(start), "the canonical pre-init fast-forward step, verbatim");
    for (const otherHost of [/CLAUDE_/u, /subagent_type/u, /Agent tool/u, /rlm\.spawn/u, /agent_message/u, /IPython/u]) {
      assert.doesNotMatch(skill, otherHost, `another host's binding: ${otherHost}`);
    }
  });

  it("holds each specialist to its role's tools, and lets the driver do anything", () => {
    const call = (agent_type, tool_name) => decide({ agent_type, tool_name });
    // The driver's calls carry no agent_type.
    for (const tool of ["apply_patch", "Bash", "collaborationspawn_agent", "spawn_agent"]) assert.equal(decide({ tool_name: tool }), null, tool);
    // ENFORCEMENT: one level of delegation, from either multi-agent backend, for every specialist.
    for (const tool of ["spawn_agent", "collaborationspawn_agent", "collaborationwait_agent", "collaborationsend_message"]) {
      assert.match(call("feature-factory-backend-builder", tool), /may not delegate/u, tool);
    }
    // ENFORCEMENT: each role's Edit/Write and Bash come from its shared file.
    for (const name of readdirSync(AGENTS_DIR).filter((file) => file.endsWith(".md"))) {
      const { tools } = parseAgent(readFileSync(join(AGENTS_DIR, name), "utf8")), type = `feature-factory-${name.replace(/\.md$/u, "")}`;
      assert.equal(call(type, "apply_patch") === null, tools.includes("Edit") || tools.includes("Write"), `${type} apply_patch`);
      assert.equal(call(type, "Bash") === null, tools.includes("Bash"), `${type} Bash`);
      assert.equal(call(type, "mcp__trellis__read"), null, `${type} keeps MCP tools`);
    }
    assert.match(call("feature-factory-work-reviewer", "apply_patch"), /is read-only/u);
    assert.match(call("feature-factory-spec-writer", "Bash"), /has no shell/u);
    // A child that is not a specialist, or names one that does not exist, has no role to grant anything.
    for (const type of ["default", "worker", "feature-factory-nope", "feature-factory-../x"]) {
      assert.ok(call(type, "apply_patch") && call(type, "Bash"), type);
    }
    // The hook as Codex runs it: JSON on stdin, a deny on stdout, nothing for an allowed call.
    const run = (payload) => spawnSync(process.execPath, [join(pluginRoot, "hooks", "role-guard.js")], { input: JSON.stringify(payload), encoding: "utf8" });
    const denied = run({ hook_event_name: "PreToolUse", agent_type: "feature-factory-work-reviewer", tool_name: "apply_patch" });
    assert.equal(denied.status, 0);
    assert.deepEqual(JSON.parse(denied.stdout).hookSpecificOutput, { hookEventName: "PreToolUse", permissionDecision: "deny",
      permissionDecisionReason: "feature-factory: feature-factory-work-reviewer is read-only and may not edit files" });
    assert.equal(run({ hook_event_name: "PreToolUse", tool_name: "apply_patch" }).stdout, "");
  });

  it("builds an isolated home that shares sign-in, and launches a detached exec that cannot prompt", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ff-codex-launch-")));
    const umask = process.umask(0o022);
    try {
      const operatorHome = join(dir, "operator-codex"), userHome = join(dir, "user"), repo = join(dir, "repo");
      mkdirSync(operatorHome); mkdirSync(repo);
      writeFileSync(join(operatorHome, "auth.json"), "{}"); writeFileSync(join(operatorHome, "config.toml"), "model = \"theirs\"\n");
      for (const name of ["herdr", "notes"]) { mkdirSync(join(userHome, ".agents", "skills", name), { recursive: true }); writeFileSync(join(userHome, ".agents", "skills", name, "SKILL.md"), "x"); }
      mkdirSync(join(userHome, ".agents", "skills", "empty"));
      assert.deepEqual(userSkills(userHome), ["herdr", "notes"].map((name) => join(userHome, ".agents", "skills", name, "SKILL.md")), "a directory without SKILL.md is not a skill");
      assert.deepEqual(userSkills(join(dir, "nobody")), []);

      const options = parseArgs(["--cwd", repo, "--model", "gpt-x", "--effort", "low", "--", "--autonomous", "#12"]);
      assert.equal(options.request, "--autonomous #12");
      for (const [bad, message] of [[["#12"], /usage/u], [["--"], /usage/u], [["--cwd", "--", "x"], /missing value for --cwd/u], [["--nope", "x", "--", "y"], /unknown option --nope/u]]) {
        assert.throws(() => parseArgs(bad), message);
      }
      // ENFORCEMENT: no `-s` (it overrides the home's sandbox_mode) and no `-a` (silently ignored before
      // exec); the hook flag, without which Codex skips the role guard silently.
      assert.deepEqual(codexArgs(options), ["exec", "--json", "--dangerously-bypass-hook-trust", "-C", repo, "$feature-factory:feature --autonomous #12"]);
      assert.match(resumeCommand({ cwd: "/r", codexHome: "/h" }, "T"), /^cd '\/r' && CODEX_HOME='\/h' codex exec resume --json --dangerously-bypass-hook-trust T /u);

      const servers = { trellis: { type: "stdio", command: "t", args: ["-x"], env: { A: "1" } }, "honeycomb.x": { type: "http", url: "https://h", headers: { Authorization: "Bearer b" } } };
      assert.deepEqual(codexMcpServer(servers.trellis), { command: "t", args: ["-x"], env: { A: "1" }, default_tools_approval_mode: "approve" });
      assert.deepEqual(codexMcpServer(servers["honeycomb.x"]), { url: "https://h", http_headers: { Authorization: "Bearer b" }, default_tools_approval_mode: "approve" });
      const config = parseToml(configToml({ model: "gpt-x", effort: "low", mcpServers: servers, skills: userSkills(userHome) }));
      assert.deepEqual(config, {
        approval_policy: "never", sandbox_mode: "danger-full-access", web_search: "disabled", model: "gpt-x", model_reasoning_effort: "low",
        features: Object.fromEntries(DISABLED_FEATURES.map((feature) => [feature, false])),
        skills: { bundled: { enabled: false }, config: userSkills(userHome).map((path) => ({ path, enabled: false })) },
        mcp_servers: { trellis: codexMcpServer(servers.trellis), "honeycomb.x": codexMcpServer(servers["honeycomb.x"]) },
      });
      assert.equal(parseToml(configToml({})).model, undefined, "no model unless one is asked for");

      // The run's home: sign-in shared by symlink, the skill linked, the agents and the guard installed,
      // and none of the operator's own configuration.
      const home = join(dir, "run-home");
      prepareHome(home, { sourceHome: operatorHome, skills: userSkills(userHome), pluginRoot });
      for (const name of ["auth.json", "auth.lock"]) assert.equal(readlinkSync(join(home, name)), join(operatorHome, name), name);
      assert.equal(readlinkSync(join(home, "skills", "feature")), join(pluginRoot, "skills", "feature"));
      assert.deepEqual(readdirSync(join(home, "agents")).sort(), readdirSync(join(pluginRoot, "agents")).sort());
      assert.deepEqual(JSON.parse(readFileSync(join(home, "hooks.json"), "utf8")), hooksJson(process.execPath, pluginRoot));
      assert.doesNotMatch(readFileSync(join(home, "config.toml"), "utf8"), /theirs/u);
      assert.ok(existsSync(join(home, HOME_MARKER)));
      // Relaunching into the same home refreshes it, private again even after its modes were opened; a
      // foreign directory and the operator's own home are refused.
      chmodSync(home, 0o755); chmodSync(join(home, "config.toml"), 0o644);
      const staleConfig = readFileSync(join(home, "config.toml"), "utf8"), staleHandle = openSync(join(home, "config.toml"), "r");
      prepareHome(home, { sourceHome: operatorHome, mcpServers: { trellis: { command: "t", env: { TOKEN: "synthetic-secret" } } }, pluginRoot });
      // The refresh replaced the file rather than rewriting it: a handle open on the old one still reads
      // the old contents, never the new credentials.
      try { assert.equal(readFileSync(staleHandle, "utf8"), staleConfig); } finally { closeSync(staleHandle); }
      assert.match(readFileSync(join(home, "config.toml"), "utf8"), /synthetic-secret/u);
      assert.deepEqual(readdirSync(home).filter((name) => name.endsWith(".tmp")), [], "no temporary file is left");
      for (const [path, mode] of [[home, 0o700], ...["config.toml", "hooks.json", HOME_MARKER].map((name) => [join(home, name), 0o600])]) {
        assert.equal(statSync(path).mode & 0o777, mode, `${path} is private`);
      }
      assert.ok(lstatSync(join(home, "auth.json")).isSymbolicLink());
      const foreign = join(dir, "foreign"); mkdirSync(foreign); writeFileSync(join(foreign, "config.toml"), "");
      assert.throws(() => prepareHome(foreign, { sourceHome: operatorHome, pluginRoot }), /is not a feature-factory Codex home/u);
      assert.throws(() => prepareHome(operatorHome, { sourceHome: operatorHome, pluginRoot }), /operator's own Codex home/u);
      assert.throws(() => prepareHome(join(dir, "h2"), { sourceHome: join(dir, "signed-out"), pluginRoot }), /run `codex login` first/u);
      assert.equal(readFileSync(join(operatorHome, "config.toml"), "utf8"), "model = \"theirs\"\n", "the operator's home is never written");

      // The real spawn, against a stub `codex` that records its argv and environment and outlives the launcher.
      const stub = join(dir, "codex");
      writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$PWD" "$CODEX_HOME" "$@" > ${JSON.stringify(join(dir, "argv"))}\necho '{"type":"thread.started","thread_id":"T-1"}'\n`);
      chmodSync(stub, 0o755);
      writeFileSync(join(repo, ".factory.json"), JSON.stringify({ resolve: "r", verify: "v", mcp_servers: ["trellis", "a.b"] }));
      writeFileSync(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { trellis: { command: "t", env: { TOKEN: "synthetic-secret" } }, axb: { command: "x" } } }));
      assert.deepEqual(projectMcpServers(repo).warnings, ["mcp_servers entry 'a.b' matches no server in .mcp.json"]);
      const launchHome = join(dir, "launch-home");
      const handle = launch({ ...parseArgs(["--cwd", repo, "--codex", stub, "--codex-home", launchHome, "--", "x"]), sourceHome: operatorHome, userHome }, pluginRoot);
      assert.equal(handle.stop, `kill -TERM -- -${handle.pid}`);
      assert.match(handle.log, new RegExp(`^${launchHome}/run-[0-9a-f-]{36}\\.jsonl$`, "u"));
      assert.equal(await threadId(handle.log, 5000), "T-1");
      // The secret-bearing config and the transcript are private under a permissive umask.
      assert.match(readFileSync(join(launchHome, "config.toml"), "utf8"), /synthetic-secret/u);
      for (const [path, mode] of [[launchHome, 0o700], [join(launchHome, "config.toml"), 0o600], [handle.log, 0o600]]) {
        assert.equal(statSync(path).mode & 0o777, mode, `${path} is private`);
      }
      // A relaunch into the same home whose child never starts a thread reports none, not the first run's;
      // an existing transcript is refused rather than appended to.
      const failing = join(dir, "codex-fails");
      writeFileSync(failing, "#!/bin/sh\nexit 1\n"); chmodSync(failing, 0o755);
      const again = launch({ ...parseArgs(["--cwd", repo, "--codex", failing, "--codex-home", launchHome, "--", "x"]), sourceHome: operatorHome, userHome }, pluginRoot);
      assert.notEqual(again.log, handle.log);
      assert.equal(await threadId(again.log, 500), null);
      assert.throws(() => launch({ ...parseArgs(["--cwd", repo, "--codex", failing, "--codex-home", launchHome, "--log", handle.log, "--", "x"]), sourceHome: operatorHome, userHome }, pluginRoot),
        /already exists; each launch needs a new transcript/u);
      assert.deepEqual(handle.mcp_servers, ["trellis"]);
      for (const deadline = Date.now() + 5000; Date.now() < deadline && !existsSync(join(dir, "argv"));) execFileSync("sleep", ["0.1"]);
      const argv = readFileSync(join(dir, "argv"), "utf8").trim().split("\n");
      assert.deepEqual(argv, [repo, launchHome, ...codexArgs({ request: "x", cwd: repo })]);
      assert.deepEqual(parseToml(readFileSync(join(launchHome, "config.toml"), "utf8")).mcp_servers, { trellis: codexMcpServer({ command: "t", env: { TOKEN: "synthetic-secret" } }) });
      // Without the bundled CLI and agents nothing is started.
      assert.throws(() => launch({ ...parseArgs(["--codex", stub, "--", "x"]), sourceHome: operatorHome }, dir), /no bundled factory CLI or agents/u);

      // Interactive install: the agents into the operator's home, replacing only feature-factory files,
      // retiring one a release dropped, and touching nothing else there.
      mkdirSync(join(operatorHome, "agents"));
      writeFileSync(join(operatorHome, "agents", "theirs.toml"), "mine");
      writeFileSync(join(operatorHome, "agents", "feature-factory-retired.toml"), "old");
      const installed = installAgents(operatorHome, pluginRoot);
      assert.deepEqual(readdirSync(join(operatorHome, "agents")).sort(), ["theirs.toml", ...readdirSync(join(pluginRoot, "agents"))].sort());
      assert.equal(installed.length, 10);
      assert.equal(readFileSync(join(operatorHome, "agents", "theirs.toml"), "utf8"), "mine");
      assert.equal(readFileSync(join(operatorHome, "config.toml"), "utf8"), "model = \"theirs\"\n");
      assert.ok(!existsSync(join(operatorHome, "hooks.json")), "the hook is printed for the operator to add, never written");
    } finally { process.umask(umask); rmSync(dir, { recursive: true, force: true }); }
  });

  it("reads the thread id Codex assigns from the run's first event", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ff-codex-thread-"));
    try {
      const log = join(dir, "run.jsonl");
      writeFileSync(log, "Reading additional input from stdin.\n{\"type\":\"thread.started\",\"thread_id\":\"019-abc\"}\n");
      assert.equal(await threadId(log, 1000), "019-abc");
      writeFileSync(log, "{\"type\":\"turn.started\"}\n");
      assert.equal(await threadId(log, 300), null);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
