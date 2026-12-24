# codex-feature-factory

Codex plugin for [`feature-factory`](https://www.npmjs.com/package/feature-factory). It ships the `feature`
skill, the ten specialist agents, a role guard that holds each specialist to its role's tools, and the
factory CLI itself, and preserves the factory's canonical workflow and CLI-owned durable state.

Requires Codex 0.179 or newer, Node.js 22 or newer, and git.

## Unattended runs

```sh
npm install -g codex-feature-factory
GH_TOKEN=… FACTORY_PUBLISHING_IDENTITY=<account> \
  node "$(npm root -g)/codex-feature-factory/launcher/launch.js" --cwd <repo> -- --autonomous <issue-number>
```

The launcher builds a Codex home for the run under `~/.feature-factory/codex/<id>`, starts
`codex exec --json` detached with `CODEX_HOME` pointing there, waits for the thread id, and prints one line:

```json
{"sessionId":"…","pid":12345,"log":"…/run-<launch id>.jsonl","cwd":"…","codexHome":"…","mcp_servers":[],"stop":"kill -TERM -- -12345","resume":"cd … && CODEX_HOME=… codex exec resume --json --dangerously-bypass-hook-trust … <prompt>"}
```

`--model` and `--effort` set the driver's model and reasoning effort, `--codex-home` the run's home and
`--log` the transcript path, which must not exist yet: each launch writes a transcript of its own, so the
thread id it reads back is this run's. The run needs the `GH_TOKEN` and `FACTORY_PUBLISHING_IDENTITY` its verify and
publish commands use in the launcher's environment.

The run never reads `~/.codex`. Its home holds only what the launcher writes, and each setting closes a
trap found by trying it on Codex 0.179.0:

- **Sign-in is shared, not copied.** `auth.json` and `auth.lock` are symlinks to yours. Codex writes a
  refreshed token through the link to its target, and the shared lock orders that write with your own
  sessions, so a run never holds a stale copy of a rotated token.
- **`approval_policy = "never"`**, in config: `-a never` before `exec` is silently ignored.
- **`sandbox_mode = "danger-full-access"`:** the workspace sandbox refuses `git commit` and the network `gh`
  needs. As on Claude Code, the run's shell is unrestricted because its commands are the repository's own.
- **The role guard**, trusted with `--dangerously-bypass-hook-trust`: Codex skips an untrusted hook
  silently. The flag concerns hooks only, and the only hook in the home is this one.
- **Your own skills disabled by path:** Codex reads `~/.agents/skills` whatever `CODEX_HOME` is.
- **`remote_plugin = false`:** a fresh home signed in to ChatGPT otherwise downloads the curated plugin
  catalog, whose skills and connectors would reach the run. Web search, apps, memories, goals, image
  generation and browser and computer use are off too.
- **Project MCP servers:** the servers `.factory.json` names in `mcp_servers` are translated from the
  repository's `.mcp.json` into the home's config with their tools approved, and printed as `mcp_servers`.
  An entry that matches nothing is printed as `mcp_warnings` and on stderr; the run starts anyway.

The home and its files are private (`0700`, `0600`), since `config.toml` carries the MCP servers' env and
headers. A home is kept so the run can be resumed; delete it when the run is finished.

## Interactive use

From the marketplace in this repository:

```sh
codex plugin marketplace add jasoncarreira/feature-factory
codex plugin add feature-factory@feature-factory
npm install -g codex-feature-factory
node "$(npm root -g)/codex-feature-factory/launcher/install.js"
```

A Codex plugin cannot carry agents, so `install.js` copies the ten `feature-factory-*.toml` agents into
`~/.codex/agents` (or `--codex-home`), replacing only files of that name. It prints the role guard's hook
entry rather than editing your `hooks.json`: add it, then trust it with `/hooks`. Without it the
specialists' role tools are instruction only. Then run:

```text
$feature-factory:feature [--autonomous | --headless] <ticket key | feature idea>
```

## How it binds

- **Install context:** Codex substitutes nothing into a skill, so the CLI sits beside `SKILL.md` at
  `vendor/feature-factory/bin/factory.js`, a path the skill states exactly from its own location.
- **Session identity:** Codex exports `CODEX_THREAD_ID` to every shell command. It survives compaction and
  `codex exec resume`, so `SESSION_ID` is `codex:<thread id>`.
- **Specialists:** each is a Codex agent type `feature-factory-<name>`, generated from the shared agent
  file with its prompt and reasoning effort. The driver dispatches with `spawn_agent` and
  `fork_turns: "none"`, a whole wave in one turn, then waits for every child with `wait_agent`. The skill
  says delegation is required, because Codex otherwise tells the model not to delegate.
- **The role guard** (`hooks/role-guard.js`) reads the calling agent's `agent_type` and the same shared
  file. It refuses every delegation tool to a specialist, since `[agents] max_depth` is ignored by Codex's
  V2 multi-agent backend; `apply_patch` to a role without Edit or Write; and the shell to a role without
  Bash. The reviewer and validator keep the shell for tests and reports, so that they edit no code is the
  workflow's instruction, as on Claude Code.
- **Model:** each specialist runs on the OpenAI counterpart of the Claude family its shared file names:
  `fable` is `gpt-6.3-astra`, `opus` is `gpt-6.2-sol`, `sonnet` is `gpt-6.1-terra` and `haiku` is
  `gpt-6-luna`, the newest listed release of each on Codex 0.179.0. Codex holds a role's model fixed, so
  `--model` sets only the driver's. Your account needs access to those models; a family with no
  counterpart fails `npm test` rather than a spawn mid-run.

## Development

From this package directory:

```sh
npm test            # refreshes skills/feature/WORKFLOW.md, skills/feature/vendor/ and agents/ first
```

`agents/` and `skills/feature/vendor/` are generated from `packages/feature-factory` by `scripts/vendor.js`
on `pretest` and `prepack`, and are not committed.

## License

MIT
