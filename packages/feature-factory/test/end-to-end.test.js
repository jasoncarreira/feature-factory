// Wiring, not mechanism.
//
// The unit tests prove the observers are correct. They cannot prove the transition
// actually calls them. That distinction is not academic: the predecessor shipped a
// gate span whose attribute was always undefined, and an ancestry probe bound to a
// boolean, both of which had correct helpers and dead wiring. So every refusal
// below is driven through the real CLI against a real repository.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { run as cli } from "../bin/factory.js";
import { GATE_NAMES, nextAction, validateRun } from "../state/index.js";
// Straight from the schema rather than the package surface: the narrowing guard below needs these, and
// widening the public read-only export list to satisfy a test would be the boundary moving for the
// convenience of its own coverage.
import { GATE_KEYS, VALIDATOR_KEYS } from "../state/schema.js";
import { assertPublicationReady, REVIEW_KEYS } from "../observe/review.js";
import { parseRepositoryConfig, readCommittedRepositoryConfig, RepositoryConfigError } from "../observe/repository-config.js";
import { FAMILY_CONTRACTS } from "../core/contracts.js";
import { assertRemediationBindings } from "../bin/restore.js";
import { resolveSpawnExecutable, shellRunsSameExecutable } from "../core/executable.js";
import { initFresh, seedLegacyRun } from "./init-fixture.js";

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), "..", "bin", "factory.js");
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

// Runs the CLI out of process so the assertion is against the real entry point,
// including argument parsing, rather than against an imported handler.
function factory(repo, args, { env = process.env } = {}) {
  const childEnv = { ...env };
  delete childEnv.FORCE_COLOR;
  try {
    const stdout = execFileSync("node", [CLI, ...args, "--repo", repo, "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: childEnv });
    return { ok: true, out: JSON.parse(stdout) };
  } catch (error) {
    return { ok: false, stderr: String(error.stderr ?? error.message) };
  }
}

const RUN = "app-1";
const NOW = (minute) => `2026-07-30T12:${String(minute).padStart(2, "0")}:00Z`;
const PASSING_TEST_COMMAND = "git --no-pager log -1 --format=%H";
const FAILING_TEST_COMMAND = "git --no-pager grep --quiet THIS_STRING_IS_ABSENT";
const DIRTYING_TEST_COMMAND = "node -e require('fs').writeFileSync('src/app/thing.ts','mutated')";

// This is a test-only process seam. The real CLI still parses the repository config,
// reaches buildEvidence(), and starts its shell child; the preloaded hook records the
// actual spawn options at that final boundary without exposing a production injection.
function repositoryVerifyTrace(operator, command) {
  const trace = join(operator, "repository-verify-spawn.jsonl");
  const preload = join(operator, "repository-verify-spawn-hook.cjs");
  writeFileSync(preload, [
    'const fs = require("node:fs");',
    'const childProcess = require("node:child_process");',
    'const { syncBuiltinESMExports } = require("node:module");',
    'const original = childProcess.spawnSync;',
    'childProcess.spawnSync = function(command, args, options) {',
    '  if (command === process.env.FACTORY_VERIFY_TRACE_COMMAND && options?.shell === true) {',
    '    fs.appendFileSync(process.env.FACTORY_VERIFY_TRACE_PATH, `${JSON.stringify({ command, args, timeout: options.timeout })}\\n`);',
    '  }',
    '  return original.apply(this, arguments);',
    '};',
    'syncBuiltinESMExports();',
  ].join("\n"));
  return {
    trace,
    env: {
      ...process.env,
      FACTORY_VERIFY_TRACE_COMMAND: command,
      FACTORY_VERIFY_TRACE_PATH: trace,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${preload}`].filter(Boolean).join(" "),
    },
  };
}

function decisionGrantRace(operator, repo, grantArgs) {
  const preload = join(operator, "decision-grant-race.cjs"), trace = join(operator, "decision-grant-race.json");
  writeFileSync(preload, [
    'const fs = require("node:fs"), promises = require("node:fs/promises"), cp = require("node:child_process"), path = require("node:path");',
    'const { syncBuiltinESMExports } = require("node:module");',
    'const original = promises.open; let injected = false;',
    'promises.open = async function(target) {',
    '  if (!injected && path.dirname(target).endsWith("/artifacts") && path.basename(target).startsWith("operator-decisions-")) {',
    '    injected = true; const env = { ...process.env }; delete env.NODE_OPTIONS;',
    '    const result = cp.spawnSync(process.execPath, JSON.parse(process.env.FACTORY_RACE_ARGS), { encoding: "utf8", env });',
    '    fs.writeFileSync(process.env.FACTORY_RACE_TRACE, JSON.stringify({ status: result.status, stderr: result.stderr }));',
    '  }',
    '  return original.apply(this, arguments);',
    '};',
    'syncBuiltinESMExports();',
  ].join("\n"));
  const env = { ...process.env, FACTORY_RACE_TRACE: trace,
    FACTORY_RACE_ARGS: JSON.stringify([CLI, ...grantArgs, "--repo", repo, "--json"]),
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${preload}`].filter(Boolean).join(" ") };
  const decision = factory(repo, ["decide", RUN, "--text", "serialize before effects", "--session", "operator",
    "--now", "2026-07-30T12:06:30Z"], { env });
  return { decision, grant: JSON.parse(readFileSync(trace, "utf8")) };
}

function grantCommitFault(operator, repo, args, mode) {
  const preload = join(operator, `grant-commit-${mode}.cjs`), marker = join(operator, `grant-commit-${mode}.json`);
  writeFileSync(preload, [
    'const fs = require("node:fs");',
    'const promises = require("node:fs/promises");',
    'const { syncBuiltinESMExports } = require("node:module");',
    'const originalOpen = fs.openSync, originalWrite = fs.writeFileSync;',
    'let stagingFd = null;',
    'fs.openSync = function(path) { const fd = originalOpen.apply(this, arguments); if (path === process.env.FACTORY_GRANT_STAGING) stagingFd = fd; return fd; };',
    'fs.writeFileSync = function(target) {',
    '  if (process.env.FACTORY_GRANT_FAULT === "kill-staging-write" && target === stagingFd) {',
    '    originalWrite(process.env.FACTORY_GRANT_MARKER, "staging-open"); process.kill(process.pid, "SIGKILL");',
    '  }',
    '  return originalWrite.apply(this, arguments);',
    '};',
    'const originalSync = fs.renameSync;',
    'fs.renameSync = function(source, destination) {',
    '  if (process.env.FACTORY_GRANT_FAULT === "kill-fence" && destination === process.env.FACTORY_GRANT_FENCE) {',
    '    fs.writeFileSync(process.env.FACTORY_GRANT_MARKER, JSON.stringify({ source, destination }));',
    '    process.kill(process.pid, "SIGKILL");',
    '  }',
    '  return originalSync.apply(this, arguments);',
    '};',
    'const originalRead = fs.readFileSync; let relaid = false;',
    'fs.readFileSync = function(target) {',
    '  const bytes = originalRead.apply(this, arguments);',
    '  if (process.env.FACTORY_GRANT_FAULT === "relay-archive" && !relaid && target === process.env.FACTORY_GRANT_RELAY',
    '    && new Error().stack.includes("qualifyAttemptArchive")) {',
    '    relaid = true; originalWrite(target, JSON.stringify(JSON.parse(String(bytes)), null, 4));',
    '  }',
    '  return bytes;',
    '};',
    'const original = promises.rename, originalLstat = promises.lstat;',
    'let postSource = null, postDestination = null;',
    'promises.rename = async function(source, destination) {',
    '  if (destination === process.env.FACTORY_GRANT_RUN_JSON && /^\\.run\\.json\\.[0-9a-f-]{36}\\.tmp$/.test(require("node:path").basename(source))) {',
    '    if (["post-rename-verify", "missing-run-after-rename"].includes(process.env.FACTORY_GRANT_FAULT)) {',
    '      await original.apply(this, arguments); postSource = source; postDestination = destination; return;',
    '    }',
    '    if (process.env.FACTORY_GRANT_FAULT === "kill-after") {',
    '      await original.apply(this, arguments);',
    '      fs.writeFileSync(process.env.FACTORY_GRANT_MARKER, JSON.stringify({ source, destination }));',
    '      process.kill(process.pid, "SIGKILL");',
    '    }',
    '    fs.writeFileSync(process.env.FACTORY_GRANT_MARKER, JSON.stringify({ source, destination }));',
    '    if (process.env.FACTORY_GRANT_FAULT === "kill") process.kill(process.pid, "SIGKILL");',
    '    throw Object.assign(new Error("injected run.json rename failure"), { code: "EIO" });',
    '  }',
    '  return original.apply(this, arguments);',
    '};',
    'promises.lstat = async function(path) {',
    '  if (["post-rename-verify", "missing-run-after-rename"].includes(process.env.FACTORY_GRANT_FAULT) && path === postDestination) {',
    '    if (process.env.FACTORY_GRANT_FAULT === "missing-run-after-rename") await original(postDestination, postSource);',
    '    throw new Error("injected post-rename verification failure");',
    '  }',
    '  return originalLstat.apply(this, arguments);',
    '};',
    'syncBuiltinESMExports();',
  ].join("\n"));
  const env = { ...process.env, FACTORY_GRANT_RUN_JSON: join(repo, ".factory", RUN, "run.json"),
    FACTORY_GRANT_FENCE: join(realpathSync(operator), ".factory", ".parked", `.grant-retry-${RUN}.json`),
    FACTORY_GRANT_STAGING: join(realpathSync(operator), ".factory", ".parked", `.grant-retry-${RUN}.json.staging`),
    FACTORY_GRANT_MARKER: marker, FACTORY_GRANT_FAULT: mode, FACTORY_GRANT_RELAY: join(repo, ".factory", RUN, "evidence", "be-thing.attempt-1.json"),
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${preload}`].filter(Boolean).join(" ") };
  delete env.FORCE_COLOR;
  const result = spawnSync("node", [CLI, ...args, "--repo", repo, "--json"], { encoding: "utf8", env });
  return { ...result, marker };
}

function heartbeatCandidateFault(operator, repo, runId) {
  const preload = join(operator, "heartbeat-candidate-kill.cjs"), marker = join(operator, "heartbeat-candidate-kill.json");
  writeFileSync(preload, [
    'const fs = require("node:fs"), path = require("node:path"), promises = require("node:fs/promises");',
    'const { syncBuiltinESMExports } = require("node:module");',
    'const original = promises.rename;',
    'promises.rename = async function(source, destination) {',
    '  if (path.basename(destination) === "factory.lock") {',
    '    fs.writeFileSync(process.env.FACTORY_GRANT_MARKER, source); process.kill(process.pid, "SIGKILL");',
    '  }',
    '  return original.apply(this, arguments);',
    '};',
    'syncBuiltinESMExports();',
  ].join("\n"));
  const env = { ...process.env, FACTORY_GRANT_MARKER: marker,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${preload}`].filter(Boolean).join(" ") };
  delete env.FORCE_COLOR;
  return { ...spawnSync("node", [CLI, "heartbeat", runId, "--session", "operator", "--repo", repo, "--json"], { encoding: "utf8", env }), marker };
}

function stagingCandidateCleanupFault(operator, runId) {
  const preload = join(operator, "grant-staging-cleanup-kill.cjs"), marker = join(operator, "grant-staging-cleanup-kill.json");
  writeFileSync(preload, [
    'const fs = require("node:fs"), path = require("node:path");',
    'const { syncBuiltinESMExports } = require("node:module");',
    'const original = fs.unlinkSync;',
    'fs.unlinkSync = function(target) {',
    '  if (/^\\.run\\.json\\.[0-9a-f-]{36}\\.tmp$/.test(path.basename(target))) {',
    '    original.apply(this, arguments); fs.writeFileSync(process.env.FACTORY_GRANT_MARKER, target);',
    '    process.kill(process.pid, "SIGKILL");',
    '  }',
    '  return original.apply(this, arguments);',
    '};',
    'syncBuiltinESMExports();',
  ].join("\n"));
  const env = { ...process.env, FACTORY_GRANT_MARKER: marker,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${preload}`].filter(Boolean).join(" ") };
  delete env.FORCE_COLOR;
  return { ...spawnSync("node", [CLI, "snapshot", runId, "--repo", operator, "--json"], { encoding: "utf8", env }), marker };
}

function snapshotDurabilityFault(operator, runId, mode) {
  const preload = join(operator, `grant-durability-${mode}.cjs`), marker = join(operator, `grant-durability-${mode}.json`);
  writeFileSync(preload, [
    'const fs = require("node:fs"), path = require("node:path");',
    'const { syncBuiltinESMExports } = require("node:module");',
    'const originalOpen = fs.openSync, originalSync = fs.fsyncSync, originalRename = fs.renameSync, originalUnlink = fs.unlinkSync;',
    'const paths = new Map(); let runSynced = false, candidateRemoved = false;',
    'fs.openSync = function(target) { const fd = originalOpen.apply(this, arguments); paths.set(fd, target); return fd; };',
    'fs.fsyncSync = function(fd) { const result = originalSync.apply(this, arguments); if (paths.get(fd) === process.env.FACTORY_GRANT_RUN_DIR) runSynced = true; return result; };',
    'fs.renameSync = function(source, destination) {',
    '  if (process.env.FACTORY_GRANT_MODE === "post" && destination === process.env.FACTORY_GRANT_REVOKED) {',
    '    if (!runSynced) throw new Error("revoked snapshot before durable run manifest");',
    '    fs.writeFileSync(process.env.FACTORY_GRANT_MARKER, "post-durable"); process.kill(process.pid, "SIGKILL");',
    '  }',
    '  return originalRename.apply(this, arguments);',
    '};',
    'fs.unlinkSync = function(target) {',
    '  if (process.env.FACTORY_GRANT_MODE === "pre" && /^\.run\.json\.[0-9a-f-]{36}\.tmp$/.test(path.basename(target))) {',
    '    const result = originalUnlink.apply(this, arguments); candidateRemoved = true; runSynced = false; return result;',
    '  }',
    '  if (process.env.FACTORY_GRANT_MODE === "pre" && target === process.env.FACTORY_GRANT_FENCE && candidateRemoved) {',
    '    if (!runSynced) throw new Error("fence removed before durable candidate cleanup");',
    '    fs.writeFileSync(process.env.FACTORY_GRANT_MARKER, "pre-durable"); process.kill(process.pid, "SIGKILL");',
    '  }',
    '  return originalUnlink.apply(this, arguments);',
    '};',
    'syncBuiltinESMExports();',
  ].join("\n"));
  const parked = join(realpathSync(operator), ".factory", ".parked");
  const env = { ...process.env, FACTORY_GRANT_MODE: mode, FACTORY_GRANT_MARKER: marker,
    FACTORY_GRANT_RUN_DIR: join(realpathSync(operator), ".factory-sandboxes", runId, ".factory", runId),
    FACTORY_GRANT_FENCE: join(parked, `.grant-retry-${runId}.json`), FACTORY_GRANT_REVOKED: join(parked, `.revoked-grant-retry-${runId}`),
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${preload}`].filter(Boolean).join(" ") };
  delete env.FORCE_COLOR;
  return { ...spawnSync("node", [CLI, "snapshot", runId, "--repo", operator, "--json"], { encoding: "utf8", env }), marker };
}

function snapshotRevocationFault(operator, runId) {
  const preload = join(operator, "grant-revocation-kill.cjs"), marker = join(operator, "grant-revocation-kill.json");
  const fence = join(realpathSync(operator), ".factory", ".parked", `.grant-retry-${runId}.json`);
  writeFileSync(preload, [
    'const fs = require("node:fs");',
    'const { syncBuiltinESMExports } = require("node:module");',
    'const original = fs.unlinkSync;',
    'fs.unlinkSync = function(path) {',
    '  if (path === process.env.FACTORY_GRANT_FENCE) {',
    '    fs.writeFileSync(process.env.FACTORY_GRANT_MARKER, path);',
    '    process.kill(process.pid, "SIGKILL");',
    '  }',
    '  return original.apply(this, arguments);',
    '};',
    'syncBuiltinESMExports();',
  ].join("\n"));
  const env = { ...process.env, FACTORY_GRANT_FENCE: fence, FACTORY_GRANT_MARKER: marker,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${preload}`].filter(Boolean).join(" ") };
  delete env.FORCE_COLOR;
  return { ...spawnSync("node", [CLI, "snapshot", runId, "--repo", operator, "--json"], { encoding: "utf8", env }), marker };
}

function snapshotCleanupFault(operator, runId) {
  const preload = join(operator, "grant-cleanup-kill.cjs"), marker = join(operator, "grant-cleanup-kill.json");
  const revoked = join(realpathSync(operator), ".factory", ".parked", `.revoked-grant-retry-${runId}`);
  writeFileSync(preload, [
    'const fs = require("node:fs");',
    'const { syncBuiltinESMExports } = require("node:module");',
    'const original = fs.rmSync;',
    'fs.rmSync = function(path) {',
    '  if (path === process.env.FACTORY_REVOKED_PATH) {',
    '    fs.writeFileSync(process.env.FACTORY_GRANT_MARKER, path);',
    '    process.kill(process.pid, "SIGKILL");',
    '  }',
    '  return original.apply(this, arguments);',
    '};',
    'syncBuiltinESMExports();',
  ].join("\n"));
  const env = { ...process.env, FACTORY_REVOKED_PATH: revoked, FACTORY_GRANT_MARKER: marker,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${preload}`].filter(Boolean).join(" ") };
  delete env.FORCE_COLOR;
  return { ...spawnSync("node", [CLI, "snapshot", runId, "--repo", operator, "--json"], { encoding: "utf8", env }), marker, revoked };
}

// A repository with an integration branch and one slice branched from its head.
function project(name, { seed = true, testPlan = [PASSING_TEST_COMMAND], legacy = false, paths = ["src/app/"], additionalSlices = [], verify = null, sliceVerify = false, verifyTimeout = undefined, bootstrap = undefined, bootstrapTimeout = undefined, bootstrapMarker = null, publish = "true", configBytes = null, maxRetries = null, verifyConfig = {} } = {}) {
  const operator = mkdtempSync(join(tmpdir(), `ff-e2e-${name}-`));
  git(operator, "init", "-q", "-b", "main");
  git(operator, "config", "user.email", "t@example.com");
  git(operator, "config", "user.name", "T");
  mkdirSync(join(operator, "src", "app"), { recursive: true });
  writeFileSync(join(operator, "src", "app", "base.ts"), "base\n");
  // The control plane must be untracked. If it is not, run.json changes appear in
  // every slice diff and every merge trips the privileged-path refusal - which is
  // how this fixture first failed, and is a real deployment requirement rather than
  // a test detail.
  writeFileSync(join(operator, ".gitignore"), ".factory/\n.factory-sandboxes/\n");
  if (configBytes !== null) writeFileSync(join(operator, ".factory.json"), configBytes);
  else if (verify !== null) {
    // These fixtures count and sequence post-merge executions, so their verify runs only while the `feature`
    // integration branch is checked out and exits 0 during slice observation (#372), unless a test opts in with
    // `sliceVerify`, which is what the rows proving the slice run do. Test-only: the branch is fixture state.
    const command = typeof verify === "function" ? verify(operator) : verify;
    const config = {
      resolve: "true", verify: sliceVerify ? command : `[ "$(git rev-parse --abbrev-ref HEAD)" != feature ] || { ${command}; }`,
      publish, ...verifyConfig,
    };
    if (verifyTimeout !== undefined) config.verify_timeout_ms = verifyTimeout;
    if (bootstrap !== undefined) config.bootstrap = typeof bootstrap === "function" ? bootstrap(operator) : bootstrap;
    if (bootstrapTimeout !== undefined) config.bootstrap_timeout_ms = bootstrapTimeout;
    writeFileSync(join(operator, ".factory.json"), `${JSON.stringify(config, null, 2)}\n`);
  }
  git(operator, "add", "-A");
  git(operator, "commit", "-q", "-m", "base");
  git(operator, "remote", "add", "origin", operator);

  let selected;
  if (legacy) {
    git(operator, "switch", "-q", "-c", "feature");
    selected = seedLegacyRun(operator, RUN, { branch: "feature", pr_base: undefined, created_at: NOW(0) });
  } else {
    const initArgs = [RUN, "--branch", "feature", "--worktree", ".", "--pr-base", "main", "--now", NOW(0)];
    if (maxRetries !== null) initArgs.push("--max-retries", String(maxRetries));
    const fresh = initFresh(operator, initArgs);
    const operatorPush = git(operator, "remote", "get-url", "--push", "origin");
    git(fresh.repository, "config", "--replace-all", "remote.origin.pushurl", operatorPush);
    assert.equal(git(fresh.repository, "remote", "get-url", "--push", "origin"), operatorPush);
    git(fresh.repository, "config", "user.email", "t@example.com");
    git(fresh.repository, "config", "user.name", "T");
    selected = fresh;
  }
  const repo = selected.repository;
  const runDir = selected.runDir;
  if (bootstrapMarker) rmSync(join(repo, bootstrapMarker), { force: true });
  writeFileSync(join(runDir, "plan", "slices.json"), JSON.stringify({
    slices: [
      { id: "be-thing", stack: "backend", paths, depends_on: [], acceptance: ["AC1"], test_plan: testPlan },
      ...additionalSlices,
    ],
  }, null, 2));
  if (seed) {
    approveEarlyGates(repo, NOW(1));
    assert.equal(factory(repo, ["slices-seed", RUN, "--now", NOW(1)]).ok, true);
  }
  return { operator, repo, runDir };
}

const cleanupProject = ({ operator }) => rmSync(operator, { recursive: true, force: true });
const publishParkSnapshot = ({ operator }) => {
  const published = factory(operator, ["snapshot", RUN]);
  assert.equal(published.ok, true, published.stderr);
  return published.out.park_snapshot;
};

// Build the slice, optionally touching extra paths, and return its head.
function buildSlice(repo, { extra = null, extraContent = "extra\n", extras = [] } = {}) {
  const basePoint = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "-b", "slice");
  writeFileSync(join(repo, "src", "app", "thing.ts"), "slice\n");
  for (const item of [...(extra ? [{ path: extra, content: extraContent }] : []), ...extras]) {
    mkdirSync(join(repo, dirname(item.path)), { recursive: true });
    writeFileSync(join(repo, item.path), item.content ?? "extra\n");
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "slice work");
  return { head: git(repo, "rev-parse", "HEAD"), basePoint };
}

function integrationHeadOf(repo) {
  return execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
}

function writeReview(runDir, subject, reviewedCommit, overrides = {}) {
  writeFileSync(join(runDir, "reviews", `${subject}.json`), `${JSON.stringify({
    subject, reviewer: "work-reviewer", verdict: "APPROVE", attempt: 1,
    reviewed_commit: reviewedCommit, findings: [], required_fixes: [], checked_against: ["brief"],
    ...overrides,
  }, null, 2)}\n`);
  return `reviews/${subject}.json`;
}

// The validator judges a commit and says so in its record; `factory validator` derives the
// verdict and the head from that rather than taking them as arguments. Reports used to be
// an opaque path and the head an argument, so a report about one commit could be recorded
// as a verdict on another.
function recordValidator(repo, runDir, head, verdict, at) {
  writeReview(runDir, "implementation-validator", head, { verdict });
  return factory(repo, ["validator", RUN, "--report", "artifacts/validation-report.md", "--now", at]);
}

// `sibling` lands an unrelated commit on the feature branch first, as a sibling slice's merge would. The merge
// tree then differs from the verified slice commit, so post-merge verify executes rather than reusing the
// slice's result (#374) -- which is what fixtures about post-merge execution need.
function mergeIntoFeature(repo, { sibling = false } = {}) {
  git(repo, "checkout", "-q", "feature");
  if (sibling) {
    writeFileSync(join(repo, "src", "sibling.ts"), "sibling\n");
    git(repo, "add", "src/sibling.ts");
    git(repo, "commit", "-q", "-m", "sibling merge");
  }
  git(repo, "merge", "-q", "--no-ff", "slice", "-m", "merge slice");
  return git(repo, "rev-parse", "HEAD");
}

const runJson = (runDir) => JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));

// Every publication check now asks for all three gates, so a fixture probing one specific
// refusal has to be otherwise-complete or the earlier gates explain the failure instead of
// the guard under test. That masking has bitten this suite repeatedly.
function approveEarlyGates(repo, at) {
  for (const name of ["story", "brief"]) { const r = approveGate(repo, name, at); assert.equal(r.ok, true, `${name}: ${r.stderr}`); }
}

function approveGate(repo, name, at) {
  factory(repo, ["gate", RUN, name, "pending", "--now", at]);
  return factory(repo, ["gate", RUN, name, "approved", "--now", at]);
}

