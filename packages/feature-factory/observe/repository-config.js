import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_BOOTSTRAP_TIMEOUT_MS, DEFAULT_REPOSITORY_VERIFY_TIMEOUT_MS, git } from "./index.js";

export class RepositoryConfigError extends Error {}

export function parseRepositoryConfig(bytes) {
  let config;
  try {
    config = JSON.parse(Buffer.isBuffer(bytes) ? bytes.toString("utf8") : bytes);
  } catch {
    throw new RepositoryConfigError("invalid .factory.json");
  }
  // 0.8.0 dropped `publishing_identity`: the account a run publishes as belongs to the environment it runs
  // in, not to a tracked file that can hold one value for a repository published from two of them. It is
  // resolved by `init` from a flag or the environment and recorded in `run.json`. The allowed set below is
  // closed, so a file still carrying the key is malformed rather than silently ignored -- which is what
  // makes the removal visible to whoever has to edit it.
  // `publish` was required from #308 and invoked nowhere, so every consumer wrote a command that could
  // not run -- and a reader who saw it reasonably concluded the factory owned publication, which it does
  // not. It is optional now and consumed when present, so the key means what it says either way.
  const requiredKeys = ["resolve", "verify"];
  const optionalCommandKeys = ["publish"];
  const allowedKeys = [...requiredKeys, ...optionalCommandKeys, "pr_draft", "verify_timeout_ms", "verify_unavailable_exit", "verify_scope", "bootstrap", "bootstrap_timeout_ms", "max_retries", "mcp_servers"];
  if (!config || typeof config !== "object" || Array.isArray(config)
    || Object.keys(config).some((keyName) => !allowedKeys.includes(keyName))) {
    throw new RepositoryConfigError("invalid .factory.json");
  }
  if (Object.hasOwn(config, "pr_draft") && typeof config.pr_draft !== "boolean") {
    throw new RepositoryConfigError("invalid .factory.json: entry 'pr_draft' must be a boolean");
  }
  const hasBootstrap = Object.hasOwn(config, "bootstrap");
  const hasBootstrapTimeout = Object.hasOwn(config, "bootstrap_timeout_ms");
  if (hasBootstrap && (typeof config.bootstrap !== "string" || !config.bootstrap.trim())) {
    throw new RepositoryConfigError("invalid .factory.json: entry 'bootstrap' must be a non-empty string");
  }
  if (!hasBootstrap && hasBootstrapTimeout) {
    throw new RepositoryConfigError("invalid .factory.json: entry 'bootstrap_timeout_ms' requires a declared bootstrap command");
  }
  if (hasBootstrapTimeout && (!Number.isSafeInteger(config.bootstrap_timeout_ms) || config.bootstrap_timeout_ms <= 0)) {
    throw new RepositoryConfigError("invalid .factory.json: entry 'bootstrap_timeout_ms' must be a positive integer");
  }
  if (Object.hasOwn(config, "verify_timeout_ms")
    && (!Number.isSafeInteger(config.verify_timeout_ms) || config.verify_timeout_ms <= 0)) {
    throw new RepositoryConfigError("invalid .factory.json: entry 'verify_timeout_ms' must be a positive integer");
  }
  if (requiredKeys.some((keyName) => typeof config[keyName] !== "string" || !config[keyName].trim())) {
    throw new RepositoryConfigError("invalid .factory.json");
  }
  // Optional does not mean unchecked: an empty or non-string `publish` is a declared command that cannot
  // run, which is the state this key was already in and the one worth refusing loudly.
  if (optionalCommandKeys.some((keyName) => Object.hasOwn(config, keyName)
    && (typeof config[keyName] !== "string" || !config[keyName].trim()))) {
    throw new RepositoryConfigError("invalid .factory.json: entry 'publish' must be a non-empty string");
  }
  // A project default for `init --max-retries`, so it need not ride on every invocation. Instruction, not
  // enforcement: more attempts are more reviewed work, never an unearned merge. A present value is still
  // checked, because a key that is silently ignored reads as a budget that took effect.
  if (Object.hasOwn(config, "max_retries") && (!Number.isSafeInteger(config.max_retries) || config.max_retries <= 0)) {
    throw new RepositoryConfigError("invalid .factory.json: entry 'max_retries' must be a positive integer");
  }
  // The MCP servers specialists are told to use, by the name each host gives them; `*` matches any run of
  // characters. Instruction, not enforcement: an extra server cannot make a run claim success it did not
  // earn, so no host is required to deny the rest. A present value is still checked, for the same reason
  // as `max_retries`.
  if (Object.hasOwn(config, "mcp_servers") && (!Array.isArray(config.mcp_servers)
    || config.mcp_servers.some((name) => typeof name !== "string" || !name.trim()))) {
    throw new RepositoryConfigError("invalid .factory.json: entry 'mcp_servers' must be an array of non-empty strings");
  }
  // Instruction, not enforcement: both decide when `verify` runs and what a run does while it cannot; neither
  // can make an unrun verify read green. A present value is still checked, for the same reason as `max_retries`.
  const unavailable = config.verify_unavailable_exit;
  if (Object.hasOwn(config, "verify_unavailable_exit") && !(Number.isSafeInteger(unavailable) && unavailable >= 1 && unavailable <= 255)) {
    throw new RepositoryConfigError("invalid .factory.json: entry 'verify_unavailable_exit' must be an integer from 1 to 255");
  }
  if (Object.hasOwn(config, "verify_scope") && !["slice", "integration"].includes(config.verify_scope)) {
    throw new RepositoryConfigError("invalid .factory.json: entry 'verify_scope' must be \"slice\" or \"integration\"");
  }
  const parsed = { command: config.verify, timeoutMs: config.verify_timeout_ms ?? DEFAULT_REPOSITORY_VERIFY_TIMEOUT_MS,
    prDraft: config.pr_draft ?? true, ...(Object.hasOwn(config, "max_retries") ? { maxRetries: config.max_retries } : {}),
    ...(Object.hasOwn(config, "mcp_servers") ? { mcpServers: config.mcp_servers } : {}),
    ...(Object.hasOwn(config, "verify_unavailable_exit") ? { unavailableExit: unavailable } : {}), scope: config.verify_scope ?? "slice" };
  return hasBootstrap ? { ...parsed, bootstrapCommand: config.bootstrap,
    bootstrapTimeoutMs: config.bootstrap_timeout_ms ?? DEFAULT_BOOTSTRAP_TIMEOUT_MS } : parsed;
}