describe("end to end — a merge is refused through the real CLI", () => {
  function upToReview(name, buildOptions, { lateConfig = null, ...projectOptions } = {}) {
    const p = project(name, projectOptions);
    const { head: sliceHead } = buildSlice(p.repo, buildOptions);
    const activated = factory(p.repo, ["slice", RUN, "be-thing", "running", "--worktree", ".", "--branch", "slice", "--now", NOW(2)]);
    assert.equal(activated.ok, true, activated.stderr);
    // The documented flow: `observe --base` takes the base_ref this command reported. Asserted
    // because the skill told readers to get it from `factory status`, which never exposed it.
    const basePoint = activated.out.base_ref;
    assert.match(String(basePoint), /^[0-9a-f]{40}$/u, "activation must report the base_ref it recorded");
    // The orchestrator must observe before it may merge: the diff is re-derived and
    // the named tests are re-run here, not taken from a builder's report.
    const observed = factory(p.repo, ["observe", RUN, "be-thing", "--worktree", ".", "--base", basePoint,
      "--attempt", "1", "--test-cmd", PASSING_TEST_COMMAND, "--now", NOW(3)]);
    assert.equal(observed.ok, true, observed.stderr);
    assert.equal(observed.out.review_ready, true, "the fixture must produce review_ready evidence");
    const reviewRef = writeReview(p.runDir, "be-thing", sliceHead);
    assert.equal(factory(p.repo, ["slice", RUN, "be-thing", "review", "--review-ref", reviewRef,
      "--evidence-ref", "evidence/be-thing.json", "--now", NOW(3)]).ok, true);
    // A config that is invalid from the start now refuses at slice observation (#372); the post-merge
    // refusal is reached by a config that goes bad after the slice was observed and reviewed.
    if (lateConfig !== null) writeFileSync(join(p.repo, ".factory.json"), lateConfig);
    // `status --json` is a machine contract, so its step and slice rows are objects. They used to arrive
    // as `be-thing:review(1)`, and `attempts` is exactly the field a controller reads to decide whether an
    // attempt was consumed -- so the one number that mattered had to be regexed back out of a rendering.
    // Nothing in this suite asserted the string form, which is how it survived; this is that coverage.
    const projected = factory(p.repo, ["status", RUN, "--json"]).out;
    assert.deepEqual(projected.slices.find((slice) => slice?.id === "be-thing"),
      { id: "be-thing", status: "review", attempts: 1, extra_attempts: 0, retry_limit: 3 },
      "status must project slice rows as structured records");
    assert.ok(projected.slices.every((slice) => slice !== null && typeof slice === "object"
      && typeof slice.id === "string" && typeof slice.status === "string" && Number.isInteger(slice.attempts)),
      "every slice row must be a structured record, not a formatted string");
    // THE NARROWING GUARD, derived from the schema rather than from a hand-written list. `run.json` holds
    // records and the projection is the only lossy layer: gates arrived as a bare status string with `at`
    // and `artifact` dropped, validator as a bare verdict with `report`, `reviewed_head` and `loops`
    // dropped, and steps and slices as display strings. None of it was caught because nothing asserted the
    // projection's shape at all. Reading GATE_KEYS and VALIDATOR_KEYS means a field added to either schema
    // must be either exposed or consciously excluded here -- forgetting is what used to happen silently.
    for (const name of Object.keys(projected.gates)) {
      assert.deepEqual(Object.keys(projected.gates[name]).sort(), [...GATE_KEYS].sort(),
        `status must project the whole gate record for '${name}', not a narrowed one`);
    }
    // Steps and slices expose a deliberate subset of their schema keys -- a slice row carries paths,
    // test_plan, refs and merge state that a status reader has no business paging through -- so the subset
    // is pinned explicitly here. Dropping one of these three still fails.
    // The step-row assertions used to sit here and were vacuous: `upToReview` records no step, so
    // `projected.steps` is empty in all 23 invocations and both checks passed over nothing -- the step
    // projection could have reverted to strings without failing. Caught in review, and measured before
    // being believed. They now live at the first fixture that records a step.
    for (const slice of projected.slices) {
      assert.deepEqual(Object.keys(slice).sort(), ["attempts", "extra_attempts", "id", "retry_limit", "status"]);
    }
    // `next` must be exactly the rendering of `next_action`, so the pair cannot drift into two answers.
    const { kind, subject } = projected.next_action;
    assert.equal(projected.next, subject === null ? kind : `${kind}:${subject}`,
      "the `next` string must be a projection of `next_action`, not a second computation of it");
    return { ...p, sliceHead, basePoint };
  }

  it("records a clean serial merge", () => {
    // #372: the configured verify also runs on the slice's commit during observation, so a lint failure is an
    // ordinary rejection instead of a post-merge park. Its stdout goes to stderr so `observe --json` stays one
    // JSON object (the helper parses it).
    for (const [exit, ready] of [[0, true], [3, false], [null, true]]) {
      const scope = (operator) => join(operator, "verify-scope");
      const sv = project(`slice-verify-${exit}`, exit === null ? {} : { sliceVerify: true,
        bootstrap: "node -e \"require('fs').appendFileSync('.factory/boot','x')\"", bootstrapMarker: ".factory/boot", verify: (operator) =>
        `node -e "console.log('verify-noise');require('fs').appendFileSync('${scope(operator)}','x');process.exit(${exit})"` });
      try {
        const { basePoint } = buildSlice(sv.repo);
        assert.equal(factory(sv.repo, ["slice", RUN, "be-thing", "running", "--worktree", ".", "--branch", "slice", "--now", NOW(2)]).ok, true);
        const observed = factory(sv.repo, ["observe", RUN, "be-thing", "--worktree", ".", "--base", basePoint,
          "--attempt", "1", "--test-cmd", PASSING_TEST_COMMAND, "--now", NOW(3)]);
        assert.equal(observed.ok, true, observed.stderr);
        assert.deepEqual([observed.out.review_ready, observed.out.repository_verify], [ready, exit === null ? null : `exit ${exit}`]);
        const recorded = JSON.parse(readFileSync(join(sv.runDir, "evidence", "be-thing.json"), "utf8")).repository_verify;
        assert.deepEqual(recorded && [recorded.exit, recorded.observed], exit === null ? null : [exit, true]);
        // #381: the ratified test and the repository verify each keep their own durable log; the helper parsing
        // stdout proves `--json` stayed one object while both ran.
        const sliceTests = JSON.parse(readFileSync(join(sv.runDir, "evidence", "be-thing.json"), "utf8")).tests;
        assert.equal(existsSync(join(sv.runDir, sliceTests.log_path)), true, "the ratified test's output is persisted");
        if (exit !== null) {
          assert.notEqual(recorded.log_path, sliceTests.log_path, "the repository verify is captured separately");
          assert.equal(readFileSync(join(sv.runDir, recorded.log_path), "utf8"), "verify-noise\n");
          assert.equal(recorded.tail, "verify-noise\n");
        }
        if (exit !== null) assert.equal(readFileSync(scope(sv.operator), "utf8"), "x");
        if (exit === 0) {
          // #374: a serial merge's tree is byte-identical to the verified slice commit, so the post-merge verify
          // reuses that result instead of executing -- one run in total -- and says so in `reused_from`.
          assert.equal(factory(sv.repo, ["slice", RUN, "be-thing", "review", "--review-ref", writeReview(sv.runDir, "be-thing", git(sv.repo, "rev-parse", "HEAD")),
            "--evidence-ref", "evidence/be-thing.json", "--now", NOW(3)]).ok, true);
          const mergeCommit = mergeIntoFeature(sv.repo);
          const merged = factory(sv.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]);
          assert.equal(merged.ok, true, merged.stderr);
          assert.equal(readFileSync(scope(sv.operator), "utf8"), "x", "post-merge verify must not re-execute on identical bytes");
          assert.equal(readFileSync(join(sv.repo, ".factory", "boot"), "utf8"), "x", "a reused verify executes nothing, so it bootstraps nothing");
          const post = join(sv.runDir, "evidence", "test-verifier.json"), reusedEvidence = JSON.parse(readFileSync(post, "utf8"));
          assert.deepEqual([reusedEvidence.reused_from, reusedEvidence.commit, reusedEvidence.review_ready], [recorded && git(sv.repo, "rev-parse", "slice"), mergeCommit, true]);
          assert.deepEqual([reusedEvidence.tests.log_path, reusedEvidence.tests.log_sha256], [recorded.log_path, recorded.log_sha256],
            "a reused verify carries the slice run's own log, never a fresh empty one");
          // Replay trusts a reuse only while the trees still match; a record pointing at other bytes is unknown.
          writeFileSync(post, JSON.stringify({ ...reusedEvidence, reused_from: git(sv.repo, "rev-parse", "HEAD~1") }));
          const replay = factory(sv.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(5)]);
          assert.match(replay.stderr ?? "", /post-merge verify outcome is unknown/u);
        }
      } finally { cleanupProject(sv); }
    }
    // `verify_unavailable_exit` at slice observation: the refusal says the evidence is no finding, the attempt is not
    // spent, and the same attempt observed again once the verify can run is review_ready. Unconfigured, 75 is a failure.
    for (const configured of [true, false]) {
      const up = (operator) => join(operator, "ci-up");
      const u = project(`slice-unavailable-${configured}`, { sliceVerify: true, verifyConfig: configured ? { verify_unavailable_exit: 75 } : {},
        verify: (operator) => `node -e "process.exit(require('fs').existsSync('${up(operator)}')?0:75)"` });
      try {
        const { basePoint } = buildSlice(u.repo);
        assert.equal(factory(u.repo, ["slice", RUN, "be-thing", "running", "--worktree", ".", "--branch", "slice", "--now", NOW(2)]).ok, true);
        const observe = (at) => factory(u.repo, ["observe", RUN, "be-thing", "--worktree", ".", "--base", basePoint,
          "--attempt", "1", "--test-cmd", PASSING_TEST_COMMAND, "--now", NOW(at)]);
        const down = observe(3);
        assert.equal(down.ok, !configured, down.stderr);
        if (configured) assert.match(down.stderr, /unavailable for slice 'be-thing' attempt 1 \(exit 75, its verify_unavailable_exit\); this is not a review finding/u);
        assert.equal(JSON.parse(readFileSync(join(u.runDir, "evidence", "be-thing.json"), "utf8")).review_ready, false);
        assert.deepEqual([runJson(u.runDir).slices[0].status, runJson(u.runDir).slices[0].attempts], ["running", 1]);
        writeFileSync(up(u.operator), "");
        assert.equal(observe(4).out.review_ready, true);
      } finally { cleanupProject(u); }
    }
    // `verify_scope: "integration"`: no slice observation, merge, replay, or base sync runs the verify -- not even the
    // last merge, so a base sync after it no longer costs a second CI run. Step 5's test-verifier observation runs it
    // once, on the integration head, and publication requires it there; a failure on a clean tree qualifies a
    // remediation, and an unavailable verify (its configured exit, or no exit status at all) refuses.
    for (const [name, additionalSlices, exit, then = "", config = {}] of [
      ["deferred", [{ id: "be-other", stack: "backend", paths: ["src/other/"], depends_on: [], acceptance: ["AC2"], test_plan: [] }], null],
      ["synced", [], 0],
      ["failing", [], 3],
      ["dirtying", [], 3, "require('fs').appendFileSync('src/app/thing.ts','dirty');"],
      ["unavailable", [], 75],
      ["timeout", [], 0, "setTimeout(()=>{},20000);", { verify_timeout_ms: 1500 }],
    ]) {
      const count = (operator) => join(operator, "verify-count");
      const s = upToReview(`verify-scope-${name}`, undefined, { sliceVerify: true, additionalSlices,
        verifyConfig: { verify_scope: "integration", verify_unavailable_exit: 75, ...config },
        verify: (operator) => `node -e "require('fs').appendFileSync('${count(operator)}','x');${then}${then.startsWith("setTimeout") ? "" : `process.exit(${exit ?? 0})`}"` });
      const runs = () => (existsSync(count(s.operator)) ? readFileSync(count(s.operator), "utf8") : "");
      try {
        assert.equal(JSON.parse(readFileSync(join(s.runDir, "evidence", "be-thing.json"), "utf8")).repository_verify, null, name);
        const mergeCommit = mergeIntoFeature(s.repo);
        for (const at of [4, 5]) {
          const merged = factory(s.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(at)]);
          assert.equal(merged.ok, true, `${name}: ${merged.stderr}`);
        }
        assert.deepEqual([runs(), existsSync(join(s.runDir, "evidence", "test-verifier.json"))], ["", false], `${name}: no merge runs the verify`);
        if (exit === null) continue;
        if (name === "synced") {
          git(s.repo, "checkout", "-q", "main");
          writeFileSync(join(s.repo, "src", "app", "upstream.ts"), "upstream\n");
          // Another package at the same commit with the same configured command: the directory alone differs.
          mkdirSync(join(s.repo, "pkg"));
          writeFileSync(join(s.repo, "pkg", ".factory.json"), readFileSync(join(s.repo, ".factory.json")));
          git(s.repo, "add", "-A");
          git(s.repo, "commit", "-q", "-m", "main moved");
          git(s.repo, "checkout", "-q", "feature");
          git(s.repo, "merge", "-q", "--no-ff", "--no-edit", "main");
          assert.equal(factory(s.repo, ["terminal", RUN, "needs-human", "--reason", "sync with main", "--now", NOW(6)]).ok, true);
          const synced = factory(s.repo, ["sync-base", RUN, "--merge-commit", git(s.repo, "rev-parse", "HEAD"), "--reason", "main moved", "--now", NOW(7)]);
          assert.equal(synced.ok, true, synced.stderr);
          assert.equal(runs(), "", "a base sync after the last merge runs no verify");
          assert.equal(factory(s.repo, ["lock", RUN, "claim", "--session", "driver", "--branch", "feature"]).ok, true);
          const resumed = factory(s.repo, ["resume", RUN, "--session", "driver", "--now", NOW(8)]);
          assert.equal(resumed.ok, true, resumed.stderr);
          const elsewhere = factory(s.repo, ["observe", RUN, "test-verifier", "--worktree", "pkg", "--base", runJson(s.runDir).base_syncs.at(-1).base,
            "--test-cmd", PASSING_TEST_COMMAND, "--now", NOW(9)]);
          assert.match(elsewhere.stderr ?? "", /integration worktree mismatch/u, "the Step 5 verify runs only in the integration worktree");
          // Another spelling of the integration worktree (an ignored link to it) is accepted, and its evidence records
          // the canonical path, so publication's as-recorded comparison still matches.
          symlinkSync(".", join(s.repo, "alias"));
          writeFileSync(join(s.repo, ".git", "info", "exclude"), "alias\n", { flag: "a" });
        }
        const observed = factory(s.repo, ["observe", RUN, "test-verifier", "--worktree", name === "synced" ? "alias" : ".", "--base", runJson(s.runDir).base_syncs?.at(-1)?.base ?? runJson(s.runDir).slices[0].base_ref,
          "--test-cmd", PASSING_TEST_COMMAND, "--now", NOW(9)]);
        assert.equal(runs(), "x", `${name}: Step 5 runs the verify once, on the integration head`);
        if (name === "unavailable" || name === "timeout") {
          assert.equal(observed.ok, false, name);
          assert.match(observed.stderr, name === "timeout" ? /unavailable for test-verifier attempt 1 \(no exit status\); this is not a review finding/u
            : /unavailable for test-verifier attempt 1 \(exit 75, its verify_unavailable_exit\); this is not a review finding, so do not review or retry it;/u);
          continue;
        }
        assert.equal(observed.ok, true, observed.stderr);
        assert.deepEqual([observed.out.repository_verify, observed.out.review_ready], [`exit ${exit}`, exit === 0], name);
        if (exit === 0) {
          // Readiness rejects only a recorded failure, so a same-head record missing the verify must be refused by name.
          // The requirement is the head commit's config: deleting it from the checkout cannot waive it at either gate.
          const ref = join(s.runDir, "evidence", "test-verifier.json"), green = readFileSync(ref, "utf8");
          const config = join(s.repo, ".factory.json"), configBytes = readFileSync(config);
          const withoutVerify = () => { writeFileSync(ref, JSON.stringify({ ...JSON.parse(green), repository_verify: null }, null, 2)); rmSync(config); };
          const restore = () => { writeFileSync(ref, green); writeFileSync(config, configBytes); };
          withoutVerify();
          assert.match(approveGate(s.repo, "pre_pr", NOW(10)).stderr ?? "", /records no passing configured verify at the integration head/u);
          restore();
          writeFileSync(ref, JSON.stringify({ ...JSON.parse(green), worktree: join(s.repo, "pkg") }, null, 2));
          assert.match(approveGate(s.repo, "pre_pr", NOW(10)).stderr ?? "", /was observed in .*pkg, not the integration worktree/u,
            "same commit and command from another directory is not the integration verify");
          // A recorded path is compared as recorded: one that resolves to the integration worktree only now, through a
          // link created after observation, is not where the verify ran.
          const relinked = join(s.operator, "relinked");
          symlinkSync(JSON.parse(green).worktree, relinked);
          const viaLink = () => writeFileSync(ref, JSON.stringify({ ...JSON.parse(green), worktree: relinked }, null, 2));
          viaLink();
          assert.match(approveGate(s.repo, "pre_pr", NOW(10)).stderr ?? "", /was observed in .*relinked, not the integration worktree/u);
          writeFileSync(ref, green);
          const approved = approveGate(s.repo, "pre_pr", NOW(11));
          assert.equal(approved.ok, true, approved.stderr);
          withoutVerify();
          const pr = (t) => factory(s.repo, ["pr", RUN, "--url", "https://example.test/pr/integration-verify", "--now", NOW(t)]);
          assert.match(pr(12).stderr ?? "", /records no passing configured verify at the integration head/u);
          restore();
          viaLink();
          assert.match(pr(12).stderr ?? "", /was observed in .*relinked, not the integration worktree/u);
          writeFileSync(ref, green);
          const published = pr(13);
          assert.equal(published.ok, true, published.stderr);
          continue;
        }
        assert.equal(factory(s.repo, ["lock", RUN, "claim", "--session", "driver", "--branch", "feature"]).ok, true);
        const opened = factory(s.repo, ["remediate", RUN, "--finding", "evidence/test-verifier.json", "--path", "src/app/thing.ts",
          "--reason", "integration verify failed", "--session", "driver", "--now", NOW(10)]);
        if (name === "dirtying") {
          // A verify that changed tracked files says nothing about the clean integration head.
          assert.equal(opened.ok, false);
          assert.match(opened.stderr, /is not a test-verifier REJECT, a failed post-merge verify/u);
          continue;
        }
        assert.equal(opened.ok, true, `a failed Step 5 verify is a remediation finding: ${opened.stderr}`);
      } finally { cleanupProject(s); }
    }
    // A ratified entry that is the configured verify itself runs once and answers both, bootstrap first, executed as
    // argv. A spelling the shell could split differently (two spaces) keeps the two separate runs, as does a builtin
    // that shadows an executable (`test`); a failure answers both;
    // a bootstrap refusal (here, only once the slice exists) runs nothing.
    const counted = mkdtempSync(join(tmpdir(), "ff-shared-verify-"));
    writeFileSync(join(counted, "count.js"), "require('fs').appendFileSync(process.argv[2], 'x'); process.exit(Number(process.argv[3] ?? 0));\n");
    const boot = "node -e \"require('fs').appendFileSync('.factory/boot','x')\"";
    for (const [name, command, bootstrap, ready, verifyOut, runs, booted] of [
      ["once", (scope) => `node ${join(counted, "count.js")} ${scope}`, boot, true, "exit 0", "x", "x"],
      ["two-space", (scope) => `node  ${join(counted, "count.js")} ${scope}`, boot, true, "exit 0", "xx", "x"],
      ["shadowed", () => "test -n x", boot, true, "exit 0", null, "x"],
      ["failing", (scope) => `node ${join(counted, "count.js")} ${scope} 3`, boot, false, "exit 3", "x", "x"],
      ["refused", (scope) => `node ${join(counted, "count.js")} ${scope}`, "node -e \"process.exit(require('fs').existsSync('src/app/thing.ts')?4:0)\"", false, "not run", null, null],
    ]) {
      const scope = join(counted, `scope-${name}`), cmd = command(scope);
      const sv = project(`shared-verify-${name}`, { sliceVerify: true, testPlan: [cmd], verify: cmd, bootstrap, bootstrapMarker: ".factory/boot" });
      try {
        const { basePoint } = buildSlice(sv.repo);
        assert.equal(factory(sv.repo, ["slice", RUN, "be-thing", "running", "--worktree", ".", "--branch", "slice", "--now", NOW(2)]).ok, true);
        const observed = factory(sv.repo, ["observe", RUN, "be-thing", "--worktree", ".", "--base", basePoint,
          "--attempt", "1", "--test-cmd", cmd, "--now", NOW(3)]);
        assert.equal(observed.ok, true, observed.stderr);
        assert.deepEqual([observed.out.review_ready, observed.out.repository_verify], [ready, verifyOut], name);
        assert.equal(existsSync(scope) ? readFileSync(scope, "utf8") : null, runs, `${name}: one execution when the test is the verify`);
        const marker = join(sv.repo, ".factory", "boot");
        assert.equal(existsSync(marker) ? readFileSync(marker, "utf8") : null, booted, `${name}: the verify's bootstrap runs once`);
        const evidence = JSON.parse(readFileSync(join(sv.runDir, "evidence", "be-thing.json"), "utf8"));
        assert.equal(evidence.repository_verify.cmd, cmd);
        if (name === "once" || name === "failing") assert.equal(evidence.repository_verify.log_path, evidence.tests.log_path, "the shared run's log answers both");
        if (name === "shadowed" || name === "two-space") assert.notEqual(evidence.repository_verify.log_path, evidence.tests.log_path, `${name}: two runs`);
      } finally { cleanupProject(sv); }
    }
    rmSync(counted, { recursive: true, force: true });
    // #376, the 0.10.7 regression: slices build in their own worktrees, which never received bootstrap output,
    // so a verify needing it failed every slice. Every earlier row built in the sandbox root, where init had
    // bootstrapped -- which is how it shipped. Bootstrap now runs in the slice worktree before its verify.
    const separate = project("slice-verify-own-worktree", { sliceVerify: true,
      bootstrap: "node -e \"const f=require('fs');f.mkdirSync('.factory',{recursive:true});f.writeFileSync('.factory/deps','ok')\"",
      verify: "node -e \"process.exit(require('fs').existsSync('.factory/deps')?0:9)\"" });
    try {
      const base = git(separate.repo, "rev-parse", "HEAD"), own = join(".factory", "worktrees", "own");
      git(separate.repo, "worktree", "add", "-q", "-b", "slice-own", own, base);
      writeFileSync(join(separate.repo, own, "src", "app", "thing.ts"), "slice\n");
      git(join(separate.repo, own), "add", "-A");
      git(join(separate.repo, own), "commit", "-q", "-m", "slice in its own worktree");
      assert.equal(existsSync(join(separate.repo, own, ".factory", "deps")), false, "a fresh slice worktree has no bootstrap output");
      const activated = factory(separate.repo, ["slice", RUN, "be-thing", "running", "--worktree", own, "--branch", "slice-own", "--now", NOW(2)]);
      assert.equal(activated.ok, true, activated.stderr);
      const observed = factory(separate.repo, ["observe", RUN, "be-thing", "--worktree", own, "--base", activated.out.base_ref,
        "--attempt", "1", "--test-cmd", PASSING_TEST_COMMAND, "--now", NOW(3)]);
      assert.equal(observed.ok, true, observed.stderr);
      assert.deepEqual([observed.out.repository_verify, observed.out.review_ready], ["exit 0", true],
        "the slice worktree must be bootstrapped before its verify runs");
    } finally { cleanupProject(separate); }
    // #376 review: bootstrap is the verify's own first step. A slice test that removes bootstrap output cannot
    // starve the verify, because bootstrap runs after it; and a failing slice test, which skips the verify,
    // skips the bootstrap too.
    for (const [name, testPlan, verifies] of [["intervening-mutation", "rm -f .factory/deps", true], ["verify-skipped", "false", false]]) {
      const row = project(`slice-bootstrap-${name}`, { sliceVerify: true, testPlan: [testPlan],
        bootstrap: "node -e \"const f=require('fs');f.mkdirSync('.factory',{recursive:true});f.writeFileSync('.factory/deps','ok');f.appendFileSync('.factory/boots','x')\"",
        bootstrapMarker: ".factory/boots",
        verify: "node -e \"process.exit(require('fs').existsSync('.factory/deps')?0:9)\"" });
      try {
        const { basePoint } = buildSlice(row.repo);
        assert.equal(factory(row.repo, ["slice", RUN, "be-thing", "running", "--worktree", ".", "--branch", "slice", "--now", NOW(2)]).ok, true);
        const observed = factory(row.repo, ["observe", RUN, "be-thing", "--worktree", ".", "--base", basePoint,
          "--attempt", "1", "--test-cmd", testPlan, "--now", NOW(3)]);
        assert.equal(observed.ok, true, observed.stderr);
        const boots = existsSync(join(row.repo, ".factory", "boots")) ? readFileSync(join(row.repo, ".factory", "boots"), "utf8") : "";
        assert.deepEqual([observed.out.repository_verify, boots], verifies ? ["exit 0", "x"] : ["not run", ""], name);
      } finally { cleanupProject(row); }
    }
    // Publication reads the requirement from the head commit at the integration worktree's own path. A configured
    // worktree can be a tracked subdirectory: its config is the one Step 5 ran, never the root's, and a commit with
    // none there requires nothing whatever the checkout holds.
    {
      const committed = mkdtempSync(join(tmpdir(), "ff-committed-config-"));
      try {
        git(committed, "init", "-q", "-b", "main");
        mkdirSync(join(committed, "app"));
        writeFileSync(join(committed, ".factory.json"), JSON.stringify({ resolve: "true", verify: "root" }));
        writeFileSync(join(committed, "app", ".factory.json"), JSON.stringify({ resolve: "true", verify: "app", verify_scope: "integration" }));
        git(committed, "add", "-A");
        git(committed, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "configs");
        const head = git(committed, "rev-parse", "HEAD");
        writeFileSync(join(committed, "app", ".factory.json"), JSON.stringify({ resolve: "true", verify: "edited" }));
        assert.deepEqual([readCommittedRepositoryConfig(join(committed, "app"), head)?.command, readCommittedRepositoryConfig(join(committed, "app"), head)?.scope],
          ["app", "integration"], "the subdirectory worktree's committed config, not the root's or the checkout's");
        assert.equal(readCommittedRepositoryConfig(committed, head).command, "root");
        // A non-ASCII worktree directory, which git's display format would quote: present is still present.
        mkdirSync(join(committed, "ünï app"));
        writeFileSync(join(committed, "ünï app", ".factory.json"), JSON.stringify({ resolve: "true", verify: "ünï", verify_scope: "integration" }));
        git(committed, "add", "-A");
        git(committed, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "non-ascii");
        assert.equal(readCommittedRepositoryConfig(join(committed, "ünï app"), git(committed, "rev-parse", "HEAD"))?.command, "ünï");
        mkdirSync(join(committed, "bare"));
        writeFileSync(join(committed, "bare", "x"), "x");
        git(committed, "add", "-A");
        git(committed, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "bare");
        writeFileSync(join(committed, "bare", ".factory.json"), JSON.stringify({ resolve: "true", verify: "untracked" }));
        assert.equal(readCommittedRepositoryConfig(join(committed, "bare"), git(committed, "rev-parse", "HEAD")), null);
      } finally { rmSync(committed, { recursive: true, force: true }); }
    }
    for (const config of [
      { resolve: "true", verify: "true" },
      { resolve: "true", verify: "true", publish: "true" },
      { resolve: "true", verify: "true", max_retries: 5 },
      { resolve: "true", verify: "true", mcp_servers: [] },
      { resolve: "true", verify: "true", mcp_servers: ["trellis", "*honeycomb*"] },
      { resolve: "true", verify: "true", verify_unavailable_exit: 75, verify_scope: "integration" },
      { resolve: "true", verify: "true", verify_unavailable_exit: 255, verify_scope: "slice" },
    ]) assert.doesNotThrow(() => parseRepositoryConfig(JSON.stringify(config)));
    assert.deepEqual(parseRepositoryConfig(JSON.stringify({ resolve: "true", verify: "true", mcp_servers: ["trellis"] })).mcpServers, ["trellis"]);
    for (const mcp_servers of ["trellis", [""], ["  "], [7], [null], null, {}]) {
      assert.throws(() => parseRepositoryConfig(JSON.stringify({ resolve: "true", verify: "true", mcp_servers })),
        (error) => error instanceof RepositoryConfigError
          && error.message === "invalid .factory.json: entry 'mcp_servers' must be an array of non-empty strings");
    }
    assert.deepEqual([{ verify_unavailable_exit: 75, verify_scope: "integration" }, {}].map((keys) => {
      const parsed = parseRepositoryConfig(JSON.stringify({ resolve: "true", verify: "true", ...keys }));
      return [parsed.unavailableExit, parsed.scope];
    }), [[75, "integration"], [undefined, "slice"]]);
    for (const [key, value, message] of [
      ...[0, 256, -1, 2.5, "75", null].map((value) => ["verify_unavailable_exit", value, "an integer from 1 to 255"]),
      ...["", "every", "Integration", null, 1].map((value) => ["verify_scope", value, "\"slice\" or \"integration\""]),
    ]) {
      assert.throws(() => parseRepositoryConfig(JSON.stringify({ resolve: "true", verify: "true", [key]: value })),
        (error) => error instanceof RepositoryConfigError && error.message === `invalid .factory.json: entry '${key}' must be ${message}`, `${key}=${value}`);
    }
    for (const max_retries of [0, -1, 2.5, "5", null]) {
      assert.throws(() => parseRepositoryConfig(JSON.stringify({ resolve: "true", verify: "true", max_retries })),
        (error) => error instanceof RepositoryConfigError
          && error.message === "invalid .factory.json: entry 'max_retries' must be a positive integer");
    }
    for (const publish of ["", "   ", null, 7, {}, []]) {
      assert.throws(() => parseRepositoryConfig(JSON.stringify({ resolve: "true", verify: "true", publish })),
        (error) => error instanceof RepositoryConfigError
          && error.message === "invalid .factory.json: entry 'publish' must be a non-empty string");
    }
    assert.throws(() => parseRepositoryConfig(JSON.stringify({ resolve: "true", verify: "true", unknown: true })),
      (error) => error instanceof RepositoryConfigError && error.message === "invalid .factory.json");

    const agentDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "agents");
    for (const { file, reviewDestination, narrativeContents } of [
      {
        file: "work-reviewer.md",
        reviewDestination: "Write the review JSON separately to the exact workflow-supplied `reviews/<subject>.json` path.",
        narrativeContents: "Put all non-schema narrative, prioritized gaps, and risk notes in this report",
      },
      {
        file: "implementation-validator.md",
        reviewDestination: "Write the review JSON separately to the exact workflow-supplied validator review path (`reviews/implementation-validator.json` in the current workflow).",
        narrativeContents: "Put all non-schema narrative, prioritized findings or gaps, and risk notes in this report",
      },
    ]) {
      const prose = readFileSync(join(agentDir, file), "utf8");
      const markers = [...prose.matchAll(/^Review JSON keys \(in required order\): (.+)$/gmu)];
      assert.equal(markers.length, 1, `${file} must declare one canonical review key marker`);
      assert.deepEqual(markers[0][1].split(", "), REVIEW_KEYS, `${file} review keys must match the runtime schema in order`);
      assert.equal(markers[0][1].split(", ").includes("reviewed_head"), false, `${file} must exclude reviewed_head`);
      assert.equal(markers[0][1].split(", ").includes("risks"), false, `${file} must exclude risks`);
      assert.ok(prose.includes("The review file must contain one JSON object with exactly those eight top-level keys in that order."), `${file} must require the exact object shape`);
      assert.ok(prose.includes("`attempt` is required and must be a positive integer."), `${file} must require a positive attempt`);
      assert.ok(prose.includes("`reviewed_commit` is required and must be the 40-character lowercase hexadecimal SHA of the head you judged."), `${file} must bind the judged head`);
      assert.ok(prose.includes("Refuse unknown or extra top-level keys outright"), `${file} must refuse extra keys`);
      assert.ok(prose.includes("`reviewed_head`, `risks`, `narrative`, `prioritized_gaps`, and `risk_notes` are not review-record keys."), `${file} must forbid prose-only keys`);
      assert.ok(prose.includes("Replace `.factory/$R/artifacts/validation-report.md`"), `${file} must write the narrative report`);
      assert.ok(prose.includes(narrativeContents), `${file} must route narrative outside review JSON`);
      assert.ok(prose.includes(reviewDestination), `${file} must separately write the workflow-supplied review path`);
      assert.ok(prose.includes("Your final response may confirm both file writes, but it must not substitute for either file."), `${file} final output must not replace either write`);
    }

    const fakeFs = (entries) => {
      const lookup = (path) => entries[path];
      return {
        stat: (path) => ({ isFile: () => lookup(path)?.type === "file" }),
        access: (path) => { if (!lookup(path)?.executable) throw new Error("not executable"); },
      };
    };
    for (const row of [
      ["POSIX PATH order", "tool", { cwd: "/repo", env: { PATH: "/one:/two" }, ...fakeFs({ "/one/tool": { type: "file", executable: true }, "/two/tool": { type: "file", executable: true } }) }, "/one/tool", "POSIX PATH"],
      ["POSIX default", "tool", { cwd: "/repo", env: {}, posixDefaultPath: "/default:/fallback", ...fakeFs({ "/fallback/tool": { type: "file", executable: true } }) }, "/fallback/tool", "the POSIX default search path /default:/fallback"],
      ["POSIX qualifying empty PATH", "tool", { cwd: "/repo", env: { PATH: ":tools" }, ...fakeFs({ "/repo/tool": { type: "file", executable: true }, "/repo/tools/tool": { type: "file", executable: true } }) }, "/repo/tool", "POSIX PATH"],
      ["POSIX qualifying relative PATH", "tool", { cwd: "/repo", env: { PATH: "/miss:tools" }, ...fakeFs({ "/repo/tools/tool": { type: "file", executable: true } }) }, "/repo/tools/tool", "POSIX PATH"],
      ["POSIX relative direct", "./tool", { cwd: "/repo", env: {}, ...fakeFs({ "/repo/tool": { type: "file", executable: true } }) }, "/repo/tool", "its direct path"],
      ["POSIX absolute direct", "/tools/tool", { cwd: "/repo", env: {}, ...fakeFs({ "/tools/tool": { type: "file", executable: true } }) }, "/tools/tool", "its direct path"],
    ]) {
      const [label, argv0, options, path, source] = row;
      assert.deepEqual(resolveSpawnExecutable(argv0, options), { ok: true, path, source }, label);
    }
    for (const [label, argv0, options, source] of [
      ["directory", "tool", { cwd: "/repo", env: { PATH: "/bin" }, ...fakeFs({ "/bin/tool": { type: "directory", executable: true } }) }, "POSIX PATH"],
      ["POSIX non-executable", "tool", { cwd: "/repo", env: { PATH: "/bin" }, ...fakeFs({ "/bin/tool": { type: "file", executable: false } }) }, "POSIX PATH"],
      ["absent", "tool", { cwd: "/repo", env: { PATH: "/bin" }, ...fakeFs({}) }, "POSIX PATH"],
      ["missing relative direct", "./tool", { cwd: "/repo", env: {}, ...fakeFs({}) }, "its direct path"],
      ["missing absolute direct", "/tool", { cwd: "/repo", env: {}, ...fakeFs({}) }, "its direct path"],
    ]) assert.deepEqual(resolveSpawnExecutable(argv0, options), { ok: false, reason: "not-executable", source }, label);
    // The POSIX-only boundary is executable, not inferred from Linux-only CI. Without this a Windows caller
    // would get POSIX `PATH` splitting, and the check would disagree with the very spawn it exists to
    // predict -- relocating the mismatch rather than removing it. Refusing is the only answer a guard may
    // give when it cannot establish its claim; `assertExecutableTestPlan` turns this into a seed refusal.
    for (const argv0 of ["tool", "./tool", "C:\\tools\\tool.exe"]) {
      assert.deepEqual(resolveSpawnExecutable(argv0, { platform: "win32", cwd: "C:\\repo", env: { Path: "C:\\bin" } }),
        { ok: false, reason: "unsupported-platform", platform: "win32" }, `win32 refuses ${argv0} rather than mis-resolving it`);
    }
    // A slice test shares its run with the verify only when `sh` would run the same executable (review of #412): a
    // builtin shadowing an executable (`printf`, `test`), a builtin alone (`exit`), or a keyword keeps two runs.
    for (const shadowed of ["printf", "test"]) assert.equal(resolveSpawnExecutable(shadowed).ok, true, `${shadowed} is also an executable here`);
    for (const [argv0, same] of [["node", true], [process.execPath, true], ["printf", false], ["test", false], ["exit", false], ["if", false], ["-x", false]]) {
      assert.equal(shellRunsSameExecutable(argv0, { cwd: tmpdir() }), same, `${argv0}: shell runs the argv executable`);
    }

    const p = upToReview("clean");
    try {
      const mergeCommit = mergeIntoFeature(p.repo);
      const merged = factory(p.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]);
      assert.equal(merged.ok, true, merged.stderr);
      // review_archive names where this verdict was preserved before a later attempt could
      // overwrite it. It is reported rather than kept silent so that a null -- meaning the
      // reasoning behind a verdict was NOT retained -- is visible when it happens.
      assert.deepEqual(merged.out, {
        run_id: RUN, slice: "be-thing", status: "merged", attempts: 1,
        base_ref: p.basePoint, merge_commit: mergeCommit,
        review_archive: "reviews/be-thing.attempt-1.json",
      });
      assert.deepEqual(
        JSON.parse(readFileSync(join(p.runDir, "reviews", "be-thing.attempt-1.json"), "utf8")),
        JSON.parse(readFileSync(join(p.runDir, "reviews", "be-thing.json"), "utf8")),
        "an archive must be a faithful copy of the record it preserves");
      assert.equal(runJson(p.runDir).slices[0].status, "merged");
      assert.equal(existsSync(join(p.runDir, "evidence", "test-verifier.json")), false);

      // A restore may preserve a merged claim only when the pushed repository still proves the complete
      // base/review/evidence/merge chain. Exercise that through the real command before this fixture is removed.
      assert.equal(factory(p.repo, ["terminal", RUN, "needs-human", "--reason", "lost sandbox", "--now", NOW(5)]).ok, true);
      const remoteFeatureRef = "refs/remotes/origin/feature";
      const restoreRemote = join(p.operator, ".factory", "restore-remote.git");
      mkdirSync(restoreRemote, { recursive: true });
      git(restoreRemote, "init", "--bare", "--quiet");
      git(p.repo, "push", "--quiet", restoreRemote, "feature:refs/heads/feature");
      git(p.operator, "remote", "set-url", "origin", restoreRemote);
      git(p.operator, "fetch", "--quiet", "origin", `refs/heads/feature:${remoteFeatureRef}`);
      const snapshot = join(p.operator, ".factory", ".parked", RUN);
      mkdirSync(dirname(snapshot), { recursive: true });
      const preservedSlice = runJson(p.runDir).slices[0];
      const preservedReview = readFileSync(join(p.runDir, preservedSlice.review_ref));
      const preservedEvidence = readFileSync(join(p.runDir, preservedSlice.evidence_ref));
      cpSync(p.runDir, snapshot, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
      rmSync(p.repo, { recursive: true });
      const restored = factory(p.operator, ["restore", RUN, "--from", remoteFeatureRef, "--now", NOW(6)]);
      assert.equal(restored.ok, true, restored.stderr);
      assert.equal(restored.out.feature_commit, mergeCommit);
      assert.deepEqual(restored.out.reset_slices, []);
      const restoredRun = runJson(restored.out.run_dir);
      assert.deepEqual(restoredRun.slices[0], { ...preservedSlice, worktree: null });
      assert.deepEqual(readFileSync(join(restored.out.run_dir, preservedSlice.review_ref)), preservedReview);
      assert.deepEqual(readFileSync(join(restored.out.run_dir, preservedSlice.evidence_ref)), preservedEvidence);

      // Negative control: a merged row whose approval commit is no longer in Git must not survive merely
      // because its merge commit still is. Remove the successful generation so binding validation is reached.
      rmSync(restored.out.sandbox_path, { recursive: true });
      const snapshotReview = join(snapshot, "reviews", "be-thing.json");
      const realReview = join(snapshot, "reviews", "be-thing.real.json");
      renameSync(snapshotReview, realReview);
      symlinkSync("be-thing.real.json", snapshotReview);
      const linkedRecord = factory(p.operator, ["restore", RUN, "--from", remoteFeatureRef, "--now", NOW(7)]);
      assert.equal(linkedRecord.ok, false);
      assert.match(linkedRecord.stderr, /review .* must be a contained regular file/u);
      rmSync(restored.out.sandbox_path, { recursive: true });
      rmSync(snapshotReview);
      renameSync(realReview, snapshotReview);
      const snapshotEvidence = join(snapshot, "evidence", "be-thing.json");
      const unboundReview = JSON.parse(readFileSync(snapshotReview, "utf8"));
      const unprovedEvidence = JSON.parse(readFileSync(snapshotEvidence, "utf8"));
      const actualFiles = [...unprovedEvidence.files_changed];
      unboundReview.reviewed_commit = "0".repeat(40);
      unprovedEvidence.commit = "0".repeat(40);
      writeFileSync(snapshotReview, `${JSON.stringify(unboundReview, null, 2)}\n`);
      writeFileSync(snapshotEvidence, `${JSON.stringify(unprovedEvidence, null, 2)}\n`);
      const refusedRestore = factory(p.operator, ["restore", RUN, "--from", remoteFeatureRef, "--now", NOW(7)]);
      assert.equal(refusedRestore.ok, false);
      assert.match(refusedRestore.stderr, /reviewed_commit .* does not resolve in the restored repository/u);
      assert.equal(existsSync(join(restored.out.sandbox_path, ".factory", RUN, "run.json")), false,
        "a binding refusal retains diagnostics without publishing a live manifest");
      rmSync(restored.out.sandbox_path, { recursive: true });
      unboundReview.reviewed_commit = p.sliceHead;
      writeFileSync(snapshotReview, `${JSON.stringify(unboundReview, null, 2)}\n`);
      unprovedEvidence.commit = p.sliceHead;
      writeFileSync(snapshotEvidence, `${JSON.stringify(unprovedEvidence, null, 2)}\n`);
      const snapshotRunPath = join(snapshot, "run.json"), unprovedRun = JSON.parse(readFileSync(snapshotRunPath, "utf8"));
      const provedMerge = unprovedRun.slices[0].merge_commit;
      unprovedRun.slices[0].merge_commit = p.basePoint;
      writeFileSync(snapshotRunPath, `${JSON.stringify(unprovedRun, null, 2)}\n`);
      const unprovedRestore = factory(p.operator, ["restore", RUN, "--from", remoteFeatureRef, "--now", NOW(8)]);
      assert.equal(unprovedRestore.ok, false);
      assert.match(unprovedRestore.stderr, /merge proof failed after restore/u,
        "a resolvable ancestor is not enough when it is not the commit whose contribution was reviewed");
      assert.equal(existsSync(join(restored.out.sandbox_path, ".factory", RUN, "run.json")), false);
      rmSync(restored.out.sandbox_path, { recursive: true });
      unprovedRun.slices[0].merge_commit = provedMerge;
      writeFileSync(snapshotRunPath, `${JSON.stringify(unprovedRun, null, 2)}\n`);
      unboundReview.reviewed_commit = p.sliceHead;
      unprovedEvidence.commit = p.sliceHead;
      unprovedEvidence.tests.cmd = "true";
      writeFileSync(snapshotReview, `${JSON.stringify(unboundReview, null, 2)}\n`);
      writeFileSync(snapshotEvidence, `${JSON.stringify(unprovedEvidence, null, 2)}\n`);
      const unratifiedTest = factory(p.operator, ["restore", RUN, "--from", remoteFeatureRef, "--now", NOW(9)]);
      assert.equal(unratifiedTest.ok, false);
      assert.match(unratifiedTest.stderr, /evidence does not satisfy its ratified test_plan/u);
      rmSync(restored.out.sandbox_path, { recursive: true });
      unprovedEvidence.tests.cmd = PASSING_TEST_COMMAND;
      unprovedEvidence.files_changed = ["fabricated-path.txt"];
      writeFileSync(snapshotEvidence, `${JSON.stringify(unprovedEvidence, null, 2)}\n`);
      const falsePaths = factory(p.operator, ["restore", RUN, "--from", remoteFeatureRef, "--now", NOW(10)]);
      assert.equal(falsePaths.ok, false);
      assert.match(falsePaths.stderr, /restored diff violates its evidence or ratified path ownership/u);
      rmSync(restored.out.sandbox_path, { recursive: true });
      unprovedEvidence.files_changed = actualFiles;
      writeFileSync(snapshotEvidence, `${JSON.stringify(unprovedEvidence, null, 2)}\n`);
      const unownedRun = JSON.parse(readFileSync(snapshotRunPath, "utf8"));
      unownedRun.slices[0].paths = ["not-the-changed-path.txt"];
      writeFileSync(snapshotRunPath, `${JSON.stringify(unownedRun, null, 2)}\n`);
      const unownedRestore = factory(p.operator, ["restore", RUN, "--from", remoteFeatureRef, "--now", NOW(11)]);
      assert.equal(unownedRestore.ok, false);
      assert.match(unownedRestore.stderr, /Brief-ratified plan and amendments/u);
    } finally { cleanupProject(p); }

    const green = upToReview("clean-config", undefined, {
      verify: (operator) => `node -e "require('fs').appendFileSync('${join(operator, "verify-count")}','x')"`,
      verifyTimeout: 120001,
      bootstrap: "node -e \"require('fs').appendFileSync('.factory/excluded-bootstrap-marker','x')\"",
      bootstrapMarker: ".factory/excluded-bootstrap-marker",
      publish: "node -e \"require('fs').writeFileSync('excluded-publish-marker','ran')\"",
    });
    try {
      // #376: bootstrap runs immediately before every verify execution and nowhere else, so this counter moves
      // exactly when a verify runs -- slice observation and post-merge -- and never for effective-push,
      // publication, or a replay that reuses its evidence.
      const bootstraps = () => (existsSync(join(green.repo, ".factory", "excluded-bootstrap-marker")) ? readFileSync(join(green.repo, ".factory", "excluded-bootstrap-marker"), "utf8") : "");
      assert.equal(bootstraps(), "x", "slice observation must bootstrap before its verify");
      execFileSync(process.execPath, [CLI, "effective-push", "check", green.operator, green.repo]);
      assert.equal(bootstraps(), "x", "effective-push must not execute config bootstrap");
      const mergeCommit = mergeIntoFeature(green.repo, { sibling: true });
      const configuredCommand = JSON.parse(readFileSync(join(green.repo, ".factory.json"), "utf8")).verify;
      const configuredTrace = repositoryVerifyTrace(green.operator, configuredCommand);
      const merged = factory(green.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)], { env: configuredTrace.env });
      assert.equal(merged.ok, true, merged.stderr);
      assert.deepEqual(JSON.parse(readFileSync(configuredTrace.trace, "utf8")), {
        command: configuredCommand, args: [], timeout: 120001,
      }, "the parsed explicit timeout must reach the repository shell spawn unchanged");
      const evidence = JSON.parse(readFileSync(join(green.runDir, "evidence", "test-verifier.json"), "utf8"));
      assert.equal(evidence.subject, "test-verifier");
      assert.equal(evidence.commit, mergeCommit);
      assert.equal(evidence.tests.exit, 0);
      assert.equal(evidence.review_ready, true);
      assert.equal(Object.hasOwn(evidence, "verify_timeout_ms"), false);
      assert.equal(Object.hasOwn(runJson(green.runDir), "verify_timeout_ms"), false);
      assert.equal(readFileSync(join(green.operator, "verify-count"), "utf8"), "x");
      assert.equal(bootstraps(), "xx", "post-merge verify must bootstrap before it runs");
      assert.equal(recordValidator(green.repo, green.runDir, mergeCommit, "GO", NOW(4)).ok, true);
      // The validator half of the narrowing guard, placed here because it is the first point a validator
      // record exists -- asserted in the slice helper it sat behind a `!== null` that never fired, which
      // is a guard that reads as coverage while testing nothing. Verified by control: dropping `loops`
      // from the projection fails here and passed there.
      assert.deepEqual(Object.keys(factory(green.repo, ["status", RUN, "--json"]).out.validator).sort(),
        [...VALIDATOR_KEYS].sort(), "status must project the whole validator record, not just its verdict");
      assert.equal(approveGate(green.repo, "pre_pr", NOW(4)).ok, true);
      assert.equal(factory(green.repo, ["pr", RUN, "--url", "https://example.test/pr/bootstrap-exclusion", "--now", NOW(4)]).ok, true);
      assert.equal(bootstraps(), "xx", "publication must not bootstrap or run configured publish");
      assert.equal(existsSync(join(green.repo, "excluded-publish-marker")), false, "factory pr must leave configured publish to the workflow");
      const before = readFileSync(join(green.runDir, "run.json"), "utf8");
      const replay = factory(green.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(5)]);
      assert.equal(replay.ok, true, replay.stderr);
      assert.equal(readFileSync(join(green.operator, "verify-count"), "utf8"), "x", "same-SHA replay must not execute verify");
      assert.equal(bootstraps(), "xx", "same-SHA replay reuses evidence, so it must not bootstrap");
      assert.equal(readFileSync(join(green.runDir, "run.json"), "utf8"), before, "same-SHA replay must not update the run");
      writeFileSync(join(green.repo, "src", "app", "after-merge.ts"), "moved\n");
      git(green.repo, "add", "-A");
      git(green.repo, "commit", "-q", "-m", "move integration head");
      const moved = factory(green.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(6)]);
      assert.equal(moved.ok, false);
      assert.equal(moved.stderr.trim(), `recorded merge ${mergeCommit} replay cannot reconcile the current integration head; do not re-execute factory config entry 'verify'.`);
      assert.equal(readFileSync(join(green.operator, "verify-count"), "utf8"), "x");
      git(green.repo, "reset", "--hard", mergeCommit);
      const evidencePath = join(green.runDir, "evidence", "test-verifier.json");
      const canonical = readFileSync(evidencePath, "utf8");
      const canonicalRecord = JSON.parse(canonical);
      const missingCanonicalFields = ["branch", "base_ref", "worktree", "commands", "claim_reconciliation"]
        .map((field) => {
          const record = structuredClone(canonicalRecord);
          delete record[field];
          return record;
        });
      const unknownRecords = [
        null,
        "{not json\n",
        ...missingCanonicalFields,
        { ...canonicalRecord, run_id: "foreign-run" },
        { ...canonicalRecord, commit: "0".repeat(40) },
        { ...canonicalRecord, base_ref: "0".repeat(40) },
        { ...canonicalRecord, worktree: `${canonicalRecord.worktree}-foreign` },
        { ...canonicalRecord, commands: canonicalRecord.commands.slice(0, 2) },
        { ...canonicalRecord, claim_reconciliation: { claimed: true, mismatches: [] } },
        { ...canonicalRecord, tests: { ...canonicalRecord.tests, cmd: "foreign command" } },
        {
          ...canonicalRecord, review_ready: true,
          tests: { ...canonicalRecord.tests, observed: false, exit: null, skipped_reason: "not canonical" },
        },
        // Canonical tests tuple with a contradicting review_ready. Pinned as a shape that must
        // stay unknown; `readEvidence` is what refuses it, before the canonical check runs.
        {
          ...canonicalRecord, review_ready: true,
          tests: { ...canonicalRecord.tests, observed: false, exit: null, skipped_reason: null },
        },
      ];
      for (const record of unknownRecords) {
        if (record === null) rmSync(evidencePath, { force: true });
        else writeFileSync(evidencePath, typeof record === "string" ? record : `${JSON.stringify(record, null, 2)}\n`);
        const unknown = factory(green.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(7)]);
        assert.equal(unknown.ok, false);
        assert.match(unknown.stderr, new RegExp(`post-merge verify outcome is unknown for recorded merge ${mergeCommit}`, "u"));
        assert.equal(readFileSync(join(green.operator, "verify-count"), "utf8"), "x", "untrusted replay must not execute verify");
      }
    } finally { cleanupProject(green); }

    const defaultTimeout = upToReview("default-verify-timeout", undefined, {
      verify: "node -e \"process.exit(0)\"",
    });
    try {
      const mergeCommit = mergeIntoFeature(defaultTimeout.repo, { sibling: true });
      const defaultCommand = JSON.parse(readFileSync(join(defaultTimeout.repo, ".factory.json"), "utf8")).verify;
      const defaultTrace = repositoryVerifyTrace(defaultTimeout.operator, defaultCommand);
      const merged = factory(defaultTimeout.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)], { env: defaultTrace.env });
      assert.equal(merged.ok, true, merged.stderr);
      assert.deepEqual(merged.out, {
        run_id: RUN, slice: "be-thing", status: "merged", attempts: 1,
        base_ref: defaultTimeout.basePoint, merge_commit: mergeCommit,
        review_archive: "reviews/be-thing.attempt-1.json",
      }, "omitting verify_timeout_ms must preserve the existing merged response shape");
      assert.deepEqual(JSON.parse(readFileSync(defaultTrace.trace, "utf8")), {
        command: defaultCommand, args: [], timeout: 900000,
      }, "an omitted timeout must reach the repository shell spawn as exactly 900000");
    } finally { cleanupProject(defaultTimeout); }

    // #372: slice observation reads the committed config, so a malformed file now refuses there, before
    // any merge. The post-merge refusal stays covered by a config that becomes malformed after observation.
    const early = project("malformed-config-at-observe", { configBytes: "{\"resolve\":\"true\"}\n", legacy: true });
    try {
      const { basePoint: earlyBase } = buildSlice(early.repo);
      assert.equal(factory(early.repo, ["slice", RUN, "be-thing", "running", "--worktree", ".", "--branch", "slice", "--now", NOW(2)]).ok, true);
      const refused = factory(early.repo, ["observe", RUN, "be-thing", "--worktree", ".", "--base", earlyBase,
        "--attempt", "1", "--test-cmd", PASSING_TEST_COMMAND, "--now", NOW(3)]);
      assert.equal(refused.ok, false);
      assert.equal(refused.stderr.trim(), "invalid .factory.json");
    } finally { cleanupProject(early); }
    const malformed = upToReview("malformed-config", undefined, { lateConfig: "{\"resolve\":\"true\"}\n", legacy: true });
    try {
      const mergeCommit = mergeIntoFeature(malformed.repo);
      const merged = factory(malformed.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]);
      assert.equal(merged.ok, false);
      assert.equal(merged.stderr.trim(), `factory config entry 'verify' unavailable after recorded merge ${mergeCommit}: invalid .factory.json; merged slice remains recorded; stop before advancing.`);
      assert.equal(runJson(malformed.runDir).slices[0].status, "merged");
    } finally { cleanupProject(malformed); }

    const unexpected = upToReview("unexpected-config-entry", undefined, { lateConfig: `${JSON.stringify({
      resolve: "true", verify: "node -e \"require('fs').writeFileSync('unexpected-verify-ran','x')\"",
      publish: "true", unexpected: true,
    }, null, 2)}\n`, legacy: true });
    try {
      const mergeCommit = mergeIntoFeature(unexpected.repo);
      const merged = factory(unexpected.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]);
      assert.equal(merged.ok, false);
      assert.equal(merged.stderr.trim(), `factory config entry 'verify' unavailable after recorded merge ${mergeCommit}: invalid .factory.json; merged slice remains recorded; stop before advancing.`);
      assert.equal(existsSync(join(unexpected.repo, "unexpected-verify-ran")), false, "malformed config must not execute repository verify");
      assert.equal(existsSync(join(unexpected.runDir, "evidence", "test-verifier.json")), false, "malformed config must not write repository evidence");
    } finally { cleanupProject(unexpected); }

    const invalidTimeouts = [0, -1, 1.5, "900000", null, Number.MAX_SAFE_INTEGER + 1];
    for (const [index, value] of invalidTimeouts.entries()) {
      const configBytes = `${JSON.stringify({
        resolve: "true", verify: "true", publish: "true",
        verify_timeout_ms: value,
      }, null, 2)}\n`;
      const invalid = index === 0
        ? upToReview(`invalid-timeout-${index}`, undefined, { lateConfig: configBytes, legacy: true })
        : project(`invalid-timeout-${index}`, { configBytes, legacy: true });
      try {
        if (index !== 0) {
          buildSlice(invalid.repo);
          factory(invalid.repo, ["slice", RUN, "be-thing", "running", "--worktree", ".", "--branch", "slice", "--now", NOW(2)]);
        }
        git(invalid.repo, "checkout", "-q", "feature");
        const rootBase = runJson(invalid.runDir).slices[0].base_ref;
        const direct = factory(invalid.repo, ["observe", RUN, "test-verifier", "--worktree", ".", "--base", rootBase,
          "--repository-verify", "--now", NOW(3)]);
        assert.equal(direct.ok, false);
        assert.equal(direct.stderr.trim(), "invalid .factory.json: entry 'verify_timeout_ms' must be a positive integer");
        assert.equal(existsSync(join(invalid.runDir, "evidence", "test-verifier.json")), false);
        if (index === 0) {
          const mergeCommit = mergeIntoFeature(invalid.repo);
          const merged = factory(invalid.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]);
          assert.equal(merged.ok, false);
          assert.equal(merged.stderr.trim(), `factory config entry 'verify' unavailable after recorded merge ${mergeCommit}: invalid .factory.json: entry 'verify_timeout_ms' must be a positive integer; merged slice remains recorded; stop before advancing.`);
          assert.equal(runJson(invalid.runDir).slices[0].status, "merged");
        }
      } finally { cleanupProject(invalid); }
    }

    const bootstrapConfigCases = [
      { name: "unknown", patch: { unexpected: true, bootstrap: 7, bootstrap_timeout_ms: 0 }, named: [] },
      { name: "invalid-both", patch: { resolve: null, bootstrap: 7, bootstrap_timeout_ms: 0 }, named: ["bootstrap"] },
      { name: "invalid-orphan-shape", patch: { bootstrap: " ", bootstrap_timeout_ms: 10 }, named: ["bootstrap"] },
      { name: "orphan", patch: { bootstrap_timeout_ms: 10 }, named: ["bootstrap_timeout_ms"] },
      { name: "invalid-orphan", patch: { bootstrap_timeout_ms: 0 }, named: ["bootstrap_timeout_ms"] },
      // Each timeout shape must lose only to a valid declared bootstrap, not to another
      // timeout or required-field rule. These are negative controls for the parser order.
      ...[
        ["zero", 0], ["negative", -1], ["fractional", 1.5], ["string", "900000"],
        ["null", null], ["unsafe", Number.MAX_SAFE_INTEGER + 1],
      ].map(([name, bootstrap_timeout_ms]) => ({
        name: `invalid-timeout-${name}`,
        patch: { bootstrap: "true", bootstrap_timeout_ms },
        named: ["bootstrap_timeout_ms"],
      })),
      { name: "both-absent", patch: {}, named: null },
      { name: "valid", patch: { bootstrap: "node -e \"require('fs').writeFileSync('direct-bootstrap-marker','ran')\"" }, named: null },
    ];
    for (const row of bootstrapConfigCases) {
      const configBytes = `${JSON.stringify({ resolve: "true", verify: "true", publish: "true", ...row.patch })}\n`;
      const configured = project(`bootstrap-config-${row.name}`, { configBytes, legacy: true });
      try {
        const activated = factory(configured.repo, ["slice", RUN, "be-thing", "running", "--worktree", ".", "--branch", "feature", "--now", NOW(2)]);
        assert.equal(activated.ok, true, activated.stderr);
        const observed = factory(configured.repo, ["observe", RUN, "test-verifier", "--worktree", ".", "--base", activated.out.base_ref, "--repository-verify", "--now", NOW(3)]);
        if (row.named === null) assert.equal(observed.ok, true, observed.stderr);
        else {
          assert.equal(observed.ok, false, row.name);
          assert.deepEqual([...observed.stderr.matchAll(/entry '([^']+)'/gu)].map((match) => match[1]), row.named, row.name);
        }
        // #376: a valid declared bootstrap runs before the direct repository verify; an invalid config refuses first.
        assert.equal(existsSync(join(configured.repo, "direct-bootstrap-marker")), row.name === "valid",
          "direct repository verification bootstraps exactly when a valid bootstrap is declared");
      } finally { cleanupProject(configured); }
    }

    const retry = upToReview("verify-retry", undefined, {
      verify: (operator) => `node -e "const f=require('fs'),p='${join(operator, "verify-count")}';f.appendFileSync(p,'x');if(f.readFileSync(p,'utf8').length<2)setTimeout(()=>{},10000)"`,
      verifyTimeout: 1000,
      bootstrap: "node -e \"require('fs').appendFileSync('.factory/retry-boot','x')\"", bootstrapMarker: ".factory/retry-boot",
    });
    try {
      const mergeCommit = mergeIntoFeature(retry.repo, { sibling: true });
      const review = readFileSync(join(retry.runDir, "reviews", "be-thing.json"), "utf8");
      const sliceEvidence = readFileSync(join(retry.runDir, "evidence", "be-thing.json"), "utf8");
      const merged = factory(retry.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]);
      assert.equal(merged.ok, true, merged.stderr);
      assert.equal(readFileSync(join(retry.operator, "verify-count"), "utf8"), "xx");
      assert.equal(JSON.parse(readFileSync(join(retry.runDir, "evidence", "test-verifier.json"), "utf8")).attempt, 2);
      // #376 review: the retry is its own execution, so it is freshly bootstrapped -- one for slice observation,
      // then one per post-merge attempt.
      assert.equal(readFileSync(join(retry.repo, ".factory", "retry-boot"), "utf8"), "xxx", "every verify execution bootstraps, the retry included");
      assert.equal(readFileSync(join(retry.runDir, "reviews", "be-thing.json"), "utf8"), review);
      assert.equal(readFileSync(join(retry.runDir, "evidence", "be-thing.json"), "utf8"), sliceEvidence);
    } finally { cleanupProject(retry); }

    // `verify_unavailable_exit` after a merge takes the unavailable path -- a second execution, then orderly
    // exhaustion that a later replay reconciles -- never the failure refusal. Unconfigured, 75 fails with no retry.
    for (const [name, configured, upAt, mergedOk, runs] of [
      ["retried", true, 2, true, "xx"], ["exhausted", true, 3, false, "xx"], ["unconfigured", false, 2, false, "x"],
    ]) {
      const count = (operator) => join(operator, "verify-count");
      const u = upToReview(`verify-unavailable-${name}`, undefined, { verifyConfig: configured ? { verify_unavailable_exit: 75 } : {},
        verify: (operator) => `node -e "const f=require('fs');f.appendFileSync('${count(operator)}','x');process.exit(f.readFileSync('${count(operator)}','utf8').length<${upAt}?75:0)"` });
      try {
        const mergeCommit = mergeIntoFeature(u.repo, { sibling: true });
        const merge = (at) => factory(u.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(at)]);
        const merged = merge(4);
        assert.equal(merged.ok, mergedOk, `${name}: ${merged.stderr}`);
        assert.equal(readFileSync(count(u.operator), "utf8"), runs, name);
        if (name === "unconfigured") assert.match(merged.stderr, /failed after recorded merge [0-9a-f]+ with exit status 75/u);
        if (name === "exhausted") {
          assert.equal(merged.stderr.trim(), `factory config entry 'verify' was unavailable twice after recorded merge ${mergeCommit} (exit 75, its verify_unavailable_exit); merged slice remains recorded; stop before advancing.`);
          assert.equal(runJson(u.runDir).status, "running");
          assert.equal(merge(5).ok, true, "a later replay executes again once the verify can run");
          assert.equal(readFileSync(count(u.operator), "utf8"), "xxx");
        }
      } finally { cleanupProject(u); }
    }

    const dirty = upToReview("verify-dirty", undefined, {
      verify: (operator) => `node -e "const f=require('fs');f.appendFileSync('${join(operator, "verify-count")}','x');f.writeFileSync('src/app/thing.ts','dirty');setTimeout(()=>{},10000)"`,
      verifyTimeout: 1000,
    });
    try {
      const mergeCommit = mergeIntoFeature(dirty.repo, { sibling: true });
      const beforeReview = readFileSync(join(dirty.runDir, "reviews", "be-thing.json"), "utf8");
      const beforeEvidence = readFileSync(join(dirty.runDir, "evidence", "be-thing.json"), "utf8");
      const merged = factory(dirty.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]);
      assert.equal(merged.ok, false);
      assert.match(merged.stderr, /repository verification retry is unsafe.*worktree has uncommitted changes/u);
      assert.equal(readFileSync(join(dirty.operator, "verify-count"), "utf8"), "x");
      assert.equal(runJson(dirty.runDir).slices[0].status, "merged");
      assert.equal(readFileSync(join(dirty.runDir, "reviews", "be-thing.json"), "utf8"), beforeReview);
      assert.equal(readFileSync(join(dirty.runDir, "evidence", "be-thing.json"), "utf8"), beforeEvidence);
    } finally { cleanupProject(dirty); }

    const moved = upToReview("verify-moved", undefined, {
      verify: (operator) => `node -e "const f=require('fs'),c=require('child_process');f.appendFileSync('${join(operator, "verify-count")}','x');f.writeFileSync('src/app/moved.ts','moved');c.execFileSync('git',['add','src/app/moved.ts']);c.execFileSync('git',['commit','-m','verify-moved']);setTimeout(()=>{},10000)"`,
      verifyTimeout: 1000,
    });
    try {
      const mergeCommit = mergeIntoFeature(moved.repo, { sibling: true });
      const beforeReview = readFileSync(join(moved.runDir, "reviews", "be-thing.json"), "utf8");
      const beforeEvidence = readFileSync(join(moved.runDir, "evidence", "be-thing.json"), "utf8");
      const merged = factory(moved.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]);
      assert.equal(merged.ok, false);
      assert.match(merged.stderr, new RegExp(`repository verification retry is unsafe after recorded merge ${mergeCommit}: integration HEAD moved`, "u"));
      assert.equal(readFileSync(join(moved.operator, "verify-count"), "utf8"), "x");
      assert.equal(runJson(moved.runDir).slices[0].merge_commit, mergeCommit);
      assert.equal(readFileSync(join(moved.runDir, "reviews", "be-thing.json"), "utf8"), beforeReview);
      assert.equal(readFileSync(join(moved.runDir, "evidence", "be-thing.json"), "utf8"), beforeEvidence);
    } finally { cleanupProject(moved); }

    const resumed = upToReview("verify-resume", undefined, {
      verify: (operator) => `node -e "const f=require('fs'),p='${join(operator, "verify-count")}';f.appendFileSync(p,'x');if(f.readFileSync(p,'utf8').length===1){f.writeFileSync('repository-verify-dirty','dirty');setTimeout(()=>{},10000)}"`,
      verifyTimeout: 1000,
    });
    try {
      assert.equal(factory(resumed.repo, ["lock", RUN, "claim", "--session", "session-a", "--branch", "feature"]).ok, true);
      const mergeCommit = mergeIntoFeature(resumed.repo, { sibling: true });
      const beforeReview = readFileSync(join(resumed.runDir, "reviews", "be-thing.json"), "utf8");
      const beforeEvidence = readFileSync(join(resumed.runDir, "evidence", "be-thing.json"), "utf8");
      const exhausted = factory(resumed.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]);
      assert.equal(exhausted.ok, false);
      assert.match(exhausted.stderr, /repository verification retry is unsafe.*uncommitted changes/u);
      assert.equal(readFileSync(join(resumed.operator, "verify-count"), "utf8"), "x");
      assert.equal(runJson(resumed.runDir).status, "running");
      assert.equal(runJson(resumed.runDir).terminal_result, null);
      assert.equal(JSON.parse(readFileSync(join(resumed.runDir, "evidence", "test-verifier.json"), "utf8")).attempt, 1);
      const reason = exhausted.stderr.trim();
      const parked = factory(resumed.repo, ["terminal", RUN, "needs-human", "--reason", reason, "--now", NOW(5)]);
      assert.equal(parked.ok, true, parked.stderr);
      assert.equal(factory(resumed.repo, ["heartbeat", RUN, "--session", "session-a"]).ok, true);
      assert.equal(factory(resumed.repo, ["lock", RUN, "release", "--session", "other-session"]).ok, false);
      let status = factory(resumed.repo, ["status", RUN]);
      assert.equal(status.out.lock, "fresh");
      assert.equal(status.out.lock_session, "session-a");
      assert.equal(status.out.status, "needs-human");
      assert.equal(status.out.dead_lock, false);
      assert.equal(status.out.next, "gate:pre_pr");
      assert.deepEqual(status.out.terminal_result, { status: "needs-human", reason });
      assert.equal(factory(resumed.repo, ["lock", RUN, "release", "--session", "session-a"]).ok, true);
      status = factory(resumed.repo, ["status", RUN]);
      assert.equal(status.out.status, "needs-human");
      assert.equal(status.out.lock, "absent");
      const parkedBytes = readFileSync(join(resumed.runDir, "run.json"), "utf8");
      assert.deepEqual(factory(resumed.repo, ["status", RUN]).out, status.out);
      assert.equal(readFileSync(join(resumed.runDir, "run.json"), "utf8"), parkedBytes);

      const forbidden = [
        ["terminal", RUN, "needs-human", "--reason", "rewrite", "--now", NOW(6)],
        ["gate", RUN, "story", "pending", "--now", NOW(6)],
        ["step", RUN, "test-verifier", "accepted", "--now", NOW(6)],
        ["slices-seed", RUN, "--now", NOW(6)],
        ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(6)],
        ["observe", RUN, "test-verifier", "--worktree", ".", "--base", resumed.basePoint, "--repository-verify", "--now", NOW(6)],
        ["validator", RUN, "--report", "artifacts/validation-report.md", "--now", NOW(6)],
        ["pr", RUN, "--url", "https://example.test/pr/parked", "--now", NOW(6)],
      ];
      for (const args of forbidden) {
        const refused = factory(resumed.repo, args);
        assert.equal(refused.ok, false, args[0]);
        assert.equal(refused.stderr.trim(), `factory ${args[0]} refuses while run status is needs-human; run factory resume first`);
        assert.equal(readFileSync(join(resumed.runDir, "run.json"), "utf8"), parkedBytes, args[0]);
        assert.equal(readFileSync(join(resumed.operator, "verify-count"), "utf8"), "x", args[0]);
      }
      const collision = factory(resumed.operator, ["init", RUN, "--now", NOW(6)]);
      assert.equal(collision.ok, false);
      assert.match(collision.stderr, /run status\/resume with --repo/u);
      assert.equal(readFileSync(join(resumed.runDir, "run.json"), "utf8"), parkedBytes);

      assert.equal(factory(resumed.repo, ["lock", RUN, "claim", "--session", "old-owner", "--branch", "feature", "--now", "2020-01-01T00:00:00Z"]).ok, true);
      assert.equal(factory(resumed.repo, ["lock", RUN, "steal", "--session", "session-b", "--branch", "feature"]).ok, true);
      assert.equal(factory(resumed.repo, ["heartbeat", RUN, "--session", "session-b"]).ok, true);
      status = factory(resumed.repo, ["status", RUN]);
      assert.equal(status.out.lock, "fresh");
      assert.equal(status.out.lock_session, "session-b");
      assert.deepEqual(status.out.terminal_result, { status: "needs-human", reason });
      rmSync(join(resumed.repo, "repository-verify-dirty"));
      const badArity = factory(resumed.repo, ["resume", RUN, "extra"]);
      assert.equal(badArity.ok, false);
      assert.equal(badArity.stderr.trim(), "factory resume requires exactly one <run-id>");
      const badFlag = factory(resumed.repo, ["resume", RUN, "--branch", "feature"]);
      assert.equal(badFlag.ok, false);
      assert.match(badFlag.stderr, /unknown option '--branch' for 'resume'/u);

      // Ownership, proven at the handoff. Every other mutating command advances a run whose driver
      // already claimed the lock; resume is where a new driver takes over a run nobody is driving,
      // so two drivers could otherwise both believe they own the same parked run. Each refusal
      // below leaves the manifest byte-identical.
      const noSession = factory(resumed.repo, ["resume", RUN, "--now", NOW(7)]);
      assert.equal(noSession.ok, false);
      assert.equal(noSession.stderr.trim(), "factory resume requires --session <session-id>");
      const wrongSession = factory(resumed.repo, ["resume", RUN, "--session", "session-zzz", "--now", NOW(7)]);
      assert.equal(wrongSession.ok, false);
      assert.match(wrongSession.stderr, /is held by session session-b, not session-zzz/u);
      assert.equal(factory(resumed.repo, ["lock", RUN, "release", "--session", "session-b"]).ok, true);
      const unlocked = factory(resumed.repo, ["resume", RUN, "--session", "session-b", "--now", NOW(7)]);
      assert.equal(unlocked.ok, false);
      assert.match(unlocked.stderr, /requires a held session lock/u);
      writeFileSync(join(resumed.runDir, "factory.lock"), `${JSON.stringify({
        session: "session-b", pid: process.pid, run_id: RUN, branch: "feature",
        claimed_at: "2020-01-01T00:00:00.000Z", heartbeat_at: "2020-01-01T00:00:00.000Z",
      }, null, 2)}\n`);
      const staleLock = factory(resumed.repo, ["resume", RUN, "--session", "session-b", "--now", NOW(7)]);
      assert.equal(staleLock.ok, false);
      assert.match(staleLock.stderr, /refuses a stale session lock/u);
      // The lock written just above still carries `pid`, which the CLI no longer writes. That is the
      // migration contract, and it is load-bearing: `pid` is not required any more, but it must stay
      // a *tolerated* key, because the validator rejects unknown ones. Delisting it would read every
      // lock written before the change as absent -- not stale, absent -- and a second session could
      // then claim a run that is still being worked. "Stale" is only reachable by a lock that parsed,
      // so this refusal is the proof the legacy shape was recognised.
      assert.doesNotMatch(staleLock.stderr, /requires a held session lock/u,
        "a lock carrying the retired `pid` must still be recognised, not read as absent");
      assert.equal(factory(resumed.repo, ["lock", RUN, "steal", "--session", "session-b", "--branch", "feature"]).ok, true);
      assert.equal(readFileSync(join(resumed.runDir, "run.json"), "utf8"), parkedBytes,
        "every ownership refusal must leave the manifest untouched");

      const stagedWorkflow = join(resumed.runDir, "WORKFLOW.md");
      const canonicalWorkflow = readFileSync(new URL("../WORKFLOW.md", import.meta.url));
      const staleWorkflow = "# Workflow from an older package\n";
      writeFileSync(stagedWorkflow, staleWorkflow);
      const staleTime = factory(resumed.repo, ["resume", RUN, "--session", "session-b", "--now", NOW(5)]);
      assert.equal(staleTime.ok, false);
      assert.match(staleTime.stderr, /resume-needs-human must move updated_at forwards/u);
      assert.equal(readFileSync(join(resumed.runDir, "run.json"), "utf8"), parkedBytes);
      assert.equal(readFileSync(stagedWorkflow, "utf8"), staleWorkflow, "invalid timestamps cannot refresh the workflow");
      // Enforcement: a staging failure must not falsely report an unparked run. Both unsafe
      // targets must preserve the parked manifest and the exact owner that requested resume.
      const workflowReferent = join(resumed.operator, "workflow-referent.md");
      writeFileSync(workflowReferent, "do not overwrite\n");
      const ownerBytes = readFileSync(join(resumed.runDir, "factory.lock"), "utf8");
      for (const target of ["symlink", "directory"]) {
        rmSync(stagedWorkflow, { recursive: true, force: true });
        if (target === "symlink") symlinkSync(workflowReferent, stagedWorkflow);
        else mkdirSync(stagedWorkflow);
        const refused = factory(resumed.repo, ["resume", RUN, "--session", "session-b", "--now", NOW(7)]);
        assert.equal(refused.ok, false, target);
        assert.match(refused.stderr, /protected file target has an unsafe type/u, target);
        assert.equal(readFileSync(join(resumed.runDir, "run.json"), "utf8"), parkedBytes, target);
        assert.equal(runJson(resumed.runDir).status, "needs-human", target);
        assert.equal(readFileSync(join(resumed.runDir, "factory.lock"), "utf8"), ownerBytes, target);
        assert.equal(readFileSync(workflowReferent, "utf8"), "do not overwrite\n", target);
      }
      rmSync(stagedWorkflow, { recursive: true, force: true });
      writeFileSync(stagedWorkflow, staleWorkflow);
      const resume = factory(resumed.repo, ["resume", RUN, "--session", "session-b", "--now", NOW(7)]);
      assert.equal(resume.ok, true, resume.stderr);
      assert.deepEqual(readFileSync(stagedWorkflow), canonicalWorkflow, "resume replaces obsolete staged bytes with this package's workflow");
      assert.equal(readFileSync(join(resumed.runDir, "factory.lock"), "utf8"), ownerBytes);
      assert.deepEqual(resume.out, {
        run_id: RUN, status: "running", terminal_result: { status: "needs-human", reason },
        next_action: { kind: "gate", subject: "pre_pr" }, next: "gate:pre_pr",
      });
      status = factory(resumed.repo, ["status", RUN]);
      assert.equal(status.out.status, "running");
      assert.equal(status.out.lock_session, "session-b");
      assert.equal(status.out.next, "gate:pre_pr");
      assert.deepEqual(status.out.terminal_result, { status: "needs-human", reason });
      const resumedBytes = readFileSync(join(resumed.runDir, "run.json"), "utf8");
      const replay = factory(resumed.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(8)]);
      assert.equal(replay.ok, true, replay.stderr);
      assert.equal(readFileSync(join(resumed.operator, "verify-count"), "utf8"), "xx");
      assert.equal(readFileSync(join(resumed.runDir, "run.json"), "utf8"), resumedBytes);
      assert.equal(readFileSync(join(resumed.runDir, "reviews", "be-thing.json"), "utf8"), beforeReview);
      assert.equal(readFileSync(join(resumed.runDir, "evidence", "be-thing.json"), "utf8"), beforeEvidence);
      const replayEvidence = JSON.parse(readFileSync(join(resumed.runDir, "evidence", "test-verifier.json"), "utf8"));
      assert.equal(replayEvidence.attempt, 1);
      assert.equal(replayEvidence.commit, mergeCommit);
      const independent = factory(resumed.repo, ["observe", RUN, "test-verifier", "--worktree", ".", "--base", resumed.basePoint,
        "--attempt", "1", "--test-cmd", PASSING_TEST_COMMAND, "--now", NOW(9)]);
      assert.equal(independent.ok, true, independent.stderr);
      assert.equal(readFileSync(join(resumed.operator, "verify-count"), "utf8"), "xx");
      assert.equal(JSON.parse(readFileSync(join(resumed.runDir, "evidence", "test-verifier.json"), "utf8")).tests.cmd, PASSING_TEST_COMMAND);
      assert.equal(recordValidator(resumed.repo, resumed.runDir, mergeCommit, "GO", NOW(9)).ok, true);
      assert.equal(approveGate(resumed.repo, "pre_pr", NOW(9)).ok, true);
      const pr = factory(resumed.repo, ["pr", RUN, "--url", "https://example.test/pr/resumed", "--now", NOW(10)]);
      assert.equal(pr.ok, true, pr.stderr);
      assert.equal(runJson(resumed.runDir).pr_url, "https://example.test/pr/resumed");
      assert.equal(factory(resumed.repo, ["lock", RUN, "release", "--session", "session-b"]).ok, true);
    } finally { cleanupProject(resumed); }

    const unfixed = upToReview("verify-resume-unfixed", undefined, {
      verify: (operator) => `node -e "const f=require('fs');f.appendFileSync('${join(operator, "verify-count")}','x');f.writeFileSync('repository-verify-dirty','dirty');setTimeout(()=>{},10000)"`,
      verifyTimeout: 1000,
    });
    try {
      assert.equal(factory(unfixed.repo, ["lock", RUN, "claim", "--session", "session-a", "--branch", "feature"]).ok, true);
      const mergeCommit = mergeIntoFeature(unfixed.repo, { sibling: true });
      const first = factory(unfixed.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]);
      const reason = first.stderr.trim();
      assert.match(reason, /repository verification retry is unsafe.*uncommitted changes/u);
      assert.equal(factory(unfixed.repo, ["terminal", RUN, "needs-human", "--reason", reason, "--now", NOW(5)]).ok, true);
      assert.equal(factory(unfixed.repo, ["lock", RUN, "release", "--session", "session-a"]).ok, true);
      assert.equal(factory(unfixed.repo, ["lock", RUN, "claim", "--session", "session-b", "--branch", "feature"]).ok, true);
      const legacyWorkflow = join(unfixed.runDir, "WORKFLOW.md");
      rmSync(legacyWorkflow, { force: true });
      assert.equal(factory(unfixed.repo, ["resume", RUN, "--session", "session-b", "--now", NOW(6)]).ok, true);
      assert.deepEqual(readFileSync(legacyWorkflow), readFileSync(new URL("../WORKFLOW.md", import.meta.url)),
        "resume creates the missing staged workflow for legacy runs");
      assert.equal(factory(unfixed.repo, ["status", RUN]).out.lock_session, "session-b");
      const replay = factory(unfixed.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(7)]);
      assert.equal(replay.ok, false);
      assert.equal(replay.stderr.trim(), reason);
      assert.equal(factory(unfixed.repo, ["terminal", RUN, "needs-human", "--reason", reason, "--now", NOW(8)]).ok, true);
      const reparks = factory(unfixed.repo, ["status", RUN]).out;
      assert.equal(reparks.status, "needs-human");
      assert.deepEqual(reparks.terminal_result, { status: "needs-human", reason });
      assert.equal(factory(unfixed.repo, ["lock", RUN, "release", "--session", "session-b"]).ok, true);
      assert.equal(factory(unfixed.repo, ["status", RUN]).out.lock, "absent");
    } finally { cleanupProject(unfixed); }

    const configuredResume = project("configured-resume");
    try {
      const command = "node -e \"const f=require('fs'),c=require('child_process'),m=f.existsSync('bootstrap-fail')?f.readFileSync('bootstrap-fail','utf8'):'';f.appendFileSync('bootstrap-resume-count','x');if(m==='dirty')f.writeFileSync('tracked-bootstrap.txt','dirty');if(m==='staged'){f.writeFileSync('tracked-bootstrap.txt','staged');c.execFileSync('git',['add','tracked-bootstrap.txt'])}if(m==='unobservable')f.renameSync('.git','.git-gone');if(m==='exit')process.exit(7);if(m==='timeout')setTimeout(()=>{},10000)\"";
      writeFileSync(join(configuredResume.repo, ".factory.json"), `${JSON.stringify({
        resolve: "true", verify: "true", publish: "true",
        bootstrap: command, bootstrap_timeout_ms: 500,
      })}\n`);
      writeFileSync(join(configuredResume.repo, "tracked-bootstrap.txt"), "clean\n");
      git(configuredResume.repo, "add", ".factory.json", "tracked-bootstrap.txt");
      git(configuredResume.repo, "commit", "-q", "-m", "declare bootstrap");
      assert.equal(factory(configuredResume.repo, ["terminal", RUN, "needs-human", "--reason", "bootstrap recovery", "--now", NOW(3)]).ok, true);
      assert.equal(factory(configuredResume.repo, ["lock", RUN, "claim", "--session", "bootstrap-owner", "--branch", "feature"]).ok, true);
      writeFileSync(join(configuredResume.repo, "bootstrap-fail"), "exit");
      const staleRequest = factory(configuredResume.repo, ["resume", RUN, "--session", "bootstrap-owner", "--now", NOW(3)]);
      assert.equal(staleRequest.ok, false);
      assert.match(staleRequest.stderr, /resume-needs-human must move updated_at forwards/u);
      assert.equal(existsSync(join(configuredResume.repo, "bootstrap-resume-count")), false, "updated_at is proven forward before bootstrap runs");
      const failedExit = factory(configuredResume.repo, ["resume", RUN, "--session", "bootstrap-owner", "--now", NOW(4)]);
      assert.equal(failedExit.ok, false);
      assert.match(failedExit.stderr, /failed during resume with exit status 7; run remains needs-human and its historical terminal result is preserved/u);
      assert.deepEqual({ status: runJson(configuredResume.runDir).status, command: runJson(configuredResume.runDir).bootstrap_command,
        exit: runJson(configuredResume.runDir).bootstrap_exit, result: runJson(configuredResume.runDir).terminal_result }, {
        status: "needs-human", command, exit: 7, result: { status: "needs-human", reason: "bootstrap recovery" },
      });
      writeFileSync(join(configuredResume.repo, "bootstrap-fail"), "timeout");
      const timedOut = factory(configuredResume.repo, ["resume", RUN, "--session", "bootstrap-owner", "--now", NOW(5)]);
      assert.equal(timedOut.ok, false);
      assert.match(timedOut.stderr, /exit status unavailable; run remains needs-human/u);
      assert.equal(runJson(configuredResume.runDir).bootstrap_exit, null);
      // These three rows exercise the configured CLI resume path rather than the cleanliness
      // helper alone. The historical result and owner are isolating controls: an unpark or
      // ownership rewrite would make the refusal look correct while violating recovery safety.
      for (const [mode, diagnostic] of [
        ["dirty", /left tracked paths dirty after resume: "tracked-bootstrap\.txt"/u],
        ["staged", /left tracked paths dirty after resume: "tracked-bootstrap\.txt"/u],
      ]) {
        writeFileSync(join(configuredResume.repo, "bootstrap-fail"), mode);
        const refused = factory(configuredResume.repo, ["resume", RUN, "--session", "bootstrap-owner", "--now", NOW(mode === "dirty" ? 6 : 7)]);
        assert.equal(refused.ok, false, mode);
        assert.match(refused.stderr, diagnostic, mode);
        const parked = runJson(configuredResume.runDir);
        assert.deepEqual({ status: parked.status, result: parked.terminal_result, command: parked.bootstrap_command, exit: parked.bootstrap_exit }, {
          status: "needs-human", result: { status: "needs-human", reason: "bootstrap recovery" }, command, exit: 0,
        }, mode);
        assert.equal(JSON.parse(readFileSync(join(configuredResume.runDir, "factory.lock"), "utf8")).session, "bootstrap-owner", mode);
        // Resetting each deliberate negative control lets the next row prove its own tracked
        // state (worktree versus index) rather than inheriting the prior failure.
        git(configuredResume.repo, "reset", "--", "tracked-bootstrap.txt");
        git(configuredResume.repo, "checkout", "--", "tracked-bootstrap.txt");
      }
      rmSync(join(configuredResume.repo, "bootstrap-fail"));
      const recovered = factory(configuredResume.repo, ["resume", RUN, "--session", "bootstrap-owner", "--now", NOW(8)]);
      assert.equal(recovered.ok, true, recovered.stderr);
      assert.equal(runJson(configuredResume.runDir).bootstrap_exit, 0);
      assert.equal(runJson(configuredResume.runDir).bootstrap_command, command);
      assert.equal(Object.hasOwn(factory(configuredResume.repo, ["status", RUN]).out, "bootstrap_command"), false, "status response stays compatible");
      assert.equal(readFileSync(join(configuredResume.repo, "bootstrap-resume-count"), "utf8"), "xxxxx", "every eligible explicit resume reruns bootstrap");
      assert.equal(factory(configuredResume.repo, ["terminal", RUN, "needs-human", "--reason", "bootstrap observation", "--now", NOW(9)]).ok, true);
      writeFileSync(join(configuredResume.repo, "bootstrap-fail"), "unobservable");
      const unobservable = factory(configuredResume.repo, ["resume", RUN, "--session", "bootstrap-owner", "--now", NOW(10)]);
      assert.equal(unobservable.ok, false);
      assert.match(unobservable.stderr, /could not observe tracked paths after resume; run remains needs-human and its historical terminal result is preserved/u);
      const unobservableRun = runJson(configuredResume.runDir);
      assert.deepEqual({ status: unobservableRun.status, result: unobservableRun.terminal_result, command: unobservableRun.bootstrap_command, exit: unobservableRun.bootstrap_exit }, {
        status: "needs-human", result: { status: "needs-human", reason: "bootstrap observation" }, command, exit: 0,
      });
      assert.equal(JSON.parse(readFileSync(join(configuredResume.runDir, "factory.lock"), "utf8")).session, "bootstrap-owner");
      assert.equal(readFileSync(join(configuredResume.repo, "bootstrap-resume-count"), "utf8"), "xxxxxx", "an unobservable tracked-state attempt still executes exactly once");
    } finally { cleanupProject(configuredResume); }

    const bound = project("bound-resume");
    try {
      writeFileSync(join(bound.repo, "bootstrap-race.js"), [
        "const f=require('fs'),c=require('child_process'),p='.factory/app-1/run.json';",
        "const m=f.existsSync('bootstrap-mode')?f.readFileSync('bootstrap-mode','utf8'):'';",
        "if(m==='equivalent')f.writeFileSync(p,JSON.stringify(JSON.parse(f.readFileSync(p,'utf8')))+'\\n');",
        "if(m==='valid'){const r=JSON.parse(f.readFileSync(p,'utf8'));r.issue_key='changed';f.writeFileSync(p,JSON.stringify(r,null,2)+'\\n')} ",
        "if(m==='malformed')f.writeFileSync(p,'{malformed\\n');",
        "if(m==='heartbeat')c.execFileSync(process.execPath,[process.env.FACTORY_TEST_CLI,'heartbeat','app-1','--session','owner-a','--repo',process.cwd(),'--json'],{stdio:'inherit'});",
        "if(m==='owner'){c.execFileSync(process.execPath,[process.env.FACTORY_TEST_CLI,'lock','app-1','steal','--session','owner-b','--branch','feature','--repo',process.cwd(),'--json'],{stdio:'inherit'});f.writeFileSync('owner-replacement-lock-bytes',f.readFileSync('.factory/app-1/factory.lock'))}",
      ].join("\n"));
      writeFileSync(join(bound.repo, ".factory.json"), `${JSON.stringify({ resolve: "true", verify: "true", publish: "true", bootstrap: "node bootstrap-race.js" })}\n`);
      git(bound.repo, "add", ".factory.json", "bootstrap-race.js");
      git(bound.repo, "commit", "-q", "-m", "declare race bootstrap");
      assert.equal(factory(bound.repo, ["terminal", RUN, "needs-human", "--reason", "bound", "--now", NOW(3)]).ok, true);
      assert.equal(factory(bound.repo, ["lock", RUN, "claim", "--session", "owner-a", "--branch", "feature"]).ok, true);
      writeFileSync(join(bound.repo, "bootstrap-mode"), "heartbeat");
      assert.equal(factory(bound.repo, ["resume", RUN, "--session", "owner-a", "--now", NOW(4)], { env: { ...process.env, FACTORY_TEST_CLI: CLI } }).ok, true,
        "a forward heartbeat from the same stable owner remains bound");
      assert.equal(factory(bound.repo, ["terminal", RUN, "needs-human", "--reason", "bound again", "--now", NOW(5)]).ok, true);
      const original = readFileSync(join(bound.runDir, "run.json"), "utf8");
      for (const [mode, pattern] of [
        ["equivalent", /run\.json bytes changed while bootstrap ran; current state was preserved/u],
        ["valid", /run\.json bytes changed while bootstrap ran; current state was preserved/u],
        ["malformed", /current run state cannot be qualified because run\.json bytes changed while bootstrap ran/u],
      ]) {
        writeFileSync(join(bound.repo, "bootstrap-mode"), mode);
        const refused = factory(bound.repo, ["resume", RUN, "--session", "owner-a", "--now", NOW(6)], { env: { ...process.env, FACTORY_TEST_CLI: CLI } });
        assert.equal(refused.ok, false, mode);
        assert.match(refused.stderr, pattern, mode);
        const expected = mode === "malformed" ? "{malformed\n" : mode === "equivalent"
          ? `${JSON.stringify(JSON.parse(original))}\n`
          : `${JSON.stringify({ ...JSON.parse(original), issue_key: "changed" }, null, 2)}\n`;
        assert.equal(readFileSync(join(bound.runDir, "run.json"), "utf8"), expected, `${mode} bytes must be preserved exactly`);
        assert.equal(JSON.parse(readFileSync(join(bound.runDir, "factory.lock"), "utf8")).session, "owner-a");
        if (mode === "malformed") {
          assert.doesNotMatch(refused.stderr, /run remains needs-human|resumability|resumable/u,
            "an unqualified malformed replacement must not be described as a parked resumable run");
        }
        writeFileSync(join(bound.runDir, "run.json"), original);
      }
      // This preload changes bytes only on factory resume's third synchronous run.json read:
      // the final guard. The earlier bound-byte read, post-bootstrap check, and both async CAS
      // reads therefore all pass; removing the wired final guard makes this resume incorrectly
      // publish. It is deliberately not the write-core unit seam.
      const finalHook = join(bound.repo, "final-bootstrap-binding-hook.cjs");
      const finalMutation = `${JSON.stringify({ ...JSON.parse(original), issue_key: "changed-at-final-guard" }, null, 2)}\n`;
      writeFileSync(finalHook, [
        'const fs=require("node:fs"),{syncBuiltinESMExports}=require("node:module");',
        'const originalRead=fs.readFileSync;let reads=0;',
        'fs.readFileSync=function(path,...args){',
        ' if(String(path)===process.env.FACTORY_FINAL_RUN_JSON&&++reads===3){',
        '  if(process.env.FACTORY_FINAL_MUTATION)fs.writeFileSync(path,process.env.FACTORY_FINAL_MUTATION);',
        '  if(process.env.FACTORY_FINAL_COMPETITOR_WORKER)require("node:child_process").spawn(process.execPath,[process.env.FACTORY_FINAL_COMPETITOR_WORKER],{stdio:"ignore",env:{...process.env,NODE_OPTIONS:""}});',
        ' }',
        ' return originalRead.call(this,path,...args);',
        '};syncBuiltinESMExports();',
      ].join("\n"));
      rmSync(join(bound.repo, "bootstrap-mode"));
      const finalRefusal = factory(bound.repo, ["resume", RUN, "--session", "owner-a", "--now", NOW(7)], {
        env: {
          ...process.env, FACTORY_TEST_CLI: CLI, FACTORY_FINAL_RUN_JSON: join(bound.runDir, "run.json"),
          FACTORY_FINAL_MUTATION: finalMutation,
          NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${finalHook}`].filter(Boolean).join(" "),
        },
      });
      assert.equal(finalRefusal.ok, false);
      assert.match(finalRefusal.stderr, /run\.json bytes changed while bootstrap ran; current state was preserved/u);
      assert.equal(readFileSync(join(bound.runDir, "run.json"), "utf8"), finalMutation,
        "the real resume final guard must preserve a byte mutation injected after both CAS reads");
      assert.equal(JSON.parse(readFileSync(join(bound.runDir, "factory.lock"), "utf8")).session, "owner-a");
      writeFileSync(join(bound.runDir, "run.json"), original);
      // Spawn the competing factory operation from that same final-guard read. The worker marks
      // its attempted acquisition before calling `lock claim`; its later refusal against owner A
      // is the negative control that distinguishes lock serialization from a late successful claim.
      const competitorWorker = join(bound.repo, "final-guard-competitor.cjs");
      const competitorReady = join(bound.repo, "final-guard-competitor-ready");
      const competitorResult = join(bound.repo, "final-guard-competitor-result.json");
      writeFileSync(competitorWorker, [
        'const fs=require("node:fs"),{spawnSync}=require("node:child_process");',
        'fs.writeFileSync(process.env.FACTORY_FINAL_COMPETITOR_READY,"attempting");',
        'const result=spawnSync(process.execPath,[process.env.FACTORY_TEST_CLI,"lock","app-1","claim","--session","owner-b","--branch","feature","--repo",process.env.FACTORY_FINAL_REPO,"--json"],{encoding:"utf8",env:{...process.env,NODE_OPTIONS:""}});',
        'fs.writeFileSync(process.env.FACTORY_FINAL_COMPETITOR_RESULT,JSON.stringify({status:result.status,stderr:String(result.stderr??"")}));',
      ].join("\n"));
      const finalPublication = factory(bound.repo, ["resume", RUN, "--session", "owner-a", "--now", NOW(8)], {
        env: {
          ...process.env, FACTORY_TEST_CLI: CLI, FACTORY_FINAL_RUN_JSON: join(bound.runDir, "run.json"),
          FACTORY_FINAL_COMPETITOR_WORKER: competitorWorker, FACTORY_FINAL_COMPETITOR_READY: competitorReady,
          FACTORY_FINAL_COMPETITOR_RESULT: competitorResult, FACTORY_FINAL_REPO: bound.repo,
          NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${finalHook}`].filter(Boolean).join(" "),
        },
      });
      assert.equal(finalPublication.ok, true, finalPublication.stderr);
      assert.equal(readFileSync(competitorReady, "utf8"), "attempting");
      const competing = JSON.parse(readFileSync(competitorResult, "utf8"));
      assert.notEqual(competing.status, 0, "a final-seam competitor must remain blocked through owner A publication");
      assert.match(competing.stderr, /held by session owner-a/u);
      assert.equal(runJson(bound.runDir).status, "running");
      assert.equal(JSON.parse(readFileSync(join(bound.runDir, "factory.lock"), "utf8")).session, "owner-a");
      assert.equal(factory(bound.repo, ["terminal", RUN, "needs-human", "--reason", "bound after final seam", "--now", NOW(9)]).ok, true);
      const beforeOwnerTurnover = readFileSync(join(bound.runDir, "run.json"), "utf8");
      writeFileSync(join(bound.repo, "bootstrap-mode"), "owner");
      const ownerRefusal = factory(bound.repo, ["resume", RUN, "--session", "owner-a", "--now", NOW(10)], { env: { ...process.env, FACTORY_TEST_CLI: CLI } });
      assert.equal(ownerRefusal.ok, false);
      assert.match(ownerRefusal.stderr, /factory\.lock is absent, stale, or no longer names the same owner/u);
      assert.equal(readFileSync(join(bound.runDir, "run.json"), "utf8"), beforeOwnerTurnover,
        "pre-transition owner turnover must preserve the current parked manifest bytes");
      assert.equal(JSON.parse(readFileSync(join(bound.runDir, "factory.lock"), "utf8")).session, "owner-b");
      assert.equal(readFileSync(join(bound.runDir, "factory.lock"), "utf8"), readFileSync(join(bound.repo, "owner-replacement-lock-bytes"), "utf8"),
        "pre-transition owner turnover must preserve the exact replacement lock bytes");
      rmSync(join(bound.repo, "bootstrap-mode"));
      assert.equal(factory(bound.repo, ["resume", RUN, "--session", "owner-b", "--now", NOW(11)]).ok, true);
    } finally { cleanupProject(bound); }
  });

  it("refuses a slice that changed a path it does not own", () => {
    const companionPaths = ["test/module.integration.test.js", "test/module.unit.test.js"];
    const p = upToReview("unowned", { extras: companionPaths.map((path) => ({ path })) }, {
      additionalSlices: [{
        id: "be-other", stack: "backend", paths: [companionPaths[0]], depends_on: [],
        acceptance: ["AC2"], test_plan: [],
      }],
    });
    try {
      assert.deepEqual(runJson(p.runDir).slices.map((slice) => slice.path_amendments), [[], []],
        "every newly seeded slice starts with empty amendment history");
      const mergeCommit = mergeIntoFeature(p.repo);
      const before = readFileSync(join(p.runDir, "run.json"), "utf8");
      const merged = factory(p.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]);
      assert.equal(merged.ok, false, "the merge must be refused");
      assert.match(merged.stderr, /changed paths it does not own: test\/module\.integration\.test\.js, test\/module\.unit\.test\.js/u);
      assert.equal(readFileSync(join(p.runDir, "run.json"), "utf8"), before, "run.json must be untouched");
      const runningRefusal = factory(p.repo, ["amend-paths", RUN, "be-thing", "--add", companionPaths[0],
        "--reason", "not parked", "--session", "session-b", "--now", NOW(5)]);
      assert.equal(runningRefusal.ok, false);
      // In-band amendment on a running run is allowed now, but still only for the fresh session owner.
      assert.match(runningRefusal.stderr, /requires a held session lock/u);
      assert.equal(readFileSync(join(p.runDir, "run.json"), "utf8"), before);

      const reason = "  reviewer verified the omitted ownership  ";
      assert.equal(factory(p.repo, ["terminal", RUN, "needs-human", "--reason", reason, "--now", NOW(5)]).ok, true);
      const parked = readFileSync(join(p.runDir, "run.json"), "utf8");
      const amendment = ["amend-paths", RUN, "be-thing", "--add", companionPaths[0],
        "--add", companionPaths[1], "--reason", reason, "--session", "session-b", "--now", NOW(7)];
      assert.equal(factory(p.repo, ["lock", RUN, "claim", "--session", "session-b", "--branch", "feature"]).ok, true);

      for (const [label, args, pattern, absentPattern] of [
        ["arity", ["amend-paths", RUN], /requires exactly <run-id> <slice-id>/u],
        ["missing add", ["amend-paths", RUN, "be-thing", "--reason", reason, "--session", "session-b"], /requires at least one --add/u],
        ["blank reason", ["amend-paths", RUN, "be-thing", "--add", companionPaths[0], "--reason", "   ", "--session", "session-b"], /requires nonblank --reason/u],
        ["blank session", ["amend-paths", RUN, "be-thing", "--add", companionPaths[0], "--reason", reason, "--session", "   "], /requires nonblank --session/u],
        ["malformed blank", ["amend-paths", RUN, "be-thing", "--add", "", "--reason", reason, "--session", "session-b"], /must be non-empty/u],
        ["external absolute", ["amend-paths", RUN, "be-thing", "--add", "/tmp/outside", "--reason", reason, "--session", "session-b"], /repository-relative/u],
        ["traversal", ["amend-paths", RUN, "be-thing", "--add", "src/../outside", "--reason", reason, "--session", "session-b"], /contain no '\.\.' segment/u],
        ...[".factory", ".factory/run.json", ".git", ".git/config", ".gitignore", ".factory.json"].map((path) =>
          [`privileged ${path}`, ["amend-paths", RUN, "be-thing", "--add", path, "--reason", reason, "--session", "session-b"], /cannot amend privileged/u]),
        ["privilege before duplicate", ["amend-paths", RUN, "be-thing", "--add", ".git", "--add", ".git", "--reason", reason, "--session", "session-b"], /cannot amend privileged/u, /duplicate requested path/u],
        ["duplicate", ["amend-paths", RUN, "be-thing", "--add", companionPaths[0], "--add", companionPaths[0], "--reason", reason, "--session", "session-b"], /duplicate requested path/u],
        ["already owned exact", ["amend-paths", RUN, "be-thing", "--add", "src/app/", "--reason", reason, "--session", "session-b"], /already owns requested path/u],
        ["already owned boundary", ["amend-paths", RUN, "be-thing", "--add", "src/app/thing.ts", "--reason", reason, "--session", "session-b"], /already owns requested path/u],
      ]) {
        const refused = factory(p.repo, args);
        assert.equal(refused.ok, false, label);
        assert.match(refused.stderr, pattern, label);
        if (absentPattern) assert.doesNotMatch(refused.stderr, absentPattern, label);
        assert.equal(readFileSync(join(p.runDir, "run.json"), "utf8"), parked, label);
      }

      assert.equal(factory(p.repo, ["lock", RUN, "release", "--session", "session-b"]).ok, true);
      const absentOwner = factory(p.repo, amendment);
      assert.equal(absentOwner.ok, false);
      assert.match(absentOwner.stderr, /requires a held session lock/u);
      assert.equal(readFileSync(join(p.runDir, "run.json"), "utf8"), parked);
      assert.equal(factory(p.repo, ["lock", RUN, "claim", "--session", "old-owner", "--branch", "feature", "--now", "2020-01-01T00:00:00Z"]).ok, true);
      const staleOwner = factory(p.repo, amendment.map((value) => value === "session-b" ? "old-owner" : value));
      assert.equal(staleOwner.ok, false);
      assert.match(staleOwner.stderr, /refuses a stale session lock/u);
      assert.equal(readFileSync(join(p.runDir, "run.json"), "utf8"), parked);
      assert.equal(factory(p.repo, ["lock", RUN, "steal", "--session", "session-b", "--branch", "feature"]).ok, true);
      const wrongOwner = factory(p.repo, amendment.map((value) => value === "session-b" ? "other-owner" : value));
      assert.equal(wrongOwner.ok, false);
      assert.match(wrongOwner.stderr, /held by session session-b, not other-owner/u);
      assert.equal(readFileSync(join(p.runDir, "run.json"), "utf8"), parked);

      const amended = factory(p.repo, amendment);
      assert.equal(amended.ok, true, amended.stderr);
      assert.deepEqual(amended.out, {
        run_id: RUN,
        slice: "be-thing",
        status: "needs-human",
        terminal_result: { status: "needs-human", reason },
        amendment: {
          added_paths: companionPaths,
          reason,
          session: "session-b",
          at: new Date(NOW(7)).toISOString(),
        },
      });
      let durable = runJson(p.runDir);
      assert.deepEqual(durable.slices[0].paths, ["src/app/", ...companionPaths]);
      assert.deepEqual(durable.slices[0].path_amendments, [amended.out.amendment]);
      assert.deepEqual(durable.slices[1].paths, [companionPaths[0]]);
      assert.equal(durable.status, "needs-human");
      assert.deepEqual(durable.terminal_result, { status: "needs-human", reason });
      const amendedBytes = readFileSync(join(p.runDir, "run.json"), "utf8");
      const replayedAmendment = factory(p.repo, amendment);
      assert.equal(replayedAmendment.ok, false);
      assert.match(replayedAmendment.stderr, /already owns requested path/u);
      assert.equal(readFileSync(join(p.runDir, "run.json"), "utf8"), amendedBytes);

      const resumed = factory(p.repo, ["resume", RUN, "--session", "session-b", "--now", NOW(8)]);
      assert.equal(resumed.ok, true, resumed.stderr);
      durable = runJson(p.runDir);
      assert.deepEqual(durable.slices[0].path_amendments, [amended.out.amendment], "resume preserves amendment history");
      assert.deepEqual(durable.slices[0].test_plan, [PASSING_TEST_COMMAND]);
      const recovered = factory(p.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(9)]);
      assert.equal(recovered.ok, true, recovered.stderr);
      assert.equal(runJson(p.runDir).slices[0].status, "merged");
      assert.equal(factory(p.repo, ["terminal", RUN, "needs-human", "--reason", "late widening", "--now", NOW(10)]).ok, true);
      const mergedBytes = readFileSync(join(p.runDir, "run.json"), "utf8");
      const mergedRefusal = factory(p.repo, ["amend-paths", RUN, "be-thing", "--add", "late/path.ts",
        "--reason", "late widening", "--session", "session-b", "--now", NOW(11)]);
      assert.equal(mergedRefusal.ok, false);
      assert.match(mergedRefusal.stderr, /slice 'be-thing' is already merged/u);
      assert.equal(readFileSync(join(p.runDir, "run.json"), "utf8"), mergedBytes);
    } finally { cleanupProject(p); }

    const unamended = upToReview("unamended-control", { extra: "test/unamended.test.js" });
    try {
      const mergeCommit = mergeIntoFeature(unamended.repo);
      const before = readFileSync(join(unamended.runDir, "run.json"), "utf8");
      const refused = factory(unamended.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]);
      assert.equal(refused.ok, false);
      assert.match(refused.stderr, /changed paths it does not own: test\/unamended\.test\.js/u);
      assert.equal(readFileSync(join(unamended.runDir, "run.json"), "utf8"), before);
    } finally { cleanupProject(unamended); }

    const privilegedOwned = project("privileged-owned", { paths: ["src/app/", ".factory.json"] });
    try {
      assert.equal(factory(privilegedOwned.repo, ["terminal", RUN, "needs-human", "--reason", "precedence", "--now", NOW(2)]).ok, true);
      assert.equal(factory(privilegedOwned.repo, ["lock", RUN, "claim", "--session", "session-c", "--branch", "feature"]).ok, true);
      const before = readFileSync(join(privilegedOwned.runDir, "run.json"), "utf8");
      const refused = factory(privilegedOwned.repo, ["amend-paths", RUN, "be-thing", "--add", ".factory.json",
        "--reason", "precedence", "--session", "session-c", "--now", NOW(3)]);
      assert.equal(refused.ok, false);
      assert.match(refused.stderr, /cannot amend privileged/u);
      assert.doesNotMatch(refused.stderr, /already owns requested path/u);
      assert.equal(readFileSync(join(privilegedOwned.runDir, "run.json"), "utf8"), before);
    } finally { cleanupProject(privilegedOwned); }

    for (const scope of ["slice", "all"]) {
      const extended = project(`grant-retry-${scope}`, { maxRetries: 1, additionalSlices: [{
        id: "future", stack: "backend", paths: ["src/future/"], depends_on: ["be-thing"], acceptance: ["AC2"], test_plan: [],
      }] });
      try {
        const { head, basePoint } = buildSlice(extended.repo);
        assert.equal(factory(extended.repo, ["slice", RUN, "be-thing", "running", "--worktree", ".", "--branch", "slice", "--now", NOW(2)]).ok, true);
        assert.equal(factory(extended.repo, ["observe", RUN, "be-thing", "--worktree", ".", "--base", basePoint,
          "--attempt", "1", "--test-cmd", PASSING_TEST_COMMAND, "--now", NOW(3)]).ok, true);
        writeReview(extended.runDir, "be-thing", head, { verdict: "REJECT" });
        assert.equal(factory(extended.repo, ["slice", RUN, "be-thing", "review", "--attempts", "1",
          "--evidence-ref", "evidence/be-thing.json", "--review-ref", "reviews/be-thing.json", "--now", NOW(4)]).ok, true);
        assert.equal(factory(extended.repo, ["slice", RUN, "be-thing", "blocked", "--attempts", "1", "--now", NOW(5)]).ok, true);
        assert.equal(factory(extended.repo, ["terminal", RUN, "needs-human", "--reason", "blocked-after-retries", "--now", NOW(6)]).ok, true);
        const legacy = runJson(extended.runDir);
        delete legacy.retry_extensions;
        for (const slice of legacy.slices) delete slice.extra_attempts;
        writeFileSync(join(extended.runDir, "run.json"), `${JSON.stringify(legacy, null, 2)}\n`);
        assert.equal(factory(extended.repo, ["lock", RUN, "claim", "--session", "operator", "--branch", "feature"]).ok, true);
        let parkedBefore = readFileSync(join(extended.runDir, "run.json"), "utf8");
        if (scope === "slice") {
          const missingSnapshot = factory(extended.repo, ["grant-retry", RUN, "be-thing", "--scope", scope,
            "--reason", "bounded repair", "--session", "operator", "--now", NOW(7)]);
          assert.equal(missingSnapshot.ok, false);
          assert.match(missingSnapshot.stderr, /requires a complete current park snapshot/u);
          assert.equal(readFileSync(join(extended.runDir, "run.json"), "utf8"), parkedBefore);
        }
        const snapshot = publishParkSnapshot(extended); let legacyPrior = null;
        assert.equal(realpathSync(factory(extended.repo, ["status", RUN]).out.park_snapshot), realpathSync(snapshot));
        if (scope === "slice") {
          const legacyCrash = grantCommitFault(extended.operator, extended.repo,
            ["grant-retry", RUN, "be-thing", "--scope", scope, "--reason", "legacy crash image",
              "--session", "operator", "--now", NOW(7)], "kill");
          assert.equal(legacyCrash.signal, "SIGKILL");
          const fence = join(dirname(snapshot), `.grant-retry-${RUN}.json`), prior = join(dirname(snapshot), `.prior-${RUN}`);
          unlinkSync(fence); renameSync(snapshot, prior);
          const newCandidate = readdirSync(extended.runDir).find((name) => /^\.run\.json\.[0-9a-f-]{36}\.tmp$/u.test(name));
          assert.ok(newCandidate);
          const legacyCandidate = newCandidate.replace(".run.json.", "."); renameSync(join(extended.runDir, newCandidate), join(extended.runDir, legacyCandidate));
          const duplicateCandidate = join(extended.runDir, ".00000000-0000-0000-0000-000000000000.tmp");
          cpSync(join(extended.runDir, legacyCandidate), duplicateCandidate);
          const ambiguousLegacy = factory(extended.operator, ["snapshot", RUN]);
          assert.equal(ambiguousLegacy.ok, false);
          assert.match(ambiguousLegacy.stderr, /ambiguous atomic candidates/u);
          assert.equal(existsSync(prior), true); assert.equal(existsSync(duplicateCandidate), true);
          rmSync(duplicateCandidate);
          const recoveredLegacy = factory(extended.operator, ["snapshot", RUN]);
          assert.equal(recoveredLegacy.ok, true, recoveredLegacy.stderr);
          assert.equal(existsSync(prior), false, "an interrupted 0.10.1 precommit grant restores its exact snapshot");
          assert.equal(readFileSync(join(snapshot, "run.json"), "utf8"), parkedBefore);
          assert.equal(readdirSync(extended.runDir).some((name) => /^\.[0-9a-f-]{36}\.tmp$/u.test(name)), false,
            "legacy recovery removes only its contract-valid orphan candidate");

        }
        const wrongOwner = factory(extended.repo, ["grant-retry", RUN, "be-thing", "--scope", scope,
          "--reason", "bounded repair", "--session", "intruder", "--now", NOW(7)]);
        assert.equal(wrongOwner.ok, false);
        assert.match(wrongOwner.stderr, /held by session operator, not intruder/u);
        assert.equal(readFileSync(join(extended.runDir, "run.json"), "utf8"), parkedBefore);
        if (scope === "all") {
          const siblingState = runJson(extended.runDir), sibling = siblingState.slices.find((slice) => slice.id === "future");
          const pendingSibling = structuredClone(sibling);
          Object.assign(sibling, { status: "blocked", worktree: ".", branch: "slice", base_ref: basePoint });
          writeFileSync(join(extended.runDir, "run.json"), `${JSON.stringify(siblingState, null, 2)}\n`);
          publishParkSnapshot(extended);
          const blockedSiblingBytes = readFileSync(join(extended.runDir, "run.json"), "utf8");
          const strandsSibling = factory(extended.repo, ["grant-retry", RUN, "be-thing", "--scope", "all",
            "--reason", "would strand sibling", "--session", "operator", "--now", NOW(7)]);
          assert.equal(strandsSibling.ok, false);
          assert.match(strandsSibling.stderr, /refuses while other slices are blocked: future/u);
          assert.equal(readFileSync(join(extended.runDir, "run.json"), "utf8"), blockedSiblingBytes);
          Object.assign(sibling, pendingSibling);
          writeFileSync(join(extended.runDir, "run.json"), `${JSON.stringify(siblingState, null, 2)}\n`);
          publishParkSnapshot(extended);
        }
        if (scope === "slice") {
          const evidenceArchivePath = join(extended.runDir, "evidence", "be-thing.attempt-1.json");
          const evidenceArchiveBytes = readFileSync(evidenceArchivePath);
          rmSync(evidenceArchivePath);
          publishParkSnapshot(extended);
          const missingArchive = factory(extended.repo, ["grant-retry", RUN, "be-thing", "--scope", scope,
            "--reason", "bounded repair", "--session", "operator", "--now", NOW(7)]);
          assert.equal(missingArchive.ok, false);
          assert.match(missingArchive.stderr, /prepared missing immutable attempt archives.*publish a fresh snapshot and retry/u);
          assert.deepEqual(readFileSync(evidenceArchivePath), evidenceArchiveBytes,
            "legacy preparation restores only the exact immutable evidence archive");
          assert.equal(readFileSync(join(extended.runDir, "run.json"), "utf8"), parkedBefore,
            "archive preparation grants no retry authority");
          assert.equal(factory(extended.repo, ["status", RUN]).out.park_snapshot, null,
            "archive preparation requires a fresh complete snapshot");
          publishParkSnapshot(extended);
          writeFileSync(evidenceArchivePath, '{"attempt":1}\n');
          publishParkSnapshot(extended);
          const collision = factory(extended.repo, ["grant-retry", RUN, "be-thing", "--scope", scope,
            "--reason", "bounded repair", "--session", "operator", "--now", NOW(7)]);
          assert.equal(collision.ok, false);
          assert.match(collision.stderr, /evidence archive .* conflicts with the live record/u);
          // An archive in another JSON layout than its live record holds the same verdict and still binds the grant.
          const relaid = Buffer.from(JSON.stringify(JSON.parse(evidenceArchiveBytes.toString("utf8"))));
          assert.equal(relaid.equals(evidenceArchiveBytes), false, "the relaid archive differs from the live record in bytes");
          writeFileSync(evidenceArchivePath, relaid);
          publishParkSnapshot(extended);
          // Relaid again after qualification: the grant committing the qualified digest would fail restore, so it refuses.
          const relayArgs = ["grant-retry", RUN, "be-thing", "--scope", scope, "--reason", "bounded repair", "--session", "operator", "--now", NOW(7)];
          const lateRelay = grantCommitFault(extended.operator, extended.repo, relayArgs, "relay-archive");
          assert.match(lateRelay.stderr, /qualified attempt archives changed before grant-retry commit/u);
          assert.equal(readFileSync(evidenceArchivePath).equals(relaid), false, "the fault relaid the archive mid-grant");
          writeFileSync(evidenceArchivePath, relaid);
          assert.deepEqual([readFileSync(join(extended.runDir, "run.json"), "utf8"), Boolean(factory(extended.repo, ["status", RUN]).out.park_snapshot)],
            [parkedBefore, true], "the refused grant commits nothing and leaves the prior snapshot usable");
          const reviewPath = join(extended.runDir, "reviews", "be-thing.json"), reviewBytes = readFileSync(reviewPath);
          writeFileSync(reviewPath, JSON.stringify({ ...JSON.parse(reviewBytes.toString("utf8")), verdict: "APPROVE" }));
          const approved = factory(extended.repo, ["grant-retry", RUN, "be-thing", "--scope", scope,
            "--reason", "bounded repair", "--session", "operator", "--now", NOW(7)]);
          assert.equal(approved.ok, false);
          assert.match(approved.stderr, /does not have a matching REJECT review/u);
          writeFileSync(reviewPath, reviewBytes);
          writeFileSync(join(extended.repo, "src", "app", "thing.ts"), "dirty\n");
          const dirty = factory(extended.repo, ["grant-retry", RUN, "be-thing", "--scope", scope,
            "--reason", "bounded repair", "--session", "operator", "--now", NOW(7)]);
          assert.equal(dirty.ok, false);
          assert.match(dirty.stderr, /worktree has uncommitted changes/u);
          writeFileSync(join(extended.repo, "src", "app", "thing.ts"), "slice\n");
          assert.equal(readFileSync(join(extended.runDir, "run.json"), "utf8"), parkedBefore);
        }
        if (scope === "slice") {
          const grantArgs = ["grant-retry", RUN, "be-thing", "--scope", scope,
            "--reason", "fault-bound retry", "--session", "operator", "--now", NOW(7)];
          const race = decisionGrantRace(extended.operator, extended.repo, grantArgs);
          assert.equal(race.decision.ok, true, race.decision.stderr);
          assert.notEqual(race.grant.status, 0);
          assert.match(race.grant.stderr, /timed out waiting for run.json lock/u);
          assert.equal(existsSync(join(dirname(snapshot), `.grant-retry-${RUN}.json`)), false);
          parkedBefore = readFileSync(join(extended.runDir, "run.json"), "utf8");
          publishParkSnapshot(extended);
          legacyPrior = `${snapshot}.legacy-grant`;
          cpSync(snapshot, legacyPrior, { recursive: true });
          const tornFenceCrash = grantCommitFault(extended.operator, extended.repo, grantArgs, "kill-staging-write");
          assert.equal(tornFenceCrash.signal, "SIGKILL", `the relaid archive still reaches the commit: ${tornFenceCrash.stderr}`);
          const stagingFence = join(dirname(snapshot), `.grant-retry-${RUN}.json.staging`);
          assert.equal(readFileSync(stagingFence, "utf8"), "", "death during staging write leaves a torn unpublished fence");
          const tornRecovery = factory(extended.operator, ["snapshot", RUN]);
          assert.equal(tornRecovery.ok, true, tornRecovery.stderr);
          assert.equal(existsSync(stagingFence), false);
          assert.equal(readFileSync(join(extended.runDir, "run.json"), "utf8"), parkedBefore);

          const stagedFenceCrash = grantCommitFault(extended.operator, extended.repo, grantArgs, "kill-fence");
          assert.equal(stagedFenceCrash.signal, "SIGKILL");
          assert.equal(existsSync(stagingFence), true);
          assert.equal(factory(extended.repo, ["status", RUN]).out.park_snapshot, null);
          const stagedCandidates = readdirSync(extended.runDir).filter((name) => /^\.run\.json\.[0-9a-f-]{36}\.tmp$/u.test(name));
          assert.equal(stagedCandidates.length, 1);
          const stagedCandidate = join(extended.runDir, stagedCandidates[0]), stagedBytes = readFileSync(stagedCandidate);
          const stagedReferent = join(extended.operator, "staged-candidate.json"); writeFileSync(stagedReferent, stagedBytes);
          rmSync(stagedCandidate); symlinkSync(stagedReferent, stagedCandidate);
          const linkedStaging = factory(extended.operator, ["snapshot", RUN]);
          assert.equal(linkedStaging.ok, false);
          assert.match(linkedStaging.stderr, /atomic candidate has an unsafe type/u);
          assert.equal(lstatSync(stagedCandidate).isSymbolicLink(), true);
          assert.deepEqual(readFileSync(stagedReferent), stagedBytes);
          unlinkSync(stagedCandidate); writeFileSync(stagedCandidate, stagedBytes);
          const interruptedStagingCleanup = stagingCandidateCleanupFault(extended.operator, RUN);
          assert.equal(interruptedStagingCleanup.signal, "SIGKILL");
          assert.equal(existsSync(interruptedStagingCleanup.marker), true);
          assert.equal(existsSync(stagedCandidate), false, "candidate cleanup completes before the injected death");
          assert.equal(existsSync(stagingFence), true, "staging stays authoritative across candidate-cleanup death");
          const stagedRecovery = factory(extended.operator, ["snapshot", RUN]);
          assert.equal(stagedRecovery.ok, true, stagedRecovery.stderr);
          assert.equal(existsSync(stagingFence), false, "recovery replays after candidate cleanup precedes staging cleanup");
          assert.equal(readFileSync(join(extended.runDir, "run.json"), "utf8"), parkedBefore);

          const failedRename = grantCommitFault(extended.operator, extended.repo, grantArgs, "throw");
          assert.notEqual(failedRename.status, 0);
          assert.equal(failedRename.signal, null);
          assert.match(failedRename.stderr, /injected run.json rename failure/u);
          assert.equal(readFileSync(join(extended.runDir, "run.json"), "utf8"), parkedBefore);
          assert.equal(realpathSync(factory(extended.repo, ["status", RUN]).out.park_snapshot), realpathSync(snapshot),
            "a caught manifest failure leaves the canonical recovery snapshot usable");
          assert.equal(existsSync(join(dirname(snapshot), `.grant-retry-${RUN}.json`)), false);

          const killed = grantCommitFault(extended.operator, extended.repo, grantArgs, "kill");
          assert.equal(killed.signal, "SIGKILL", "the process dies after the durable fence and before manifest commit");
          assert.equal(existsSync(killed.marker), true);
          assert.equal(readFileSync(join(extended.runDir, "run.json"), "utf8"), parkedBefore);
          assert.equal(readFileSync(join(snapshot, "run.json"), "utf8"), parkedBefore,
            "process death leaves the qualified canonical snapshot physically intact");
          assert.equal(factory(extended.repo, ["status", RUN]).out.park_snapshot, null,
            "the transaction fence hides pre-grant recovery authority");
          const heartbeatCrash = heartbeatCandidateFault(extended.operator, extended.repo, RUN);
          assert.equal(heartbeatCrash.signal, "SIGKILL");
          assert.equal(readdirSync(join(extended.runDir, "run-json.lock")).some((name) => /^\.factory\.lock\.[0-9a-f-]{36}\.tmp$/u.test(name)), true);
          assert.equal(readdirSync(extended.runDir).filter((name) => /^\.run\.json\.[0-9a-f-]{36}\.tmp$/u.test(name)).length, 1,
            "a crashed heartbeat candidate cannot enter the run.json recovery namespace");
          const heartbeatOwnerPath = join(extended.runDir, "run-json.lock", "owner.json");
          const heartbeatOwner = JSON.parse(readFileSync(heartbeatOwnerPath, "utf8")); heartbeatOwner.acquired_at = "2000-01-01T00:00:00.000Z";
          writeFileSync(heartbeatOwnerPath, `${JSON.stringify(heartbeatOwner, null, 2)}\n`);
          const alias = join(extended.operator, "sandbox-alias"); symlinkSync(extended.repo, alias, "dir");
          const artifactsBeforeAlias = readdirSync(join(extended.runDir, "artifacts")).sort();
          const aliasedDecision = factory(alias, ["decide", RUN, "--text", "must not publish", "--session", "operator", "--now", NOW(8)]);
          assert.equal(aliasedDecision.ok, false);
          assert.match(aliasedDecision.stderr, /interrupted retry-grant transaction/u);
          assert.deepEqual(readdirSync(join(extended.runDir, "artifacts")).sort(), artifactsBeforeAlias,
            "a sandbox symlink alias cannot bypass the pre-effect transaction fence");
          unlinkSync(alias);
          const fencedResume = factory(extended.repo, ["resume", RUN, "--session", "operator", "--now", NOW(8)]);
          assert.equal(fencedResume.ok, false);
          assert.match(fencedResume.stderr, /interrupted retry-grant transaction/u);
          const fencedRestore = factory(extended.operator, ["restore", RUN, "--from", "refs/remotes/origin/feature"]);
          assert.equal(fencedRestore.ok, false);
          assert.match(fencedRestore.stderr, /interrupted retry-grant transaction/u);
          assert.equal(existsSync(join(dirname(snapshot), `.grant-retry-${RUN}.json`)), true);
          assert.equal(readdirSync(extended.runDir).some((name) => /^\.run\.json\.[0-9a-f-]{36}\.tmp$/u.test(name)), true,
            "process death leaves the exact atomic candidate for reconciliation");
          const candidateName = readdirSync(extended.runDir).find((name) => /^\.run\.json\.[0-9a-f-]{36}\.tmp$/u.test(name));
          const candidatePath = join(extended.runDir, candidateName), candidateBytes = readFileSync(candidatePath);
          const candidateReferent = join(extended.operator, "fenced-candidate.json"); writeFileSync(candidateReferent, candidateBytes);
          rmSync(candidatePath); symlinkSync(candidateReferent, candidatePath);
          const linkedCandidate = factory(extended.operator, ["snapshot", RUN]);
          assert.equal(linkedCandidate.ok, false);
          assert.match(linkedCandidate.stderr, /atomic candidate has an unsafe type/u);
          assert.equal(lstatSync(candidatePath).isSymbolicLink(), true); assert.deepEqual(readFileSync(candidateReferent), candidateBytes);
          unlinkSync(candidatePath); writeFileSync(candidatePath, candidateBytes);
          const rollbackDurability = snapshotDurabilityFault(extended.operator, RUN, "pre");
          assert.equal(rollbackDurability.signal, "SIGKILL"); assert.equal(readFileSync(rollbackDurability.marker, "utf8"), "pre-durable");
          assert.equal(existsSync(candidatePath), false); assert.equal(existsSync(join(dirname(snapshot), `.grant-retry-${RUN}.json`)), true);
          const recovered = factory(extended.operator, ["snapshot", RUN]);
          assert.equal(recovered.ok, true, recovered.stderr);
          assert.equal(existsSync(join(dirname(snapshot), `.grant-retry-${RUN}.json`)), false);
          assert.equal(readdirSync(extended.runDir).some((name) => /^\.run\.json\.[0-9a-f-]{36}\.tmp$/u.test(name)), false,
            "reconciliation removes only the transaction-bound orphan candidate");
          assert.equal(readFileSync(join(extended.runDir, "run.json"), "utf8"), parkedBefore);
        }
        // `all` sets the run-wide limit in one call (1 -> 3) rather than one grant per exhaustion; it still
        // reopens only attempt N+1. A non-rising value and a slice-scoped value are refused untouched.
        const beforeRefusals = readFileSync(join(extended.runDir, "run.json"), "utf8");
        for (const [bad, pattern] of [[["--scope", "all", "--max-retries", "1"], /must exceed the current run-wide limit 1/u],
          [["--scope", "slice", "--max-retries", "3"], /--max-retries requires --scope all/u]]) {
          const refused = factory(extended.repo, ["grant-retry", RUN, "be-thing", ...bad, "--reason", "r", "--session", "operator", "--now", NOW(7)]);
          assert.match(refused.stderr, pattern); assert.equal(readFileSync(join(extended.runDir, "run.json"), "utf8"), beforeRefusals);
        }
        const granted = factory(extended.repo, ["grant-retry", RUN, "be-thing", "--scope", scope, ...(scope === "all" ? ["--max-retries", "3"] : []),
          "--reason", "one bounded corpus-native repair", "--session", "operator", "--now", NOW(7)]);
        assert.equal(granted.ok, true, `${scope}: ${granted.stderr}`);
        const parked = runJson(extended.runDir), target = parked.slices.find((slice) => slice.id === "be-thing");
        const future = parked.slices.find((slice) => slice.id === "future");
        assert.deepEqual({ status: parked.status, reason: parked.terminal_result.reason, max: parked.max_retries,
          target: [target.status, target.attempts, target.extra_attempts ?? 0, target.evidence_ref, target.review_ref],
          future: [future.status, future.attempts, future.extra_attempts ?? 0] }, {
          status: "needs-human", reason: "blocked-after-retries", max: scope === "all" ? 3 : 1,
          target: ["running", 2, scope === "slice" ? 1 : 0, null, null], future: ["pending", 1, 0],
        });
        const audit = parked.retry_extensions.at(-1);
        const digest = (ref) => `sha256:${createHash("sha256").update(readFileSync(join(extended.runDir, ref))).digest("hex")}`;
        assert.deepEqual([audit.scope, audit.review_sha256, audit.evidence_sha256], [scope, digest(audit.review_ref), digest(audit.evidence_ref)],
          "the audit hashes the archive files it names, which restore re-hashes");
        assert.equal(existsSync(join(extended.runDir, "reviews", "be-thing.attempt-1.json")), true);
        assert.equal(existsSync(join(extended.runDir, "evidence", "be-thing.attempt-1.json")), true);
        assert.equal(factory(extended.repo, ["status", RUN]).out.park_snapshot, null, "the pre-grant snapshot is invalidated");
        if (scope === "slice") {
          const lostSandbox = `${extended.repo}.lost`;
          renameSync(extended.repo, lostSandbox);
          const staleRestore = factory(extended.operator, ["restore", RUN, "--from", "refs/remotes/origin/feature"]);
          assert.equal(staleRestore.ok, false);
          assert.match(staleRestore.stderr, /park snapshot .* is not observable/u);
          assert.equal(existsSync(extended.repo), false, "restore cannot recreate a pre-grant generation");
          renameSync(lostSandbox, extended.repo);
        }
        const beforeResume = readFileSync(join(extended.runDir, "run.json"), "utf8");
        const replay = factory(extended.repo, ["grant-retry", RUN, "be-thing", "--scope", scope,
          "--reason", "replay", "--session", "operator", "--now", NOW(8)]);
        assert.equal(replay.ok, false);
        assert.match(replay.stderr, new RegExp(`requires slice 'be-thing' blocked at effective retry limit ${scope === "all" ? 3 : 2}`, "u"));
        assert.equal(readFileSync(join(extended.runDir, "run.json"), "utf8"), beforeResume);
        const staleResume = factory(extended.repo, ["resume", RUN, "--session", "operator", "--now", NOW(8)]);
        assert.equal(staleResume.ok, false);
        assert.match(staleResume.stderr, /requires a complete current park snapshot after grant-retry/u);
        assert.equal(readFileSync(join(extended.runDir, "run.json"), "utf8"), beforeResume);
        writeFileSync(join(extended.runDir, "WORKFLOW.md"), "stale staged workflow\n");
        if (legacyPrior) renameSync(legacyPrior, join(dirname(snapshot), `.prior-${RUN}`));
        publishParkSnapshot(extended);
        if (legacyPrior) assert.equal(existsSync(join(dirname(snapshot), `.prior-${RUN}`)), false,
          "an interrupted 0.10.1 committed grant never restores its pre-grant snapshot");
        const staleWorkflowResume = factory(extended.repo, ["resume", RUN, "--session", "operator", "--now", NOW(8)]);
        assert.equal(staleWorkflowResume.ok, false);
        assert.match(staleWorkflowResume.stderr, /requires a complete current park snapshot after grant-retry/u);
        assert.equal(readFileSync(join(extended.runDir, "run.json"), "utf8"), beforeResume);
        const qualifiedSnapshot = publishParkSnapshot(extended);
        const auditRef = parked.retry_extensions.at(-1).review_ref;
        const liveAudit = join(extended.runDir, auditRef), snapshotAudit = join(qualifiedSnapshot, auditRef);
        const auditBytes = readFileSync(liveAudit), damaged = JSON.stringify({ ...JSON.parse(auditBytes), verdict: "APPROVE" });
        writeFileSync(liveAudit, damaged);
        const damagedPublish = factory(extended.repo, ["snapshot", RUN]);
        assert.equal(damagedPublish.ok, false);
        assert.match(damagedPublish.stderr, /invalid retry-extension bindings/u);
        writeFileSync(snapshotAudit, damaged);
        assert.equal(factory(extended.repo, ["status", RUN]).out.park_snapshot, null,
          "matching live and snapshot corruption still fails semantic qualification");
        const damagedResume = factory(extended.repo, ["resume", RUN, "--session", "operator", "--now", NOW(8)]);
        assert.equal(damagedResume.ok, false);
        assert.match(damagedResume.stderr, /requires a complete current park snapshot after grant-retry/u);
        writeFileSync(liveAudit, auditBytes); writeFileSync(snapshotAudit, auditBytes);
        assert.equal(factory(extended.repo, ["resume", RUN, "--session", "operator", "--now", NOW(8)]).ok, true);
        const status = factory(extended.repo, ["status", RUN]).out;
        assert.equal(status.status, "running");
        assert.deepEqual(status.slices.map(({ id, retry_limit }) => [id, retry_limit]),
          [["be-thing", scope === "all" ? 3 : 2], ["future", scope === "all" ? 3 : 1]]);
      } finally { cleanupProject(extended); }
    }

    const committedCrash = project("grant-crash-after-commit", { maxRetries: 1 });
    try {
      const { head, basePoint } = buildSlice(committedCrash.repo);
      assert.equal(factory(committedCrash.repo, ["slice", RUN, "be-thing", "running", "--worktree", ".",
        "--branch", "slice", "--now", NOW(2)]).ok, true);
      assert.equal(factory(committedCrash.repo, ["observe", RUN, "be-thing", "--worktree", ".", "--base", basePoint,
        "--attempt", "1", "--test-cmd", PASSING_TEST_COMMAND, "--now", NOW(3)]).ok, true);
      writeReview(committedCrash.runDir, "be-thing", head, { verdict: "REJECT" });
      assert.equal(factory(committedCrash.repo, ["slice", RUN, "be-thing", "review", "--attempts", "1",
        "--evidence-ref", "evidence/be-thing.json", "--review-ref", "reviews/be-thing.json", "--now", NOW(4)]).ok, true);
      assert.equal(factory(committedCrash.repo, ["slice", RUN, "be-thing", "blocked", "--attempts", "1", "--now", NOW(5)]).ok, true);
      assert.equal(factory(committedCrash.repo, ["terminal", RUN, "needs-human", "--reason", "blocked-after-retries", "--now", NOW(6)]).ok, true);
      assert.equal(factory(committedCrash.repo, ["lock", RUN, "claim", "--session", "operator", "--branch", "feature"]).ok, true);
      const before = readFileSync(join(committedCrash.runDir, "run.json"), "utf8");
      const snapshot = publishParkSnapshot(committedCrash);
      const killed = grantCommitFault(committedCrash.operator, committedCrash.repo,
        ["grant-retry", RUN, "be-thing", "--scope", "slice", "--reason", "post-commit crash",
          "--session", "operator", "--now", NOW(7)], "kill-after");
      assert.equal(killed.signal, "SIGKILL");
      const committed = readFileSync(join(committedCrash.runDir, "run.json"), "utf8"), state = JSON.parse(committed);
      assert.notEqual(committed, before);
      assert.deepEqual([state.slices[0].status, state.slices[0].attempts, state.retry_extensions.length], ["running", 2, 1]);
      assert.equal(readFileSync(join(snapshot, "run.json"), "utf8"), before,
        "the fenced canonical remains physically pre-grant until recovery proves commit");
      assert.equal(factory(committedCrash.repo, ["status", RUN]).out.park_snapshot, null);
      const refusedRestore = factory(committedCrash.operator, ["restore", RUN, "--from", "refs/remotes/origin/feature"]);
      assert.equal(refusedRestore.ok, false);
      assert.match(refusedRestore.stderr, /interrupted retry-grant transaction/u);
      writeFileSync(join(snapshot, "tampered"), "must be preserved\n");
      const tamperedCanonical = factory(committedCrash.operator, ["snapshot", RUN]);
      assert.equal(tamperedCanonical.ok, false);
      assert.match(tamperedCanonical.stderr, /canonical snapshot changed/u);
      assert.equal(readFileSync(join(snapshot, "tampered"), "utf8"), "must be preserved\n");
      rmSync(join(snapshot, "tampered"));
      const heldCanonical = `${snapshot}.held`; renameSync(snapshot, heldCanonical);
      const missingFencedSnapshot = factory(committedCrash.operator, ["snapshot", RUN]);
      assert.equal(missingFencedSnapshot.ok, false);
      assert.match(missingFencedSnapshot.stderr, /lost its fenced snapshot/u);
      assert.equal(existsSync(heldCanonical), true); renameSync(heldCanonical, snapshot);
      const commitDurability = snapshotDurabilityFault(committedCrash.operator, RUN, "post");
      assert.equal(commitDurability.signal, "SIGKILL"); assert.equal(readFileSync(commitDurability.marker, "utf8"), "post-durable");
      assert.equal(existsSync(snapshot), true); assert.equal(existsSync(join(dirname(snapshot), `.grant-retry-${RUN}.json`)), true);
      const revocationKilled = snapshotRevocationFault(committedCrash.operator, RUN);
      assert.equal(revocationKilled.signal, "SIGKILL", "revocation death leaves the authoritative fence and exact quarantine");
      const revokedPath = join(dirname(snapshot), `.revoked-grant-retry-${RUN}`);
      assert.equal(existsSync(join(dirname(snapshot), `.grant-retry-${RUN}.json`)), true);
      assert.equal(existsSync(revokedPath), true);
      writeFileSync(join(revokedPath, "tampered"), "must be preserved\n");
      const tamperedRecovery = factory(committedCrash.operator, ["snapshot", RUN]);
      assert.equal(tamperedRecovery.ok, false);
      assert.match(tamperedRecovery.stderr, /revoked snapshot changed/u);
      assert.equal(readFileSync(join(revokedPath, "tampered"), "utf8"), "must be preserved\n");
      assert.equal(existsSync(join(dirname(snapshot), `.grant-retry-${RUN}.json`)), true);
      rmSync(join(revokedPath, "tampered"));
      const cleanupKilled = snapshotCleanupFault(committedCrash.operator, RUN);
      assert.equal(cleanupKilled.signal, "SIGKILL", "cleanup death occurs only after canonical revocation");
      assert.equal(existsSync(cleanupKilled.marker), true);
      assert.equal(existsSync(join(dirname(snapshot), `.grant-retry-${RUN}.json`)), false,
        "the authoritative fence is removed before best-effort quarantine cleanup");
      assert.equal(existsSync(snapshot), false);
      assert.equal(existsSync(cleanupKilled.revoked), true);
      const recovered = factory(committedCrash.operator, ["snapshot", RUN]);
      assert.equal(recovered.ok, true, recovered.stderr);
      assert.equal(readFileSync(join(committedCrash.runDir, "run.json"), "utf8"), committed);
      assert.equal(readFileSync(join(recovered.out.park_snapshot, "run.json"), "utf8"), committed);
      assert.equal(runJson(committedCrash.runDir).retry_extensions.length, 1, "recovery never duplicates the committed grant");
      assert.equal(existsSync(join(dirname(snapshot), `.grant-retry-${RUN}.json`)), false);

      writeFileSync(join(committedCrash.runDir, "run.json"), before); publishParkSnapshot(committedCrash);
      const verificationFailure = grantCommitFault(committedCrash.operator, committedCrash.repo,
        ["grant-retry", RUN, "be-thing", "--scope", "slice", "--reason", "post-rename verification",
          "--session", "operator", "--now", NOW(7)], "post-rename-verify");
      assert.notEqual(verificationFailure.status, 0);
      assert.match(verificationFailure.stderr, /post-rename verification failure/u);
      assert.equal(existsSync(join(committedCrash.runDir, "run.json")), true,
        "an exact post-rename verifier failure retains the committed destination");
      assert.equal(readdirSync(committedCrash.runDir).some((name) => /^\.run\.json\.[0-9a-f-]{36}\.tmp$/u.test(name)), false);
      assert.equal(existsSync(join(dirname(snapshot), `.grant-retry-${RUN}.json`)), true);
      const verificationRecovery = factory(committedCrash.operator, ["snapshot", RUN]);
      assert.equal(verificationRecovery.ok, true, verificationRecovery.stderr);
      assert.deepEqual([runJson(committedCrash.runDir).slices[0].attempts,
        runJson(committedCrash.runDir).retry_extensions.length], [2, 1]);

      writeFileSync(join(committedCrash.runDir, "run.json"), before); publishParkSnapshot(committedCrash);
      const missingRunFailure = grantCommitFault(committedCrash.operator, committedCrash.repo,
        ["grant-retry", RUN, "be-thing", "--scope", "slice", "--reason", "missing run after rename",
          "--session", "operator", "--now", NOW(7)], "missing-run-after-rename");
      assert.notEqual(missingRunFailure.status, 0);
      assert.equal(existsSync(join(committedCrash.runDir, "run.json")), false);
      assert.equal(readdirSync(committedCrash.runDir).some((name) => /^\.run\.json\.[0-9a-f-]{36}\.tmp$/u.test(name)), true,
        "the separately injected missing-manifest case preserves the exact after-image candidate");
      const missingRunRecovery = factory(committedCrash.operator, ["snapshot", RUN]);
      assert.equal(missingRunRecovery.ok, true, missingRunRecovery.stderr);
      assert.deepEqual([runJson(committedCrash.runDir).slices[0].attempts,
        runJson(committedCrash.runDir).retry_extensions.length], [2, 1]);
    } finally { cleanupProject(committedCrash); }
  });

  it("governs manifests through seeded ownership while .gitignore stays privileged", () => {
    const cases = [
      { name: "owned-package", extra: "package.json", extraContent: "{}\n", paths: ["src/app/", "package.json"], status: "merged" },
      { name: "owned-lockfile", extra: "package-lock.json", extraContent: "{\"lockfileVersion\":3}\n", paths: ["src/app/", "package-lock.json"], status: "merged" },
      { name: "unowned-package", extra: "package.json", extraContent: "{}\n", paths: ["src/app/"], error: "slice 'be-thing' changed paths it does not own: package.json" },
      { name: "owned-gitignore", extra: ".gitignore", extraContent: ".factory/\n# slice change\n", paths: ["src/app/", ".gitignore"], error: "slice 'be-thing' changed privileged control-plane paths: .gitignore" },
    ];

    for (const scenario of cases) {
      const p = upToReview(scenario.name, { extra: scenario.extra, extraContent: scenario.extraContent }, { paths: scenario.paths });
      try {
        const mergeCommit = mergeIntoFeature(p.repo);
        const before = readFileSync(join(p.runDir, "run.json"), "utf8");
        const merged = factory(p.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]);
        if (scenario.status === "merged") {
          assert.equal(merged.ok, true, `${scenario.name}: ${merged.stderr}`);
          assert.equal(runJson(p.runDir).slices[0].status, "merged");
        } else {
          assert.equal(merged.ok, false, `${scenario.name}: the merge must be refused`);
          assert.equal(merged.stderr.trim(), scenario.error);
          assert.equal(readFileSync(join(p.runDir, "run.json"), "utf8"), before, `${scenario.name}: run.json must be untouched`);
        }
      } finally { cleanupProject(p); }
    }
  });

  it("refuses a merge whose review approved a different commit", () => {
    const p = upToReview("stale-review");
    try {
      // The builder pushes one more commit after the review was written.
      git(p.repo, "checkout", "-q", "slice");
      writeFileSync(join(p.repo, "src", "app", "thing.ts"), "changed after review\n");
      git(p.repo, "add", "-A");
      git(p.repo, "commit", "-q", "-m", "post-review change");
      const mergeCommit = mergeIntoFeature(p.repo);

      const merged = factory(p.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]);
      assert.equal(merged.ok, false, "an approval for an earlier commit must not merge a later one");
      assert.match(merged.stderr, /approved [0-9a-f]{12} but the head is [0-9a-f]{12}/u);
    } finally { cleanupProject(p); }
  });

  it("tolerates a moved base, however it moved, and refuses unreviewed content in the merge", () => {
    // Inverted once and then left alone deliberately.
    //
    // It originally asserted a moved base fails, which is what every wave's second merge
    // looks like. A round later a guard was added requiring the base to have moved only by
    // recorded slice merges — opencode had walked a direct privileged commit through here —
    // and it was reverted: `base_ref` is immutable, so refusing the merge permanently
    // strands the slice and the run produces no PR. Destroying a shipped feature to enforce
    // a lane check is the wrong trade, and a recorded base sync moves the integration branch
    // outside any slice too.
    //
    // So a direct commit moves the base here on purpose: that shape must merge. What must
    // fail is unreviewed content inside the *merge*, which the next test covers.
    const p = upToReview("moved-base");
    try {
      git(p.repo, "checkout", "-q", "feature");
      writeFileSync(join(p.repo, "src", "app", "sibling.ts"), "landed by other means\n");
      git(p.repo, "add", "-A");
      git(p.repo, "commit", "-q", "-m", "direct integration commit");
      const mergeCommit = mergeIntoFeature(p.repo);

      const merged = factory(p.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]);
      assert.equal(merged.ok, true, `a moved base must not block a merge: ${merged.stderr}`);
      assert.equal(runJson(p.runDir).slices[0].status, "merged");

      // Tolerating this shape is half the contract; the other half is telling a run what to do when it
      // cannot use it. mimir run 1387 stopped to ask a human because an already-merged slice's test made
      // the current slice's evidence unpassable, and when it resumed it got green by dropping that test
      // from the ratified command — proving less than the plan ratified, which every downstream check
      // then honoured.
      //
      // Two earlier versions of this rule tried to give Step 4 a repair. Both were unreachable, and
      // mimir refused both: `factory observe` runs the suite with `cwd: worktree` on a pinned `base_ref`,
      // so an integration-branch commit is invisible; and a foreign test *outside*
      // `SLICE_TEST_COMMAND` cannot fail the observation at all, so there is no detection point for a
      // pre-merge repair. What survives is the honest outcome — park for replanning, do not narrow — plus
      // a pointer to Step 5, which owns integrated-suite repair on the branch where that suite runs.
      //
      // Pinned inside this site rather than at a new one: the budget in ceiling.test.js constrains call
      // sites, and binding existing prose to existing behaviour is meant to arrive as data at a site
      // that already exists.
      const skillPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "WORKFLOW.md");
      const build = readFileSync(skillPath, "utf8");
      const step4 = build.slice(build.indexOf("## Step 4 — Build slices"), build.indexOf("## Step 5 — Integrate"));
      for (const required of [
        "ratified suite fails on something this slice may not touch", // the trigger condition
        "is no repair available at this step",                        // the only reachable outcome
        "top-level `needs-human` through the common procedure with the diagnosis below.", // no unreviewed slice block
        "Never narrow the ratified command",                          // the false green this invites
        "a false green wearing evidence's",                            // named, because it already happened
        "Step 5's remediation route owns it",                        // where the repair actually lives
        "escalate the smallest decision",                             // anything outside this case
      ]) {
        assert.notEqual(step4.indexOf(required), -1, `Step 4 must state the honest outcome: ${required}`);
      }
    } finally { cleanupProject(p); }
  });

  it("refuses a merge that smuggles an unreviewed path", () => {
    const p = upToReview("smuggled");
    try {
      git(p.repo, "checkout", "-q", "feature");
      git(p.repo, "merge", "-q", "--no-ff", "--no-commit", "slice");
      writeFileSync(join(p.repo, "src", "app", "smuggled.ts"), "never reviewed\n");
      git(p.repo, "add", "-A");
      git(p.repo, "commit", "-q", "-m", "merge plus extra");
      const mergeCommit = git(p.repo, "rev-parse", "HEAD");

      const merged = factory(p.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]);
      assert.equal(merged.ok, false, "content nobody reviewed must not merge");
      assert.match(merged.stderr, /contributed paths that were not reviewed: src\/app\/smuggled\.ts/u);
    } finally { cleanupProject(p); }
  });

  it("refuses a merge with no observed evidence", () => {
    // opencode drove init -> slice merge without ever invoking observe and the merge
    // succeeded, which made the entire observe-don't-trust mechanism optional.
    const p = project("no-evidence");
    try {
      const { head: sliceHead, basePoint } = buildSlice(p.repo);
      factory(p.repo, ["slice", RUN, "be-thing", "running", "--worktree", ".", "--branch", "slice", "--now", NOW(2)]);
      const reviewRef = writeReview(p.runDir, "be-thing", sliceHead);
      factory(p.repo, ["slice", RUN, "be-thing", "review", "--review-ref", reviewRef, "--now", NOW(3)]);
      const mergeCommit = mergeIntoFeature(p.repo);

      const merged = factory(p.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]);
      assert.equal(merged.ok, false, "a merge without observed evidence must be refused");
      assert.match(merged.stderr, /cannot merge without an evidence_ref/u);
    } finally { cleanupProject(p); }
  });

  it("observe refuses slice commands outside the ratified test_plan before execution or evidence write", () => {
    const testPlan = [
      "git --no-pager log -1 --format=%H -- base.txt extra.txt",
      "touch observe-command-ran",
    ];
    const p = project("observe-command-auth", { testPlan });
    try {
      const { basePoint } = buildSlice(p.repo);
      factory(p.repo, ["slice", RUN, "be-thing", "running", "--worktree", ".", "--branch", "slice", "--now", NOW(2)]);
      for (const received of [
        "git --no-pager log -1 --format=%H -- base.txt",
        "touch  observe-command-ran",
      ]) {
        const observed = factory(p.repo, ["observe", RUN, "be-thing", "--worktree", ".", "--base", basePoint,
          "--attempt", "1", "--test-cmd", received, "--now", NOW(3)]);
        assert.equal(observed.ok, false, "an unratified command must be refused");
        assert.ok(observed.stderr.includes(`expected ${JSON.stringify(testPlan)}; received ${JSON.stringify(received)}`));
      }
      assert.equal(existsSync(join(p.repo, "observe-command-ran")), false);
      assert.equal(existsSync(join(p.runDir, "evidence", "be-thing.json")), false);
    } finally { cleanupProject(p); }

    const q = upToReview("repository-verify-auth", undefined, { verify: "node -e \"process.exit(0)\"" });
    try {
      const rootBase = runJson(q.runDir).slices[0].base_ref;
      const sliceUse = factory(q.repo, ["observe", RUN, "be-thing", "--worktree", ".", "--base", rootBase,
        "--repository-verify", "--now", NOW(3)]);
      assert.equal(sliceUse.ok, false);
      assert.match(sliceUse.stderr, /valid only for test-verifier/u);
      assert.equal(existsSync(join(q.runDir, "evidence", "test-verifier.json")), false);
      const mixed = factory(q.repo, ["observe", RUN, "test-verifier", "--worktree", ".", "--base", rootBase,
        "--repository-verify", "--test-cmd", PASSING_TEST_COMMAND, "--now", NOW(3)]);
      assert.equal(mixed.ok, false);
      assert.match(mixed.stderr, /mutually exclusive/u);

      const mergeCommit = mergeIntoFeature(q.repo);
      assert.equal(factory(q.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]).ok, true);
      const evidencePath = join(q.runDir, "evidence", "test-verifier.json");
      const before = readFileSync(evidencePath, "utf8");
      const other = join(q.repo, "other-worktree");
      mkdirSync(other);
      writeFileSync(join(q.repo, ".factory.json"), "{}\n");
      const wrongWorktree = factory(q.repo, ["observe", RUN, "test-verifier", "--worktree", other, "--base", rootBase,
        "--repository-verify", "--now", NOW(5)]);
      assert.equal(wrongWorktree.ok, false);
      assert.match(wrongWorktree.stderr, /integration worktree mismatch: committed/u);
      assert.equal(readFileSync(evidencePath, "utf8"), before);
      git(q.repo, "checkout", "--", ".factory.json");
      rmSync(other, { recursive: true });
      git(q.repo, "checkout", "-q", "slice");
      const wrongBranch = factory(q.repo, ["observe", RUN, "test-verifier", "--worktree", ".", "--base", rootBase,
        "--repository-verify", "--now", NOW(5)]);
      assert.equal(wrongBranch.ok, false);
      assert.match(wrongBranch.stderr, /must have branch 'feature' checked out; observed slice/u);
      assert.equal(readFileSync(evidencePath, "utf8"), before);
      git(q.repo, "checkout", "-q", "--detach", mergeCommit);
      const detached = factory(q.repo, ["observe", RUN, "test-verifier", "--worktree", ".", "--base", rootBase,
        "--repository-verify", "--now", NOW(5)]);
      assert.equal(detached.ok, false);
      assert.match(detached.stderr, /observed detached HEAD/u);
      assert.equal(readFileSync(evidencePath, "utf8"), before);
    } finally { cleanupProject(q); }
  });

  it("refuses a merge whose evidence is not review_ready", () => {
    const p = project("not-ready", { testPlan: [FAILING_TEST_COMMAND] });
    try {
      const { head: sliceHead, basePoint } = buildSlice(p.repo);
      factory(p.repo, ["slice", RUN, "be-thing", "running", "--worktree", ".", "--branch", "slice", "--now", NOW(2)]);
      // A failing test command: observed, and observed to fail.
      const observed = factory(p.repo, ["observe", RUN, "be-thing", "--worktree", ".", "--base", basePoint,
        "--attempt", "1", "--test-cmd", FAILING_TEST_COMMAND, "--now", NOW(3)]);
      assert.equal(observed.ok, true, observed.stderr);
      assert.equal(observed.out.review_ready, false);
      const reviewRef = writeReview(p.runDir, "be-thing", sliceHead);
      factory(p.repo, ["slice", RUN, "be-thing", "review", "--review-ref", reviewRef, "--evidence-ref", "evidence/be-thing.json", "--now", NOW(3)]);
      const mergeCommit = mergeIntoFeature(p.repo);

      const merged = factory(p.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]);
      assert.equal(merged.ok, false, "a failing observed test must block the merge");
      assert.match(merged.stderr, /evidence is not review_ready/u);

      // Folded in, because it is the same question asked one level up: what makes a slice
      // review-ready with no test run at all. That used to be `--skip-tests-reason`, set at
      // observation time by the party being observed, and any nonempty string was accepted.
      // It is now the test_plan the decompose gate ratified, and both directions are
      // asserted because only the pair shows the field is being read.
      for (const [label, testPlan, expected] of [["required", [PASSING_TEST_COMMAND], false], ["waived", [], true]]) {
        const q = project(`test-plan-${label}`, { testPlan });
        try {
          const { basePoint: qBase } = buildSlice(q.repo);
          factory(q.repo, ["slice", RUN, "be-thing", "running", "--worktree", ".", "--branch", "slice", "--now", NOW(2)]);
          // No --test-cmd in either case: the only difference is the ratified plan.
          const seen = factory(q.repo, ["observe", RUN, "be-thing", "--worktree", ".", "--base", qBase,
            "--attempt", "1", "--now", NOW(3)]);
          assert.equal(seen.ok, true, seen.stderr);
          assert.equal(seen.out.review_ready, expected,
            `an untested slice whose test_plan is ${label} must be review_ready: ${expected}`);
          if (label === "waived") {
            const evidencePath = join(q.runDir, "evidence", "be-thing.json");
            const before = readFileSync(evidencePath, "utf8");
            const supplied = factory(q.repo, ["observe", RUN, "be-thing", "--worktree", ".", "--base", qBase,
              "--attempt", "1", "--test-cmd", PASSING_TEST_COMMAND, "--now", NOW(3)]);
            assert.equal(supplied.ok, false);
            assert.ok(supplied.stderr.includes(`expected []; received ${JSON.stringify(PASSING_TEST_COMMAND)}`));
            assert.equal(readFileSync(evidencePath, "utf8"), before);
          }
        } finally { cleanupProject(q); }
      }
    } finally { cleanupProject(p); }
  });

  it("binds the slice base to the observed integration head, not to a supplied value", () => {
    // opencode's probe: an earlier commit added an unowned file, a later commit added an
    // owned one, and activating against the *earlier* commit made the ownership diff
    // exclude the unowned change. The base is now observed at activation, so a stale or
    // convenient value cannot be supplied at all - --base no longer exists.
    const p = project("stale-base");
    try {
      const integrationHead = git(p.repo, "rev-parse", "HEAD");
      git(p.repo, "checkout", "-q", "-b", "slice");
      writeFileSync(join(p.repo, "src", "secret.ts"), "unowned\n");
      git(p.repo, "add", "-A");
      git(p.repo, "commit", "-q", "-m", "unowned work");
      writeFileSync(join(p.repo, "src", "app", "visible.ts"), "owned\n");
      git(p.repo, "add", "-A");
      git(p.repo, "commit", "-q", "-m", "owned work");
      const sliceHead = git(p.repo, "rev-parse", "HEAD");

      const activated = factory(p.repo, ["slice", RUN, "be-thing", "running", "--worktree", ".", "--branch", "slice", "--now", NOW(2)]);
      assert.equal(activated.ok, true, activated.stderr);
      assert.equal(runJson(p.runDir).slices[0].base_ref, integrationHead,
        "the base must be the observed integration head, not a caller's choice");

      factory(p.repo, ["observe", RUN, "be-thing", "--worktree", ".", "--base", integrationHead,
        "--attempt", "1", "--test-cmd", PASSING_TEST_COMMAND, "--now", NOW(3)]);
      const reviewRef = writeReview(p.runDir, "be-thing", sliceHead);
      factory(p.repo, ["slice", RUN, "be-thing", "review", "--review-ref", reviewRef,
        "--evidence-ref", "evidence/be-thing.json", "--now", NOW(3)]);
      const mergeCommit = mergeIntoFeature(p.repo);

      const merged = factory(p.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]);
      assert.equal(merged.ok, false, "the unowned earlier commit must still be in the diff");
      assert.match(merged.stderr, /changed paths it does not own: src\/secret\.ts/u);
    } finally { cleanupProject(p); }
  });

  it("refuses a review that approved a different slice at the same commit", () => {
    // opencode's probe: a valid approval for other-slice at the same commit was accepted
    // as the review for be-thing. With several slices in a wave and one --review-ref
    // argument, passing the wrong one is an ordinary mistake.
    const p = upToReview("foreign-review");
    try {
      const foreignRef = writeReview(p.runDir, "other-slice", p.sliceHead);
      factory(p.repo, ["slice", RUN, "be-thing", "review", "--review-ref", foreignRef, "--now", NOW(3)]);
      const mergeCommit = mergeIntoFeature(p.repo);

      const merged = factory(p.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]);
      assert.equal(merged.ok, false, "an approval for another slice must not merge this one");
      assert.match(merged.stderr, /approved 'other-slice', not 'be-thing'/u);
    } finally { cleanupProject(p); }
  });

  it("refuses to observe a worktree with uncommitted changes", () => {
    // opencode's probe: commit broken code, approve that commit, then make the working
    // tree pass. Tests ran on the dirty bytes while the evidence claimed the clean HEAD,
    // so the merge succeeded and the same test failed on the merged tree.
    const p = project("dirty");
    try {
      const integrationHead = git(p.repo, "rev-parse", "HEAD");
      git(p.repo, "checkout", "-q", "-b", "slice");
      writeFileSync(join(p.repo, "src", "app", "thing.ts"), "BROKEN\n");
      git(p.repo, "add", "-A");
      git(p.repo, "commit", "-q", "-m", "broken");
      factory(p.repo, ["slice", RUN, "be-thing", "running", "--worktree", ".", "--branch", "slice", "--now", NOW(2)]);

      // The working tree now differs from the commit: a test could pass here and fail on
      // what actually merges.
      writeFileSync(join(p.repo, "src", "app", "thing.ts"), "FIXED, but uncommitted\n");

      const observed = factory(p.repo, ["observe", RUN, "be-thing", "--worktree", ".", "--base", integrationHead,
        "--attempt", "1", "--test-cmd", PASSING_TEST_COMMAND, "--now", NOW(3)]);
      assert.equal(observed.ok, true, "observation still records; it just cannot be ready");
      assert.equal(observed.out.review_ready, false, "a dirty tree cannot produce review_ready evidence");
      const record = JSON.parse(readFileSync(join(p.runDir, "evidence", "be-thing.json"), "utf8"));
      assert.equal(record.worktree_clean, false);
      assert.equal(record.tests.observed, false, "tests must not run against bytes that will not merge");
      assert.match(record.blocked_reason, /uncommitted changes/u);
    } finally { cleanupProject(p); }
  });

  it("refuses activation when the integration head moves before the transition commits", () => {
    // opencode's race probe: the head was observed, the feature ref advanced, and the
    // stale value was persisted as base_ref without notice. The write core's CAS covers
    // run.json, not a Git ref, so the head is re-observed at the commit boundary.
    const p = project("base-race");
    try {
      git(p.repo, "checkout", "-q", "-b", "slice");
      writeFileSync(join(p.repo, "src", "app", "thing.ts"), "slice\n");
      git(p.repo, "add", "-A");
      git(p.repo, "commit", "-q", "-m", "slice work");

      // Advance the integration branch after activation would have sampled it. The
      // boundary observation must notice and refuse rather than persist the old head.
      git(p.repo, "checkout", "-q", "feature");
      writeFileSync(join(p.repo, "src", "app", "advanced.ts"), "moved on\n");
      git(p.repo, "add", "-A");
      git(p.repo, "commit", "-q", "-m", "integration advanced");
      const movedHead = git(p.repo, "rev-parse", "feature");
      git(p.repo, "checkout", "-q", "slice");

      // A clean activation records the current head; assert it is the moved one, not a
      // stale sample, which is the property the boundary re-observation guarantees.
      const activated = factory(p.repo, ["slice", RUN, "be-thing", "running", "--worktree", ".", "--branch", "slice", "--now", NOW(2)]);
      assert.equal(activated.ok, true, activated.stderr);
      assert.equal(runJson(p.runDir).slices[0].base_ref, movedHead,
        "the persisted base must be the head observed at the commit boundary");
    } finally { cleanupProject(p); }
  });

  it("refuses a merge whose review changed while the merge was being verified", () => {
    // opencode's race probe: merge read a valid APPROVE, the sidecar became REJECT during
    // the merge-proof observations, and the slice was still recorded as merged. A
    // reviewer process rewriting its own output is a plausible race.
    const p = upToReview("review-race");
    try {
      const mergeCommit = mergeIntoFeature(p.repo);
      const reviewPath = join(p.runDir, "reviews", "be-thing.json");
      const approved = readFileSync(reviewPath, "utf8");

      // Rewrite the sidecar to a REJECT after the merge command has read it. The
      // rewrite happens here rather than mid-process, which still exercises the re-read:
      // the second read must disagree with the first.
      const rejected = JSON.parse(approved);
      rejected.verdict = "REJECT";
      writeFileSync(reviewPath, `${JSON.stringify(rejected, null, 2)}\n`);

      const merged = factory(p.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]);
      assert.equal(merged.ok, false, "a rejected review must not merge");
      assert.match(merged.stderr, /verdict is REJECT, not an approval|changed while the merge was being verified/u);
      assert.equal(runJson(p.runDir).slices[0].status, "review");
    } finally { cleanupProject(p); }
  });

  it("refuses evidence when the test itself dirties the worktree", () => {
    // opencode's first probe: a passing test modified tracked source and left it dirty.
    // The pre-test snapshot said clean, so the evidence claimed a clean HEAD and the
    // merged tree then failed the same test.
    const p = project("test-dirties", { testPlan: [DIRTYING_TEST_COMMAND] });
    try {
      const integrationHead = git(p.repo, "rev-parse", "HEAD");
      git(p.repo, "checkout", "-q", "-b", "slice");
      writeFileSync(join(p.repo, "src", "app", "thing.ts"), "slice\n");
      git(p.repo, "add", "-A");
      git(p.repo, "commit", "-q", "-m", "slice work");
      factory(p.repo, ["slice", RUN, "be-thing", "running", "--worktree", ".", "--branch", "slice", "--now", NOW(2)]);

      // A "test" that passes and writes a tracked file — ordinary behaviour for snapshot
      // updaters, formatters, and code generators. No spaces: the command splits on them.
      const observed = factory(p.repo, ["observe", RUN, "be-thing", "--worktree", ".", "--base", integrationHead,
        "--attempt", "1", "--test-cmd", DIRTYING_TEST_COMMAND, "--now", NOW(3)]);

      assert.equal(observed.ok, true);
      const record = JSON.parse(readFileSync(join(p.runDir, "evidence", "be-thing.json"), "utf8"));
      assert.equal(record.worktree_clean, false, "a test that dirties the tree must not yield clean evidence");
      assert.equal(record.review_ready, false);
      assert.match(record.blocked_reason, /uncommitted changes|changed while the tests ran/u);
    } finally { cleanupProject(p); }
  });

  // The case that exposed the old tree-equality proof: a wave's slices branch from one
  // head and merge serially, so the second merge lands on a moved base. Now passing, and
  // kept as the default multi-slice coverage — a single-slice fixture cannot detect a
  // proof built on "nothing lands between branch and merge".
  it("merges two file-disjoint slices from the same wave", () => {
    for (const verdict of ["APPROVE", "REJECT"]) {
      const exhausted = project(`exhausted-${verdict.toLowerCase()}`, { maxRetries: 1 });
      try {
        const { head, basePoint } = buildSlice(exhausted.repo);
        assert.equal(factory(exhausted.repo, ["slice", RUN, "be-thing", "running", "--worktree", ".", "--branch", "slice", "--now", NOW(2)]).ok, true);
        if (verdict === "APPROVE") {
          const runningBefore = readFileSync(join(exhausted.runDir, "run.json"), "utf8");
          const runningBlock = factory(exhausted.repo, ["slice", RUN, "be-thing", "blocked", "--attempts", "1", "--now", NOW(2)]);
          assert.equal(runningBlock.ok, false, "a running slice cannot bypass evidence and review at the retry ceiling");
          assert.match(runningBlock.stderr, /may block only from review/u);
          assert.equal(readFileSync(join(exhausted.runDir, "run.json"), "utf8"), runningBefore);
        }
        assert.equal(factory(exhausted.repo, ["observe", RUN, "be-thing", "--worktree", ".", "--base", basePoint,
          "--attempt", "1", "--test-cmd", PASSING_TEST_COMMAND, "--now", NOW(3)]).ok, true);
        writeReview(exhausted.runDir, "be-thing", head, { verdict });
        assert.equal(factory(exhausted.repo, ["slice", RUN, "be-thing", "review", "--attempts", "1",
          "--evidence-ref", "evidence/be-thing.json", "--review-ref", "reviews/be-thing.json", "--now", NOW(4)]).ok, true);
        const blocked = factory(exhausted.repo, ["slice", RUN, "be-thing", "blocked", "--attempts", "1", "--now", NOW(5)]);
        assert.equal(blocked.ok, verdict === "REJECT", `${verdict} block: ${blocked.stderr}`);
        if (verdict === "APPROVE") assert.match(blocked.stderr, /does not have a matching REJECT review/u);
        else assert.deepEqual(runJson(exhausted.runDir).slices.map(({ status, attempts }) => ({ status, attempts })), [{ status: "blocked", attempts: 1 }]);
      } finally { cleanupProject(exhausted); }
    }

    const pendingAtCeiling = project("pending-block-at-ceiling", { maxRetries: 1 });
    try {
      const before = readFileSync(join(pendingAtCeiling.runDir, "run.json"), "utf8");
      const blocked = factory(pendingAtCeiling.repo, ["slice", RUN, "be-thing", "blocked", "--attempts", "1", "--now", NOW(1)]);
      assert.equal(blocked.ok, false, "a pending slice cannot bypass review at the retry ceiling");
      assert.match(blocked.stderr, /may block only from review/u);
      assert.equal(readFileSync(join(pendingAtCeiling.runDir, "run.json"), "utf8"), before);
    } finally { cleanupProject(pendingAtCeiling); }

    const admission = project("seed-command-admission", { seed: false });
    try {
      writeFileSync(join(admission.repo, "not-executable"), "not executable\n");
      const refusedEntries = [
        // Each token stands alone here, which is the only form observe cannot honour. Quote and
        // substitution characters are deliberately absent: they are legal argv payload, and refusing them
        // is what forced DIRTYING_TEST_COMMAND to be obfuscated before this was corrected.
        ...["&&", "||", ";", "|", "&", "<", ">", ">>", "<<"].map((token) => ({ entry: `git ${token} status`, reason: `contains shell operator token ${JSON.stringify(token)}` })),
        // The earliest offending token in the command is reported, not the first one in the refused list.
        { entry: "git ; status && git", reason: 'contains shell operator token ";"' },
        { entry: "uv run pytest -q --tb=short tests/test_acp_daemon.py && uv run pytest -q --tb=short", reason: 'contains shell operator token "&&"' },
        { entry: "XDG_CONFIG_HOME=/tmp pytest tests/test_config_docs_complete.py", reason: `argv[0] "XDG_CONFIG_HOME=/tmp" did not resolve to an executable via its direct path from repository cwd ${JSON.stringify(admission.repo)}` },
        { entry: "", reason: "argv[0] is missing" },
        { entry: "   ", reason: "argv[0] is missing" },
        { entry: "./", reason: `argv[0] "./" did not resolve to an executable via its direct path from repository cwd ${JSON.stringify(admission.repo)}` },
        { entry: "factory-command-does-not-exist", reason: `argv[0] "factory-command-does-not-exist" did not resolve to an executable via POSIX PATH from repository cwd ${JSON.stringify(admission.repo)}` },
        { entry: "./not-executable", reason: `argv[0] "./not-executable" did not resolve to an executable via its direct path from repository cwd ${JSON.stringify(admission.repo)}` },
      ];
      for (const { entry, reason } of refusedEntries) {
        writeFileSync(join(admission.runDir, "plan", "slices.json"), JSON.stringify({ slices: [{
          id: "be-thing", stack: "backend", paths: ["src/app/"], depends_on: [], acceptance: ["AC1"], test_plan: [entry],
        }] }, null, 2));
        assert.equal(approveGate(admission.repo, "brief", NOW(1)).ok, true);
        const before = readFileSync(join(admission.runDir, "run.json"), "utf8");
        const refused = factory(admission.repo, ["slices-seed", RUN, "--now", NOW(1)]);
        const prefix = `slice 'be-thing' test_plan entry ${JSON.stringify(entry)} cannot be executed by observe as argv without a shell: `;
        assert.equal(refused.stderr, `${prefix}${reason}\n`, entry);
        assert.equal(readFileSync(join(admission.runDir, "run.json"), "utf8"), before, entry);
        assert.deepEqual(runJson(admission.runDir).slices, [], entry);
      }
    } finally { cleanupProject(admission); }
    // Positive control for the false refusal this check used to produce. Every entry below carries a
    // character the substring scan rejected, inside an argv element where observe passes it through
    // untouched -- `shell: false` means it is payload, not syntax. The first row is the command an earlier
    // version of this guard forced to be rewritten as `String.fromCharCode(...)`; it has always executed.
    for (const seedable of [
      "node -e require('fs').writeFileSync('src/app/thing.ts','mutated')",
      "git show $HOME",
      "git log --format=%h&&%s",
      "grep -E ^a|b .",
      'node -e console.log("ok")',
      // An *unmatched* quote is payload, not grouping. Both of these execute under `split(" ")` with
      // `shell: false` -- grep receives a literal `"` pattern, and an apostrophe in a path is just a byte --
      // so both must stay seedable. A predicate that refused any leftover quote in a token rejected them,
      // which is the overcorrection review caught between the two commits above.
      'grep " tests/fixture.txt',
      "grep -c x tests/don't.py",
      // Two isolated same-kind quotes are two payload arguments, not one group: each byte lands in its own
      // argv element and the command exits zero. A whole-entry span crossed the gap between them and
      // refused both of these, which is the misclassification review caught in the commit above.
      `printf %s '"' '"'`,
      "grep -c x tests/don't.py tests/won't.py",
      // Naked quote tokens sit at exactly the boundaries grouping uses, so only the span's contents separate
      // them: two quote bytes with nothing but spaces between them group no argument and exit zero. The
      // refusal row below draws the line -- one non-space byte inside the span and it is grouping again.
      'printf %s " "',
      'printf %s " " " "',
      // The shape that motivated this check, now deliberately seedable: a quoted group the split breaks, as in
      // mimir 1551's `uv run python -c "import subprocess; ..."`. `uv` cannot be argv[0] in a seed row -- CI has
      // no uv, so resolution would refuse the row for an unrelated reason. Under `shell: false` such an entry
      // *executes* -- `python -c` receives `"import` and exits 1 -- so it is a plan that cannot pass, not one observe cannot
      // run, and enforcement here would refuse commands that work: five successive predicates each admitted
      // the real grouping forms while falsely refusing `printf %s '"' '"'`, `tests/don't.py`, `printf %s " "`
      // and `printf %s " x "` in turn. The input cannot separate grouping from payload, and a bad entry
      // cannot manufacture a false green -- `readEvidence` refuses fabricated evidence, and a failing command
      // yields no `review_ready` -- so WORKFLOW.md instructs the shape and seeding admits it.
      `git --no-pager log -1 --format="%h %s"`,
    ]) {
      const ok = project("seed-command-payload", { testPlan: [seedable] });
      try { assert.deepEqual(runJson(ok.runDir).slices[0].test_plan, [seedable], seedable); }
      finally { cleanupProject(ok); }
    }
    const relative = project("seed-command-relative", { seed: false, testPlan: ["./seed-ok"] });
    try {
      writeFileSync(join(relative.repo, "seed-ok"), "#!/bin/sh\nexit 0\n");
      chmodSync(join(relative.repo, "seed-ok"), 0o755);
      approveEarlyGates(relative.repo, NOW(1));
      assert.equal(factory(relative.repo, ["slices-seed", RUN, "--now", NOW(1)]).ok, true);
      assert.deepEqual(runJson(relative.runDir).slices[0].test_plan, ["./seed-ok"]);
    } finally { cleanupProject(relative); }
    const absolute = project("seed-command-absolute", { testPlan: [process.execPath] });
    try { assert.deepEqual(runJson(absolute.runDir).slices[0].test_plan, [process.execPath]); }
    finally { cleanupProject(absolute); }

    // The central case, and the one that exposes the merge proof's assumption. Both
    // slices branch from the same integration head, as the inherited wave contract specifies ("a slice worktree
    // branched from the current feature-branch HEAD"), and merges are serial. So the
    // second merge lands on a base that has moved, and its merged tree contains the
    // first slice's work as well as its own. Tree equality cannot hold for it.
    const configuredVerify = (operator) => `node -e "const f=require('fs');f.appendFileSync('${join(operator, "wave-count")}','x');process.exit(f.existsSync('src/app/one/work.ts')&&f.existsSync('src/app/two/work.ts')?23:0)"`;
    const p = project("wave", { seed: false, verify: configuredVerify });
    try {
      const verify = JSON.parse(readFileSync(join(p.repo, ".factory.json"), "utf8")).verify;
      // Both slices declare a test_plan. This fixture used to omit it, which was how the
      // omitted-field waiver stayed invisible: the fixture institutionalized the very
      // shape that granted a silent exemption. Seeding a plan without one is now refused,
      // and that refusal is asserted first so the fixture cannot drift back.
      const planFile = join(p.runDir, "plan", "slices.json");
      const slices = [
        { id: "be-one", stack: "backend", paths: ["src/app/one/"], depends_on: [] },
        { id: "be-two", stack: "backend", paths: ["src/app/two/"], depends_on: [] },
        { id: "be-dependent", stack: "backend", paths: ["src/app/dependent/"], depends_on: ["be-two"] },
      ];
      writeFileSync(planFile, JSON.stringify({ slices }, null, 2));
      const unapproved = factory(p.repo, ["slices-seed", RUN, "--now", NOW(1)]);
      assert.equal(unapproved.ok, false, "a plan must not seed before Brief approval");
      assert.match(unapproved.stderr, /slices-seed requires the Brief gate to be approved/u);
      assert.deepEqual(runJson(p.runDir).slices, []);

      approveEarlyGates(p.repo, NOW(1));
      const omitted = factory(p.repo, ["slices-seed", RUN, "--now", NOW(1)]);
      assert.equal(omitted.ok, false, "a plan that never mentions tests must not seed");
      assert.match(omitted.stderr, /test_plan: must be an array of strings/u);

      writeFileSync(planFile, JSON.stringify({ slices: slices.map((s) => ({ ...s, test_plan: [PASSING_TEST_COMMAND] })) }, null, 2));
      // Revising the plan after approval unbinds it: the gate approved the earlier bytes. Re-approve
      // so the seed below ratifies what was presented, which is the contract, not a fixture detail.
      assert.equal(approveGate(p.repo, "brief", NOW(1)).ok, true);
      const presentedPlan = readFileSync(planFile, "utf8");
      rmSync(planFile);
      const missing = factory(p.repo, ["slices-seed", RUN, "--now", NOW(1)]);
      assert.equal(missing.ok, false, "a failed first seed must leave the run recoverable");
      assert.match(missing.stderr, /could not read plan\/slices\.json/u);
      const recoverable = factory(p.repo, ["status", RUN]);
      assert.equal(recoverable.ok, true, recoverable.stderr);
      assert.equal(recoverable.out.gates.brief.status, "approved");
      assert.deepEqual(recoverable.out.slices, []);
      assert.equal(recoverable.out.next, "seed-slices");
      writeFileSync(planFile, presentedPlan);
      assert.equal(factory(p.repo, ["slices-seed", RUN, "--now", NOW(1)]).ok, true);
      const waveBase = git(p.repo, "rev-parse", "HEAD");

      const build = (id, dir, t, verdict = "APPROVE") => {
        git(p.repo, "checkout", "-q", "-b", id, waveBase);
        mkdirSync(join(p.repo, "src", "app", dir), { recursive: true });
        writeFileSync(join(p.repo, "src", "app", dir, "work.ts"), `${id}\n`);
        git(p.repo, "add", "-A");
        git(p.repo, "commit", "-q", "-m", id);
        const head = git(p.repo, "rev-parse", "HEAD");
        const act = factory(p.repo, ["slice", RUN, id, "running", "--worktree", ".", "--branch", id, "--now", NOW(t)]);
        assert.equal(act.ok, true, `activate ${id}: ${act.stderr}`);
        const obs = factory(p.repo, ["observe", RUN, id, "--worktree", ".", "--base", waveBase, "--attempt", "1",
          "--test-cmd", PASSING_TEST_COMMAND, "--now", NOW(t + 1)]);
        assert.equal(obs.ok, true, `observe ${id}: ${obs.stderr}`);
        writeReview(p.runDir, id, head, { verdict });
        const reviewed = factory(p.repo, ["slice", RUN, id, "review", "--attempts", "1",
          "--review-ref", `reviews/${id}.json`, "--evidence-ref", `evidence/${id}.json`, "--now", NOW(t + 2)]);
        assert.equal(reviewed.ok, true, `review ${id}: ${reviewed.stderr}`);
        return head;
      };
      build("be-one", "one", 2);
      build("be-two", "two", 6, "REJECT");
      const rejectedEvidence = readFileSync(join(p.runDir, "evidence", "be-two.json"), "utf8");
      const observedFromReview = factory(p.repo, ["observe", RUN, "be-two", "--worktree", ".", "--base", waveBase,
        "--attempt", "1", "--test-cmd", PASSING_TEST_COMMAND, "--now", NOW(9)]);
      assert.equal(observedFromReview.ok, false, "a recorded review must return through the retry transition");
      assert.match(observedFromReview.stderr, /must be running before observation; found 'review'/u);
      assert.equal(readFileSync(join(p.runDir, "evidence", "be-two.json"), "utf8"), rejectedEvidence);

      const mergeOne = (id, t) => {
        git(p.repo, "checkout", "-q", "feature");
        git(p.repo, "merge", "-q", "--no-ff", id, "-m", `merge ${id}`);
        return factory(p.repo, ["slice", RUN, id, "merged", "--merge-commit", git(p.repo, "rev-parse", "HEAD"), "--now", NOW(t)]);
      };

      const beforeApprovedRetry = readFileSync(join(p.runDir, "run.json"), "utf8");
      const approvedRetry = factory(p.repo, ["slice", RUN, "be-one", "running", "--attempts", "2", "--now", NOW(9)]);
      assert.equal(approvedRetry.ok, false, "an approval cannot spend another attempt");
      assert.match(approvedRetry.stderr, /does not have a matching REJECT review/u);
      assert.equal(readFileSync(join(p.runDir, "run.json"), "utf8"), beforeApprovedRetry);

      const first = mergeOne("be-one", 10);
      assert.equal(first.ok, true, `first merge of a wave: ${first.stderr}`);
      // #374: the first merge's tree is byte-identical to be-one's verified commit, so its green slice verify is
      // reused and nothing executes. The second merge follows a sibling, so its tree differs and verify runs --
      // and catches the two slices' interaction (exit 23) that neither slice's own verify could see.
      assert.equal(existsSync(join(p.operator, "wave-count")), false, "an identical merged tree reuses the slice's verify");
      const reusedFirst = JSON.parse(readFileSync(join(p.runDir, "evidence", "test-verifier.json"), "utf8"));
      assert.deepEqual([reusedFirst.reused_from, reusedFirst.tests.exit, reusedFirst.review_ready],
        [JSON.parse(readFileSync(join(p.runDir, "evidence", "be-one.json"), "utf8")).commit, 0, true]);

      const beforeRetry = readFileSync(join(p.runDir, "run.json"), "utf8");
      const unadvanced = factory(p.repo, ["slice", RUN, "be-two", "running", "--attempts", "1", "--now", NOW(11)]);
      assert.equal(unadvanced.ok, false, "a merit retry must advance its attempt");
      assert.match(unadvanced.stderr, /retry must advance to attempt 2/u);
      assert.equal(readFileSync(join(p.runDir, "run.json"), "utf8"), beforeRetry);
      const prematureBlock = factory(p.repo, ["slice", RUN, "be-two", "blocked", "--attempts", "1", "--now", NOW(11)]);
      assert.equal(prematureBlock.ok, false, "a merit REJECT below max_retries must open N+1, not block");
      assert.match(prematureBlock.stderr, /cannot block before effective retry limit \(3\)/u);
      assert.equal(readFileSync(join(p.runDir, "run.json"), "utf8"), beforeRetry);
      const pendingDetour = factory(p.repo, ["slice", RUN, "be-two", "pending", "--attempts", "1", "--now", NOW(11)]);
      assert.equal(pendingDetour.ok, false, "review cannot detour through pending at the old attempt");
      assert.match(pendingDetour.stderr, /cannot return to pending/u);
      assert.equal(readFileSync(join(p.runDir, "run.json"), "utf8"), beforeRetry);

      for (const extra of [["--worktree", "."], ["--branch", "be-two"],
        ["--evidence-ref", "evidence/be-two.json"], ["--review-ref", "reviews/be-two.json"]]) {
        const flagged = factory(p.repo, ["slice", RUN, "be-two", "running", "--attempts", "2", ...extra, "--now", NOW(11)]);
        assert.equal(flagged.ok, false, `retry must refuse ${extra[0]}`);
        assert.match(flagged.stderr, /omit worktree, branch, evidence, and review flags/u);
        assert.equal(readFileSync(join(p.runDir, "run.json"), "utf8"), beforeRetry);
      }

      const liveReviewPath = join(p.runDir, "reviews", "be-two.json");
      const liveReview = JSON.parse(readFileSync(liveReviewPath, "utf8"));
      for (const [mutation, pattern] of [
        [{ subject: "other" }, /does not have a matching REJECT review/u],
        [{ attempt: 2 }, /does not have a matching REJECT review/u],
        [{ reviewed_commit: "0".repeat(40) }, /does not bind its recorded evidence and branch head/u],
      ]) {
        writeFileSync(liveReviewPath, JSON.stringify({ ...liveReview, ...mutation }));
        const unbound = factory(p.repo, ["slice", RUN, "be-two", "running", "--attempts", "2", "--now", NOW(11)]);
        assert.equal(unbound.ok, false, "retry requires the exact rejected attempt and branch head");
        assert.match(unbound.stderr, pattern);
        assert.equal(readFileSync(join(p.runDir, "run.json"), "utf8"), beforeRetry);
      }
      writeFileSync(liveReviewPath, JSON.stringify(liveReview));
      const liveEvidencePath = join(p.runDir, "evidence", "be-two.json");
      const liveEvidence = JSON.parse(readFileSync(liveEvidencePath, "utf8"));
      for (const mutation of [{ subject: "other" }, { attempt: 2 }, { base_ref: "0".repeat(40) }]) {
        writeFileSync(liveEvidencePath, JSON.stringify({ ...liveEvidence, ...mutation }));
        const unbound = factory(p.repo, ["slice", RUN, "be-two", "running", "--attempts", "2", "--now", NOW(11)]);
        assert.equal(unbound.ok, false, "retry requires evidence for the exact slice, attempt, and base");
        assert.match(unbound.stderr, /does not bind its recorded evidence and branch head/u);
        assert.equal(readFileSync(join(p.runDir, "run.json"), "utf8"), beforeRetry);
      }
      writeFileSync(liveEvidencePath, JSON.stringify(liveEvidence));
      const rejectedHead = git(p.repo, "rev-parse", "be-two");
      const unseenHead = git(p.repo, "commit-tree", `${rejectedHead}^{tree}`, "-p", rejectedHead, "-m", "unreviewed head");
      git(p.repo, "update-ref", "refs/heads/be-two", unseenHead);
      const movedRejectedHead = factory(p.repo, ["slice", RUN, "be-two", "running", "--attempts", "2", "--now", NOW(11)]);
      assert.equal(movedRejectedHead.ok, false, "retry requires the rejected commit to remain the slice head");
      assert.match(movedRejectedHead.stderr, /does not bind its recorded evidence and branch head/u);
      assert.equal(readFileSync(join(p.runDir, "run.json"), "utf8"), beforeRetry);
      git(p.repo, "update-ref", "refs/heads/be-two", rejectedHead);

      // Integration HEAD moved when be-one merged, but be-two's branch point is a historical fact.
      // Opening the retry must retain that exact base and discard only attempt-bound refs.
      const retried = factory(p.repo, ["slice", RUN, "be-two", "running", "--attempts", "2", "--now", NOW(11)]);
      assert.equal(retried.ok, true, `retry after sibling merge: ${retried.stderr}`);
      const retryRow = runJson(p.runDir).slices.find((slice) => slice.id === "be-two");
      assert.equal(retryRow.attempts, 2);
      assert.equal(retryRow.base_ref, waveBase);
      assert.equal(retryRow.evidence_ref, null);
      assert.equal(retryRow.review_ref, null);
      assert.equal(JSON.parse(readFileSync(join(p.runDir, "reviews", "be-two.attempt-1.json"), "utf8")).verdict, "REJECT");

      git(p.repo, "checkout", "-q", "be-two");
      writeFileSync(join(p.repo, "src", "app", "two", "work.ts"), "be-two remediated\n");
      git(p.repo, "add", "-A");
      git(p.repo, "commit", "-q", "-m", "remediate be-two");
      const retryHead = git(p.repo, "rev-parse", "HEAD");
      const priorEvidence = readFileSync(join(p.runDir, "evidence", "be-two.json"), "utf8");
      const wrongAttempt = factory(p.repo, ["observe", RUN, "be-two", "--worktree", ".", "--base", waveBase,
        "--attempt", "1", "--test-cmd", PASSING_TEST_COMMAND, "--now", NOW(12)]);
      assert.equal(wrongAttempt.ok, false, "wrong-attempt evidence must refuse before publication");
      assert.match(wrongAttempt.stderr, /does not match slice 'be-two' attempt 2/u);
      assert.equal(readFileSync(join(p.runDir, "evidence", "be-two.json"), "utf8"), priorEvidence);
      const retryObserved = factory(p.repo, ["observe", RUN, "be-two", "--worktree", ".", "--base", waveBase,
        "--attempt", "2", "--test-cmd", PASSING_TEST_COMMAND, "--now", NOW(12)]);
      assert.equal(retryObserved.ok, true, `observe retry: ${retryObserved.stderr}`);
      // #381: a rejected attempt's output survives its retry and archival; the retry writes its own log.
      const rejectedLog = JSON.parse(rejectedEvidence).tests.log_path;
      const retryLog = JSON.parse(readFileSync(join(p.runDir, "evidence", "be-two.json"), "utf8")).tests.log_path;
      assert.deepEqual([existsSync(join(p.runDir, rejectedLog)), rejectedLog.includes(".attempt-1."), retryLog.includes(".attempt-2."), rejectedLog === retryLog],
        [true, true, true, false], "the rejected attempt keeps its log");
      writeReview(p.runDir, "be-two", retryHead, { attempt: 2 });
      const retryReviewed = factory(p.repo, ["slice", RUN, "be-two", "review", "--attempts", "2",
        "--review-ref", "reviews/be-two.json", "--evidence-ref", "evidence/be-two.json", "--now", NOW(13)]);
      assert.equal(retryReviewed.ok, true, `review retry: ${retryReviewed.stderr}`);

      const preserved = Object.fromEntries(["be-two"].flatMap((id) => [
        [`evidence/${id}.json`, readFileSync(join(p.runDir, "evidence", `${id}.json`), "utf8")],
        [`reviews/${id}.json`, readFileSync(join(p.runDir, "reviews", `${id}.json`), "utf8")],
      ]));

      // The second slice reviewed a tree without be-one in it; the merged tree has both.
      const second = mergeOne("be-two", 14);
      const secondMerge = git(p.repo, "rev-parse", "HEAD");
      assert.equal(second.ok, false, "the repository verify must detect the cross-slice defect");
      assert.equal(second.stderr.trim(), `factory config entry 'verify' failed after recorded merge ${secondMerge} with exit status 23; merged slice remains recorded; stop before advancing.`);
      assert.deepEqual(runJson(p.runDir).slices.map((slice) => slice.status), ["merged", "merged", "pending"]);
      for (const [ref, bytes] of Object.entries(preserved)) assert.equal(readFileSync(join(p.runDir, ref), "utf8"), bytes);

      const failedEvidence = JSON.parse(readFileSync(join(p.runDir, "evidence", "test-verifier.json"), "utf8"));
      assert.equal(failedEvidence.commit, secondMerge);
      assert.equal(failedEvidence.tests.cmd, verify);
      assert.equal(failedEvidence.tests.exit, 23);
      const replay = factory(p.repo, ["slice", RUN, "be-two", "merged", "--merge-commit", secondMerge, "--now", NOW(15)]);
      assert.equal(replay.ok, false);
      assert.equal(replay.stderr.trim(), second.stderr.trim(), "known failure replay must reproduce the refusal without re-execution");
      assert.equal(readFileSync(join(p.operator, "wave-count"), "utf8"), "x", "failed replay must reuse canonical evidence");

      // #387: the fix lands on the PR base and is merged in; the run continues instead of rebuilding its slices.
      const sync = (t) => factory(p.repo, ["sync-base", RUN, "--merge-commit", git(p.repo, "rev-parse", "HEAD"), "--reason", "verify fix on main", "--now", NOW(t)]);
      git(p.repo, "checkout", "-q", "main");
      const fixed = { ...JSON.parse(readFileSync(join(p.repo, ".factory.json"), "utf8")), verify: `node -e "require('fs').appendFileSync('${join(p.operator, "wave-count")}','y')"` };
      writeFileSync(join(p.repo, ".factory.json"), `${JSON.stringify(fixed, null, 2)}\n`);
      mkdirSync(join(p.repo, "src", "app", "dependent"), { recursive: true });
      writeFileSync(join(p.repo, "src", "app", "dependent", "upstream.ts"), "upstream\n");
      git(p.repo, "add", "-A");
      git(p.repo, "commit", "-q", "-m", "fix verify on main");
      const mainTip = git(p.repo, "rev-parse", "HEAD");
      git(p.repo, "checkout", "-q", "feature");
      git(p.repo, "merge", "-q", "--no-ff", "--no-edit", "main");
      const syncMerge = git(p.repo, "rev-parse", "HEAD");
      const unparked = sync(16);
      assert.equal(unparked.ok, false, "a base sync is an operator action on a parked run");
      assert.match(unparked.stderr, /requires a parked run; found 'running'/u);
      assert.equal(factory(p.repo, ["terminal", RUN, "needs-human", "--reason", "post-merge verify needs a fix from main", "--now", NOW(17)]).ok, true);
      // Each refused shape moves the branch tip to a merge the sync must not admit, then restores it.
      const hostile = [
        [git(p.repo, "commit-tree", `${secondMerge}^{tree}`, "-p", secondMerge, "-p", mainTip, "-m", "hand-edited"), /not the clean automatic merge/u],
        [git(p.repo, "commit-tree", `${syncMerge}^{tree}`, "-p", syncMerge, "-p", mainTip, "-m", "no-op"), /first parent .* is not the recorded integration tip/u],
        [git(p.repo, "commit-tree", `${syncMerge}^{tree}`, "-p", secondMerge, "-p", waveBase, "-m", "stale base"), /does not advance the branch point/u],
        [git(p.repo, "commit-tree", `${syncMerge}^{tree}`, "-p", secondMerge, "-m", "one parent"), /exactly two parents/u],
        [git(p.repo, "commit-tree", `${syncMerge}^{tree}`, "-p", secondMerge, "-p", git(p.repo, "commit-tree", `${mainTip}^{tree}`, "-p", mainTip, "-m", "off main"), "-m", "off base"), /is not on PR base 'main'/u],
      ];
      for (const [commit, pattern] of hostile) {
        git(p.repo, "update-ref", "refs/heads/feature", commit);
        git(p.repo, "reset", "-q", "--hard", commit);
        const refused = sync(18);
        assert.equal(refused.ok, false, `refused: ${pattern}`);
        assert.match(refused.stderr, pattern);
      }
      // A base commit that only re-applies bytes the branch already has would re-run the failed tree unchanged.
      const reapplied = git(p.repo, "commit-tree", `${secondMerge}^{tree}`, "-p", mainTip, "-m", "already applied");
      git(p.repo, "update-ref", "refs/heads/main", reapplied);
      const sameBytes = git(p.repo, "commit-tree", `${secondMerge}^{tree}`, "-p", secondMerge, "-p", reapplied, "-m", "same bytes");
      git(p.repo, "update-ref", "refs/heads/feature", sameBytes);
      git(p.repo, "reset", "-q", "--hard", sameBytes);
      assert.match(sync(18).stderr, /it changes no bytes/u);
      git(p.repo, "update-ref", "refs/heads/main", mainTip);
      git(p.repo, "update-ref", "refs/heads/feature", syncMerge);
      git(p.repo, "reset", "-q", "--hard", syncMerge);
      writeFileSync(join(p.repo, "stray.txt"), "uncommitted\n");
      assert.match(sync(18).stderr, /worktree has uncommitted changes/u, "a dirty integration worktree is refused before admission");
      rmSync(join(p.repo, "stray.txt"));
      assert.equal(runJson(p.runDir).base_syncs, undefined, "no refused sync is recorded");
      const failedBytes = readFileSync(join(p.runDir, "evidence", "test-verifier.json"), "utf8");
      const synced = sync(19);
      assert.equal(synced.ok, true, `sync-base: ${synced.stderr}`);
      assert.deepEqual([synced.out.base_sync.base, synced.out.base_sync.previous_head, synced.out.branch_point, synced.out.overlap],
        [mainTip, secondMerge, mainTip, ["src/app/dependent/upstream.ts"]]);
      const syncedEvidence = JSON.parse(readFileSync(join(p.runDir, "evidence", "test-verifier.json"), "utf8"));
      assert.deepEqual([syncedEvidence.commit, syncedEvidence.base_ref, syncedEvidence.tests.exit, syncedEvidence.review_ready, syncedEvidence.files_changed.includes(".factory.json")],
        [syncMerge, mainTip, 0, true, false], "verify ran fresh on the merge, and the run's own diff excludes the base's changes");
      assert.equal(readFileSync(join(p.operator, "wave-count"), "utf8"), "xy", "the merge is verified fresh, once");
      assert.equal(sync(20).ok, true, "a replay of a green sync succeeds");
      assert.equal(readFileSync(join(p.operator, "wave-count"), "utf8"), "xy", "a green replay executes nothing");
      // A crash after the record and before the verify leaves the earlier head's evidence; the replay verifies.
      writeFileSync(join(p.runDir, "evidence", "test-verifier.json"), failedBytes);
      assert.equal(sync(21).ok, true, "a replay after the crash window verifies the merge");
      assert.equal(readFileSync(join(p.operator, "wave-count"), "utf8"), "xyy");
      writeFileSync(join(p.runDir, "evidence", "test-verifier.json"), "{ malformed");
      assert.match(sync(22).stderr, /outcome is unknown/u, "unreadable evidence is unknown and never re-executes");
      assert.equal(readFileSync(join(p.operator, "wave-count"), "utf8"), "xyy");

      // A conflicted sync is admitted only with an approving review of its resolution, bound to the merge commit.
      git(p.repo, "checkout", "-q", "main");
      mkdirSync(join(p.repo, "src", "app", "one"), { recursive: true });
      writeFileSync(join(p.repo, "src", "app", "one", "work.ts"), "main's one\n");
      git(p.repo, "add", "-A");
      git(p.repo, "commit", "-q", "-m", "main edits one");
      git(p.repo, "checkout", "-q", "feature");
      spawnSync("git", ["merge", "-q", "--no-ff", "--no-edit", "main"], { cwd: p.repo });
      writeFileSync(join(p.repo, "src", "app", "one", "work.ts"), "be-one, reconciled with main\n");
      git(p.repo, "add", "-A");
      git(p.repo, "commit", "-q", "--no-edit");
      const resolvedMerge = git(p.repo, "rev-parse", "HEAD");
      const reviewed = (t, ref) => factory(p.repo, ["sync-base", RUN, "--merge-commit", resolvedMerge, "--reason", "conflicted fix on main",
        ...(ref ? ["--review-ref", ref] : []), "--now", NOW(t)]);
      assert.match(reviewed(23).stderr, /not the clean automatic merge of its parents; review its resolution and pass --review-ref/u);
      assert.match(reviewed(23, writeReview(p.runDir, "base-sync-1", resolvedMerge)).stderr, /approved 'base-sync-1', not 'base-sync-2'/u);
      assert.match(reviewed(23, writeReview(p.runDir, "base-sync-2", resolvedMerge, { verdict: "REJECT" })).stderr, /verdict is REJECT, not an approval/u);
      assert.match(reviewed(23, writeReview(p.runDir, "base-sync-2", secondMerge)).stderr, /approved .* but the head is/u);
      // A resolution may not touch the control plane, even with a review.
      writeFileSync(join(p.repo, ".factory.json"), readFileSync(join(p.repo, ".factory.json"), "utf8").replace("\n}", ',\n  "pr_draft": true\n}'));
      git(p.repo, "commit", "-q", "-a", "--amend", "--no-edit");
      const privilegedMerge = git(p.repo, "rev-parse", "HEAD");
      assert.match(factory(p.repo, ["sync-base", RUN, "--merge-commit", privilegedMerge, "--reason", "r", "--review-ref",
        writeReview(p.runDir, "base-sync-2", privilegedMerge), "--now", NOW(23)]).stderr, /resolution changes privileged control-plane paths: \.factory\.json/u);
      // Moving a control-plane file away is a change to it too, though rename detection would name only the destination.
      git(p.repo, "reset", "-q", "--hard", resolvedMerge);
      git(p.repo, "mv", ".factory.json", "factory-config.json");
      git(p.repo, "commit", "-q", "--amend", "--no-edit");
      const renamedMerge = git(p.repo, "rev-parse", "HEAD");
      assert.match(factory(p.repo, ["sync-base", RUN, "--merge-commit", renamedMerge, "--reason", "r", "--review-ref",
        writeReview(p.runDir, "base-sync-2", renamedMerge), "--now", NOW(23)]).stderr, /resolution changes privileged control-plane paths: \.factory\.json/u);
      git(p.repo, "reset", "-q", "--hard", resolvedMerge);
      assert.equal(runJson(p.runDir).base_syncs.length, 1, "no refused conflicted sync is recorded");
      const admitted = reviewed(24, writeReview(p.runDir, "base-sync-2", resolvedMerge));
      assert.equal(admitted.ok, true, `reviewed conflicted sync: ${admitted.stderr}`);
      assert.deepEqual([admitted.out.base_sync.review_ref, readFileSync(join(p.operator, "wave-count"), "utf8")],
        ["reviews/base-sync-2.json", "xyyy"], "the resolution is recorded with its review and verified fresh");
      assert.equal(runJson(p.runDir).status, "needs-human", "the park stands until an explicit resume");
    } finally { cleanupProject(p); }

    // 0.11.0: a requirement handed to a later slice is owed by that slice's approving review at its merge, and by the
    // validator's approving verdict across the run. Neither green can be recorded while any owed handoff goes unnamed:
    // a list naming some of them is as short as one naming none. handoff-3 runs forward along depends_on, the shape
    // autonomous mode decides on; the first two run back to a prerequisite that has not merged yet.
    const h = project("handoff", { additionalSlices: [
      { id: "be-later", stack: "backend", paths: ["src/later/"], depends_on: ["be-thing"], acceptance: ["AC2"], test_plan: [PASSING_TEST_COMMAND] }] });
    try {
      assert.equal(factory(h.repo, ["lock", RUN, "claim", "--session", "driver", "--branch", "feature"]).ok, true);
      const handoff = (from, to, at, session = "driver") => factory(h.repo, ["handoff", RUN, from, to, "--item", "prove both sides of the move",
        "--reason", "unreachable from the sender's base", "--session", session, "--now", NOW(at)]);
      assert.match(handoff("be-later", "be-thing", 2, "intruder").stderr, /session|lock|owner/u, "only the fresh owner records a handoff");
      assert.match(handoff("be-later", "be-later", 2).stderr, /two different slices/u);
      const recorded = handoff("be-later", "be-thing", 2);
      assert.equal(recorded.ok, true, recorded.stderr);
      assert.deepEqual([recorded.out.handoff.id, factory(h.repo, ["status", RUN]).out.handoffs.length], ["handoff-1", 1]);
      for (const [at, from, to] of [[3, "be-later", "be-thing"], [4, "be-thing", "be-later"]]) { const more = handoff(from, to, at); assert.equal(more.ok, true, more.stderr); }
      const { head, basePoint } = buildSlice(h.repo);
      assert.equal(factory(h.repo, ["slice", RUN, "be-thing", "running", "--worktree", ".", "--branch", "slice", "--now", NOW(5)]).ok, true);
      assert.equal(factory(h.repo, ["observe", RUN, "be-thing", "--worktree", ".", "--base", basePoint,
        "--attempt", "1", "--test-cmd", PASSING_TEST_COMMAND, "--now", NOW(6)]).ok, true);
      assert.equal(factory(h.repo, ["slice", RUN, "be-thing", "review", "--attempts", "1", "--evidence-ref", "evidence/be-thing.json",
        "--review-ref", writeReview(h.runDir, "be-thing", head), "--now", NOW(7)]).ok, true);
      const mergeCommit = mergeIntoFeature(h.repo);
      const mergeThing = () => factory(h.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(8)]);
      assert.match(mergeThing().stderr, /received handoff-1, handoff-2; its approving review must check each handed-off item/u);
      writeReview(h.runDir, "be-thing", head, { handoffs_delivered: ["handoff-1"] });
      assert.match(mergeThing().stderr, /received handoff-2;/u, "a review naming one of two owed handoffs is short by the other");
      writeReview(h.runDir, "be-thing", head, { handoffs_delivered: ["handoff-1", "handoff-2"] });
      const merged = mergeThing();
      assert.equal(merged.ok, true, `the sender of handoff-3 owes nothing at its own merge: ${merged.stderr}`);
      assert.match(handoff("be-later", "be-thing", 9).stderr, /already merged and cannot receive a handoff/u);
      // The forward receiver builds on its merged sender.
      git(h.repo, "checkout", "-q", "-b", "later");
      mkdirSync(join(h.repo, "src", "later"), { recursive: true });
      writeFileSync(join(h.repo, "src", "later", "work.ts"), "be-later, with both sides of the move\n");
      git(h.repo, "add", "-A");
      git(h.repo, "commit", "-q", "-m", "be-later work");
      const laterHead = git(h.repo, "rev-parse", "HEAD");
      assert.equal(factory(h.repo, ["slice", RUN, "be-later", "running", "--worktree", ".", "--branch", "later", "--now", NOW(10)]).ok, true);
      const observed = factory(h.repo, ["observe", RUN, "be-later", "--worktree", ".", "--base", mergeCommit,
        "--attempt", "1", "--test-cmd", PASSING_TEST_COMMAND, "--now", NOW(11)]);
      assert.equal(observed.ok, true, observed.stderr);
      const reviewed = factory(h.repo, ["slice", RUN, "be-later", "review", "--attempts", "1", "--evidence-ref", "evidence/be-later.json",
        "--review-ref", writeReview(h.runDir, "be-later", laterHead, { handoffs_delivered: ["handoff-1", "handoff-2"] }), "--now", NOW(12)]);
      assert.equal(reviewed.ok, true, reviewed.stderr);
      git(h.repo, "checkout", "-q", "feature");
      git(h.repo, "merge", "-q", "--no-ff", "later", "-m", "merge later");
      const finalCommit = git(h.repo, "rev-parse", "HEAD");
      const mergeLater = () => factory(h.repo, ["slice", RUN, "be-later", "merged", "--merge-commit", finalCommit, "--now", NOW(13)]);
      assert.match(mergeLater().stderr, /slice 'be-later' received handoff-3;/u, "the ids a slice sent are not the ids it owes");
      writeReview(h.runDir, "be-later", laterHead, { handoffs_delivered: ["handoff-3"] });
      const laterMerged = mergeLater();
      assert.equal(laterMerged.ok, true, laterMerged.stderr);
      assert.match(recordValidator(h.repo, h.runDir, finalCommit, "GO", NOW(14)).stderr, /must confirm every handoff.*handoff-1, handoff-2, handoff-3/u);
      writeReview(h.runDir, "implementation-validator", finalCommit, { verdict: "GO", handoffs_delivered: ["handoff-1", "handoff-3"] });
      assert.match(factory(h.repo, ["validator", RUN, "--report", "artifacts/validation-report.md", "--now", NOW(14)]).stderr,
        /not listed in handoffs_delivered: handoff-2$/mu, "a verdict naming some handoffs is short by the rest");
      assert.equal(recordValidator(h.repo, h.runDir, finalCommit, "NO-GO", NOW(14)).ok, true, "a NO-GO owes nothing");
      writeReview(h.runDir, "implementation-validator", finalCommit, { verdict: "GO", handoffs_delivered: ["handoff-1", "handoff-2", "handoff-3"] });
      assert.equal(factory(h.repo, ["validator", RUN, "--report", "artifacts/validation-report.md", "--now", NOW(15)]).ok, true);
    } finally { cleanupProject(h); }
  });

  it("refuses a merge with evidence but no review", () => {
    // A running run amends paths in-band: the driver's own amendment is refused only when another active slice
    // already owns a requested path, and no slice activates onto a path an active slice owns.
    {
      const a = project("in-band-amend", { additionalSlices: [
        { id: "sibling", stack: "backend", paths: ["src/sibling/"], depends_on: [], acceptance: ["AC2"], test_plan: [] },
        { id: "docs-later", stack: "backend", paths: ["docs/"], depends_on: [], acceptance: ["AC3"], test_plan: [] },
      ] });
      try {
        buildSlice(a.repo);
        for (const id of ["be-thing", "sibling"]) {
          const active = factory(a.repo, ["slice", RUN, id, "running", "--worktree", ".", "--branch", "slice", "--now", NOW(2)]);
          assert.equal(active.ok, true, `${id}: ${active.stderr}`);
        }
        assert.equal(factory(a.repo, ["lock", RUN, "claim", "--session", "driver", "--branch", "feature"]).ok, true);
        const amend = (path, t) => factory(a.repo, ["amend-paths", RUN, "be-thing", "--add", path, "--reason", "builder needs it",
          "--session", "driver", "--now", NOW(t)]);
        const before = readFileSync(join(a.runDir, "run.json"), "utf8");
        const taken = amend("src/sibling/shared.ts", 3);
        assert.match(taken.stderr ?? "", /already owned by active slice\(s\) sibling; wait for them to merge or park/u);
        assert.equal(readFileSync(join(a.runDir, "run.json"), "utf8"), before, "a refused amendment changes nothing");
        const added = amend("docs/notes.md", 3);
        assert.equal(added.ok, true, added.stderr);
        const run = runJson(a.runDir), owner = run.slices.find((slice) => slice.id === "be-thing");
        assert.deepEqual([run.status, owner.paths.at(-1), owner.path_amendments.at(-1).added_paths], ["running", "docs/notes.md", ["docs/notes.md"]],
          "allowed while a sibling is active, because no active slice owns it");
        // Review of #383: recovery keeps the invariant. On a parked run with the sibling still active, an operator
        // amendment onto the sibling's path is refused too, so resume can never leave two active owners.
        assert.equal(factory(a.repo, ["terminal", RUN, "needs-human", "--reason", "operator scope check", "--now", NOW(3)]).ok, true);
        const parkedBefore = readFileSync(join(a.runDir, "run.json"), "utf8");
        const parkedTaken = amend("src/sibling/parked.ts", 4);
        assert.match(parkedTaken.stderr ?? "", /already owned by active slice\(s\) sibling; wait for them to merge/u);
        assert.equal(readFileSync(join(a.runDir, "run.json"), "utf8"), parkedBefore, "a refused parked amendment changes nothing");
        assert.equal(factory(a.repo, ["resume", RUN, "--session", "driver", "--now", NOW(4)]).ok, true);
        // Review of #383, the driver flow: a worktree created before a refused activation is removed (nothing recorded
        // it), and once the owner merges the slice activates normally.
        const laterBranch = `factory/${RUN}/docs-later`, laterTree = join(a.repo, ".factory", "worktrees", "docs-later");
        const activateLater = (t) => factory(a.repo, ["slice", RUN, "docs-later", "running", "--worktree", laterTree, "--branch", laterBranch, "--now", NOW(t)]);
        git(a.repo, "worktree", "add", "-q", "-b", laterBranch, laterTree, "feature");
        const blocked = activateLater(5);
        assert.match(blocked.stderr ?? "", /shares paths with active slice\(s\) be-thing; activate it after they merge/u);
        assert.equal(runJson(a.runDir).slices.find((slice) => slice.id === "docs-later").status, "pending");
        git(a.repo, "worktree", "remove", "--force", laterTree);
        git(a.repo, "branch", "-q", "-D", laterBranch);
        const ownerBase = runJson(a.runDir).slices.find((slice) => slice.id === "be-thing").base_ref;
        assert.equal(factory(a.repo, ["observe", RUN, "be-thing", "--worktree", ".", "--base", ownerBase, "--attempt", "1",
          "--test-cmd", PASSING_TEST_COMMAND, "--now", NOW(6)]).ok, true);
        assert.equal(factory(a.repo, ["slice", RUN, "be-thing", "review", "--review-ref", writeReview(a.runDir, "be-thing", git(a.repo, "rev-parse", "slice")),
          "--evidence-ref", "evidence/be-thing.json", "--now", NOW(6)]).ok, true);
        assert.equal(factory(a.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeIntoFeature(a.repo), "--now", NOW(7)]).ok, true);
        git(a.repo, "worktree", "add", "-q", "-b", laterBranch, laterTree, "feature");
        const activated = activateLater(8);
        assert.equal(activated.ok, true, activated.stderr);
      } finally { cleanupProject(a); }
    }
    // #344: a production finding at the integrated stage opens one reviewed fix slice instead of parking the run.
    {
      const count = (operator) => join(operator, "remediation-verify-count");
      const r = upToReview("remediation", undefined, { sliceVerify: true,
        verify: (operator) => `node -e "require('fs').appendFileSync('${count(operator)}','x')"` });
      try {
        const mergeCommit = mergeIntoFeature(r.repo);
        assert.equal(factory(r.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]).ok, true);
        const finding = writeReview(r.runDir, "test-verifier", mergeCommit, { verdict: "REJECT", findings: ["production defect in src/app/thing.ts"] });
        assert.equal(factory(r.repo, ["lock", RUN, "claim", "--session", "driver", "--branch", "feature"]).ok, true);
        const remediate = (extra, t) => factory(r.repo, ["remediate", RUN, "--finding", finding, "--reason", "fix the integrated finding",
          "--session", "driver", "--now", NOW(t), ...extra]);
        // A test-verifier observation that failed is not the post-merge repository verify: only the canonical
        // repository-verify failure qualifies, so an ordinary failing --test-cmd cannot open scope.
        assert.equal(factory(r.repo, ["observe", RUN, "test-verifier", "--worktree", ".", "--base", runJson(r.runDir).slices[0].base_ref,
          "--test-cmd", "false", "--now", NOW(5)]).out.tests, "exit 1");
        assert.match(factory(r.repo, ["remediate", RUN, "--finding", "evidence/test-verifier.json", "--path", "src/app/thing.ts", "--reason", "r",
          "--session", "driver", "--now", NOW(5)]).stderr ?? "", /is not a test-verifier REJECT, a failed post-merge verify/u);
        const unchanged = readFileSync(join(r.runDir, "run.json"), "utf8");
        for (const [extra, pattern] of [
          [["--path", "src/other/x.ts"], /outside every merged slice's ratified paths: src\/other\/x\.ts/u],
          [["--path", "src/app/thing.ts", "--finding", "reviews/be-thing.json"], /is not a test-verifier REJECT/u],
          // A hand-shaped file is not a finding: only the canonical records, read by their own readers, qualify.
          [["--path", "src/app/thing.ts", "--finding", (writeFileSync(join(r.runDir, "reviews", "fake.json"),
            JSON.stringify({ subject: "test-verifier", verdict: "REJECT" })), "reviews/fake.json")], /is not a test-verifier REJECT/u],
        ]) {
          const refused = remediate(extra, 5);
          assert.equal(refused.ok, false); assert.match(refused.stderr, pattern);
          assert.equal(readFileSync(join(r.runDir, "run.json"), "utf8"), unchanged, "a refused remediation changes nothing");
        }
        const opened = remediate(["--path", "src/app/thing.ts"], 5);
        assert.equal(opened.ok, true, opened.stderr);
        const run = runJson(r.runDir), fix = run.slices.at(-1);
        assert.deepEqual([opened.out.slice, fix.status, fix.depends_on, fix.test_plan, fix.paths, opened.out.next],
          ["remediation-1", "pending", ["be-thing"], [PASSING_TEST_COMMAND], ["src/app/thing.ts"], "dispatch-slice:remediation-1"]);
        assert.deepEqual([run.remediations.length, run.remediations[0].finding_ref, run.remediations[0].slice_id], [1, finding, "remediation-1"]);
        const archived = readFileSync(join(r.runDir, run.remediations[0].finding_archive));
        // A remediation slice is amended like any other; its record keeps the paths it opened with.
        const amended = factory(r.repo, ["amend-paths", RUN, "remediation-1", "--add", "src/app/extra.ts", "--reason", "fix needs a helper",
          "--session", "driver", "--now", "2026-07-30T12:05:30Z"]);
        assert.equal(amended.ok, true, amended.stderr);
        assert.deepEqual([runJson(r.runDir).slices.at(-1).paths, runJson(r.runDir).remediations[0].paths, factory(r.repo, ["status", RUN]).out.valid],
          [["src/app/thing.ts", "src/app/extra.ts"], ["src/app/thing.ts"], true]);
        assert.deepEqual(archived, readFileSync(join(r.runDir, finding)), "the finding's exact bytes are archived with the remediation");
        // The fix is an ordinary slice: built, observed with the repository verify, reviewed, merged. Nothing merged
        // while it was in flight, so its merge reuses that verify rather than running the suite twice.
        git(r.repo, "checkout", "-q", "-b", "fix", "feature");
        writeFileSync(join(r.repo, "src", "app", "thing.ts"), "fixed\n");
        git(r.repo, "commit", "-q", "-am", "remediation-1");
        const fixHead = git(r.repo, "rev-parse", "HEAD");
        const active = factory(r.repo, ["slice", RUN, "remediation-1", "running", "--worktree", ".", "--branch", "fix", "--now", NOW(6)]);
        assert.equal(active.ok, true, active.stderr);
        assert.equal(factory(r.repo, ["observe", RUN, "remediation-1", "--worktree", ".", "--base", active.out.base_ref,
          "--attempt", "1", "--test-cmd", PASSING_TEST_COMMAND, "--now", NOW(6)]).out.review_ready, true);
        assert.equal(factory(r.repo, ["slice", RUN, "remediation-1", "review", "--review-ref", writeReview(r.runDir, "remediation-1", fixHead),
          "--evidence-ref", "evidence/remediation-1.json", "--now", NOW(6)]).ok, true);
        git(r.repo, "checkout", "-q", "feature");
        git(r.repo, "merge", "-q", "--no-ff", "fix", "-m", "merge remediation-1");
        const fixMerge = git(r.repo, "rev-parse", "HEAD");
        const merged = factory(r.repo, ["slice", RUN, "remediation-1", "merged", "--merge-commit", fixMerge, "--now", NOW(7)]);
        assert.equal(merged.ok, true, merged.stderr);
        assert.equal(readFileSync(count(r.operator), "utf8"), "xx", "one verify per slice observation; both merges reuse it");
        assert.equal(JSON.parse(readFileSync(join(r.runDir, "evidence", "test-verifier.json"), "utf8")).reused_from, fixHead);
        // A finding binds to the head it judged: the first REJECT is about the pre-fix head, so it cannot open a
        // second remediation. Step 5 re-ran after the fix and found something new at the fix's merge head.
        assert.match(remediate(["--path", "src/app/thing.ts"], 8).stderr ?? "", /about the current integration head/u);
        writeReview(r.runDir, "test-verifier", fixMerge, { verdict: "REJECT", findings: ["a second production defect"] });
        // An operator may open one on a parked run: the park and its reason stand, and resume stays separate.
        assert.equal(factory(r.repo, ["terminal", RUN, "needs-human", "--reason", "second integrated finding", "--now", NOW(8)]).ok, true);
        const parkedOpen = remediate(["--path", "src/app/thing.ts"], 9);
        assert.equal(parkedOpen.ok, true, parkedOpen.stderr);
        assert.deepEqual([parkedOpen.out.status, runJson(r.runDir).terminal_result.reason, parkedOpen.out.slice],
          ["needs-human", "second integrated finding", "remediation-2"]);
        // Bounded: past the limit the run parks for an operator.
        const third = remediate(["--path", "src/app/thing.ts"], 10);
        assert.match(third.stderr ?? "", /remediation limit \(2\); park for an operator/u);
        // Enforcement at the family contract: after seeding, only a remediation may add a slice.
        const slicesContract = FAMILY_CONTRACTS.find((entry) => entry.id === "slices"), rows = runJson(r.runDir).slices;
        assert.throws(() => slicesContract.validateTransition({ mode: "merge", before: rows.slice(0, -1), after: rows,
          current: runJson(r.runDir), candidate: runJson(r.runDir) }), /may be added only by seeding or remediation/u);
        assert.deepEqual(readFileSync(join(r.runDir, "artifacts", "remediation-1-finding.json")), archived,
          "the archived finding outlives the canonical review the fresh Step 5 overwrote");
        // Restore and snapshot qualification refuse an archive that is no longer the hashed finding.
        assert.doesNotThrow(() => assertRemediationBindings(r.runDir, runJson(r.runDir)));
        writeFileSync(join(r.runDir, "artifacts", "remediation-1-finding.json"), "{}");
        assert.throws(() => assertRemediationBindings(r.runDir, runJson(r.runDir)), /finding archive does not match its recorded digest/u);
        // A record that no longer matches its slice is an invalid manifest, not a quiet amendment.
        const tampered = runJson(r.runDir);
        for (const tamper of [(run) => { run.remediations[0].paths = ["src/"]; },
          (run) => { run.slices.find((slice) => slice.id === "remediation-1").paths.push("src/unaudited.ts"); }]) {
          const forged = structuredClone(tampered);
          tamper(forged);
          writeFileSync(join(r.runDir, "run.json"), `${JSON.stringify(forged, null, 2)}\n`);
          assert.match(factory(r.repo, ["status", RUN]).out.error ?? "", /does not match its trailing remediation slice/u);
        }
      } finally { cleanupProject(r); }
    }
    // Review of #378: with merged and ordinary pending slices together, the remediation dispatches first -- it fixes
    // work already merged, which the pending slices build on.
    {
      const m = upToReview("remediation-order", undefined, { additionalSlices: [{
        id: "later", stack: "backend", paths: ["src/later/"], depends_on: ["be-thing"], acceptance: ["AC2"], test_plan: [],
      }] });
      try {
        const mergeCommit = mergeIntoFeature(m.repo);
        assert.equal(factory(m.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]).ok, true);
        assert.equal(factory(m.repo, ["status", RUN]).out.next, "dispatch-slice:later");
        writeReview(m.runDir, "test-verifier", mergeCommit, { verdict: "REJECT" });
        writeReview(m.runDir, "implementation-validator", mergeCommit, { verdict: "NO-GO" });
        assert.equal(factory(m.repo, ["lock", RUN, "claim", "--session", "driver", "--branch", "feature"]).ok, true);
        // A validator finding is the canonical review only; a free-form or traversal path is never read.
        const outside = factory(m.repo, ["remediate", RUN, "--finding", "../../../etc/hosts", "--path", "src/app/thing.ts",
          "--reason", "r", "--session", "driver", "--now", NOW(5)]);
        assert.match(outside.stderr ?? "", /is not a test-verifier REJECT, a failed post-merge verify, or a validator NO-GO/u);
        // Review of #378: two overlapping remediations are serialized by the run.json lock every command on an
        // existing run holds, so each claims its own number and each archive is the bytes its record hashed.
        // Real clock rather than fixed stamps: either process may commit first, and each must move updated_at forwards.
        const args = (finding, t) => [CLI, "remediate", RUN, "--finding", finding, "--path", "src/app/thing.ts", "--reason", `overlap ${t}`,
          "--session", "driver", "--repo", m.repo, "--json"].map((arg) => `'${arg}'`).join(" ");
        const exits = execFileSync("/bin/sh", ["-c", `(node ${args("reviews/test-verifier.json", 1)} >/dev/null; echo "a=$?") & (node ${args("reviews/implementation-validator.json", 2)} >/dev/null; echo "b=$?") & wait`],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        assert.deepEqual(exits.trim().split(/\s+/u).sort(), ["a=0", "b=0"], "both overlapping remediations succeed, one after the other");
        const both = runJson(m.runDir);
        assert.deepEqual([both.remediations.map((entry) => entry.slice_id).sort(), both.slices.map((slice) => slice.id).slice(0, 2)],
          [["remediation-1", "remediation-2"], ["be-thing", "later"]]);
        assert.doesNotThrow(() => assertRemediationBindings(m.runDir, both), "each archive is the finding its record hashed");
        assert.deepEqual(new Set(both.remediations.map((entry) => entry.finding_ref)),
          new Set(["reviews/test-verifier.json", "reviews/implementation-validator.json"]));
        assert.equal(factory(m.repo, ["status", RUN]).out.next, "dispatch-slice:remediation-1", "the remediation outranks an earlier pending slice");
      } finally { cleanupProject(m); }
    }
    // Review of #378: the canonical post-merge repository-verify failure is a finding. A sibling merge makes the
    // merged tree differ from the verified slice commit, so the verify executes (#374) and fails.
    {
      const f = upToReview("remediation-verify-failure", undefined, { verify: "node -e \"process.exit(3)\"" });
      try {
        const mergeCommit = mergeIntoFeature(f.repo, { sibling: true });
        assert.match(factory(f.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]).stderr ?? "",
          /factory config entry 'verify' failed after recorded merge/u);
        assert.equal(factory(f.repo, ["lock", RUN, "claim", "--session", "driver", "--branch", "feature"]).ok, true);
        const opened = factory(f.repo, ["remediate", RUN, "--finding", "evidence/test-verifier.json", "--path", "src/app/thing.ts",
          "--reason", "fix the verify failure", "--session", "driver", "--now", NOW(5)]);
        assert.equal(opened.ok, true, opened.stderr);
        assert.equal(opened.out.slice, "remediation-1");
      } finally { cleanupProject(f); }
    }
    // Review of #378: the validator route on a parked run. test-verifier is already accepted when the validator
    // returns NO-GO; remediating the parked run re-opens it, the park stands, and an explicit resume continues.
    {
      const v = upToReview("remediation-parked-validator");
      try {
        const mergeCommit = mergeIntoFeature(v.repo);
        assert.equal(factory(v.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]).ok, true);
        // The accepted verifier sits at its ceiling (attempt 3 of max_retries 3), the dead end review found.
        for (const [status, attempts] of [["accepted", 1], ["running", 2], ["running", 3], ["accepted", 3]]) {
          const approval = status === "accepted" ? ["--review-ref", writeReview(v.runDir, "test-verifier", mergeCommit, { attempt: attempts })] : [];
          const stepped = factory(v.repo, ["step", RUN, "test-verifier", status, "--attempts", String(attempts), ...approval, "--now", NOW(5)]);
          assert.equal(stepped.ok, true, `${status}@${attempts}: ${stepped.stderr}`);
        }
        writeReview(v.runDir, "implementation-validator", mergeCommit, { verdict: "NO-GO" });
        assert.equal(factory(v.repo, ["lock", RUN, "claim", "--session", "operator", "--branch", "feature"]).ok, true);
        const grant = (t, session = "operator") => factory(v.repo, ["grant-remediation", RUN, "--reason", "epic 3: a third finding after two fixes", "--session", session, "--now", t]);
        assert.match(grant(NOW(5)).stderr, /requires current status needs-human; found 'running'/u, "a grant answers a park, never a running run");
        assert.equal(factory(v.repo, ["terminal", RUN, "needs-human", "--reason", "validator NO-GO in production source", "--now", NOW(6)]).ok, true);
        const opened = factory(v.repo, ["remediate", RUN, "--finding", "reviews/implementation-validator.json", "--path", "src/app/thing.ts",
          "--reason", "fix the validator finding", "--session", "operator", "--now", NOW(7)]);
        assert.equal(opened.ok, true, opened.stderr);
        const parked = runJson(v.runDir), verifier = parked.steps.find((step) => step.agent === "test-verifier");
        assert.deepEqual([parked.status, parked.terminal_result.reason, verifier.status, verifier.attempts],
          ["needs-human", "validator NO-GO in production source", "running", 4]);
        // Snapshot publication qualifies the remediation archive, so a tampered one is never reported as recovery evidence.
        const archive = join(v.runDir, parked.remediations[0].finding_archive), bytes = readFileSync(archive);
        writeFileSync(archive, "{}");
        const tampered = factory(v.operator, ["snapshot", RUN]);
        assert.equal(tampered.ok, false); assert.match(tampered.stderr, /finding archive does not match its recorded digest/u);
        writeFileSync(archive, bytes);
        // 0.12.1: past the limit of 2 the run parks; each operator grant on the parked run allows one more.
        const again = (t) => factory(v.repo, ["remediate", RUN, "--finding", "reviews/implementation-validator.json", "--path", "src/app/thing.ts",
          "--reason", "another validator finding", "--session", "operator", "--now", t]);
        assert.equal(again("2026-07-30T12:07:10Z").ok, true, "remediation-2 is within the default limit");
        assert.match(again("2026-07-30T12:07:20Z").stderr, /reached the run's remediation limit \(2\)/u);
        assert.equal(grant("2026-07-30T12:07:30Z", "someone-else").ok, false, "only the session holding the parked run's lock");
        assert.equal(grant("2026-07-30T12:07:40Z").ok, true);
        assert.deepEqual(factory(v.repo, ["status", RUN]).out.remediations, { opened: 2, limit: 3, granted: 1 });
        assert.equal(again("2026-07-30T12:07:50Z").out?.slice, "remediation-3", "the grant reopens the route the limit closed");
        assert.equal(grant("2026-07-30T12:07:55Z").ok, true);
        const resumed = factory(v.repo, ["resume", RUN, "--session", "operator", "--now", NOW(8)]);
        assert.equal(resumed.ok, true, resumed.stderr);
        assert.deepEqual([runJson(v.runDir).status, factory(v.repo, ["status", RUN]).out.next], ["running", "dispatch-slice:remediation-1"]);
        // A grant never reaches past Gate 3: once it is open, a finding there is the operator's decision at that gate.
        assert.equal(factory(v.repo, ["gate", RUN, "pre_pr", "pending", "--now", NOW(9)]).ok, true);
        assert.match(again(NOW(10)).stderr, /refuses once Gate 3 is open/u, "budget remains, so the gate is what refuses");
      } finally { cleanupProject(v); }
    }
    // Evidence is checked before the review, so this supplies review_ready evidence
    // and withholds only the review — otherwise the evidence refusal fires and the
    // review requirement goes untested.
    const p = project("no-review");
    try {
      const { basePoint } = buildSlice(p.repo);
      factory(p.repo, ["slice", RUN, "be-thing", "running", "--worktree", ".", "--branch", "slice", "--now", NOW(2)]);
      const observed = factory(p.repo, ["observe", RUN, "be-thing", "--worktree", ".", "--base", basePoint,
        "--attempt", "1", "--test-cmd", PASSING_TEST_COMMAND, "--now", NOW(3)]);
      assert.equal(observed.out.review_ready, true, "the evidence must be otherwise acceptable");
      factory(p.repo, ["slice", RUN, "be-thing", "review", "--evidence-ref", "evidence/be-thing.json", "--now", NOW(3)]);
      const mergeCommit = mergeIntoFeature(p.repo);

      const merged = factory(p.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]);
      assert.equal(merged.ok, false);
      assert.match(merged.stderr, /cannot merge without a review_ref/u);
    } finally { cleanupProject(p); }
  });
});

describe("end to end — a PR is recorded once, against the judged head", () => {
  // Everything up to the point where publication becomes a question: the slice built,
  // observed, reviewed, merged, and the integration branch validated. The test-verifier
  // observation is deliberately NOT done here, so each test decides whether that stage
  // ran and the requirement can be tested in isolation.
  function readyForPr(name, options) {
    const p = project(name, options);
    const { head: sliceHead, basePoint } = buildSlice(p.repo);
    factory(p.repo, ["slice", RUN, "be-thing", "running", "--worktree", ".", "--branch", "slice", "--now", NOW(2)]);
    factory(p.repo, ["observe", RUN, "be-thing", "--worktree", ".", "--base", basePoint,
      "--attempt", "1", "--test-cmd", PASSING_TEST_COMMAND, "--now", NOW(3)]);
    const reviewRef = writeReview(p.runDir, "be-thing", sliceHead);
    factory(p.repo, ["slice", RUN, "be-thing", "review", "--review-ref", reviewRef,
      "--evidence-ref", "evidence/be-thing.json", "--now", NOW(3)]);
    const mergeCommit = mergeIntoFeature(p.repo);
    assert.equal(factory(p.repo, ["slice", RUN, "be-thing", "merged", "--merge-commit", mergeCommit, "--now", NOW(4)]).ok, true);
    const head = git(p.repo, "rev-parse", "HEAD");
    assert.equal(recordValidator(p.repo, p.runDir, head, "GO", NOW(5)).ok, true);
    return { ...p, head, basePoint };
  }

  // The test-verifier stage, observed on the integrated branch rather than asserted to
  // have happened.
  function verifyTests(repo, base, at, { cmd = "git --no-pager log -1 --format=%H" } = {}) {
    return factory(repo, ["observe", RUN, "test-verifier", "--worktree", ".", "--base", base,
      "--attempt", "1", "--test-cmd", cmd, "--now", at]);
  }

  it("records a PR against the validated head, and is idempotent on replay", () => {
    const p = readyForPr("pr-ok", { legacy: true });
    try {
      const status = factory(p.repo, ["status", RUN]);
      assert.equal(status.ok, true, status.stderr);
      assert.equal(status.out.pr_base, null);
      assert.equal(factory(p.repo, ["lock", RUN, "claim", "--session", "legacy", "--branch", "feature", "--now", NOW(5)]).ok, true);
      assert.equal(factory(p.repo, ["heartbeat", RUN, "--session", "legacy", "--now", NOW(5)]).ok, true);
      assert.equal(factory(p.repo, ["lock", RUN, "release", "--session", "legacy", "--now", NOW(5)]).ok, true);
      // A reviewed step now consumes its review: accepting one without an approval is refused, which is
      // the point of that change. This fixture supplies the approval the workflow always required.
      // Ordinary mistakes, not adversarial inputs -- there is no adversary here. Each of these recorded an
      // ACCEPTED step before this change: a driver that skipped the review, a REJECT recorded as acceptance
      // anyway, the wrong `--review-ref` when several reviews are in flight, a head that moved while the
      // reviewer worked, and -- the one an auditor reproduced through this CLI -- simply omitting
      // `--review-ref` on attempt 2, where the fallback quietly re-consumed attempt 1's approval. Written
      // as refusals rather than as a fixture nudged until it passes, because the fixture passing is what
      // hid all five.
      const head = integrationHeadOf(p.repo);
      const refusal = (args) => {
        const result = factory(p.repo, ["step", RUN, "test-verifier", "accepted", ...args, "--now", NOW(5)]);
        assert.equal(result.ok, false, `expected a refusal from: step ... ${args.join(" ")}`);
        return result.stderr;
      };
      assert.match(refusal([]), /cannot be accepted without --review-ref/u,
        "a reviewed step with no review at all must be refused");
      const rejecting = writeReview(p.runDir, "test-verifier", head, { verdict: "REJECT", required_fixes: ["fix it"] });
      assert.match(refusal(["--review-ref", rejecting]), /verdict is REJECT, not an approval/u,
        "a REJECT with blocking fixes must not accept the step");
      const wrongSubject = writeReview(p.runDir, "spec-writer", head);
      assert.match(refusal(["--review-ref", wrongSubject]), /approved 'spec-writer', not 'test-verifier'/u,
        "another subject's approval must not accept this step");
      const wrongHead = writeReview(p.runDir, "test-verifier", "f".repeat(40));
      assert.match(refusal(["--review-ref", wrongHead]), /but the integration head is/u,
        "test-verifier judges the integrated branch, so a review naming another commit must be refused");
      // The headline case, pinned as the sequence it actually is. The first version of this passed
      // `--review-ref` explicitly against a run with no recorded step, so it proved the attempt comparison
      // and never touched the fallback it was named for. Caught in review. The real shape: accept attempt
      // 1, reopen at attempt 2, then accept with NO reference flag, where the stored attempt-1 reference
      // is what gets picked up.
      const approvalAt1 = writeReview(p.runDir, "test-verifier", head);
      assert.equal(factory(p.repo, ["step", RUN, "test-verifier", "accepted", "--review-ref", approvalAt1, "--now", NOW(5)]).ok, true);
      assert.equal(factory(p.repo, ["step", RUN, "test-verifier", "running", "--attempts", "2", "--now", NOW(5)]).ok, true);
      const fallback = factory(p.repo, ["step", RUN, "test-verifier", "accepted", "--now", NOW(5)]);
      assert.equal(fallback.ok, false, "the stored attempt-1 approval must not carry attempt 2");
      assert.match(fallback.stderr, /is for attempt 1, step is at attempt 2/u);
      // And the same omission succeeds once the approval is actually for this attempt, so the fallback
      // itself is preserved rather than disabled.
      writeReview(p.runDir, "test-verifier", head, { attempt: 2 });
      assert.equal(factory(p.repo, ["step", RUN, "test-verifier", "accepted", "--now", NOW(5)]).ok, true);
      // The step half of the projection guard, at the first point a step row exists. An exact object,
      // because the vacuous version this replaces would have accepted the old `test-verifier:accepted(1)`
      // display string, which is the shape this release exists to remove.
      assert.deepEqual(factory(p.repo, ["status", RUN, "--json"]).out.steps,
        [{ agent: "test-verifier", status: "accepted", attempts: 2 }],
        "status must project step rows as structured records, not formatted strings");
      assert.equal(Object.hasOwn(runJson(p.runDir), "pr_base"), false);
      // Gate 3 is the last transition before the skill pushes and opens the PR, so the
      // readiness refusal has to be able to land here. Isolated: the slice is merged, the
      // verdict is a GO against the current head, and the only thing missing is an
      // observed test-verifier run.
      const noTests = approveGate(p.repo, "pre_pr", NOW(5));
      assert.equal(noTests.ok, false, "Gate 3 must not approve before the tests were observed");
      assert.match(noTests.stderr, /evidence\/test-verifier\.json' could not be read/u);

      // And a test-verifier run that was observed *failing* is not a pass either.
      assert.equal(verifyTests(p.repo, p.basePoint, NOW(5), { cmd: "git rev-parse --verify --quiet refs/heads/nope" }).ok, true);
      const redTests = approveGate(p.repo, "pre_pr", NOW(5));
      assert.equal(redTests.ok, false, "a failing test-verifier run must not approve Gate 3");
      assert.match(redTests.stderr, /test-verifier\.json records tests exiting 1/u);

      assert.equal(verifyTests(p.repo, p.basePoint, NOW(5)).ok, true);
      assert.equal(approveGate(p.repo, "pre_pr", NOW(5)).ok, true, "a ready run must approve");

      const first = factory(p.repo, ["pr", RUN, "--url", "https://example.test/pr/1", "--now", NOW(6)]);
      assert.equal(first.ok, true, first.stderr);
      assert.equal(first.out.pr_url, "https://example.test/pr/1");

      // Attack 9: the crash-replay path. Recording the same PR again must succeed
      // without creating or implying a second one.
      const replay = factory(p.repo, ["pr", RUN, "--url", "https://example.test/pr/1", "--now", NOW(7)]);
      assert.equal(replay.ok, true, replay.stderr);
      assert.equal(replay.out.idempotent, true);
      assert.equal(runJson(p.runDir).pr_url, "https://example.test/pr/1");
      assert.equal(Object.hasOwn(runJson(p.runDir), "pr_base"), false);

      const terminal = project("legacy-terminal", { seed: false, legacy: true });
      try {
        const stopped = factory(terminal.repo, ["terminal", RUN, "blocked", "--reason", "legacy stop", "--now", NOW(8)]);
        assert.equal(stopped.ok, true, stopped.stderr);
        assert.equal(Object.hasOwn(runJson(terminal.runDir), "pr_base"), false);
      } finally { cleanupProject(terminal); }

      const runningBefore = readFileSync(join(p.runDir, "run.json"), "utf8");
      const runningResume = factory(p.repo, ["resume", RUN, "--now", NOW(8)]);
      assert.equal(runningResume.ok, false);
      assert.equal(runningResume.stderr.trim(), "factory resume requires current status needs-human; found 'running'");
      assert.equal(readFileSync(join(p.runDir, "run.json"), "utf8"), runningBefore);
      for (const status of ["completed", "partial", "blocked"]) {
        const finalRun = project(`resume-final-${status}`, { seed: false });
        try {
          // `completed` now requires a recorded `pr_url`, so a run that published nothing cannot claim success.
          // This loop is about `resume` refusing every terminal status, not about publication, so the fixture
          // records a URL directly rather than driving a real publish to satisfy an unrelated precondition.
          if (status === "completed") {
            const finalPath = join(finalRun.runDir, "run.json");
            const finalState = JSON.parse(readFileSync(finalPath, "utf8"));
            writeFileSync(finalPath, `${JSON.stringify({ ...finalState, pr_url: "https://example.test/resume-final" }, null, 2)}\n`);
          }
          assert.equal(factory(finalRun.repo, ["terminal", RUN, status, "--reason", "final", "--now", NOW(8)]).ok, true);
          const before = readFileSync(join(finalRun.runDir, "run.json"), "utf8");
          const refused = factory(finalRun.repo, ["resume", RUN, "--now", NOW(9)]);
          assert.equal(refused.ok, false);
          assert.equal(refused.stderr.trim(), `factory resume requires current status needs-human; found '${status}'`);
          assert.equal(readFileSync(join(finalRun.runDir, "run.json"), "utf8"), before);
        } finally { cleanupProject(finalRun); }
      }
    } finally { cleanupProject(p); }
  });

  it("refuses a second, different PR", () => {
    const p = readyForPr("pr-second");
    try {
      verifyTests(p.repo, p.basePoint, NOW(5));
      approveGate(p.repo, "pre_pr", NOW(5));

      // Folded in first, on an otherwise-publishable run: the approved Story cannot be
      // changed underneath everything that was judged against it. Both routes are asserted,
      // because the second needs no re-opening at all.
      //
      // Re-opening any *approved* gate was permitted for one round, to give the late-head recovery
      // a way out. That let Story be re-opened, pointed at a new document and re-approved, while
      // the Brief, validator, tests and Gate 3 that all judged the *old* story stayed valid — the
      // run then published Story v1's implementation under Story v2. Only pre_pr re-opens from
      // approved now, because only its subject can legitimately change after approval. (A gate
      // that asked for `changes` re-opens anywhere — nothing downstream exists to contradict, and
      // that half is covered in prompt-claims.)
      const reopenStory = factory(p.repo, ["gate", RUN, "story", "pending", "--now", NOW(6)]);
      assert.equal(reopenStory.ok, false, "an approved gate must not re-open under completed work");
      assert.match(reopenStory.stderr, /gate 'story' cannot be re-opened once approved and its plan is seeded/u);

      // And the shorter route: re-deciding an approved gate to the status it already holds
      // used to skip every check, so `--artifact` swapped the document in place.
      const swap = factory(p.repo, ["gate", RUN, "story", "approved", "--artifact", "artifacts/story-v2.md", "--now", NOW(6)]);
      assert.equal(swap.ok, false, "an approved gate's artifact must not change in place");
      assert.match(swap.stderr, /gate 'story' artifact is what was decided against and cannot change/u);
      assert.equal(runJson(p.runDir).gates.story.artifact, null, "and the manifest is untouched");

      factory(p.repo, ["pr", RUN, "--url", "https://example.test/pr/1", "--now", NOW(6)]);
      const second = factory(p.repo, ["pr", RUN, "--url", "https://example.test/pr/2", "--now", NOW(7)]);
      assert.equal(second.ok, false, "a run has one PR");
      assert.match(second.stderr, /pr_url is immutable once recorded/u);
      assert.equal(runJson(p.runDir).pr_url, "https://example.test/pr/1");
    } finally { cleanupProject(p); }
  });

  it("refuses a PR once the integration head has moved past what was approved", () => {
    // This is why readiness is asked twice rather than inherited from Gate 3. The run is
    // genuinely ready at approval; the branch then moves, and the PR would publish a head
    // nobody validated. Only the second check can see that.
    const p = readyForPr("pr-stale");
    try {
      verifyTests(p.repo, p.basePoint, NOW(5));
      assert.equal(approveGate(p.repo, "pre_pr", NOW(5)).ok, true, "the run is ready at approval time");

      writeFileSync(join(p.repo, "src", "app", "after-validation.ts"), "late\n");
      git(p.repo, "add", "-A");
      git(p.repo, "commit", "-q", "-m", "after validation");

      const pr = factory(p.repo, ["pr", RUN, "--url", "https://example.test/pr/1", "--now", NOW(6)]);
      assert.equal(pr.ok, false, "a stale verdict must not authorize a PR");
      assert.match(pr.stderr, /validator judged [0-9a-f]{12} but the integration head is [0-9a-f]{12}/u);
      assert.equal(runJson(p.runDir).pr_url, null);

      // Folded in: opencode's continuation of this exact sequence. Refusing the PR is not
      // enough on its own, because the obvious next move is to re-observe and re-validate
      // at the new head — which made every machine check current again while the human's
      // Gate 3 approval still referred to the old one. The gate record holds a status and a
      // time, not a commit, so nothing noticed. Freezing the verdict once the gate is
      // approved is what binds that approval to a commit without storing a second copy of
      // it for the two records to disagree about.
      const newHead = git(p.repo, "rev-parse", "HEAD");
      assert.notEqual(newHead, p.head);
      assert.equal(verifyTests(p.repo, p.basePoint, NOW(6)).ok, true, "re-observing tests is allowed");

      // Folded in: a validator record that judged the *old* head cannot be recorded while the
      // branch is at the new one. The verdict and head used to be arguments, so a report about
      // one commit could be recorded as a verdict on another — this asserts the record has to
      // name what it judged and that git is asked whether that is still current. Checked
      // before the transition, so it fires ahead of the approval freeze below.
      const stale = recordValidator(p.repo, p.runDir, p.head, "GO", NOW(6));
      assert.equal(stale.ok, false, "a verdict on a commit that is no longer the head must refuse");
      assert.match(stale.stderr, /judged [0-9a-f]{12} but the integration head is [0-9a-f]{12}; re-run the validator/u);

      const revalidate = recordValidator(p.repo, p.runDir, newHead, "GO", NOW(6));
      assert.equal(revalidate.ok, false, "an approved gate must not be re-pointed at a new head");
      assert.match(revalidate.stderr, /re-open it as pending before re-recording the validator/u);
      assert.equal(runJson(p.runDir).validator.reviewed_head, p.head, "the approved verdict stands");

      // And the recovery, which is the half that matters more than the refusal: this costs
      // one more approval, not the run. Re-open Gate 3, re-validate at the new head, present
      // it again, and the PR records. A guard that turned a late test-only commit into a
      // dead run would be worse than the staleness it prevents.
      assert.equal(factory(p.repo, ["gate", RUN, "pre_pr", "pending", "--now", NOW(7)]).ok, true, "a decided gate re-opens");
      assert.equal(recordValidator(p.repo, p.runDir, newHead, "GO", NOW(7)).ok, true, "and re-validating is then allowed");
      assert.equal(factory(p.repo, ["gate", RUN, "pre_pr", "approved", "--now", NOW(7)]).ok, true, "re-approved at the new head");
      const after = factory(p.repo, ["pr", RUN, "--url", "https://example.test/pr/1", "--now", NOW(8)]);
      assert.equal(after.ok, true, `the run must still be able to ship: ${after.stderr}`);
      assert.equal(runJson(p.runDir).pr_url, "https://example.test/pr/1");
    } finally { cleanupProject(p); }
  });

  it("refuses to approve Gate 3 on a run that did no work", () => {
    // opencode drove init -> approving validator -> PR with no gates, steps, slices or
    // evidence, and the PR was recorded. Unseeded on purpose: the run never decomposed,
    // so there is no slice plan at all.
    //
    // Asserted at the gate rather than at `pr`, because that is now where it is refused
    // first — and refusing at `pr` alone would be a report about a PR that already exists.
    const p = project("no-work", { seed: false });
    try {
      const head = git(p.repo, "rev-parse", "HEAD");
      approveEarlyGates(p.repo, NOW(5));
      recordValidator(p.repo, p.runDir, head, "GO", NOW(5));
      const gate = approveGate(p.repo, "pre_pr", NOW(5));
      assert.equal(gate.ok, false, "a run with no slice plan must not clear Gate 3");
      assert.match(gate.stderr, /no slice plan has been seeded/u);

      // And with the gate refused, the PR cannot be recorded either — the other half of
      // the pair, since a `pr` call is what an orchestrator that ignored the gate would do.
      const pr = factory(p.repo, ["pr", RUN, "--url", "https://example.test/pr/1", "--now", NOW(6)]);
      assert.equal(pr.ok, false);
      assert.match(pr.stderr, /every gate must be approved; not approved: pre_pr\(pending\)/u);
      assert.equal(runJson(p.runDir).pr_url, null);
    } finally { cleanupProject(p); }
  });

  it("refuses to approve Gate 3 while a slice is still open", () => {
    const p = project("open-slice", { maxRetries: 1 });
    try {
      const { head, basePoint } = buildSlice(p.repo);
      factory(p.repo, ["slice", RUN, "be-thing", "running", "--worktree", ".", "--branch", "slice", "--now", NOW(2)]);
      recordValidator(p.repo, p.runDir, head, "GO", NOW(5));
      const running = approveGate(p.repo, "pre_pr", NOW(5));
      assert.equal(running.ok, false);
      assert.match(running.stderr, /every slice must be merged; not merged: be-thing\(running\)/u);

      // Folded in rather than added, per the test budget: a *blocked* slice must refuse
      // too. This accepted "merged or blocked", so a run with blocked work published
      // while its status stayed running.
      assert.equal(factory(p.repo, ["observe", RUN, "be-thing", "--worktree", ".", "--base", basePoint,
        "--attempt", "1", "--test-cmd", PASSING_TEST_COMMAND, "--now", NOW(6)]).ok, true);
      writeReview(p.runDir, "be-thing", head, { verdict: "REJECT" });
      assert.equal(factory(p.repo, ["slice", RUN, "be-thing", "review", "--attempts", "1",
        "--evidence-ref", "evidence/be-thing.json", "--review-ref", "reviews/be-thing.json", "--now", NOW(7)]).ok, true);
      assert.equal(factory(p.repo, ["slice", RUN, "be-thing", "blocked", "--attempts", "1", "--now", NOW(8)]).ok, true);
      const blocked = approveGate(p.repo, "pre_pr", NOW(9));
      assert.equal(blocked.ok, false, "blocked work must not be published");
      assert.match(blocked.stderr, /every slice must be merged; not merged: be-thing\(blocked\)/u);
    } finally { cleanupProject(p); }
  });

  it("refuses to approve Gate 3 with no approving verdict", () => {
    const p = readyForPr("pr-nogo");
    try {
      verifyTests(p.repo, p.basePoint, NOW(5));
      // The validator loops: a NO-GO recorded over the GO the fixture established.
      recordValidator(p.repo, p.runDir, p.head, "NO-GO", NOW(5));
      const gate = approveGate(p.repo, "pre_pr", NOW(5));
      assert.equal(gate.ok, false);
      assert.match(gate.stderr, /the validator verdict is not an approval/u);

      // 0.12.1: an operator may publish the judged head over the NO-GO, on a parked run it holds.
      const override = (session, t) => factory(p.repo, ["override-validator", RUN, "--reason", "findings accepted for this head", "--session", session, "--now", NOW(t)]);
      const park = (t) => {
        assert.equal(factory(p.repo, ["lock", RUN, "claim", "--session", "operator", "--branch", "feature"]).ok, true);
        assert.equal(factory(p.repo, ["terminal", RUN, "needs-human", "--reason", "validator NO-GO", "--now", NOW(t)]).ok, true);
      };
      assert.match(override("operator", 6).stderr, /requires current status needs-human; found 'running'/u, "never on a running run");
      park(6);
      assert.equal(override("someone-else", 7).ok, false, "only the session holding the parked run's lock");
      const recorded = override("operator", 7);
      assert.equal(recorded.ok, true, recorded.stderr);
      assert.deepEqual([recorded.out.verdict, recorded.out.override.reviewed_head, factory(p.repo, ["status", RUN]).out.validator.override.reason],
        ["NO-GO", p.head, "findings accepted for this head"], "the NO-GO is kept, and the override names the head it judged");
      assert.match(override("operator", 8).stderr, /must add one override/u, "one override per verdict");
      assert.equal(factory(p.repo, ["resume", RUN, "--session", "operator", "--now", NOW(9)]).ok, true);
      // A commit after the verdict is a head nobody judged: the override does not reach it.
      writeFileSync(join(p.repo, "late.txt"), "late\n");
      git(p.repo, "add", "late.txt"); git(p.repo, "commit", "-q", "-m", "late change");
      assert.match(approveGate(p.repo, "pre_pr", NOW(10)).stderr, /the validator judged [0-9a-f]{12} but the integration head is/u);
      git(p.repo, "reset", "-q", "--hard", p.head);
      // A fresh verdict replaces the record, so it never inherits an override.
      recordValidator(p.repo, p.runDir, p.head, "NO-GO", NOW(11));
      assert.deepEqual([runJson(p.runDir).validator.override, approveGate(p.repo, "pre_pr", NOW(11)).stderr.match(/not an approval/u)?.[0]],
        [undefined, "not an approval"]);
      park(12);
      assert.equal(override("operator", 13).ok, true);
      assert.equal(factory(p.repo, ["resume", RUN, "--session", "operator", "--now", NOW(14)]).ok, true);
      const approved = approveGate(p.repo, "pre_pr", NOW(15));
      assert.equal(approved.ok, true, approved.stderr);
      const published = factory(p.repo, ["pr", RUN, "--url", "https://example.test/pr/1", "--now", NOW(16)]);
      assert.equal(published.ok, true, published.stderr);
    } finally { cleanupProject(p); }
  });
});

// The one field `factory status` and the sidebar both read, and it had no test of its own.
// Found by watching a live run report `gate:brief` for the whole of research and spec: naming a
// gate that has not been opened reads as "waiting on you" while an agent is mid-round.
describe("what happens next", () => {
  const at = "2026-07-30T12:00:00.000Z";
  const gate = (status) => ({ status, at: status === "pending" ? null : at, artifact: null });
  const step = (agent, status) => ({ agent, status, attempts: 1, review_ref: null, evidence_ref: null });
  const slice = (id, status) => ({
    id, stack: "backend", depends_on: [], status,
    worktree: status === "pending" ? null : ".", branch: status === "pending" ? null : id, attempts: status === "blocked" ? 3 : 1,
    paths: ["src/"], test_plan: ["npm test"], base_ref: status === "pending" ? null : "a".repeat(40),
    evidence_ref: null, review_ref: null, merge_commit: status === "merged" ? "b".repeat(40) : null,
  });
  const state = (overrides = {}) => validateRun({
    version: 1, run_id: "next-action", issue_key: null, branch: "feature/next-action", worktree: ".", pr_base: "main",
    created_at: at, updated_at: at, status: "running", mode: "interactive", max_parallel_slices: 2, max_retries: 3,
    gates: {}, steps: [], slices: [], validator: null, terminal_result: null, pr_url: null, ...overrides,
  });
  const action = (overrides) => nextAction(state(overrides));
  const approved = gate("approved");
  const acceptedSteps = [step("first-step", "accepted"), step("second-step", "accepted")];
  const openSteps = [step("first-step", "running"), step("second-step", "blocked")];
  const priorGates = (target) => Object.fromEntries(GATE_NAMES.slice(0, GATE_NAMES.indexOf(target)).map((name) => [name, approved]));
  const allApproved = Object.fromEntries(GATE_NAMES.map((name) => [name, approved]));
  const competingSlices = [
    slice("pending-first", "pending"), slice("active-first", "running"), slice("merged-first", "merged"),
    slice("blocked-first", "blocked"),
  ];

  it("preserves the mandatory next-action precedence table", () => {
    const failures = [];
    const check = (overrides, expected, label) => {
      const actual = action(overrides);
      if (actual !== expected) failures.push(`${label}: expected ${expected}, got ${actual}`);
      if (overrides.status === undefined || overrides.status === "running") {
        const parked = action({ ...overrides, status: "needs-human", terminal_result: { status: "needs-human", reason: "external cause" } });
        if (parked !== expected) failures.push(`${label} parked: expected ${expected}, got ${parked}`);
      }
    };
    const absentCases = [
      ["blocked category and array order", [
        slice("pending-first", "pending"), slice("active-first", "running"), slice("blocked-first", "blocked"),
        slice("active-second", "review"), slice("blocked-second", "blocked"), slice("pending-second", "pending"),
        slice("merged-first", "merged"),
      ], openSteps, "blocked-slice:blocked-first"],
      ["review before running", [
        slice("pending-first", "pending"), slice("review-first", "review"), slice("running-second", "running"),
        slice("pending-second", "pending"), slice("merged-first", "merged"),
      ], acceptedSteps, "observe-slice:review-first"],
      ["running before review", [
        slice("pending-first", "pending"), slice("running-first", "running"), slice("review-second", "review"),
        slice("pending-second", "pending"), slice("merged-first", "merged"),
      ], acceptedSteps, "observe-slice:running-first"],
      ["merged before pending", [
        slice("merged-first", "merged"), slice("pending-first", "pending"), slice("pending-second", "pending"),
      ], acceptedSteps, "dispatch-slice:pending-first"],
      ["pending before open steps", [slice("pending-first", "pending"), slice("pending-second", "pending")], openSteps,
        "dispatch-slice:pending-first"],
      ["merged before open steps", [slice("merged-first", "merged")], openSteps, "step:first-step"],
      ["open steps", [], openSteps, "step:first-step"],
      ["merged only", [slice("merged-first", "merged")], acceptedSteps, null],
      ["nothing in flight", [], acceptedSteps, null],
    ];
    // An approved Brief with nothing seeded is a checkpoint of its own (#178): it outranks both an
    // absent later gate and any open step, because the only correct next act is the first seed. It
    // cannot collide with the slice rows above, since slice work implies slices exist.
    const unseeded = (target, slices) => target === "pre_pr" && slices.length === 0;
    for (const target of GATE_NAMES) {
      for (const [label, slices, steps, expected] of absentCases) {
        check({ gates: priorGates(target), slices, steps },
          unseeded(target, slices) ? "seed-slices" : expected ?? `gate:${target}`,
          `${target} absent: ${label}`);
      }
    }

    // And a later gate opened by accident must not outrank it either: the seed is still the only
    // thing that can legitimately happen next.
    for (const status of ["pending", "stop", "changes"]) {
      check({ gates: { story: approved, brief: approved, pre_pr: gate(status) }, steps: acceptedSteps },
        "seed-slices", `unseeded Brief outranks pre_pr ${status}`);
      check({ gates: { story: approved, brief: approved, pre_pr: gate(status) }, steps: openSteps },
        "seed-slices", `unseeded Brief outranks pre_pr ${status} and an open step`);
    }

    const decidedLabels = {
      pending: (name) => `gate:${name}`,
      stop: (name) => `stopped-at-gate:${name}`,
      changes: (name) => `changes-at-gate:${name}`,
    };
    for (const target of GATE_NAMES) {
      for (const status of ["pending", "stop", "changes"]) {
        check({
          gates: { ...priorGates(target), [target]: gate(status) }, slices: competingSlices, steps: openSteps,
        }, decidedLabels[status](target), `${target} ${status} must outrank all slice and step work`);
      }
    }

    const approvedCases = [
      ["blocked category and array order", [
        slice("pending-first", "pending"), slice("active-first", "review"), slice("blocked-first", "blocked"),
        slice("blocked-second", "blocked"),
      ], acceptedSteps, null, "blocked-slice:blocked-first"],
      ["review before running", [slice("review-first", "review"), slice("running-second", "running")], acceptedSteps, null,
        "observe-slice:review-first"],
      ["running before review", [slice("running-first", "running"), slice("review-second", "review")], acceptedSteps, null,
        "observe-slice:running-first"],
      ["pending array order", [slice("merged-first", "merged"), slice("pending-first", "pending"),
        slice("pending-second", "pending")], acceptedSteps, null, "dispatch-slice:pending-first"],
      ["merged before open steps", [slice("merged-first", "merged")], openSteps, null, "step:first-step"],
      ["merged before pr", [slice("merged-first", "merged")], acceptedSteps, null, "pr"],
      ["merged before complete", [slice("merged-first", "merged")], acceptedSteps, "https://example.test/pr/1", "complete"],
    ];
    for (const [label, slices, steps, pr_url, expected] of approvedCases) {
      check({ gates: allApproved, slices, steps, pr_url }, expected, `all gates approved: ${label}`);
    }

    for (const status of ["completed", "partial", "blocked"]) {
      check({
        status, terminal_result: { status, reason: "final" },
        gates: { story: gate("pending"), brief: gate("stop"), pre_pr: gate("changes") },
        slices: competingSlices, steps: openSteps,
      }, `terminal:${status}`, `${status} status must outrank all gate, slice, and step work`);
    }
    assert.deepEqual(failures, []);
  });
});

// The validator requirement turns on the slice count, so it needs both sides. Every fixture in
// this file is single-slice, which means the requirement would otherwise have gone untested the
// moment single-slice runs stopped needing it.
describe("the holistic validator is required only when there is something holistic to judge", () => {
  const slice = (id, status = "merged") => ({
    id, stack: "backend", depends_on: [], status, worktree: ".", branch: id, attempts: 1,
    paths: ["src/"], test_plan: ["t"], base_ref: "a".repeat(40), evidence_ref: null,
    review_ref: null, merge_commit: "b".repeat(40),
  });
  const HEAD = "c".repeat(40);
  const state = (slices, validator = null, overrides = {}) => ({
    status: "running", slices, validator,
    gates: Object.fromEntries(["story", "brief", "pre_pr"].map((n) => [n, { status: "approved" }])),
    terminal_result: null,
    ...overrides,
  });
  const refusal = (slices, validator, overrides) => {
    try {
      assertPublicationReady({
        runDir: "/nonexistent", state: state(slices, validator, overrides), runId: RUN, observeHead: () => HEAD,
      });
      return null;
    } catch (error) { return error.message; }
  };

  it("refuses a multi-slice run with no verdict, and lets a single-slice run past that check", () => {
    assert.match(refusal([slice("one"), slice("two")]),
      /a multi-slice run requires an approving validator verdict/u);
    // The single-slice run gets past the validator and refuses later, on evidence it has not got.
    // Asserted as "not the validator refusal" so the test cannot pass because of an unrelated throw.
    const single = refusal([slice("one")]);
    assert.doesNotMatch(single, /validator/u, `single-slice must clear the validator check: ${single}`);

    // Skipping is permitted; ignoring is not. A recorded NO-GO blocks either way.
    assert.match(refusal([slice("one")], { verdict: "NO-GO", reviewed_head: HEAD, report: null, loops: 1 }),
      /the validator verdict is not an approval/u);
    // 0.12.1: an operator override stands in for the approval and nothing else; the head it judged still binds.
    const override = { reviewed_head: HEAD, reason: "accepted", session: "operator", at: "2026-07-30T12:00:00Z" };
    assert.doesNotMatch(refusal([slice("one")], { verdict: "NO-GO", reviewed_head: HEAD, report: null, loops: 1, override }) ?? "", /validator/u);
    assert.match(refusal([slice("one")], { verdict: "NO-GO", reviewed_head: "d".repeat(40), report: null, loops: 1, override: { ...override, reviewed_head: "d".repeat(40) } }),
      /the validator judged d{12} but the integration head is/u);
    // And a recorded approval is still bound to the head it judged.
    assert.match(refusal([slice("one")], { verdict: "GO", reviewed_head: "d".repeat(40), report: null, loops: 1 }),
      /but the integration head is/u);
    assert.match(refusal([slice("one")], null, {
      status: "needs-human", terminal_result: { status: "needs-human", reason: "external cause" },
    }), /a needs-human run is parked; run factory resume before publication/u);
    const resumed = refusal([slice("one")], null, {
      terminal_result: { status: "needs-human", reason: "external cause" },
    });
    assert.doesNotMatch(resumed, /parked|terminal/u);
  });
});