export function readRepositoryConfig(worktree, { optional = false } = {}) {
  let bytes;
  try {
    bytes = readFileSync(join(worktree, ".factory.json"), "utf8");
  } catch (error) {
    if (optional && error?.code === "ENOENT") return null;
    throw new RepositoryConfigError("invalid .factory.json");
  }
  return parseRepositoryConfig(bytes);
}

// The config committed at `commit`, at the path `worktree`'s own `.factory.json` has in that commit's tree -- a
// configured worktree can be a tracked subdirectory -- never the checkout's bytes. Null when that commit has none.
export function readCommittedRepositoryConfig(worktree, commit) {
  const prefix = git(worktree, ["rev-parse", "--show-prefix"]);
  if (!prefix.ok) throw new RepositoryConfigError(`could not locate .factory.json for ${commit}`);
  // Literal throughout: the prefix verbatim but for its terminator, a literal pathspec, and NUL-delimited output,
  // because a display-formatted name quotes non-ASCII and would read a committed config as absent.
  const path = `${prefix.stdout.replace(/\n$/u, "")}.factory.json`;
  const listed = git(worktree, ["--literal-pathspecs", "ls-tree", "-z", "--full-tree", "--name-only", commit, "--", path]);
  if (!listed.ok) throw new RepositoryConfigError(`could not list ${path} at ${commit}`);
  if (listed.stdout !== `${path}\0`) return null;
  const shown = git(worktree, ["show", `${commit}:${path}`]);
  if (!shown.ok) throw new RepositoryConfigError(`could not read ${path} at ${commit}`);
  return parseRepositoryConfig(shown.stdout);
}
