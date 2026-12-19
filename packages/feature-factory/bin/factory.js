#!/usr/bin/env node
// False-green enforcement: parked preflights precede effects; every mutation uses checked atomic CAS.
// Initialization alone creates run.json through atomic no-clobber publication.
// The orchestrator calls this CLI instead of writing control-plane state directly.
// Flags are declared per command; unknown options fail rather than becoming missing fields.
// Schema validation surrounds every state write.
import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, renameSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { readFileSync } from "node:fs";
import { nextAction, nextActionRecord, readRun, readRunUnchecked } from "../state/index.js";
import { transition } from "../state/transition.js";
import { RUN_JSON_LOCK_DIR, withRunJsonLock } from "../core/run-lock.js";
import { buildEvidence, deriveReviewReady, EVIDENCE_KEYS, LOG_FIELDS, evidenceRef, git, observeAncestry, observeCleanliness, observeTrackedCleanliness, observeWorktree, privilegedPaths, proveInitContainment, resolveWorktree, runBootstrap, unownedPaths } from "../observe/index.js";
import { identityReason, observeIdentity } from "../observe/identity.js";
import { assertPublicationReady, assertReviewBinding, isApproving, observeMergeProof, readEvidence, readReview, readValidatorReview, undeliveredHandoffs } from "../observe/review.js";
import { readCommittedRepositoryConfig, readRepositoryConfig, RepositoryConfigError } from "../observe/repository-config.js";
import { archiveReviewAttempt, publishAttemptArchive, qualifyAttemptArchive } from "../state/review-archive.js";
import { hasRetryGrantTransaction, prepareRetryGrantTransaction, reconcileRetryGrantTransaction } from "../state/retry-grant-transaction.js";
import { writeProtectedFileAtomic, writeProtectedJsonAtomic } from "../core/atomic-write.js";
import { enforceEffectivePushTarget } from "../core/effective-push.js";
import { resolveSpawnExecutable, shellRunsSameExecutable } from "../core/executable.js";
import { dispatchInitPublication } from "./init-publication.js";
import { assertRetryExtensionBindings, dispatchRestore, readRestoreRecord } from "./restore.js";
import { dispatchSnapshot } from "./snapshot.js";
import { CONTROL_PLANE, SCHEMA_VERSION, GATE_NAMES, GATE_STATUSES, MODES, RETRY_EXTENSION_SCOPES, SLICE_STATUSES, STEP_STATUSES, TERMINAL_STATUSES, effectiveRemediationLimit, effectiveRetryLimit, repositoryRelativePath, validateRun } from "../state/schema.js";
import {
  claimSessionLock, inspectSessionLock, refreshSessionLock, releaseSessionLock, SESSION_LOCK_FILE, SessionLockHeldError,
} from "../state/session-lock.js";

// work-reviewer runs on these and must approve before the step is accepted; the others are not
// auto-reviewed, so requiring a reference for them would block the workflow's own sequence.
const REVIEWED_STEPS = Object.freeze(["spec-writer", "work-decomposer", "test-verifier"]);

export const COMMANDS = Object.freeze({
  init: Object.freeze(["--repo", "--branch", "--worktree", "--pr-base", "--issue", "--issue-key", "--publishing-identity", "--mode", "--max-parallel-slices", "--max-retries", "--now", "--json"]),
  status: Object.freeze(["--repo", "--json"]),
  "amend-paths": Object.freeze(["--repo", "--add", "--reason", "--session", "--now", "--json"]),
  resume: Object.freeze(["--repo", "--session", "--now", "--json"]),
  "grant-retry": Object.freeze(["--repo", "--scope", "--max-retries", "--reason", "--session", "--now", "--json"]),
  restore: Object.freeze(["--repo", "--from", "--now", "--json"]),
  snapshot: Object.freeze(["--repo", "--json"]),
  decide: Object.freeze(["--repo", "--text", "--session", "--now", "--json"]),
  // No --force: `lock <id> steal` is the same operation with a name that says what it
  // does, and two spellings of "take someone else's lock" is one too many.
  lock: Object.freeze(["--repo", "--session", "--branch", "--ttl-ms", "--now", "--json"]),
  heartbeat: Object.freeze(["--repo", "--session", "--now", "--json"]),
  gate: Object.freeze(["--repo", "--artifact", "--now", "--json"]),
  step: Object.freeze(["--repo", "--attempts", "--review-ref", "--evidence-ref", "--now", "--json"]),
  terminal: Object.freeze(["--repo", "--reason", "--now", "--json"]),
  "slices-seed": Object.freeze(["--repo", "--from", "--now", "--json"]),
  slice: Object.freeze(["--repo", "--attempts", "--worktree", "--branch", "--evidence-ref", "--review-ref", "--merge-commit", "--now", "--json"]),
  // No --skip-tests-reason: whether a slice needs tests is ratified in its test_plan at
  // seeding, not asserted at observation time by the party being observed.
  observe: Object.freeze(["--repo", "--worktree", "--base", "--attempt", "--test-cmd", "--repository-verify", "--claim", "--status", "--blocked-reason", "--now", "--json"]),
  validator: Object.freeze(["--repo", "--report", "--now", "--json"]),
  pr: Object.freeze(["--repo", "--url", "--now", "--json"]),
  "effective-push": Object.freeze([]),
  identity: Object.freeze(["--repo", "--json"]),
  remediate: Object.freeze(["--repo", "--finding", "--path", "--reason", "--session", "--now", "--json"]),
  "sync-base": Object.freeze(["--repo", "--merge-commit", "--review-ref", "--reason", "--now", "--json"]),
  handoff: Object.freeze(["--repo", "--item", "--reason", "--session", "--now", "--json"]),
  "grant-remediation": Object.freeze(["--repo", "--reason", "--session", "--now", "--json"]),
  "override-validator": Object.freeze(["--repo", "--reason", "--session", "--now", "--json"]),
});

const BOOLEAN_FLAGS = new Set(["--json", "--repository-verify"]);
const INIT_OPERATIONS = Object.freeze({
  cwd: () => process.cwd(), resolvePath: resolve, joinPath: join,
  realpath: realpathSync, lstat: lstatSync, mkdir: mkdirSync, readdir: readdirSync,
  runGit: git, prove: proveInitContainment, publish: dispatchInitPublication,
});

class CliError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "CliError";
  }
}

export async function run(argv) {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h") return usage();
  if (!Object.hasOwn(COMMANDS, command)) throw new CliError(`unknown command '${command}' (try --help)`);
  const { positional, flags } = parse(command, rest);
  const handler = HANDLERS[command];
  if (["init", "status", "snapshot", "lock", "heartbeat", "effective-push", "identity"].includes(command)) return handler(positional, flags);
  const repo = resolve(flags.repo ?? process.cwd()), runId = positional[0];
  if (command === "restore") {
    const live = [join(repo, CONTROL_PLANE, runId), join(repo, ".factory-sandboxes", runId, CONTROL_PLANE, runId)]
      .find((candidate) => existsSync(join(candidate, "run.json")));
    if (!live) { assertNoRetryGrantTransaction(repo, runId, command); return handler(positional, flags); }
    return withRunJsonLock(live, async () => { assertNoRetryGrantTransaction(repo, runId, command); return handler(positional, flags); },
      { nonExpiring: true });
  }
  if (["resume", "observe"].includes(command)) { assertNoRetryGrantTransaction(repo, runId, command); return handler(positional, flags); }
  if (typeof runId === "string" && /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/u.test(runId)
    && existsSync(join(repo, CONTROL_PLANE, runId, "run.json"))) {
    return withRunJsonLock(join(repo, CONTROL_PLANE, runId), async () => {
      assertNoRetryGrantTransaction(repo, runId, command);
      return handler(positional, flags);
    }, { allowReentrant: true, nonExpiring: true });
  }
  assertNoRetryGrantTransaction(repo, runId, command);
  return handler(positional, flags);
}

function parse(command, args) {
  const allowed = COMMANDS[command];
  const positional = [];
  const flags = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    if (!allowed.includes(arg)) throw new CliError(`unknown option '${arg}' for '${command}'`);
    if (BOOLEAN_FLAGS.has(arg)) {
      flags[key(arg)] = true;
      continue;
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) throw new CliError(`${arg} requires a value`);
    const flagKey = key(arg);
    if (arg === "--add" || arg === "--path" || arg === "--item") flags[flagKey] = [...(flags[flagKey] ?? []), value];
    else flags[flagKey] = value;
    index += 1;
  }
  return { positional, flags };
}

const key = (flag) => flag.slice(2).replace(/-([a-z])/gu, (_match, letter) => letter.toUpperCase());

// A remediation must answer a recorded integrated failure about the current head (#344 review): the canonical
// test-verifier REJECT, the canonical failed post-merge verify, or the canonical validator NO-GO. Read through the
// same readers every other consumer uses, so a hand-shaped file or a stale finding cannot open scope.
function qualifyFinding(runDir, run, ref, integration) {
  const head = integration.head;
  let bound;
  try {
    if (ref === "reviews/test-verifier.json") {
      const review = readReview(runDir, ref);
      bound = review.subject === "test-verifier" && review.verdict === "REJECT" && review.reviewed_commit === head;
    } else if (ref === evidenceRef("test-verifier")) {
      // Only the canonical repository-verify failure, not any test-verifier observation that happened to fail.
      const verify = readRepositoryConfig(integration.worktree, { optional: true });
      // With `verify_scope: "integration"` that verify ran in Step 5's observation and is its `repository_verify`.
      const failed = verifyDeferred(verify) && readEvidence(runDir, ref, { runId: run.run_id });
      if (failed) {
        const ran = failed.repository_verify;
        // A verify that dirtied the tree or ran elsewhere says nothing about the clean integration head.
        bound = failed.subject === "test-verifier" && failed.commit === head && failed.status === "completed"
          && failed.worktree_clean === true && failed.diff_observed === true && failed.base_ref === branchPoint(run)
          && resolve(failed.worktree) === resolve(integration.worktree)
          && ran?.cmd === verify.command && ran.observed === true
          && Number.isInteger(ran.exit) && ran.exit !== 0 && ran.exit !== verify.unavailableExit;
      } else bound = verify !== null && classifyRepositoryVerifyEvidence(runDir, { runId: run.run_id, run, integration, verifyCommand: verify.command,
        unavailableExit: verify.unavailableExit }).kind === "failed";
    } else if (ref === "reviews/implementation-validator.json") {
      // The canonical validator review, never the free-form `run.validator.report` path, which is not run-local.
      bound = readValidatorReview(runDir, head).verdict === "NO-GO";
    } else bound = false;
  } catch (error) { throw new CliError(`--finding '${ref}' is not a valid record: ${error.message}`); }
  if (!bound) throw new CliError(`--finding '${ref}' is not a test-verifier REJECT, a failed post-merge verify, or a validator NO-GO about the current integration head ${head}`);
  return readFileSync(join(runDir, ref));
}

function planDigest(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

// Enforcement, not instruction: an entry observe cannot execute has no legal move once seeded.
// Whole tokens, never a substring scan -- observe spawns with `shell: false`, so a metacharacter inside an
// argv element is inert payload, and scanning every character refuses commands that run fine. Quotes are
// therefore absent; `>>`/`<<` are listed because token equality does not imply `>` covers them. The
// end-to-end rows record which real command a substring scan mangled.
const REFUSED_TEST_TOKENS = Object.freeze(["&&", "||", ";", "|", "&", "<", ">", ">>", "<<"]);
function assertExecutableTestPlan(slices, cwd, missingOnly = false) {
  for (const slice of slices) for (const entry of Array.isArray(slice.test_plan) ? slice.test_plan : []) {
    if (typeof entry !== "string") continue;
    const prefix = `slice '${slice.id}' test_plan entry ${JSON.stringify(entry)} cannot be executed by observe as argv without a shell: `;
    const tokens = entry.split(" ").filter(Boolean);
    const argv0 = tokens[0];
    if (!argv0) throw new Error(`${prefix}argv[0] is missing`);
    if (missingOnly) continue;
    const refused = tokens.find((token) => REFUSED_TEST_TOKENS.includes(token));
    if (refused) throw new Error(`${prefix}contains shell operator token ${JSON.stringify(refused)}`);
    const found = resolveSpawnExecutable(argv0, { cwd });
    if (found.reason === "unsupported-platform") throw new Error(`${prefix}argv[0] resolution is POSIX-only and cannot predict this platform's shell-free spawn (${found.platform}); seeding refuses rather than admit a command observe may fail to run`);
    if (!found.ok) throw new Error(`${prefix}argv[0] ${JSON.stringify(argv0)} did not resolve to an executable via ${found.source} from repository cwd ${JSON.stringify(cwd)}`);
  }
}

// Read when the gate is *presented*, not when it is approved. Approval-time hashing left a window:
// present plan A, edit plan/slices.json to plan B while the gate is still pending, approve, and the
// approval hashes B - so the digest proved the seed matched what the approval command read rather
// than what a human was shown. Presenting is the moment the plan is put in front of somebody, and
// the skill already says to reopen the gate to `pending` before mutating the plan, so a legitimate
// revision re-presents and re-binds. A presentation with no plan file is refused: the plan is the
// artifact that gate exists to review.
function presentedPlanDigest(runDir) {
  try {
    return planDigest(readFileSync(join(runDir, "plan/slices.json")));
  } catch (error) {
    throw new CliError(`could not read plan/slices.json to bind the brief presentation: ${error.message}`);
  }
}

// `pending` binds the presented bytes. `approved` keeps that binding and refuses if the file has
// moved since, so the window between presentation and decision is closed rather than re-hashed.
// Any other decision clears it: nothing is bound until a plan is presented again.
function briefDigestFor(decision, state, runDir) {
  if (decision === "pending") return presentedPlanDigest(runDir);
  if (decision !== "approved") return null;
  if (!state.plan_digest) throw new CliError("the brief gate was not presented; move it to pending first");
  if (state.plan_digest !== presentedPlanDigest(runDir)) {
    throw new CliError("plan/slices.json changed since the brief gate was presented; re-present it before approving");
  }
  return state.plan_digest;
}

// Observability, not enforcement: the copy stays a driver step, because this CLI is forbidden copy and
// delete primitives. What this answers has to be exact, and two earlier versions were not. "Does the
// pathname exist" reported a snapshot from an earlier park as this park's evidence. Matching only `run.json`
// then proved one file was copied after the current terminalization, not that the publication finished --
// a driver that created the directory and copied that file first, or an interrupted copy, still read as
// published. Both were false greens in the exact case this exists to catch, and both were caught in review.
// So compare the inventory the publication contract already defines, in the same terms it defines it:
// `.` and every descendant, each recording relative path, type, permission mode, SHA-256 for a regular
// file and link target for a symlink, sorted lexically by relative path, with unsupported entry types
// rejected. Two earlier versions of this comparison were narrower than the contract they claimed to check.
// Recording sizes rather than digests -- on the theory that hashing was too costly for a continuously
// polled command -- passed a same-length byte change and a mode-only change as faithful. Then walking into
// the root without recording it passed a snapshot whose own directory mode differed from the plane's. Both
// reported a tree that fails the contract's verification as published, while the documentation said altered
// trees yield `null`, and a signal that disagrees with its own description is the thing this whole change
// exists to remove. Hashing the plane costs about a millisecond; the cost theory was right and its
// conclusion was wrong. Both caught in review.
// Every path component is checked with `lstat` and never followed, since `lstat` on the final entry alone
// still follows intermediate symlinks.
function planeInventory(root, skipped = new Set()) {
  const entries = [];
  const record = (rel, full) => {
    // The session lock is liveness, not run state. Exact additional root entries are supplied only while a
    // protected transition owns its coordination lock and atomic temp. Comparing factory.lock made every snapshot invalid within one heartbeat: a live park published a
    // complete, byte-correct plane and `status` reported `park_snapshot: null` eleven seconds later,
    // because the copy held `heartbeat_at` 23:28:25 and the plane had moved to 23:28:36. The whole point
    // of the field was to answer "did the driver publish it", and it answered "no" for a snapshot that was
    // there -- the same disagree-with-your-own-description defect the 0.8.3 work existed to remove,
    // reintroduced by the check built to remove it. Every existing test publishes and reads back with no
    // heartbeat in between, which is why three review rounds and a real park all missed it.
    if (rel === SESSION_LOCK_FILE || skipped.has(rel)) return;
    const stat = lstatSync(full);
    const mode = (stat.mode & 0o7777).toString(8);
    if (stat.isSymbolicLink()) entries.push(`${rel} l ${mode} ${readlinkSync(full)}`);
    else if (stat.isDirectory()) {
      entries.push(`${rel} d ${mode}`);
      for (const name of readdirSync(full)) record(rel === "." ? name : `${rel}/${name}`, join(full, name));
    } else if (stat.isFile()) entries.push(`${rel} f ${mode} ${createHash("sha256").update(readFileSync(full)).digest("hex")}`);
    else throw new CliError(`unsupported entry type in '${full}'`);
  };
  record(".", root);
  return entries.sort().join("\n");
}

function observedParkSnapshot(repo, runId, runDir, liveSkipped = new Set()) {
  const container = dirname(repo), sandbox = basename(container) === ".factory-sandboxes" && basename(repo) === runId;
  const operatorRoot = sandbox ? dirname(container) : repo, candidate = join(operatorRoot, CONTROL_PLANE, ".parked", runId);
  try {
    if (hasRetryGrantTransaction(candidate, runId)) return null;
    const live = [join(operatorRoot, CONTROL_PLANE, runId), join(operatorRoot, ".factory-sandboxes", runId, CONTROL_PLANE, runId)]
      .filter((plane) => existsSync(join(plane, "run.json")));
    if (live.length !== 1 || realpathSync(live[0]) !== realpathSync(runDir)) return null;
    assertRetryExtensionBindings(runDir, readRun(runDir));
    assertRetryExtensionBindings(candidate, readRun(candidate));
    for (const component of [join(operatorRoot, CONTROL_PLANE), join(operatorRoot, CONTROL_PLANE, ".parked"), candidate]) if (!lstatSync(component).isDirectory()) return null;
    if (planeInventory(candidate) !== planeInventory(runDir, liveSkipped)) return null;
    return readFileSync(join(candidate, "run.json")).equals(readFileSync(join(runDir, "run.json"))) ? candidate : null;
  } catch { return null; }
}

function qualifyRetryGrant(repo, runDir, runId, state, sliceId, { requireSnapshot = true } = {}) {
  const slice = state.slices.find((entry) => entry.id === sliceId);
  if (!slice) throw new CliError(`unknown slice '${sliceId}'`);
  const limit = effectiveRetryLimit(state, slice);
  if (slice.status !== "blocked" || slice.attempts !== limit) throw new CliError(`grant-retry requires slice '${sliceId}' blocked at effective retry limit ${limit}`);
  if (!slice.review_ref || !slice.evidence_ref) throw new CliError(`grant-retry requires slice '${sliceId}' recorded review and evidence`);
  const review = readReview(runDir, slice.review_ref), evidence = readEvidence(runDir, slice.evidence_ref, { runId });
  if (review.subject !== sliceId || review.attempt !== slice.attempts || review.verdict !== "REJECT") throw new CliError(`slice '${sliceId}' attempt ${slice.attempts} does not have a matching REJECT review`);
  if (evidence.subject !== sliceId || evidence.attempt !== slice.attempts || evidence.base_ref !== slice.base_ref || review.reviewed_commit !== evidence.commit) throw new CliError(`slice '${sliceId}' REJECT does not bind its recorded evidence and base`);
  const worktree = resolveWorktree(repo, slice.worktree ?? "");
  if (!worktree) throw new CliError(`slice '${sliceId}' recorded worktree is unavailable`);
  const branch = git(worktree, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (!branch.ok || branch.stdout.trim() !== slice.branch) throw new CliError(`slice '${sliceId}' worktree is not on recorded branch '${slice.branch}'`);
  const cleanliness = observeCleanliness(worktree);
  if (!cleanliness.clean) throw new CliError(`slice '${sliceId}' ${cleanliness.reason}`);
  const observed = observeWorktree(worktree, slice.base_ref, { ref: slice.branch });
  if (!observed.diff_observed || observed.commit !== evidence.commit) throw new CliError(`slice '${sliceId}' REJECT does not bind the live branch head`);
  const snapshot = requireSnapshot ? observedParkSnapshot(repo, runId, runDir, new Set([RUN_JSON_LOCK_DIR])) : null;
  if (requireSnapshot && !snapshot) throw new CliError(`grant-retry requires a complete current park snapshot for run '${runId}'`);
  return { slice, limit, review, evidence, worktree, snapshot,
    snapshotDigest: snapshot ? planDigest(Buffer.from(planeInventory(snapshot))) : null };
}

function assertNoRetryGrantTransaction(repo, runId, command) {
  if (typeof runId !== "string" || !/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/u.test(runId)) return;
  const canonicalRepo = existsSync(repo) ? realpathSync(repo) : repo;
  const container = dirname(canonicalRepo), sandbox = basename(container) === ".factory-sandboxes" && basename(canonicalRepo) === runId;
  const operatorRoot = sandbox ? dirname(container) : canonicalRepo;
  const canonical = join(operatorRoot, CONTROL_PLANE, ".parked", runId);
  if (hasRetryGrantTransaction(canonical, runId)) {
    throw new CliError(`factory ${command} refuses an interrupted retry-grant transaction for '${runId}'; run factory snapshot first`);
  }
}

function runDirFor(flags, runId) {
  if (!runId) throw new CliError("a <run-id> is required");
  return join(resolve(flags.repo ?? process.cwd()), CONTROL_PLANE, runId);
}

function assertRunNotParked(runDir, command) {
  const run = readRun(runDir);
  if (run.status === "needs-human") {
    throw new CliError(`factory ${command} refuses while run status is needs-human; run factory resume first`);
  }
  return run;
}

// Instruction, not enforcement, on who acts: the CLI has no operator identity, so the workflow forbids the driver
// both commands this serves. Enforced: the run is parked, the act gives a reason, and its caller holds the run's lock.
async function parkedOperatorAct(positional, flags, command, participants, change, report) {
  if (positional.length !== 1) throw new CliError(`factory ${command} requires exactly <run-id>`);
  for (const key of ["reason", "session"]) if (typeof flags[key] !== "string" || !flags[key].trim()) throw new CliError(`factory ${command} requires nonblank --${key} <value>`);
  const [runId] = positional, runDir = runDirFor(flags, runId), current = readRun(runDir), at = stamp(flags);
  if (current.status !== "needs-human") throw new CliError(`factory ${command} requires current status needs-human; found '${current.status}'`);
  assertFreshSessionOwner(runDir, runId, flags.session, command);
  const record = { reason: flags.reason.trim(), session: flags.session, at };
  const next = await transition(runDir, { participants, apply: (state) => {
    if (!isDeepStrictEqual(state, current)) throw new CliError(`factory ${command} refused because run state changed after qualification`);
    return { ...change(state, record), updated_at: at };
  } });
  return emit(flags, { run_id: runId, status: next.status, ...report(next) });
}

function assertFreshSessionOwner(runDir, runId, session, command) {
  const held = inspectSessionLock(runDir);
  if (held.state === "absent") {
    throw new CliError(`factory ${command} requires a held session lock for run '${runId}'; claim it with 'lock ${runId} claim --session ${session}'`);
  }
  if (held.state === "stale") {
    throw new CliError(`factory ${command} refuses a stale session lock for run '${runId}' (owner ${held.owner.session}, heartbeat ${held.owner.heartbeat_at}); take it with 'lock ${runId} steal --session ${session}'`);
  }
  if (held.owner.session !== session) {
    throw new CliError(`run '${runId}' is held by session ${held.owner.session}, not ${session}; take it with 'lock ${runId} steal --session ${session}'`);
  }
  return held.owner;
}

function sameSessionOwner(runDir, bound) {
  const held = inspectSessionLock(runDir);
  if (held.state !== "fresh" || Date.parse(held.owner.heartbeat_at) < Date.parse(bound.heartbeat_at)) return false;
  return ["session", "run_id", "branch", "claimed_at", "pid"]
    .every((keyName) => isDeepStrictEqual(held.owner[keyName], bound[keyName]));
}

// Enforcement: no two active slices own an overlapping path, seeded or amended. It is what makes an in-band,
// self-approved amendment safe, and it checks the file-disjointness parallel waves were only told to keep.
function activeOwners(run, sliceId, paths) {
  const overlaps = (owned) => paths.some((path) => unownedPaths([path], owned).length === 0) || owned.some((path) => unownedPaths([path], paths).length === 0);
  return run.slices.filter((slice) => slice.id !== sliceId && ["running", "review"].includes(slice.status) && overlaps(slice.paths)).map((slice) => slice.id);
}

function validatePathAdditions(slice, additions) {
  for (const path of additions) {
    if (!repositoryRelativePath(path)) {
      throw new CliError(`added path '${path}' must be non-empty, repository-relative, and contain no '..' segment`);
    }
  }
  const privileged = privilegedPaths(additions);
  if (privileged.length > 0) throw new CliError(`cannot amend privileged control-plane paths: ${privileged.join(", ")}`);
  const seen = new Set();
  for (const path of additions) {
    if (seen.has(path)) throw new CliError(`duplicate requested path '${path}'`);
    seen.add(path);
  }
  for (const path of additions) {
    if (unownedPaths([path], slice.paths).length === 0) {
      throw new CliError(`slice '${slice.id}' already owns requested path '${path}'`);
    }
  }
}

// The integration branch's worktree and currently observed head. Three call sites asked
// this in four lines each with slightly different wording. The branch is named explicitly
// rather than observed as HEAD: recording a merge legitimately runs with a different
// branch checked out, and binding to whatever happens to be there makes the observation
// depend on the orchestrator's directory state.
//
// `commit` may be null — an unobservable head is a different refusal at each call site,
// so the decision stays with the caller rather than being flattened here.
function integrationHead(repo, run) {
  const worktree = resolveWorktree(repo, run.worktree);
  if (!worktree) throw new CliError(`integration worktree '${run.worktree}' is not observable`);
  return { worktree, commit: observeWorktree(worktree, run.branch, { ref: run.branch }).commit };
}

// The configured verify command when the config committed at `head` -- the commit the evidence is checked against, never
// the checkout -- sets `verify_scope: "integration"`, else null. A config absent from that commit requires nothing.
function integrationScopeCommand(repo, run, head) {
  const { worktree } = integrationHead(repo, run);
  const verify = readCommittedRepositoryConfig(worktree, head);
  return verifyDeferred(verify) ? { command: verify.command, worktree: realpathSync(worktree) } : null;
}

function requireIntegrationWorktree(repo, run, suppliedWorktree) {
  let repository;
  let committed;
  let supplied;
  try {
    repository = realpathSync(resolve(repo));
    const committedPath = resolveWorktree(repository, run.worktree);
    const suppliedPath = resolveWorktree(repository, suppliedWorktree);
    committed = committedPath ? realpathSync(committedPath) : null;
    supplied = suppliedPath ? realpathSync(suppliedPath) : null;
  } catch {
    committed = null;
    supplied = null;
  }
  if (!repository || !committed || !supplied || committed !== supplied
    || resolveWorktree(repository, committed) !== committed || resolveWorktree(repository, supplied) !== supplied) {
    throw new CliError(`integration worktree mismatch: committed '${run.worktree}' resolves to '${committed ?? "unobservable"}', supplied '${suppliedWorktree}' resolves to '${supplied ?? "unobservable"}'`);
  }
  const branch = git(committed, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const observedBranch = branch.ok && branch.stdout.trim() ? branch.stdout.trim() : "detached HEAD";
  if (observedBranch !== run.branch) {
    throw new CliError(`integration worktree must have branch '${run.branch}' checked out; observed ${observedBranch}`);
  }
  const head = git(committed, ["rev-parse", "--verify", "HEAD^{commit}"]);
  const tip = git(committed, ["rev-parse", "--verify", `refs/heads/${run.branch}^{commit}`]);
  const headSha = head.ok ? head.stdout.trim() : "";
  const tipSha = tip.ok ? tip.stdout.trim() : "";
  if (!/^[0-9a-f]{40}$/u.test(headSha) || !/^[0-9a-f]{40}$/u.test(tipSha) || headSha !== tipSha) {
    throw new CliError(`integration HEAD must equal the current recorded branch tip for '${run.branch}'`);
  }
  return { worktree: committed, head: headSha };
}

function bootstrapOutcome(worktree, config, phase) {
  const exit = runBootstrap(worktree, config.bootstrapCommand, config.bootstrapTimeoutMs);
  const tracked = observeTrackedCleanliness(worktree);
  let refusal = null;
  if (!tracked.observed) refusal = `factory config entry 'bootstrap' could not observe tracked paths after ${phase}`;
  else if (tracked.entries.length) refusal = `factory config entry 'bootstrap' left tracked paths dirty after ${phase}: ${tracked.entries.map(JSON.stringify).join(", ")}`;
  else if (exit !== 0) refusal = exit === null
    ? `factory config entry 'bootstrap' failed during ${phase}; exit status unavailable`
    : `factory config entry 'bootstrap' failed during ${phase} with exit status ${exit}`;
  return { exit, refusal };
}


// Enforcement (#376): verify runs on a tree bootstrap has just prepared, the same way in every place it runs.
// Bootstrap output is untracked, so a slice worktree never had it and a merge that changes what bootstrap
// installs was verified against the dependencies from init. A verify that does not execute runs no bootstrap.
function bootstrapBeforeVerify(worktree, config, phase) {
  return config?.bootstrapCommand ? bootstrapOutcome(worktree, config, phase).refusal : null;
}

// The run's diff base: the latest synced PR base (#387), else the original feature head the root slice recorded.
function branchPoint(run) {
  const base = run.base_syncs?.at(-1)?.base ?? run.slices.find((slice) => Array.isArray(slice.depends_on) && slice.depends_on.length === 0)?.base_ref;
  if (!/^[0-9a-f]{40}$/u.test(base ?? "")) throw new CliError("first seeded root slice has no immutable 40-character base_ref");
  return base;
}

async function writeObservedEvidence({ repo, runDir, runId, subject, attempt, branch, baseRef, worktree, status, blockedReason, claim, testCommand, skipReason, shellCommand, testTimeoutMs, repositoryVerify = null, testIsVerify = false, reused = null }) {
  const evidence = buildEvidence({
    subject, attempt, branch, baseRef, worktree, status, blockedReason, claim, runId,
    testCommand, skipReason, shellCommand, testTimeoutMs, repositoryVerify, testIsVerify, reused,
    logs: { runDir, prefix: `evidence/logs/${subject}.attempt-${attempt}` },
  });
  const ancestry = observeAncestry(worktree, baseRef, "HEAD");
  if (ancestry !== "ancestor") {
    evidence.review_ready = false;
    evidence.blocked_reason = evidence.blocked_reason ?? `base ${baseRef} is ${ancestry} of HEAD`;
  }
  await withRunJsonLock(runDir, async () => {
    assertNoRetryGrantTransaction(repo, runId, "observe");
    await writeProtectedJsonAtomic(runDir, evidenceRef(subject), evidence);
  }, { nonExpiring: true, reentrant: true });
  return { evidence, ancestry };
}


function canonicalRepositoryVerifyEvidence(evidence, { runId, run, integration, verifyCommand }) {
  const baseRef = branchPoint(run);
  // `repository_verify` is slice-only: null on test-verifier evidence, absent on evidence written before #372.
  const keys = Object.keys(evidence).filter((key) => !["repository_verify", "reused_from"].includes(key)).sort();
  const commandNames = [
    "git rev-parse HEAD",
    `git --literal-pathspecs diff --name-only -z ${baseRef}...HEAD`,
    `git diff --stat ${baseRef}...HEAD`,
  ];
  const commandsAreCanonical = Array.isArray(evidence.commands)
    && evidence.commands.length === commandNames.length
    && evidence.commands.every((command, index) => command && typeof command === "object" && !Array.isArray(command)
      && JSON.stringify(Object.keys(command).sort()) === JSON.stringify(["cmd", "exit", "summary"])
      && command.cmd === commandNames[index] && command.exit === 0 && typeof command.summary === "string");
  const tests = evidence.tests;
  const testsAreCanonical = tests && typeof tests === "object" && !Array.isArray(tests)
    && ["cmd", "exit", "observed", "skipped_reason"].every((key) => Object.hasOwn(tests, key))
    && Object.keys(tests).every((key) => ["cmd", "exit", "observed", "skipped_reason", ...LOG_FIELDS].includes(key))
    && tests.cmd === verifyCommand && typeof tests.observed === "boolean" && tests.skipped_reason === null
    && ((tests.observed === true && Number.isInteger(tests.exit))
      || (tests.observed === false && tests.exit === null));
  const reconciliation = evidence.claim_reconciliation;
  return JSON.stringify(keys) === JSON.stringify(EVIDENCE_KEYS.filter((key) => !["repository_verify", "reused_from"].includes(key)).sort())
    && (evidence.repository_verify ?? null) === null
    && (evidence.reused_from === undefined || sameTree(integration.worktree, evidence.reused_from, evidence.commit))
    && evidence.subject === "test-verifier" && evidence.run_id === runId
    && Number.isSafeInteger(evidence.attempt) && evidence.attempt >= 1
    && evidence.branch === run.branch && evidence.base_ref === baseRef
    && evidence.worktree === integration.worktree && evidence.status === "completed"
    && typeof evidence.worktree_clean === "boolean"
    && ((evidence.worktree_clean && evidence.blocked_reason === null)
      || (!evidence.worktree_clean && typeof evidence.blocked_reason === "string" && Boolean(evidence.blocked_reason.trim())))
    && Array.isArray(evidence.files_changed) && evidence.files_changed.length > 0
    && evidence.files_changed.every((path) => typeof path === "string" && Boolean(path))
    && typeof evidence.diff_stat === "string" && evidence.diff_observed === true
    && commandsAreCanonical && testsAreCanonical && evidence.commit === integration.head
    && evidence.observed_by === "orchestrator"
    // The value, not the type. `readEvidence` above already refuses a record whose stored
    // review_ready disagrees with its contents, so no such record reaches here today; this
    // keeps the predicate that decides replay-eligibility from being correct only by virtue
    // of its caller.
    && evidence.review_ready === deriveReviewReady(evidence)
    && reconciliation && typeof reconciliation === "object" && !Array.isArray(reconciliation)
    && JSON.stringify(Object.keys(reconciliation).sort()) === JSON.stringify(["claimed", "mismatches"])
    && reconciliation.claimed === false && Array.isArray(reconciliation.mismatches)
    && reconciliation.mismatches.length === 0;
}

function classifyRepositoryVerifyEvidence(runDir, context) {
  let evidence;
  try {
    evidence = readEvidence(runDir, evidenceRef("test-verifier"), { runId: context.runId });
  } catch {
    return { kind: "unknown", evidence: null };
  }
  // False-green enforcement: only complete canonical evidence bound to this merge may be reused or retried.
  if (!canonicalRepositoryVerifyEvidence(evidence, context)) {
    return { kind: "unknown", evidence };
  }
  if (evidence.tests.observed === true && evidence.tests.exit === 0 && evidence.review_ready === true) {
    return { kind: "green", evidence };
  }
  // The configured `verify_unavailable_exit` means the verify could not run (a CI it waits on was unreachable): the
  // same retry and orderly exhaustion as no exit status, never a failure the merge is refused for.
  if (evidence.tests.observed === true && evidence.tests.exit === context.unavailableExit) return { kind: "unavailable", evidence };
  if (evidence.tests.observed === true && Number.isInteger(evidence.tests.exit)) {
    return { kind: "failed", evidence };
  }
  if (evidence.tests.observed === false && evidence.tests.exit === null && evidence.tests.skipped_reason === null) {
    return { kind: "unavailable", evidence };
  }
  return { kind: "unknown", evidence };
}

function repositoryVerifyRefusal(mergeCommit, evidence, unavailableExit) {
  if (unavailableExit !== undefined && evidence.tests?.exit === unavailableExit) return `factory config entry 'verify' was unavailable twice after recorded merge ${mergeCommit} (exit ${unavailableExit}, its verify_unavailable_exit); merged slice remains recorded; stop before advancing.`;
  if (evidence.tests?.observed === true && Number.isInteger(evidence.tests.exit) && evidence.tests.exit !== 0) {
    return `factory config entry 'verify' failed after recorded merge ${mergeCommit} with exit status ${evidence.tests.exit}; merged slice remains recorded; stop before advancing.`;
  }
  if (evidence.tests?.exit === null || evidence.tests?.observed !== true) {
    return `factory config entry 'verify' failed after recorded merge ${mergeCommit}; exit status unavailable; merged slice remains recorded; stop before advancing.`;
  }
  return `factory config entry 'verify' was not review_ready after recorded merge ${mergeCommit}: ${evidence.blocked_reason ?? "review readiness was not established"}; merged slice remains recorded; stop before advancing.`;
}

function mergedPayload(runId, sliceId, row) {
  return { run_id: runId, slice: sliceId, status: row.status, attempts: row.attempts, base_ref: row.base_ref, merge_commit: row.merge_commit };
}

function repositoryVerifyUnknownRefusal(mergeCommit) {
  return `post-merge verify outcome is unknown for recorded merge ${mergeCommit}; merged slice remains recorded; terminalize needs-human without re-executing factory config entry 'verify'.`;
}

function repositoryVerifyRetrySafety(repo, run, mergeCommit) {
  // False-green enforcement: retries may test only the unchanged, clean bytes recorded by the merge.
  let integration;
  try {
    integration = requireIntegrationWorktree(repo, run, run.worktree);
  } catch (error) {
    throw new CliError(`repository verification retry is unsafe after recorded merge ${mergeCommit}: ${error.message}; merged slice remains recorded; stop before advancing.`);
  }
  if (integration.head !== mergeCommit) {
    throw new CliError(`repository verification retry is unsafe after recorded merge ${mergeCommit}: integration HEAD moved to ${integration.head}; merged slice remains recorded; stop before advancing.`);
  }
  const cleanliness = observeCleanliness(integration.worktree);
  if (!cleanliness.clean) {
    throw new CliError(`repository verification retry is unsafe after recorded merge ${mergeCommit}: ${cleanliness.reason}; merged slice remains recorded; stop before advancing.`);
  }
  return integration;
}

// Enforcement (#374): a post-merge verify is skipped only when the merge's tree is byte-identical to a slice
// commit whose own repository verify ran the same command green -- the same bytes already passed. A tree
// equality also implies the same committed `.factory.json`, so command and timeout cannot differ.
function sameTree(worktree, left, right) {
  const tree = (sha) => git(worktree, ["rev-parse", "--verify", `${sha}^{tree}`]);
  const [a, b] = [tree(left), tree(right)];
  return a.ok && b.ok && a.stdout.trim() === b.stdout.trim();
}

// Words of ordinary characters separated by single spaces, the first not an assignment: a spelling that argv tokenizing
// and `sh` split into the same words (no quote, glob, `$`, or `~`). Same words are not the same program, so sharing
// also requires `shellRunsSameExecutable` for the first word. The shared run executes those words as argv.
const PLAIN_COMMAND = /^(?![^ ]*=)[\w./:@%+,=-]+(?: [\w./:@%+,=-]+)*$/u;

// `verify_scope: "integration"`: no merge, merge replay, or base sync runs the verify. Step 5's test-verifier observation
// runs it once on the integration head instead, so a base sync after the last merge no longer costs a second run.
// Enforcement stays where it was: publication needs that observation review_ready at the head, and a failing verify
// makes it not review_ready.
const verifyDeferred = (verify) => verify?.scope === "integration";

function reusableSliceVerify({ runDir, runId, ref, worktree, mergeCommit, command }) {
  let evidence;
  try { evidence = readEvidence(runDir, ref, { runId }); } catch { return null; }
  const verified = evidence.repository_verify;
  if (!verified || verified.observed !== true || verified.exit !== 0 || verified.cmd !== command) return null;
  if (!sameTree(worktree, evidence.commit, mergeCommit)) return null;
  // A reuse carries the slice run's own log reference (#381), never a fresh empty one.
  const { cmd: _cmd, exit: _exit, observed: _observed, ...log } = verified;
  return { commit: evidence.commit, tests: { cmd: command, exit: 0, observed: true, skipped_reason: null, ...log } };
}

async function runRepositoryVerifyAttempts({ repo, runDir, runId, run, mergeCommit, verify, integration, reused = null }) {
  const baseRef = branchPoint(run);
  let attemptIntegration = integration;
  // False-green enforcement: one invocation gets at most two executions, never an unbounded recovery loop.
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    // Every execution is freshly bootstrapped, the retry included; a reused result executes nothing (#376).
    const refusal = attempt === 1 && reused ? null : bootstrapBeforeVerify(attemptIntegration.worktree, verify, "post-merge verify");
    if (refusal) throw new CliError(`${refusal} after recorded merge ${mergeCommit}; merged slice remains recorded; stop before advancing.`);
    const { evidence } = await writeObservedEvidence({
      repo, runDir, runId, subject: "test-verifier", attempt, branch: run.branch,
      baseRef, worktree: attemptIntegration.worktree, status: "completed", blockedReason: null,
      claim: null, testCommand: verify.command, skipReason: null, shellCommand: true,
      testTimeoutMs: verify.timeoutMs, reused: attempt === 1 ? reused : null,
    });
    const classified = classifyRepositoryVerifyEvidence(runDir, {
      runId, run, integration: attemptIntegration, verifyCommand: verify.command, unavailableExit: verify.unavailableExit,
    });
    if (classified.kind === "green") return evidence;
    if (classified.kind === "failed") throw new CliError(repositoryVerifyRefusal(mergeCommit, classified.evidence));
    if (classified.kind === "unknown") throw new CliError(repositoryVerifyUnknownRefusal(mergeCommit));
    if (attempt === 2) throw new CliError(repositoryVerifyRefusal(mergeCommit, evidence, verify.unavailableExit));
    attemptIntegration = repositoryVerifyRetrySafety(repo, run, mergeCommit);
  }
  return null;
}

async function verifyRecordedMerge({ repo, runDir, runId, mergeCommit, sliceEvidenceRef = null }) {
  const run = readRun(runDir);
  const integration = requireIntegrationWorktree(repo, run, run.worktree);
  if (integration.head !== mergeCommit) {
    throw new CliError(`integration HEAD must equal recorded merge ${mergeCommit} before repository verification`);
  }
  let verify;
  try {
    verify = readRepositoryConfig(integration.worktree, { optional: true });
  } catch (error) {
    if (error instanceof RepositoryConfigError) {
      throw new CliError(`factory config entry 'verify' unavailable after recorded merge ${mergeCommit}: ${error.message}; merged slice remains recorded; stop before advancing.`);
    }
    throw error;
  }
  if (verify === null || verifyDeferred(verify)) return null;
  const reused = sliceEvidenceRef && reusableSliceVerify({ runDir, runId, ref: sliceEvidenceRef,
    worktree: integration.worktree, mergeCommit, command: verify.command });
  return runRepositoryVerifyAttempts({ repo, runDir, runId, run, mergeCommit, verify, integration, reused });
}

const HANDLERS = {
  restore: dispatchRestore,
  snapshot: async (positional, flags) => emit(flags, await dispatchSnapshot(positional, flags)),

  "effective-push"(positional) {
    enforceEffectivePushTarget(positional);
    return null;
  },

  async validator([runId], flags) {
    if (!flags.report) throw new CliError("factory validator requires --report");
    const runDir = runDirFor(flags, runId);
    const run = assertRunNotParked(runDir, "validator");
    const repo = resolve(flags.repo ?? process.cwd());
    const at = stamp(flags);
    // Neither the verdict nor the head is an argument any more. Both come from the
    // validator's own record, which must name the integration head as observed right now —
    // otherwise a report about one commit could be recorded as a verdict on another.
    const head = integrationHead(repo, run);
    const review = readValidatorReview(runDir, head.commit);
    const owed = isApproving(review.verdict) ? undeliveredHandoffs(review, (run.handoffs ?? []).map((handoff) => handoff.id)) : [];
    if (owed.length) throw new CliError(`an approving validator verdict must confirm every handoff reached the integrated branch; not listed in handoffs_delivered: ${owed.join(", ")}`);
    const next = await transition(runDir, {
      participants: [{ familyId: "verdict", mode: "record" }],
      apply: (state) => ({
        ...state,
        updated_at: at,
        validator: {
          verdict: review.verdict,
          report: flags.report,
          // Attack 4: the verdict names the head it judged, so a later consumer can
          // refuse it once that head moves.
          reviewed_head: review.reviewed_commit,
          loops: (state.validator?.loops ?? 0) + (state.validator ? 1 : 0),
        },
      }),
    });
    return emit(flags, { run_id: runId, verdict: next.validator.verdict, reviewed_head: next.validator.reviewed_head, loops: next.validator.loops });
  },

  async pr([runId], flags) {
    if (!flags.url) throw new CliError("factory pr requires --url");
    const runDir = runDirFor(flags, runId);
    assertRunNotParked(runDir, "pr");
    const repo = resolve(flags.repo ?? process.cwd());
    const run = readRun(runDir);
    const at = stamp(flags);

    // Re-asked rather than assumed from Gate 3's approval: between the two the head can
    // move, a slice can regress, and a gate can be re-opened, and `pr` is where the record
    // becomes permanent. The rules live in one place, including the requirement that all
    // three gates are approved *now* — this handler used to check pre_pr on its own, which
    // is how a re-opened Story gate went unnoticed.
    const reobservers = new Map();
    reobservers.set("verdict", async ({ nextState }) => {
      assertPublicationReady({
        runDir, state: nextState, runId, repo,
        observeHead: () => integrationHead(repo, nextState).commit,
        integrationVerify: (head) => integrationScopeCommand(repo, nextState, head),
      });
    });

    const next = await transition(runDir, {
      participants: [{ familyId: "verdict", mode: "publish" }],
      reobservers,
      apply: (state) => {
        // Attacks 9 and 10: recording the same PR twice is the crash-replay path and
        // must be idempotent; recording a different one is a second PR and is refused
        // by the verdict contract.
        if (state.pr_url === flags.url) return { ...state, updated_at: at };
        return { ...state, updated_at: at, pr_url: flags.url };
      },
    });
    return emit(flags, { run_id: runId, pr_url: next.pr_url, idempotent: run.pr_url === flags.url });
  },

  async ["slices-seed"]([runId], flags) {
    const runDir = runDirFor(flags, runId);
    assertRunNotParked(runDir, "slices-seed");
    const from = flags.from ?? "plan/slices.json";
    let bytes;
    try {
      bytes = readFileSync(join(runDir, from));
    } catch (error) {
      throw new CliError(`could not read ${from}: ${error.message}`);
    }
    let plan;
    try {
      plan = JSON.parse(bytes.toString("utf8"));
    } catch (error) {
      throw new CliError(`could not read ${from}: ${error.message}`);
    }
    if (!Array.isArray(plan?.slices)) throw new CliError(`${from} must have top-level shape { "slices": [...] }`);
    if (plan.slices.length === 0) throw new CliError(`${from} has no slices`);
    const at = stamp(flags);
    const next = await transition(runDir, {
      participants: [{ familyId: "slices", mode: "seed" }],
      apply: (state) => {
        if (state.slices.length > 0) throw new Error("slices are already seeded");
        // The gate approved bytes, not a filename. Without this the ordering fix is prose: a plan
        // revised after approval seeds unreviewed `paths` and `test_plan`, immutable from here, an
        // empty test_plan among them. Absent digest refuses rather than waves through - re-approving
        // the brief gate records one, and the gate may re-open while the plan is unseeded.
        // Guarded on approval so the gates contract keeps its own refusal when the gate is not
        // approved at all; this one answers "approved, but is this what was approved".
        if (state.gates.brief?.status === "approved") {
          if (!state.plan_digest) throw new Error("the brief gate approved no plan digest; re-approve it before seeding");
          if (state.plan_digest !== planDigest(bytes)) throw new Error(`${from} is not the plan the brief gate approved`);
        }
        if (state.gates.brief?.status !== "approved") throw new Error("slices-seed requires the Brief gate to be approved");
        const candidate = {
          ...state,
          updated_at: at,
          slices: plan.slices.map((slice) => ({
            id: slice.id,
            stack: slice.stack,
            depends_on: slice.depends_on ?? [],
            status: "pending",
            worktree: null,
            branch: null,
            attempts: 1,
            extra_attempts: 0,
            // The ratification point: the gate approved these paths and this test plan,
            // so they are the set every later merge is judged against and the decision
            // about whether this slice may ship without an observed test run.
            //
            // Stored with NO default. `test_plan ?? []` turned an omitted field into the
            // approved-empty exemption, so a plan that never mentioned tests silently
            // waived them - the CLI defeating the schema rule that was supposed to make
            // that impossible. The schema rejects a missing or non-array value.
            paths: slice.paths,
            path_amendments: [],
            test_plan: slice.test_plan,
            evidence_ref: null,
            review_ref: null,
            merge_commit: null,
          })),
        };
        assertExecutableTestPlan(candidate.slices, resolve(flags.repo ?? process.cwd()), true);
        validateRun(candidate);
        // Enforcement: refuse a ratified false green with no executable legal move.
        assertExecutableTestPlan(candidate.slices, resolve(flags.repo ?? process.cwd()));
        return candidate;
      },
    });
    return emit(flags, { run_id: runId, seeded: next.slices.length, slices: next.slices.map((slice) => slice.id) });
  },

  // Enforcement: publish cumulative decision text separately, then atomically select it in run.json.
  // A refused transition must not change the artifact the driver was told to read. Unreferenced files
  // from an interrupted publication are harmless; only operator_decision.artifact is authoritative.
  async decide([runId], flags) {
    if (!runId) throw new CliError("factory decide requires <run-id>");
    if (typeof flags.text !== "string" || !flags.text.trim()) throw new CliError("factory decide requires nonblank --text <decision>");
    if (typeof flags.session !== "string" || !flags.session.trim()) throw new CliError("factory decide requires nonblank --session <id>");
    const runDir = runDirFor(flags, runId);
    const current = readRun(runDir);
    if (current.status !== "needs-human") {
      throw new CliError(`factory decide requires current status needs-human; found '${current.status}'`);
    }
    const owner = assertFreshSessionOwner(runDir, runId, flags.session, "decide");
    const at = stamp(flags);
    if (Date.parse(at) <= Date.parse(current.updated_at)) throw new CliError("decide must move updated_at forwards");
    const prior = current.operator_decision;
    const existing = prior ? readFileSync(join(runDir, prior.artifact), "utf8") : "";
    if (prior && planDigest(Buffer.from(existing)) !== prior.digest) throw new CliError("recorded operator decision does not match its digest");
    const bytes = Buffer.from(`${existing}${existing ? "\n" : ""}## ${at}\n\n${flags.text.trim()}\n`);
    const digest = planDigest(bytes);
    const artifact = join("artifacts", `operator-decisions-${digest.slice(7)}.md`);
    const absolute = join(runDir, artifact);
    mkdirSync(dirname(absolute), { recursive: true });
    if (existsSync(absolute)) {
      if (!lstatSync(absolute).isFile() || !readFileSync(absolute).equals(bytes)) throw new CliError("operator decision artifact differs from the intended bytes");
    } else {
      await writeProtectedFileAtomic(dirname(absolute), basename(absolute), bytes, { createOnly: true });
    }
    const next = await transition(runDir, {
      participants: [{ familyId: "envelope", mode: "decide" }],
      apply: (state) => {
        if (!isDeepStrictEqual(state, current)) throw new CliError("run changed while recording the operator decision; retry from current state");
        return { ...state, updated_at: at, operator_decision: { at, digest, artifact } };
      },
      finalGuard: () => {
        if (!sameSessionOwner(runDir, owner)) throw new CliError("operator decision session ownership changed; current decision was preserved");
      },
    });
    return emit(flags, { run_id: runId, status: next.status, operator_decision: next.operator_decision });
  },

  async ["amend-paths"](positional, flags) {
    if (positional.length !== 2) throw new CliError("factory amend-paths requires exactly <run-id> <slice-id>");
    const [runId, sliceId] = positional;
    if (!Array.isArray(flags.add) || flags.add.length === 0) throw new CliError("factory amend-paths requires at least one --add <path>");
    if (typeof flags.reason !== "string" || !flags.reason.trim()) throw new CliError("factory amend-paths requires nonblank --reason <text>");
    if (typeof flags.session !== "string" || !flags.session.trim()) throw new CliError("factory amend-paths requires nonblank --session <id>");
    const runDir = runDirFor(flags, runId);
    const current = readRun(runDir);
    if (!["needs-human", "running"].includes(current.status)) {
      throw new CliError(`factory amend-paths requires status running or needs-human; found '${current.status}'`);
    }
    assertFreshSessionOwner(runDir, runId, flags.session, "amend-paths");
    const at = stamp(flags);
    const reobservers = new Map([["slices", async () => ({
      authorized_session: assertFreshSessionOwner(runDir, runId, flags.session, "amend-paths").session,
    })]]);
    const next = await transition(runDir, {
      participants: [{ familyId: "envelope", mode: "amend-paths" }, { familyId: "slices", mode: "amend-paths" }],
      reobservers,
      apply: (state) => {
        if (state.status !== current.status) throw new CliError(`factory amend-paths refused because run status changed to '${state.status}'`);
        const existing = state.slices.find((slice) => slice.id === sliceId);
        if (!existing) throw new CliError(`unknown slice '${sliceId}'`);
        if (existing.status === "merged") throw new CliError(`slice '${sliceId}' is already merged`);
        validatePathAdditions(existing, flags.add);
        // Any amendment, in-band or parked, is refused when another active slice already owns a requested path, seeded or
        // amended, so recovery cannot leave two active slices sharing one (review of #383). In-band, the driver waits
        // for that slice to merge or parks; parked, the operator amends after it merges.
        const clash = activeOwners(state, sliceId, flags.add);
        if (clash.length) throw new CliError(`requested paths are already owned by active slice(s) ${clash.join(", ")}; wait for them to merge${state.status === "running" ? " or park for an operator amendment" : ""}`);
        const amendment = { added_paths: [...flags.add], reason: flags.reason, session: flags.session, at };
        const row = { ...existing, paths: [...existing.paths, ...flags.add], path_amendments: [...(existing.path_amendments ?? []), amendment] };
        return { ...state, updated_at: at, slices: state.slices.map((slice) => (slice.id === sliceId ? row : slice)) };
      },
    });
    const row = next.slices.find((slice) => slice.id === sliceId);
    return emit(flags, { run_id: runId, slice: sliceId, status: next.status,
      terminal_result: next.terminal_result, amendment: row.path_amendments.at(-1) });
  },

  // A reviewer's requirement that only a later slice can meet moves to that slice on the record, instead of
  // costing the sender its attempts against a bar it cannot reach from its base. Enforcement: the receiver must
  // not have merged, and its merge and the validator's approval each refuse until their review names the handoff.
  // Which receiver can meet the requirement is the driver's judgement and stays instruction.
  async handoff(positional, flags) {
    if (positional.length !== 3) throw new CliError("factory handoff requires exactly <run-id> <from-slice> <to-slice>");
    const [runId, from, to] = positional;
    if (!Array.isArray(flags.item) || flags.item.length === 0 || flags.item.some((item) => !item.trim())) throw new CliError("factory handoff requires at least one nonblank --item <requirement>");
    if (typeof flags.reason !== "string" || !flags.reason.trim()) throw new CliError("factory handoff requires nonblank --reason <text>");
    if (typeof flags.session !== "string" || !flags.session.trim()) throw new CliError("factory handoff requires nonblank --session <id>");
    const runDir = runDirFor(flags, runId);
    const current = readRun(runDir);
    if (!["needs-human", "running"].includes(current.status)) throw new CliError(`factory handoff requires status running or needs-human; found '${current.status}'`);
    const owner = assertFreshSessionOwner(runDir, runId, flags.session, "handoff");
    const at = stamp(flags);
    const next = await transition(runDir, {
      participants: [{ familyId: "envelope", mode: "handoff" }],
      apply: (state) => {
        if (state.status !== current.status) throw new CliError(`factory handoff refused because run status changed to '${state.status}'`);
        if (from === to) throw new CliError("factory handoff requires two different slices");
        if (!state.slices.some((slice) => slice.id === from)) throw new CliError(`unknown slice '${from}'`);
        const receiver = state.slices.find((slice) => slice.id === to);
        if (!receiver) throw new CliError(`unknown slice '${to}'`);
        if (receiver.status === "merged") throw new CliError(`slice '${to}' is already merged and cannot receive a handoff; hand it to a slice that has not merged, or park for an operator`);
        const existing = state.handoffs ?? [];
        const record = { id: `handoff-${existing.length + 1}`, from, to, items: [...flags.item], reason: flags.reason, session: flags.session, at };
        return { ...state, updated_at: at, handoffs: [...existing, record] };
      },
      finalGuard: () => {
        if (!sameSessionOwner(runDir, owner)) throw new CliError("handoff session ownership changed; no handoff was recorded");
      },
    });
    return emit(flags, { run_id: runId, status: next.status, handoff: next.handoffs.at(-1) });
  },

  // #344: a production finding at an integrated stage opens one reviewed fix slice instead of parking the run.
  // Enforcement: every production line still reaches the branch through a reviewed slice, and the fix stays
  // inside what Gate 2 ratified -- paths merged slices owned, test commands they ran -- or it is new scope.
  async remediate(positional, flags) {
    if (positional.length !== 1) throw new CliError("factory remediate requires exactly <run-id>");
    const [runId] = positional;
    if (!Array.isArray(flags.path) || flags.path.length === 0) throw new CliError("factory remediate requires at least one --path <path>");
    for (const key of ["finding", "reason", "session"]) {
      if (typeof flags[key] !== "string" || !flags[key].trim()) throw new CliError(`factory remediate requires nonblank --${key} <value>`);
    }
    const runDir = runDirFor(flags, runId), current = readRun(runDir);
    if (!["running", "needs-human"].includes(current.status)) throw new CliError(`factory remediate requires status running or needs-human; found '${current.status}'`);
    assertFreshSessionOwner(runDir, runId, flags.session, "remediate");
    const integration = requireIntegrationWorktree(resolve(flags.repo ?? process.cwd()), current, current.worktree);
    const findingBytes = qualifyFinding(runDir, current, flags.finding, integration), at = stamp(flags);
    // The canonical finding is overwritten by the fresh Step 5 after the fix, so its exact bytes are archived here.
    const archive = `artifacts/remediation-${(current.remediations ?? []).length + 1}-finding.json`;
    await writeProtectedFileAtomic(runDir, archive, findingBytes);
    const next = await transition(runDir, {
      participants: [{ familyId: "envelope", mode: "remediate" }, { familyId: "slices", mode: "remediate" }, { familyId: "steps", mode: "remediate" }],
      apply: (state) => {
        if (!isDeepStrictEqual(state, current)) throw new CliError("factory remediate refused because run state changed after qualification");
        if (state.gates.pre_pr) throw new CliError("factory remediate refuses once Gate 3 is open; a finding raised there is the operator's decision at that gate");
        if ((state.remediations ?? []).length >= effectiveRemediationLimit(state)) throw new CliError(`factory remediate reached the run's remediation limit (${effectiveRemediationLimit(state)}); park for an operator`);
        const merged = state.slices.filter((slice) => slice.status === "merged");
        if (merged.length === 0 || state.slices.some((slice) => !["merged", "pending"].includes(slice.status))) {
          throw new CliError("factory remediate requires at least one merged slice and every other slice pending");
        }
        const outside = unownedPaths(flags.path, merged.flatMap((slice) => slice.paths));
        if (outside.length) throw new CliError(`factory remediate --path is outside every merged slice's ratified paths: ${outside.join(", ")}; that is new scope, so park for an operator`);
        const owners = merged.filter((slice) => unownedPaths(flags.path, slice.paths).length < flags.path.length);
        const test_plan = [...new Set(owners.flatMap((slice) => slice.test_plan))], id = `remediation-${(state.remediations ?? []).length + 1}`;
        if (state.slices.some((slice) => slice.id === id)) throw new CliError(`slice id '${id}' already exists`);
        const record = { slice_id: id, finding_ref: flags.finding, finding_archive: archive, finding_sha256: planDigest(findingBytes), paths: [...flags.path], test_plan,
          reason: flags.reason.trim(), session: flags.session, at };
        const slice = { id, stack: owners[0].stack, depends_on: merged.map((entry) => entry.id), status: "pending", worktree: null,
          branch: null, attempts: 1, extra_attempts: 0, paths: [...flags.path], path_amendments: [], test_plan,
          base_ref: null, evidence_ref: null, review_ref: null, merge_commit: null };
        // The integrated stage re-runs fresh after the fix merges: an accepted test-verifier is revised, never reused.
        const steps = state.steps.map((step) => (step.agent === "test-verifier" && step.status === "accepted"
          ? { ...step, status: "running", attempts: step.attempts + 1, review_ref: null, evidence_ref: null } : step));
        return { ...state, updated_at: at, remediations: [...(state.remediations ?? []), record], slices: [...state.slices, slice], steps };
      },
    });
    return emit(flags, { run_id: runId, slice: next.slices.at(-1).id, status: next.status, remediation: next.remediations.at(-1), next: nextAction(next) });
  },

  // Enforcement (#387): a merge of the PR base is the one commit on the integration branch no slice reviewed, so it
  // is admitted only as the clean automatic merge of reviewed base commits, and verified fresh before resume.
  async ["sync-base"](positional, flags) {
    if (positional.length !== 1) throw new CliError("factory sync-base requires exactly <run-id>");
    const [runId] = positional, merge = flags.mergeCommit;
    if (!/^[0-9a-f]{40}$/u.test(merge ?? "")) throw new CliError("factory sync-base requires --merge-commit <40-character sha>");
    if (typeof flags.reason !== "string" || !flags.reason.trim()) throw new CliError("factory sync-base requires nonblank --reason <text>");
    const repo = resolve(flags.repo ?? process.cwd()), runDir = runDirFor(flags, runId), current = readRun(runDir);
    if (current.status !== "needs-human") throw new CliError(`factory sync-base requires a parked run; found '${current.status}'`);
    const integration = requireIntegrationWorktree(repo, current, current.worktree), wt = integration.worktree;
    const refuse = (reason) => { throw new CliError(`factory sync-base refused merge ${merge}: ${reason}`); };
    if (integration.head !== merge) refuse(`it is not the integration head ${integration.head}`);
    const cleanliness = observeCleanliness(wt);
    if (!cleanliness.clean) refuse(cleanliness.reason);
    const recorded = (current.base_syncs ?? []).some((entry) => entry.merge_commit === merge);
    if (!recorded) {
      if (current.slices.some((slice) => ["running", "review"].includes(slice.status))) refuse("a slice is active; sync between slices");
      const merged = current.slices.filter((slice) => slice.status === "merged").map((slice) => slice.merge_commit);
      if (merged.length === 0) refuse("no slice is merged yet");
      if (current.gates.pre_pr || current.steps.some((step) => step.agent === "test-verifier")) refuse("integration testing has started");
      const [, previous, base, ...extra] = git(wt, ["rev-list", "--parents", "-n", "1", merge]).stdout.trim().split(" ");
      if (!base || extra.length) refuse("it must have exactly two parents: the recorded tip, then the PR base");
      const tips = [...merged, current.base_syncs?.at(-1)?.merge_commit].filter(Boolean), previousBase = branchPoint(current);
      if (!tips.includes(previous) || merged.some((sha) => observeAncestry(wt, sha, previous) !== "ancestor")) refuse(`first parent ${previous} is not the recorded integration tip`);
      // A base that does not strictly advance, or a merge that changes no bytes, would only re-run unchanged bytes.
      if (base === previousBase || observeAncestry(wt, previousBase, base) !== "ancestor") refuse(`second parent ${base} does not advance the branch point ${previousBase}`);
      if (![`refs/remotes/origin/${current.pr_base}`, `refs/heads/${current.pr_base}`].some((ref) => observeAncestry(wt, base, ref) === "ancestor")) refuse(`second parent ${base} is not on PR base '${current.pr_base}'`);
      const automatic = git(wt, ["merge-tree", "--write-tree", previous, base]), tree = git(wt, ["rev-parse", `${merge}^{tree}`]).stdout.trim();
      const automaticTree = automatic.stdout.split("\n")[0].trim();
      if (!/^[0-9a-f]{40}$/u.test(automaticTree)) refuse("git could not compute the automatic merge of its parents");
      // Enforcement: a resolution that departs from the automatic merge is the one code nobody reviewed, so it needs an
      // approving review of that resolution (its remerge-diff) bound to this merge commit.
      if (!automatic.ok || automaticTree !== tree) {
        if (!flags.reviewRef) refuse("its tree is not the clean automatic merge of its parents; review its resolution and pass --review-ref");
        // --no-renames: a detected rename reports only its destination, which would hide a moved control-plane file.
        const resolution = git(wt, ["diff", "--no-renames", "--name-only", "-z", automaticTree, tree]);
        if (!resolution.ok) refuse("its resolution could not be observed");
        const privileged = privilegedPaths(resolution.stdout.split("\0").filter(Boolean));
        if (privileged.length) refuse(`its resolution changes privileged control-plane paths: ${privileged.join(", ")}`);
        try {
          assertReviewBinding({ review: readReview(runDir, flags.reviewRef), ref: flags.reviewRef, observedHead: merge,
            subject: `base-sync-${(current.base_syncs ?? []).length + 1}`, attempt: 1 });
        } catch (error) { refuse(error.message); }
      }
      if (git(wt, ["rev-parse", `${previous}^{tree}`]).stdout.trim() === tree) refuse("it changes no bytes");
      const at = stamp(flags), record = { merge_commit: merge, previous_head: previous, base, previous_base: previousBase,
        review_ref: flags.reviewRef ?? null, reason: flags.reason.trim(), at };
      await transition(runDir, {
        participants: [{ familyId: "envelope", mode: "sync-base" }],
        apply: (state) => {
          if (!isDeepStrictEqual(state, current)) throw new CliError("factory sync-base refused because run state changed after qualification");
          return { ...state, updated_at: at, base_syncs: [...(state.base_syncs ?? []), record] };
        },
      });
    }
    const run = readRun(runDir);
    let verify;
    try { verify = readRepositoryConfig(wt, { optional: true }); } catch (error) {
      if (error instanceof RepositoryConfigError) refuse(`factory config entry 'verify' unavailable: ${error.message}`);
      throw error;
    }
    let classified = verify && !verifyDeferred(verify)
      && classifyRepositoryVerifyEvidence(runDir, { runId, run, integration, verifyCommand: verify.command, unavailableExit: verify.unavailableExit });
    // A crash between the record and the verify leaves no evidence, or readable evidence for an earlier head; neither
    // judged this merge. Unreadable evidence stays unknown and never re-executes.
    const stale = classified?.evidence ? classified.evidence.commit !== merge : !existsSync(join(runDir, evidenceRef("test-verifier")));
    if (classified?.kind === "unknown" && (stale || !recorded)) classified = { kind: "unavailable" };
    if (classified?.kind === "failed") throw new CliError(repositoryVerifyRefusal(merge, classified.evidence, verify.unavailableExit));
    if (classified?.kind === "unknown") throw new CliError(repositoryVerifyUnknownRefusal(merge));
    if (classified?.kind === "unavailable") {
      await runRepositoryVerifyAttempts({ repo, runDir, runId, run, mergeCommit: merge, verify, integration: repositoryVerifyRetrySafety(repo, run, merge) });
    }
    // Instruction, not enforcement: upstream files a slice also owns are reported for the operator and the validator.
    const sync = run.base_syncs.find((entry) => entry.merge_commit === merge);
    const overlap = git(wt, ["diff", "--name-only", "-z", sync.previous_base, sync.base]).stdout.split("\0").filter(Boolean)
      .filter((path) => run.slices.some((slice) => unownedPaths([path], slice.paths).length === 0));
    return emit(flags, { run_id: runId, status: run.status, base_sync: sync, branch_point: branchPoint(run), overlap, next_action: "resume explicitly" });
  },

  // One more remediation for a parked run past its limit (mimirbot epic 3: a NO-GO after both were spent).
  async ["grant-remediation"](positional, flags) {
    return parkedOperatorAct(positional, flags, "grant-remediation", [{ familyId: "envelope", mode: "grant-remediation" }],
      (state, record) => ({ ...state, remediation_grants: [...(state.remediation_grants ?? []), record] }),
      (next) => ({ remediations: (next.remediations ?? []).length, remediation_limit: effectiveRemediationLimit(next) }));
  },

  // Publish the head a NO-GO judged anyway. The verdict stays recorded, and the head check still binds publication.
  async ["override-validator"](positional, flags) {
    return parkedOperatorAct(positional, flags, "override-validator", [{ familyId: "envelope", mode: "override-validator" }, { familyId: "verdict", mode: "override-validator" }],
      (state, record) => {
        if (state.validator?.verdict !== "NO-GO") throw new CliError("factory override-validator requires a recorded NO-GO validator verdict");
        return { ...state, validator: { ...state.validator, override: { reviewed_head: state.validator.reviewed_head, ...record } } };
      }, (next) => ({ verdict: next.validator.verdict, override: next.validator.override }));
  },

  async ["grant-retry"](positional, flags) {
    if (positional.length !== 2) throw new CliError("factory grant-retry requires exactly <run-id> <slice-id>");
    const [runId, sliceId] = positional;
    if (!RETRY_EXTENSION_SCOPES.includes(flags.scope)) throw new CliError(`factory grant-retry requires --scope ${RETRY_EXTENSION_SCOPES.join("|")}`);
    if (flags.maxRetries !== undefined && flags.scope !== "all") throw new CliError("factory grant-retry --max-retries requires --scope all");
    if (typeof flags.reason !== "string" || !flags.reason.trim()) throw new CliError("factory grant-retry requires nonblank --reason <text>");
    if (typeof flags.session !== "string" || !flags.session.trim()) throw new CliError("factory grant-retry requires nonblank --session <id>");
    const runDir = runDirFor(flags, runId), repo = resolve(flags.repo ?? process.cwd());
    const boundBytes = readFileSync(join(runDir, "run.json")), current = validateRun(JSON.parse(boundBytes.toString("utf8")));
    if (current.status !== "needs-human") throw new CliError(`factory grant-retry requires current status needs-human; found '${current.status}'`);
    // Instruction, not enforcement, on the size: a higher run-wide limit buys more reviewed attempts, never an
    // unearned merge. Enforced only that it rises, since the grant must reopen the exhausted slice at N+1.
    const grantedMax = flags.scope === "all" ? integer(flags.maxRetries, current.max_retries + 1, "--max-retries") : current.max_retries;
    if (flags.scope === "all" && grantedMax <= current.max_retries) throw new CliError(`grant-retry --max-retries must exceed the current run-wide limit ${current.max_retries}`);
    const owner = assertFreshSessionOwner(runDir, runId, flags.session, "grant-retry"), at = stamp(flags);
    if (Date.parse(at) <= Date.parse(current.updated_at)) throw new CliError("grant-retry must move updated_at forwards");
    const qualified = qualifyRetryGrant(repo, runDir, runId, current, sliceId);
    if (flags.scope === "all") {
      const otherBlocked = current.slices.filter((slice) => slice.id !== sliceId && slice.status === "blocked");
      if (otherBlocked.length) throw new CliError(`grant-retry --scope all refuses while other slices are blocked: ${otherBlocked.map((slice) => slice.id).join(", ")}`);
    }
    const reviewArchive = qualifyAttemptArchive(runDir, qualified.slice.review_ref, `slice '${sliceId}' review`);
    const evidenceArchive = qualifyAttemptArchive(runDir, qualified.slice.evidence_ref, `slice '${sliceId}' evidence`);
    if (!reviewArchive.exists || !evidenceArchive.exists) {
      if (!reviewArchive.exists) await publishAttemptArchive(runDir, reviewArchive);
      if (!evidenceArchive.exists) await publishAttemptArchive(runDir, evidenceArchive);
      throw new CliError(`grant-retry prepared missing immutable attempt archives for slice '${sliceId}'; publish a fresh snapshot and retry; no retry was granted`);
    }
    if (!isDeepStrictEqual(reviewArchive.record, qualified.review) || !isDeepStrictEqual(evidenceArchive.record, qualified.evidence)) throw new CliError(`slice '${sliceId}' attempt archives do not bind the qualified review and evidence`);
    const priorSnapshot = join(dirname(qualified.snapshot), `.prior-${runId}`);
    if (existsSync(priorSnapshot)) throw new CliError(`grant-retry requires snapshot residual '${priorSnapshot}' to be cleared by factory snapshot`);
    const recheck = () => {
      if (!readFileSync(join(runDir, "run.json")).equals(boundBytes)) throw new CliError("grant-retry refused because run.json changed after qualification");
      if (!sameSessionOwner(runDir, owner)) throw new CliError("grant-retry refused because session ownership changed after qualification");
      if (planDigest(Buffer.from(planeInventory(qualified.snapshot))) !== qualified.snapshotDigest) throw new CliError("grant-retry refused because the qualified park snapshot changed");
      const observed = qualifyRetryGrant(repo, runDir, runId, current, sliceId, { requireSnapshot: false });
      if (!isDeepStrictEqual(observed.review, qualified.review) || !isDeepStrictEqual(observed.evidence, qualified.evidence)) throw new CliError("grant-retry refused because the qualified review or evidence changed");
      const observedReviewArchive = qualifyAttemptArchive(runDir, qualified.slice.review_ref, `slice '${sliceId}' review`);
      const observedEvidenceArchive = qualifyAttemptArchive(runDir, qualified.slice.evidence_ref, `slice '${sliceId}' evidence`);
      // Enforcement: the audit commits the qualified digests, and restore re-hashes the archives, so a layout-only
      // rewrite after qualification must refuse here rather than commit a digest the archive no longer has.
      if (!observedReviewArchive.exists || observedReviewArchive.archive !== reviewArchive.archive || observedReviewArchive.digest !== reviewArchive.digest
        || !observedEvidenceArchive.exists || observedEvidenceArchive.archive !== evidenceArchive.archive || observedEvidenceArchive.digest !== evidenceArchive.digest) {
        throw new CliError(`slice '${sliceId}' qualified attempt archives changed before grant-retry commit`);
      }
    };
    const mode = flags.scope === "all" ? "grant-retry-all" : "grant-retry-slice";
    const next = await transition(runDir, {
      participants: [{ familyId: "envelope", mode }, { familyId: "slices", mode }],
      reobservers: new Map([["envelope", async () => recheck()]]),
      // Enforcement: the durable fence is published while the qualified snapshot is still canonical.
      // It hides stale recovery authority across process death until the manifest outcome is reconciled.
      finalGuard: ({ source }) => {
        recheck();
        prepareRetryGrantTransaction({ canonical: qualified.snapshot, runDir, runId, source,
          expectedSnapshotDigest: qualified.snapshotDigest });
      },
      commitFailureGuard: () => reconcileRetryGrantTransaction({ canonical: qualified.snapshot, runDir, runId }),
      afterCommit: () => {
        try { return reconcileRetryGrantTransaction({ canonical: qualified.snapshot, runDir, runId }); }
        catch (error) { throw new CliError("grant-retry committed; snapshot revocation cleanup is pending", { cause: error }); }
      },
      apply: (state) => {
        if (!isDeepStrictEqual(state, current)) throw new CliError("grant-retry refused because run state changed after qualification");
        const existing = state.slices.find((slice) => slice.id === sliceId), previousLimit = effectiveRetryLimit(state, existing);
        const row = { ...existing, status: "running", attempts: existing.attempts + 1,
          ...(flags.scope === "slice" ? { extra_attempts: (existing.extra_attempts ?? 0) + 1 } : {}),
          evidence_ref: null, review_ref: null };
        const maxRetries = grantedMax, newLimit = maxRetries + (row.extra_attempts ?? 0);
        const audit = { scope: flags.scope, slice_id: sliceId, base_ref: existing.base_ref, attempt: row.attempts, previous_limit: previousLimit,
          new_limit: newLimit, previous_max_retries: state.max_retries, max_retries: maxRetries,
          session: flags.session, reason: flags.reason.trim(), at, snapshot_digest: qualified.snapshotDigest,
          review_ref: reviewArchive.archive, review_sha256: reviewArchive.digest,
          evidence_ref: evidenceArchive.archive, evidence_sha256: evidenceArchive.digest };
        return { ...state, updated_at: at, max_retries: maxRetries,
          retry_extensions: [...(state.retry_extensions ?? []), audit],
          slices: state.slices.map((slice) => slice.id === sliceId ? row : slice) };
      },
    });
    const row = next.slices.find((slice) => slice.id === sliceId), audit = next.retry_extensions.at(-1);
    return emit(flags, { run_id: runId, slice: sliceId, scope: flags.scope, status: next.status,
      attempts: row.attempts, retry_limit: effectiveRetryLimit(next, row), max_retries: next.max_retries,
      review_archive: audit.review_ref, evidence_archive: audit.evidence_ref, park_snapshot: null,
      next_action: "republish park snapshot, then resume explicitly" });
  },

  async slice([runId, sliceId, status], flags) {
    if (!SLICE_STATUSES.includes(status)) throw new CliError(`status must be one of ${SLICE_STATUSES.join(" | ")}`);
    const runDir = runDirFor(flags, runId);
    assertRunNotParked(runDir, "slice");
    const repo = resolve(flags.repo ?? process.cwd());
    const at = stamp(flags);

    // The branch point is observed rather than supplied, so a stale or convenient base
    // cannot be passed in.
    //
    // A boundary re-observation was added here and reverted: it guarded the window
    // between this read and the commit, but only a second writer of the integration ref
    // can open that window, and there is one orchestrator issuing sequential commands.
    // The parallelism in a wave is between builders, not between writers of the control
    // plane. It bought a retry failure path on correct runs for a race the design does
    // not have. If concurrent orchestrators on one run ever become real, it comes back.
    let observedBase = null;
    if (status === "running") {
      const current = readRun(runDir);
      const existing = current.slices.find((slice) => slice.id === sliceId);
      if (!existing) throw new CliError(`unknown slice '${sliceId}'`);
      // The base is the historical branch point. Integration HEAD may move after sibling merges,
      // so only a fresh activation observes it; retries preserve the exact recorded value.
      if (existing.status === "pending") {
        const clash = activeOwners(current, sliceId, existing.paths);
        if (clash.length) throw new CliError(`slice '${sliceId}' shares paths with active slice(s) ${clash.join(", ")}; activate it after they merge`);
        const head = integrationHead(repo, current);
        if (!head.commit) throw new CliError(`could not observe the head of '${current.branch}' to bind the slice base`);
        observedBase = existing.base_ref ?? head.commit;
      }
    }
    if (status === "merged" && !flags.mergeCommit) throw new CliError("recording a merge requires --merge-commit");

    if (status === "merged") {
      const current = readRun(runDir);
      const existing = current.slices.find((slice) => slice.id === sliceId);
      if (!existing) throw new CliError(`unknown slice '${sliceId}'`);
      if (existing.status === "merged") {
        if (flags.mergeCommit !== existing.merge_commit) {
          throw new CliError(`slice '${sliceId}' is already recorded at immutable merge_commit ${existing.merge_commit}`);
        }
        const integration = requireIntegrationWorktree(repo, current, current.worktree);
        if (integration.head !== existing.merge_commit) {
          throw new CliError(`recorded merge ${existing.merge_commit} replay cannot reconcile the current integration head; do not re-execute factory config entry 'verify'.`);
        }
        let verify;
        try {
          verify = readRepositoryConfig(integration.worktree, { optional: true });
        } catch (error) {
          if (error instanceof RepositoryConfigError) {
            throw new CliError(`factory config entry 'verify' unavailable after recorded merge ${existing.merge_commit}: ${error.message}; merged slice remains recorded; stop before advancing.`);
          }
          throw error;
        }
        if (verify !== null && !verifyDeferred(verify)) {
          const classified = classifyRepositoryVerifyEvidence(runDir, {
            runId, run: current, integration, verifyCommand: verify.command, unavailableExit: verify.unavailableExit,
          });
          if (classified.kind === "failed") throw new CliError(repositoryVerifyRefusal(existing.merge_commit, classified.evidence, verify.unavailableExit));
          if (classified.kind === "unknown") {
            throw new CliError(repositoryVerifyUnknownRefusal(existing.merge_commit));
          }
          if (classified.kind === "unavailable") {
            const safeIntegration = repositoryVerifyRetrySafety(repo, current, existing.merge_commit);
            await runRepositoryVerifyAttempts({
              repo, runDir, runId, run: current, mergeCommit: existing.merge_commit, verify,
              integration: safeIntegration,
            });
          }
        }
        return emit(flags, mergedPayload(runId, sliceId, existing));
      }
    }

    // For a merge, the contract's reobserve hook demands freshly observed paths.
    // The observer is supplied here and runs inside the transition.
    const reobservers = new Map();
    if (status === "merged") {
      reobservers.set("slices", async (slice) => {
        const worktree = resolveWorktree(repo, slice.worktree ?? "");
        if (!worktree) return { diff_observed: false, unowned: [], privileged: [] };
        const run = readRun(runDir);
        // Observe the slice's own branch, not the worktree's current HEAD: recording
        // a merge legitimately happens with the integration branch checked out.
        if (!slice.branch) throw new Error(`slice '${slice.id}' cannot merge without a recorded branch`);
        // Diff from the slice's recorded branch point, not from the integration head:
        // by merge time the integration branch contains the slice, so that diff is
        // empty and ownership would pass vacuously.
        if (!slice.base_ref) throw new Error(`slice '${slice.id}' cannot merge without a recorded base_ref`);
        const observation = observeWorktree(worktree, slice.base_ref, { ref: slice.branch });

        // Attack 3: the approval must have judged the commit being merged. Read the
        // slice's own head from git rather than trusting anything recorded.
        // Finding 2: `observe` wrote evidence that nothing consumed, so a merge could
        // be recorded with no observed diff and no test run at all - the whole
        // observe-don't-trust mechanism was a write-only side effect. Evidence is now
        // required, must be review_ready, and must describe this slice at this attempt
        // against this base and this head.
        if (!slice.evidence_ref) throw new Error(`slice '${slice.id}' cannot merge without an evidence_ref`);
        const evidence = readEvidence(runDir, slice.evidence_ref, { runId });
        if (evidence.subject !== slice.id) {
          throw new Error(`evidence '${slice.evidence_ref}' describes '${evidence.subject}', not '${slice.id}'`);
        }
        if (evidence.review_ready !== true) {
          throw new Error(`slice '${slice.id}' evidence is not review_ready${evidence.blocked_reason ? `: ${evidence.blocked_reason}` : ""}`);
        }
        if (evidence.attempt !== slice.attempts) {
          throw new Error(`evidence '${slice.evidence_ref}' is for attempt ${evidence.attempt}, slice is at attempt ${slice.attempts}`);
        }
        if (evidence.base_ref !== slice.base_ref) {
          throw new Error(`evidence '${slice.evidence_ref}' observed base ${String(evidence.base_ref).slice(0, 12)}, slice base is ${String(slice.base_ref).slice(0, 12)}`);
        }
        if (!slice.review_ref) throw new Error(`slice '${slice.id}' cannot merge without a review_ref`);
        const review = readReview(runDir, slice.review_ref);
        assertReviewBinding({
          review, ref: slice.review_ref, observedHead: observation.commit,
          subject: slice.id, attempt: slice.attempts,
        });
        const owed = undeliveredHandoffs(review, (run.handoffs ?? []).filter((handoff) => handoff.to === slice.id).map((handoff) => handoff.id));
        if (owed.length) throw new Error(`slice '${slice.id}' received ${owed.join(", ")}; its approving review must check each handed-off item and list the id in handoffs_delivered`);
        if (evidence.commit !== observation.commit) {
          throw new Error(`evidence '${slice.evidence_ref}' observed ${String(evidence.commit).slice(0, 12)} but the slice head is ${String(observation.commit).slice(0, 12)}`);
        }

        // Attack 2: the merge proof, observed in the integration worktree.
        //
        // Finding 1: the proof validated a caller-supplied object without checking it
        // landed on the integration branch, so a synthetic two-parent merge, or an older
        // valid merge after the branch advanced, both passed. An orchestrator that
        // captured the sha before merging, or reused a stale variable, produces exactly
        // that. The recorded merge must be the branch's current tip.
        const tip = integrationHead(repo, run);
        if (!tip.commit) throw new Error(`could not observe the head of '${run.branch}'`);
        if (tip.commit !== flags.mergeCommit) {
          throw new Error(`merge commit ${String(flags.mergeCommit).slice(0, 12)} is not the head of '${run.branch}' (${tip.commit.slice(0, 12)}); record the merge before advancing the branch`);
        }
        const proof = observeMergeProof(tip.worktree, {
          baseRef: slice.base_ref,
          reviewedCommit: review.reviewed_commit,
          mergeCommit: flags.mergeCommit,
        });
        if (!proof.proven) {
          throw new Error(`slice '${slice.id}' merge proof failed: ${proof.reason}`);
        }

        return {
          diff_observed: observation.diff_observed,
          unowned: unownedPaths(observation.files_changed, slice.paths),
          privileged: privilegedPaths(observation.files_changed),
        };
      });
    }

    let retryReviewRef = null;
    let retryEvidenceRef = null;
    const next = await transition(runDir, {
      participants: [{ familyId: "slices", mode: status === "merged" ? "merge" : "record" }],
      reobservers,
      apply: (state) => {
        const existing = state.slices.find((slice) => slice.id === sliceId);
        if (!existing) throw new Error(`unknown slice '${sliceId}'`);
        const attempts = flags.attempts === undefined ? existing.attempts : integer(flags.attempts, 1, "--attempts");
        const advances = attempts === existing.attempts + 1;
        const blocks = status === "blocked";
        const closesRejectedReview = existing.status === "review" && (advances || blocks);
        // Enforcement: only a bound merit REJECT may spend N+1 or terminalize an exhausted review.
        if (advances && (existing.status !== "review" || status !== "running")) throw new CliError(`slice '${sliceId}' attempts may advance only from review to running`);
        if (blocks && existing.status !== "review") throw new CliError(`slice '${sliceId}' may block only from review`);
        const retryLimit = effectiveRetryLimit(state, existing);
        if (blocks && existing.attempts < retryLimit) throw new CliError(`slice '${sliceId}' cannot block before effective retry limit (${retryLimit})`);
        if (advances && (flags.worktree !== undefined || flags.branch !== undefined || flags.evidenceRef !== undefined || flags.reviewRef !== undefined)) throw new CliError("a slice retry reuses its recorded worktree, branch, and base; omit worktree, branch, evidence, and review flags");
        if (closesRejectedReview) {
          if (!existing.review_ref) throw new CliError(`slice '${sliceId}' retry requires its recorded review`);
          const review = readReview(runDir, existing.review_ref);
          if (review.subject !== sliceId || review.attempt !== existing.attempts || review.verdict !== "REJECT") throw new CliError(`slice '${sliceId}' attempt ${existing.attempts} does not have a matching REJECT review`);
          if (!existing.evidence_ref) throw new CliError(`slice '${sliceId}' retry requires its recorded evidence`);
          const evidence = readEvidence(runDir, existing.evidence_ref, { runId });
          const worktree = resolveWorktree(repo, existing.worktree ?? "");
          if (!worktree) throw new CliError(`slice '${sliceId}' recorded worktree is unavailable`);
          const observedHead = observeWorktree(worktree, existing.base_ref, { ref: existing.branch }).commit;
          if (evidence.subject !== sliceId || evidence.attempt !== existing.attempts || evidence.base_ref !== existing.base_ref || review.reviewed_commit !== evidence.commit || observedHead !== evidence.commit) throw new CliError(`slice '${sliceId}' REJECT does not bind its recorded evidence and branch head`);
          if (advances) {
            retryReviewRef = existing.review_ref;
            retryEvidenceRef = existing.evidence_ref;
          }
        }
        const row = {
          ...existing,
          status,
          attempts,
          worktree: advances ? existing.worktree : flags.worktree ?? existing.worktree,
          branch: advances ? existing.branch : flags.branch ?? existing.branch,
          base_ref: advances ? existing.base_ref : observedBase ?? existing.base_ref,
          evidence_ref: advances ? null : flags.evidenceRef ?? existing.evidence_ref,
          review_ref: advances ? null : flags.reviewRef ?? existing.review_ref,
          merge_commit: flags.mergeCommit ?? existing.merge_commit,
        };
        return { ...state, updated_at: at, slices: state.slices.map((slice) => (slice.id === sliceId ? row : slice)) };
      },
    });
    const row = next.slices.find((slice) => slice.id === sliceId);
    // base_ref is reported because this command is what establishes it, and the very next
    // step needs it: `observe --base` is compared for exact equality against this value at
    // merge time. The skill previously said to read it from `factory status`, which does not
    // expose it — so the documented path could not be followed at all.
    if (status === "merged") await verifyRecordedMerge({ repo, runDir, runId, mergeCommit: row.merge_commit, sliceEvidenceRef: row.evidence_ref });
    // Slice attempts are budgeted the same way, so their rejected verdicts vanish the same way.
    const sliceReviewArchive = await archiveReviewAttempt(runDir, retryReviewRef ?? row.review_ref);
    await archiveReviewAttempt(runDir, retryEvidenceRef ?? row.evidence_ref);
    return emit(flags, { ...mergedPayload(runId, sliceId, row), review_archive: sliceReviewArchive });
  },

  async observe([runId, subject], flags) {
    if (!subject) throw new CliError("factory observe requires <subject>");
    if (!flags.worktree || !flags.base) throw new CliError("factory observe requires --worktree and --base");
    if (flags.repositoryVerify && flags.testCmd !== undefined) {
      throw new CliError("--repository-verify is mutually exclusive with --test-cmd");
    }
    if (flags.repositoryVerify && subject !== "test-verifier") {
      throw new CliError("--repository-verify is valid only for test-verifier");
    }
    const runDir = runDirFor(flags, runId);
    assertRunNotParked(runDir, "observe");
    const repo = resolve(flags.repo ?? process.cwd());
    const run = readRun(runDir);
    const integration = flags.repositoryVerify ? requireIntegrationWorktree(repo, run, flags.worktree) : null;
    let worktree = integration?.worktree ?? resolveWorktree(repo, flags.worktree);
    if (!worktree) throw new CliError(`worktree '${flags.worktree}' is not inside the repository`);

    let repositoryVerify = null;
    if (flags.repositoryVerify) {
      const expectedBase = branchPoint(run);
      if (flags.base !== expectedBase) throw new CliError(`--base must equal the run's branch point ${expectedBase}`);
      try {
        repositoryVerify = readRepositoryConfig(worktree);
      } catch (error) {
        if (error instanceof RepositoryConfigError) throw new CliError(error.message);
        throw error;
      }
      const refusal = bootstrapBeforeVerify(worktree, repositoryVerify, "repository verification");
      if (refusal) throw new CliError(refusal);
    }

    let claim = null;
    if (flags.claim) {
      // Instruction at the moment of failure, not enforcement: an unreadable claim already refuses, so this
      // changes only what the operator is told. A driver that passed the builder's report inline got an
      // ENOENT whose "path" was the whole JSON document, which reads as a missing file rather than a wrong
      // argument -- and it discarded a slice that had already committed and observed green.
      if (/^\s*[{[]/u.test(flags.claim)) {
        throw new CliError("--claim expects a path to a JSON file holding the builder's report, not the report itself");
      }
      try {
        claim = JSON.parse(readFileSync(resolve(repo, flags.claim), "utf8"));
      } catch (error) {
        throw new CliError(`could not read --claim: ${error.message}`);
      }
    }

    // Whether this subject may be review-ready without an observed test run is read from
    // the ratified plan, not supplied. `--skip-tests-reason` was the flag this replaces:
    // it let the orchestrator write its own exemption at the moment of observation, and
    // any nonempty string was accepted, so "no tests needed" was a valid reason to ship
    // untested code. An empty test_plan is the same exemption, decided at Gate 2 by the
    // human who owns that call.
    //
    // A subject with no slice row - test-verifier, an agent step - has no ratified
    // waiver and so has none: its tests must be observed.
    const slice = flags.repositoryVerify ? null : run.slices.find((entry) => entry.id === subject);
    const attempt = flags.attempt === undefined ? 1 : integer(flags.attempt, 1, "--attempt");
    if (slice && slice.status !== "running") throw new CliError(`slice '${subject}' must be running before observation; found '${slice.status}'`);
    if (slice && attempt !== slice.attempts) {
      // Enforcement: writing canonical evidence for another attempt lets a stale review cycle
      // bypass the retry transition and its max_retries bound.
      throw new CliError(`--attempt ${attempt} does not match slice '${subject}' attempt ${slice.attempts}`);
    }
    if (slice && flags.testCmd !== undefined
      && !slice.test_plan.some((entry) => entry === flags.testCmd)) {
      throw new CliError(
        `test command for slice '${subject}' must exactly match one ratified test_plan entry; `
        + `expected ${JSON.stringify(slice.test_plan)}; received ${JSON.stringify(flags.testCmd)}`,
      );
    }
    // The configured repository `verify`, read from the observed tree's own committed config. A slice runs it (#372);
    // with `verify_scope: "integration"` only Step 5's test-verifier observation does, on the integration head.
    const integrationStage = subject === "test-verifier" && !flags.repositoryVerify;
    let observedVerify = null;
    if (slice || integrationStage) {
      try { observedVerify = readRepositoryConfig(worktree, { optional: true }); } catch (error) {
        if (error instanceof RepositoryConfigError) throw new CliError(error.message);
        throw error;
      }
      if (observedVerify && (observedVerify.scope === "integration") !== integrationStage) observedVerify = null;
    }
    // Enforcement (false green): another directory at the same commit can configure the same command and run a
    // different suite, so the Step 5 verify runs only in the recorded integration worktree, and its evidence records
    // that worktree's canonical path, which publication compares as recorded rather than re-resolving it later.
    if (integrationStage && observedVerify) worktree = requireIntegrationWorktree(repo, run, flags.worktree).worktree;
    const skipReason = slice && slice.test_plan.length === 0
      ? `test_plan for '${subject}' was approved empty at slices-seed`
      : null;

    const { evidence, ancestry } = await writeObservedEvidence({
      repo, runDir, runId, subject,
      attempt,
      branch: flags.repositoryVerify ? run.branch : flags.branch ?? null,
      baseRef: flags.base, worktree, status: flags.status ?? "completed",
      blockedReason: flags.blockedReason ?? null, claim,
      testCommand: flags.repositoryVerify ? repositoryVerify.command : flags.testCmd ? flags.testCmd.split(" ").filter(Boolean) : null,
      skipReason, shellCommand: flags.repositoryVerify === true,
      testTimeoutMs: flags.repositoryVerify ? repositoryVerify.timeoutMs : undefined,
      repositoryVerify: observedVerify && { command: observedVerify.command, timeoutMs: observedVerify.timeoutMs,
        prepare: () => bootstrapBeforeVerify(worktree, observedVerify, integrationStage ? "integration observation" : "slice observation") },
      testIsVerify: Boolean(observedVerify && flags.testCmd === observedVerify.command && PLAIN_COMMAND.test(flags.testCmd)
        && shellRunsSameExecutable(flags.testCmd.split(" ")[0], { cwd: worktree })),
    });
    // Instruction delivered as a refusal, not a false-green guard (the evidence is already not review_ready): a verify
    // that could not run is no finding about the work, and reviewing it as one spends a retry on unchanged work.
    // A verify that ran has a log; one skipped after a failing test or a bootstrap refusal has none.
    const ran = observedVerify ? evidence.repository_verify : null;
    const noStatus = ran?.exit === null && typeof ran.log_path === "string";
    if (noStatus || (observedVerify?.unavailableExit !== undefined && ran?.exit === observedVerify.unavailableExit)) {
      const what = slice ? `slice '${subject}'` : subject;
      const why = noStatus ? "no exit status" : `exit ${observedVerify.unavailableExit}, its verify_unavailable_exit`;
      throw new CliError(`factory config entry 'verify' was unavailable for ${what} attempt ${attempt} (${why}); this is not a review finding, so do not review or retry ${slice ? "the slice" : "it"}; observe it again once the verify can run, or park the run needs-human.`);
    }
    return emit(flags, {
      run_id: runId, subject, evidence_ref: evidenceRef(subject),
      review_ready: evidence.review_ready, files_changed: evidence.files_changed.length,
      tests: evidence.tests.observed ? `exit ${evidence.tests.exit}` : `skipped: ${evidence.tests.skipped_reason}`,
      ancestry, mismatches: evidence.claim_reconciliation.mismatches.map((entry) => entry.field),
      repository_verify: evidence.repository_verify && (evidence.repository_verify.observed ? `exit ${evidence.repository_verify.exit}` : "not run"),
    });
  },
  async init(positional, flags) {
    return dispatchInit(positional, flags);
  },

  status([runId], flags) {
    const runDir = runDirFor(flags, runId);
    const observed = readRunUnchecked(runDir);
    if (!observed.ok) return emit(flags, { run_id: runId, valid: false, sandbox_path: resolve(flags.repo ?? process.cwd()), error: observed.error });
    let run;
    try {
      run = readRun(runDir);
    } catch (error) {
      // A record that exists but does not validate is reported, not hidden: the
      // operator needs to see the invalid state, not an absence.
      return emit(flags, { run_id: runId, valid: false, sandbox_path: resolve(flags.repo ?? process.cwd()), error: error.message });
    }
    const lock = inspectSessionLock(runDir);
    return emit(flags, {
      run_id: run.run_id,
      issue_key: run.issue_key ?? null,
      valid: true, sandbox_path: resolve(flags.repo ?? process.cwd()),
      status: run.status,
      mode: run.mode,
      branch: run.branch,
      pr_base: run.pr_base ?? null,
      // Reported, not defaulted: `max_retries` is a required schema-validated positive integer, so an
      // absent value is an invalid manifest that never reaches here. An operator forwarding
      // `--max-retries` previously had no way to confirm the budget took effect -- init recorded it and
      // nothing read it back.
      max_retries: run.max_retries,
      publishing_identity: run.publishing_identity ?? null,
      park_snapshot: run.status === "needs-human" ? observedParkSnapshot(resolve(flags.repo ?? process.cwd()), runId, runDir) : null,
      restore: readRestoreRecord(runDir, run),
      pr_draft: run.pr_draft ?? true,
      mcp_servers: run.mcp_servers ?? [],
      lock: lock.state, dead_lock: run.status === "running" && lock.state === "stale",
      lock_session: lock.owner?.session ?? null,
      // The whole gate record, not just its status. `at` and `artifact` were dropped here while sitting
      // intact in `run.json` -- and `at` is what tells a controller whether "approved" happened a minute
      // ago or three hours ago, which is most of what "is this run stuck" means.
      gates: Object.fromEntries(GATE_NAMES.filter((name) => run.gates[name])
        .map((name) => [name, { status: run.gates[name].status, at: run.gates[name].at ?? null,
          artifact: run.gates[name].artifact ?? null, reviewed_head: run.gates[name].reviewed_head ?? null }])),
      // Structured, not `${agent}:${status}(${attempts})`. Attempts are the field a controller reads to
      // decide whether an attempt was consumed, and reaching them meant regexing a display string out of
      // a JSON contract. Nothing in the suite asserted the string form, so it was a public shape with no
      // coverage -- which is how a rendering artifact survived in a machine-readable payload. The content
      // is unchanged; only the shape is. Breaking for anyone parsing the strings, which is safe here
      // because an exact-match `FACTORY_VERSION` pin already forces consumers to move deliberately.
      steps: run.steps.map((step) => ({ agent: step.agent, status: step.status, attempts: step.attempts })),
      slices: run.slices.map((slice) => ({ id: slice.id, status: slice.status, attempts: slice.attempts,
        extra_attempts: slice.extra_attempts ?? 0, retry_limit: effectiveRetryLimit(run, slice) })),
      retry_extensions: run.retry_extensions ?? [],
      remediations: { opened: (run.remediations ?? []).length, limit: effectiveRemediationLimit(run), granted: (run.remediation_grants ?? []).length },
      handoffs: run.handoffs ?? [],
      // Same narrowing: the record carries `report`, `reviewed_head` and `loops`, and only the verdict
      // came out. `loops` says whether validation is converging; `reviewed_head` says what it judged.
      validator: run.validator
        ? { verdict: run.validator.verdict, report: run.validator.report ?? null,
            reviewed_head: run.validator.reviewed_head ?? null, loops: run.validator.loops ?? null, override: run.validator.override ?? null }
        : null,
      pr_url: run.pr_url,
      terminal_result: run.terminal_result,
      // Both, deliberately. `next_action` is the machine answer; `next` is its rendering, derived from the
      // same record by one formatter so they cannot drift, and kept because the driver contract, the
      // sidebar and a lot of prose name `next: gate:story`.
      // Identifies the committed decision bytes, not whether the driver applied them.
      operator_decision: run.operator_decision ?? null,
      next_action: nextActionRecord(run),
      next: nextAction(run),
    });
  },

  async lock([runId, action], flags) {
    const runDir = runDirFor(flags, runId);
    const ttlMs = flags.ttlMs === undefined ? undefined : integer(flags.ttlMs, undefined, "--ttl-ms");
    const now = flags.now ? Date.parse(flags.now) : undefined;
    try {
      if (action === "claim" || action === "steal") {
        const owner = await claimSessionLock(runDir, {
          session: flags.session, runId, branch: flags.branch, now, ttlMs, force: action === "steal",
        });
        return emit(flags, { run_id: runId, action, session: owner.session, stolen_from: owner.stolen_from?.session ?? null });
      }
      if (action === "release") {
        const released = await releaseSessionLock(runDir, { session: flags.session });
        return emit(flags, { run_id: runId, action, ...released });
      }
      // `inspect` was here and is gone: `factory status` already reports the lock state
      // and its owning session, so this was a second way to ask one question.
    } catch (error) {
      if (error instanceof SessionLockHeldError) {
        throw new CliError(`${error.message}\n  resume with --session ${error.owner.session}, or take it with 'lock ${runId} steal'`);
      }
      throw error;
    }
    throw new CliError("factory lock requires <claim|steal|release>");
  },

  // Read-only: no lock, no state write. The driver parks with `reason` when it is non-null.
  async identity(positional, flags) {
    if (positional.length !== 1) throw new CliError("factory identity requires exactly <run-id>");
    const [runId] = positional, run = readRun(runDirFor(flags, runId)), declared = run.publishing_identity ?? null;
    if (declared === null) return emit(flags, { run_id: runId, publishing_identity: null, checked: false, reason: null });
    const observed = observeIdentity(resolve(flags.repo ?? process.cwd()));
    return emit(flags, { run_id: runId, publishing_identity: declared, checked: true, observable: observed !== null,
      reason: identityReason(declared, observed) });
  },

  async heartbeat([runId], flags) {
    const runDir = runDirFor(flags, runId);
    const owner = await refreshSessionLock(runDir, {
      session: flags.session,
      now: flags.now ? Date.parse(flags.now) : undefined,
    });
    return emit(flags, { run_id: runId, heartbeat_at: owner.heartbeat_at });
  },

  async gate([runId, name, decision], flags) {
    if (!GATE_NAMES.includes(name)) throw new CliError(`gate must be one of ${GATE_NAMES.join(" | ")}`);
    if (!GATE_STATUSES.includes(decision)) throw new CliError(`decision must be one of ${GATE_STATUSES.join(" | ")}`);
    const runDir = runDirFor(flags, runId);
    assertRunNotParked(runDir, "gate");
    const repo = resolve(flags.repo ?? process.cwd());
    const at = stamp(flags);

    // Gate 3's approval is what authorizes publication, and in the skill's flow it is the
    // last transition before the branch is pushed and the PR is created. Readiness was
    // checked only in `factory pr`, which runs after both of those effects - it could
    // report a bad publication but not prevent one. The gates contract refuses a pre_pr
    // approval that arrives with no observer registered, so this cannot go quiet.
    const reobservers = new Map();
    if (name === "pre_pr" && decision === "approved") {
      reobservers.set("gates", async ({ nextState }) => {
        assertPublicationReady({
          runDir, state: nextState, runId, repo,
          observeHead: () => integrationHead(repo, nextState).commit,
          integrationVerify: (head) => integrationScopeCommand(repo, nextState, head),
        });
      });
    }

    const next = await transition(runDir, {
      participants: [{ familyId: "gates", mode: decision === "pending" ? "open" : "decide" }],
      reobservers,
      apply: (state) => ({
        ...state,
        updated_at: at,
        gates: {
          ...state.gates,
          [name]: {
            status: decision,
            at: decision === "pending" ? null : at,
            artifact: flags.artifact ?? state.gates[name]?.artifact ?? null,
            // What this approval judged. The reobserver above already observes the integration head to
            // prove readiness; recording it is what lets publication tell a fresh approval from a stale
            // one, which is the whole difference between re-running tests and re-approving.
            reviewed_head: name === "pre_pr" && decision === "approved"
              ? integrationHead(repo, state).commit
              : state.gates[name]?.reviewed_head ?? null,
          },
        },
        ...(name === "brief" ? { plan_digest: briefDigestFor(decision, state, runDir) } : {}),
      }),
    });
    return emit(flags, { run_id: runId, gate: name, status: next.gates[name].status, at: next.gates[name].at });
  },

  async step([runId, agent, status], flags) {
    if (!agent) throw new CliError("factory step requires <agent>");
    if (!STEP_STATUSES.includes(status)) throw new CliError(`status must be one of ${STEP_STATUSES.join(" | ")}`);
    const runDir = runDirFor(flags, runId);
    assertRunNotParked(runDir, "step");
    // The reference was stored and never read, so `accepted` was recorded against a missing review file,
    // a REJECT with blocking fixes, and an approval naming a commit that does not exist -- all three
    // reproduced through this CLI. That made the enforcement the README claims, and the workflow's
    // "must APPROVE before you accept that step", instruction rather than fact. A reviewed step now
    // consumes its review the way a slice does, minus the head binding: a planning subject's output is
    // an artifact in the control plane, not a commit, so there is no head for the review to name.
    const priorStep = readRunUnchecked(runDir).run?.steps?.find((step) => step.agent === agent) ?? null;
    const reviewedRef = flags.reviewRef ?? priorStep?.review_ref ?? null;
    if (status === "accepted" && REVIEWED_STEPS.includes(agent)) {
      if (!reviewedRef) throw new CliError(`step '${agent}' cannot be accepted without --review-ref; work-reviewer must approve it first`);
      const review = readReview(runDir, reviewedRef);
      if (review.subject !== agent) throw new CliError(`review '${reviewedRef}' approved '${review.subject}', not '${agent}'`);
      if (!isApproving(review.verdict)) throw new CliError(`review '${reviewedRef}' verdict is ${review.verdict}, not an approval`);
      // The attempt, or the reference fallback silently re-consumes the previous round's approval: accept
      // attempt 1, record `running --attempts 2`, then accept again with no `--review-ref` and the stored
      // attempt-1 review approves attempt 2. Reproduced through the CLI. The fallback stays -- re-passing
      // an unchanged reference is ordinary -- but it must still be an approval OF THIS attempt.
      const attempt = flags.attempts === undefined ? priorStep?.attempts ?? 1 : integer(flags.attempts, 1, "--attempts");
      if (review.attempt !== attempt) {
        throw new CliError(`review '${reviewedRef}' is for attempt ${review.attempt}, step is at attempt ${attempt}`);
      }
      // A planning subject has no commit to bind to, which is why this check omits the head that a slice
      // merge requires. `test-verifier` is not a planning subject: it judges the integrated branch, so its
      // review names a commit and that commit must be the head now. Without this it inherited the planning
      // exemption and a review naming a nonexistent commit was accepted. Caught in review.
      if (agent === "test-verifier") {
        const head = integrationHead(resolve(flags.repo ?? process.cwd()), readRun(runDir)).commit;
        if (review.reviewed_commit !== head) {
          throw new CliError(`review '${reviewedRef}' approved ${String(review.reviewed_commit).slice(0, 12)} but the integration head is ${String(head).slice(0, 12)}`);
        }
      }
    }
    const at = stamp(flags);
    const next = await transition(runDir, {
      participants: [{ familyId: "steps", mode: "record" }],
      apply: (state) => {
        const existing = state.steps.find((step) => step.agent === agent);
        const attempts = flags.attempts === undefined
          ? existing?.attempts ?? 1
          : integer(flags.attempts, 1, "--attempts");
        const row = {
          agent,
          status,
          attempts,
          review_ref: flags.reviewRef ?? existing?.review_ref ?? null,
          evidence_ref: flags.evidenceRef ?? existing?.evidence_ref ?? null,
        };
        return {
          ...state,
          updated_at: at,
          steps: existing
            ? state.steps.map((step) => (step.agent === agent ? row : step))
            : [...state.steps, row],
        };
      },
    });
    const row = next.steps.find((step) => step.agent === agent);
    // Snapshot before the next attempt overwrites the record. Reported so a failed archive is
    // visible rather than silent -- null here means this verdict's reasoning was not kept.
    const reviewArchive = await archiveReviewAttempt(runDir, row.review_ref);
    return emit(flags, {
      run_id: runId, agent, status: row.status, attempts: row.attempts, review_archive: reviewArchive,
    });
  },

  async terminal([runId, status], flags) {
    if (!TERMINAL_STATUSES.includes(status)) throw new CliError(`status must be one of ${TERMINAL_STATUSES.join(" | ")}`);
    if (!flags.reason) throw new CliError("factory terminal requires --reason");
    const runDir = runDirFor(flags, runId);
    assertRunNotParked(runDir, "terminal");
    const at = stamp(flags);
    const next = await transition(runDir, {
      participants: [{ familyId: "envelope", mode: "terminalize" }],
      apply: (state) => {
        // Enforcement, not instruction: `completed` is the only terminal status that asserts the run earned a
        // result, and the ordering that gave it meaning -- publish, then terminalize with reason
        // `draft-pr-recorded` -- lived in WORKFLOW.md alone, so a driver that skipped the work could still
        // record success. mimir 1483 did exactly that: ~70 seconds, no commits, no pushed branch, no PR, and
        // a status a consumer binding on `status == "completed"` read as a shipped epic. `blocked` and
        // `partial` stay unguarded because they claim less, and cleanup re-terminalizes an already-published
        // run whose `pr_url` is set, so it still passes.
        if (status === "completed" && !state.pr_url) {
          throw new CliError("factory terminal completed requires a recorded pr_url; use blocked or partial");
        }
        return { ...state, updated_at: at, status, terminal_result: { status, reason: flags.reason } };
      },
    });
    return emit(flags, { run_id: runId, status: next.status, reason: next.terminal_result.reason });
  },

  async resume(positional, flags) {
    if (positional.length !== 1) throw new CliError("factory resume requires exactly one <run-id>");
    const [runId] = positional;
    const runDir = runDirFor(flags, runId);
    const boundRunBytes = readFileSync(join(runDir, "run.json"));
    const current = validateRun(JSON.parse(boundRunBytes.toString("utf8")));
    if (current.status !== "needs-human") {
      throw new CliError(`factory resume requires current status needs-human; found '${current.status}'`);
    }
    // Ownership is proven here and nowhere else in this command's family. Every other mutating
    // command advances a run whose driver already holds the lock; resume is the handoff itself --
    // the moment a new driver picks up a run nobody is driving. Two drivers resuming the same
    // parked run would both believe they own it, which is the single-writer invariant the lock
    // exists for. So the caller must already hold a fresh lock: claim, then verify, then resume.
    if (!flags.session) throw new CliError("factory resume requires --session <session-id>");
    const boundOwner = assertFreshSessionOwner(runDir, runId, flags.session, "resume");
    const at = stamp(flags);
    if (Date.parse(at) <= Date.parse(current.updated_at)) throw new CliError("resume-needs-human must move updated_at forwards");
    const repo = resolve(flags.repo ?? process.cwd());
    const config = readRepositoryConfig(repo, { optional: true });
    const outcome = config?.bootstrapCommand ? bootstrapOutcome(repo, config, "resume") : null;
    const currentBytes = outcome ? readFileSync(join(runDir, "run.json")) : boundRunBytes;
    if (outcome && !currentBytes.equals(boundRunBytes)) {
      try { validateRun(JSON.parse(currentBytes.toString("utf8"))); } catch {
        throw new CliError("factory resume bootstrap refused: current run state cannot be qualified because run.json bytes changed while bootstrap ran");
      }
      throw new CliError("factory resume bootstrap refused: run.json bytes changed while bootstrap ran; current state was preserved");
    }
    if (outcome && !sameSessionOwner(runDir, boundOwner)) {
      throw new CliError("factory resume bootstrap refused: factory.lock is absent, stale, or no longer names the same owner; current state and owner were preserved");
    }
    const success = outcome?.refusal == null;
    const assertBinding = ({ state }) => {
      if (!isDeepStrictEqual(state, current)) throw new CliError("factory resume bootstrap refused: run.json bytes changed while bootstrap ran; current state was preserved");
      if (!sameSessionOwner(runDir, boundOwner)) throw new CliError("factory resume bootstrap refused: factory.lock is absent, stale, or no longer names the same owner; current state and owner were preserved");
    };
    // Enforcement: bootstrap permits its bound session heartbeat; serialize every later effect with grants.
    const next = await withRunJsonLock(runDir, async () => {
      assertNoRetryGrantTransaction(repo, runId, "resume"); assertBinding({ state: validateRun(JSON.parse(readFileSync(join(runDir, "run.json")))) });
      if (success) await writeProtectedFileAtomic(runDir, "WORKFLOW.md", readFileSync(new URL("../WORKFLOW.md", import.meta.url)));
      return transition(runDir, {
      participants: [{ familyId: "envelope", mode: success ? "resume-needs-human" : "record-bootstrap" }],
      reobservers: new Map([["envelope", assertBinding]]), finalGuard: ({ state, source }) => {
        if (!readFileSync(join(runDir, "run.json")).equals(boundRunBytes) || !isDeepStrictEqual(state, current)) {
          throw new CliError("factory resume bootstrap refused: run.json bytes changed while bootstrap ran; current state was preserved");
        }
        if (!sameSessionOwner(runDir, boundOwner)) throw new CliError("factory resume bootstrap refused: factory.lock is absent, stale, or no longer names the same owner; current state and owner were preserved");
        if ((current.retry_extensions?.length ?? 0) > 0
          && !observedParkSnapshot(repo, runId, runDir, new Set([RUN_JSON_LOCK_DIR, basename(source)]))) {
          throw new CliError("factory resume requires a complete current park snapshot after grant-retry");
        }
      },
      apply: (state) => ({ ...state, ...(success ? { status: "running" } : {}), updated_at: at,
        ...(outcome ? { bootstrap_command: config.bootstrapCommand, bootstrap_exit: outcome.exit } : {}) }),
      });
    }, { allowReentrant: true, nonExpiring: true });
    if (outcome?.refusal) throw new CliError(`${outcome.refusal}; run remains needs-human and its historical terminal result is preserved`);
    return emit(flags, {
      run_id: runId, status: next.status, terminal_result: next.terminal_result,
      next_action: nextActionRecord(next), next: nextAction(next),
    });
  },
};


function exactOid(result) {
  return result?.status === 0 && /^[0-9a-f]{40}\n$/u.test(result.stdout) ? result.stdout.slice(0, -1) : null;
}

function checkBranchName(repository, value, runGit) {
  return runGit(repository, ["check-ref-format", "--branch", value])?.status === 0;
}

function exactRefState(repository, ref, runGit, description, retained = false) {
  const result = runGit(repository, ["show-ref", "--verify", "--quiet", ref]);
  if (result?.status === 0) return "present";
  if (result?.status === 1) return "absent";
  const aftermath = retained ? "; sandbox was retained; run.json is absent" : "";
  throw new CliError(`could not observe ${description} '${ref}' in repository '${repository}'${aftermath}`);
}

function resolveExplicitSeed(sandboxPath, base, runGit) {
  const local = `refs/heads/${base}`;
  const remote = `refs/remotes/origin/${base}`;
  // This is enforcement: classifying both qualified refs before either peel prevents a
  // successful local peel from hiding an observation failure on the remote candidate.
  const states = new Map([
    [local, exactRefState(sandboxPath, local, runGit, "PR base ref", true)],
    [remote, exactRefState(sandboxPath, remote, runGit, "PR base ref", true)],
  ]);
  const resolveRef = (ref) => {
    if (states.get(ref) === "absent") return null;
    const result = runGit(sandboxPath, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
    if (!Number.isInteger(result?.status)) {
      throw new CliError(`could not observe commit for PR base ref '${ref}' in sandbox '${sandboxPath}'; sandbox was retained; run.json is absent`);
    }
    const oid = exactOid(result);
    if (!oid) throw new CliError(`PR base ref '${ref}' could not be peeled to one commit in sandbox '${sandboxPath}'; sandbox was retained; run.json is absent`);
    return oid;
  };
  const localOid = resolveRef(local);
  const remoteOid = resolveRef(remote);
  const candidates = `'${local}' or '${remote}'`;
  if (!localOid && !remoteOid) throw new CliError(`PR base '${base}' could not be resolved from ${candidates} in sandbox '${sandboxPath}'; sandbox was retained; run.json is absent`);
  if (localOid && remoteOid && localOid !== remoteOid) throw new CliError(`PR base '${base}' resolves to different commits at '${local}' and '${remote}' in sandbox '${sandboxPath}'; sandbox was retained; run.json is absent`);
  return localOid ?? remoteOid;
}

function proveInitBranch({ operatorRoot, sandboxPath, worktree, branch, seed, runGit, resolvePath }) {
  const ref = `refs/heads/${branch}`;
  if (exactRefState(operatorRoot, ref, runGit, "feature branch ref", true) === "present") {
    throw new CliError(`feature branch '${branch}' appeared at '${ref}' in operator repository '${operatorRoot}' while sandbox '${sandboxPath}' was initialized; sandbox was retained; run.json is absent`);
  }
  const symbolic = runGit(worktree, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (symbolic?.status !== 0 || symbolic.stdout !== `${branch}\n`) throw new CliError(`sandbox feature branch '${branch}' is not the exact symbolic HEAD in sandbox '${sandboxPath}'; sandbox was retained; run.json is absent`);
  const branchOid = exactOid(runGit(worktree, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]));
  const headOid = exactOid(runGit(worktree, ["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"]));
  if (branchOid !== seed || headOid !== seed) throw new CliError(`sandbox feature branch '${branch}' or worktree HEAD moved from seed '${seed}' in sandbox '${sandboxPath}'; sandbox was retained; run.json is absent`);
  const logResult = runGit(worktree, ["rev-parse", "--git-path", `logs/${ref}`]);
  if (logResult?.status !== 0 || !logResult.stdout.endsWith("\n") || logResult.stdout.slice(0, -1).includes("\n")) throw new CliError(`could not observe creation reflog for feature branch '${branch}' in sandbox '${sandboxPath}'; sandbox was retained; run.json is absent`);
  let raw;
  try {
    raw = readFileSync(resolvePath(worktree, logResult.stdout.slice(0, -1)), "utf8");
  } catch {
    throw new CliError(`could not observe creation reflog for feature branch '${branch}' in sandbox '${sandboxPath}'; sandbox was retained; run.json is absent`);
  }
  const match = raw.match(/^([0-9a-f]{40}) ([0-9a-f]{40}) .+\tbranch: Created from ([0-9a-f]{40})\n$/u);
  if (!match || match[1] !== "0".repeat(40) || match[2] !== seed || match[3] !== seed) throw new CliError(`feature branch '${branch}' does not have exact one-line creation provenance from seed '${seed}' in sandbox '${sandboxPath}'; sandbox was retained; run.json is absent`);
  const ancestry = runGit(worktree, ["merge-base", "--is-ancestor", seed, ref]);
  if (ancestry?.status !== 0) throw new CliError(`feature branch seed '${seed}' is not a proven ancestor of '${ref}' in sandbox '${sandboxPath}'; sandbox was retained; run.json is absent`);
}

// Enforcement, following the #277 seed-guard precedent: an unignored control plane cannot complete a factory run.
function assertInitPathsIgnored({ operatorRoot, sandboxPath, runId, runGit, resolvePath, joinPath }) {
  const rootIgnore = joinPath(operatorRoot, ".gitignore"), tracked = runGit(operatorRoot, ["ls-files", "--error-unmatch", "--", ".gitignore"]);
  const requirements = [[`${CONTROL_PLANE}/${runId}/run.json`, `${CONTROL_PLANE}/`], [".factory-sandboxes/", "/.factory-sandboxes/"], [`.factory-sandboxes/${runId}/${CONTROL_PLANE}/${runId}/run.json`, "/.factory-sandboxes/"]];
  for (const [probe, requiredLine] of requirements) {
    const observed = runGit(operatorRoot, ["check-ignore", "-v", "--no-index", "--", probe]), output = observed?.status === 0 && typeof observed.stdout === "string" ? observed.stdout : "";
    const match = /^(.+):([1-9][0-9]*):(.+)\t(.+)\n$/u.exec(output);
    const qualifies = tracked?.status === 0 && tracked.stdout === ".gitignore\n" && match?.[4] === probe && !match[3].includes("\n") && resolvePath(operatorRoot, match[1]) === rootIgnore;
    if (!qualifies) throw new CliError(`factory init requires '${probe}' to be ignored by tracked root '.gitignore' in operator repository '${operatorRoot}'; add exactly '${requiredLine}' to '${rootIgnore}'; sandbox path '${sandboxPath}' was not created`);
  }
}
export async function dispatchInit(positional, flags, operations = INIT_OPERATIONS) {
  const candidate = preflightInit(positional, flags);
  const {
    cwd, resolvePath, joinPath, realpath, lstat, mkdir, readdir,
    runGit, prove, publish,
  } = operations;
  const dispatchInitPublication = publish;
  const runId = candidate.run_id;
  const operatorInput = resolvePath(flags.repo ?? cwd());
  let operatorRoot;
  try {
    operatorRoot = realpath(operatorInput);
  } catch {
    const S = joinPath(operatorInput, ".factory-sandboxes", runId);
    throw new CliError(`operator repository is not observable; sandbox path '${S}' was not created`);
  }
  const C = joinPath(operatorRoot, ".factory-sandboxes");
  const S = joinPath(C, runId);
  const runDir = joinPath(S, CONTROL_PLANE, runId);
  const legacyManifest = joinPath(operatorRoot, CONTROL_PLANE, runId, "run.json");
  const sandboxManifest = joinPath(runDir, "run.json");

  let top;
  try {
    const observed = runGit(operatorRoot, ["rev-parse", "--show-toplevel"]);
    top = observed.ok && observed.stdout.trim() ? realpath(resolvePath(operatorRoot, observed.stdout.trim())) : null;
  } catch {
    top = null;
  }
  if (top !== operatorRoot) throw new CliError(`--repo must name the canonical operator repository root; sandbox path '${S}' was not created`);

  assertInitPathsIgnored({ operatorRoot, sandboxPath: S, runId, runGit, resolvePath, joinPath });
  let legacyState;
  let containerState;
  let sandboxState = { kind: "absent" };
  let sandboxManifestState = "absent";
  try {
    legacyState = manifestPresence(legacyManifest, { lstat });
    containerState = directoryState(C, { lstat, realpath });
    if (containerState.kind === "directory") {
      sandboxState = directoryState(S, { lstat, realpath });
      if (sandboxState.kind === "directory") sandboxManifestState = manifestPresence(sandboxManifest, { lstat });
    }
  } catch (error) {
    throw new CliError(`could not inspect destination policy for sandbox '${S}'`, { cause: error });
  }
  if (legacyState === "present" && sandboxManifestState === "present") {
    throw new CliError(`ambiguous run '${runId}': manifests exist at '${legacyManifest}' and '${sandboxManifest}'; inspect status with --repo '${operatorRoot}' and --repo '${S}'`);
  }
  if (containerState.kind === "unsafe") {
    const legacy = legacyState === "present" ? `; run status/resume for '${legacyManifest}' with --repo '${operatorRoot}'` : "";
    throw new CliError(`sandbox container '${C}' is ${containerState.type}; sandbox path '${S}' was not changed${legacy}`);
  }
  if (sandboxState.kind === "unsafe") {
    const legacy = legacyState === "present" ? `; run status/resume for '${legacyManifest}' with --repo '${operatorRoot}'` : "";
    throw new CliError(`sandbox destination '${S}' is ${sandboxState.type}; it was not reused, changed, or deleted${legacy}`);
  }
  if (legacyState === "present") throw new CliError(`run '${runId}' already exists at '${legacyManifest}'; run status/resume with --repo '${operatorRoot}'; sandbox path '${S}' was not created`);
  if (sandboxManifestState === "present") throw new CliError(`run '${runId}' already exists at '${sandboxManifest}'; run status/resume with --repo '${S}'`);
  if (sandboxState.kind === "directory") {
    const detail = sandboxManifestState === "blocked" ? " with a manifest path blocked by a non-directory component" : " without a manifest";
    throw new CliError(`sandbox destination '${S}' already exists${detail}; it was not reused, changed, or deleted`);
  }

  if (!checkBranchName(operatorRoot, candidate.branch, runGit)) {
    throw new CliError(`feature branch '${candidate.branch}' is not a valid branch name; sandbox path '${S}' was not created`);
  }
  if (candidate.pr_base !== null && !checkBranchName(operatorRoot, candidate.pr_base, runGit)) {
    throw new CliError(`PR base '${candidate.pr_base}' is not a valid branch name; sandbox path '${S}' was not created`);
  }
  const featureRef = `refs/heads/${candidate.branch}`;
  if (exactRefState(operatorRoot, featureRef, runGit, "feature branch ref") === "present") {
    throw new CliError(`feature branch '${candidate.branch}' already exists at '${featureRef}' in operator repository '${operatorRoot}'; restore the operator checkout to 'main', remove the colliding '${candidate.branch}' ref, and retry; sandbox path '${S}' was not created`);
  }
  if (candidate.pr_base !== null) {
    const baseRef = `refs/heads/${candidate.pr_base}`;
    if (exactRefState(operatorRoot, baseRef, runGit, "PR base ref") === "absent") {
      throw new CliError(`PR base '${candidate.pr_base}' does not name local ref '${baseRef}' in operator repository '${operatorRoot}'; sandbox path '${S}' was not created`);
    }
  }

  try {
    const observedContainer = directoryState(C, { lstat, realpath });
    if (observedContainer.kind === "absent") mkdir(C);
    else if (observedContainer.kind !== "directory") throw new Error(`unsafe sandbox container '${C}'`);
    exactDirectory(C, { lstat, realpath });
    mkdir(S);
    exactDirectory(S, { lstat, realpath });
    if (readdir(S).length !== 0) throw new Error("reserved destination is not empty");
  } catch (error) {
    throw new CliError(`could not reserve empty sandbox '${S}'; existing state was preserved`, { cause: error });
  }

  const cloned = runGit(operatorRoot, ["clone", "--local", "--", operatorRoot, S]);
  if (!cloned.ok) {
    let manifest;
    try {
      const state = manifestPresence(sandboxManifest, { lstat });
      manifest = state === "present" ? "present" : state === "absent" ? "absent" : "unobservable";
    } catch {
      manifest = "unobservable";
    }
    throw new CliError(`git clone failed for sandbox '${S}'; run.json is ${manifest}; sandbox was retained`);
  }

  let proof;
  try {
    proof = prove({ operatorRoot, sandboxPath: S, runId, worktree: candidate.worktree });
  } catch (error) {
    throw new CliError(`physical containment could not be proved for sandbox '${S}'; sandbox was retained`, { cause: error });
  }

  let prBase = candidate.pr_base;
  let seed;
  if (prBase === null) {
    const observed = runGit(proof.configuredWorktree, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    prBase = observed.ok ? observed.stdout.trim() : "";
    if (!prBase) throw new CliError(`could not observe a symbolic branch in PR base worktree '${candidate.worktree}' for sandbox '${S}'; pass --pr-base <branch> explicitly; sandbox was retained`);
    seed = exactOid(runGit(proof.configuredWorktree, ["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"]));
    if (!seed) throw new CliError(`could not observe sandbox HEAD seed in sandbox '${S}'; sandbox was retained; run.json is absent`);
  } else {
    seed = resolveExplicitSeed(S, prBase, runGit);
  }
  const switched = runGit(proof.configuredWorktree, ["switch", "--no-track", "-c", candidate.branch, seed]);
  if (switched?.status !== 0) throw new CliError(`could not create feature branch '${candidate.branch}' from seed '${seed}' in sandbox '${S}'; sandbox was retained; run.json is absent`);
  const proveBranch = () => proveInitBranch({ operatorRoot, sandboxPath: S, worktree: proof.configuredWorktree, branch: candidate.branch, seed, runGit, resolvePath });
  // False-green enforcement: bootstrap is an arbitrary repository-declared command, so the physical
  // proof must be repeated after it runs and again immediately before publication. Branch, ref and
  // reflog evidence is all readable through a `.git` that has been relocated or rebound outside the
  // sandbox, so logical provenance alone cannot see the escape -- and publishing `run.json` for a
  // repository whose Git administration left the sandbox is exactly the green this proof prevents.
  const proveContainedBranch = () => {
    try {
      prove({ operatorRoot, sandboxPath: S, runId, worktree: candidate.worktree });
    } catch (error) {
      throw new CliError(`physical containment could not be re-proved for sandbox '${S}'; sandbox was retained; run.json is absent`, { cause: error });
    }
    proveBranch();
  };
  proveBranch();
  const config = readRepositoryConfig(S, { optional: true });
  let bootstrapEvidence = {};
  if (config?.bootstrapCommand) {
    const outcome = bootstrapOutcome(S, config, "init");
    if (outcome.refusal) throw new CliError(`${outcome.refusal}; sandbox '${S}' was retained; run.json is absent`);
    bootstrapEvidence = { bootstrap_command: config.bootstrapCommand, bootstrap_exit: outcome.exit };
  }
  proveContainedBranch();
  let run;
  try {
    // An explicit `--max-retries` outranks the committed `.factory.json` default, which outranks 3.
    const configuredRetries = flags.maxRetries === undefined && config?.maxRetries ? { max_retries: config.maxRetries } : {};
    const configuredServers = config?.mcpServers ? { mcp_servers: config.mcpServers } : {};
    run = validateRun({ ...candidate, ...configuredRetries, ...configuredServers, pr_base: prBase, pr_draft: config?.prDraft ?? true, ...bootstrapEvidence });
  } catch (error) {
    throw new CliError(`final manifest validation failed for sandbox '${S}'; sandbox was retained`, { cause: error });
  }
  // `external_directory` is denied for every agent and the canonical workflow ships outside the workspace, so
  // without this the driver cannot perform the read its own contract requires; the only other way past it is
  // `--auto`, which blanket-approves every permission ask. Protected writer, not a copy: `bootstrap` has run
  // repository-controlled commands by now, so a planted destination symlink would redirect a plain write out
  // of the sandbox, and `assertSafeTarget` rechecks immediately before the rename. Before publication, so a
  // failure aborts init while a retry is still possible.
  const workflowBytes = readFileSync(new URL("../WORKFLOW.md", import.meta.url));
  await writeProtectedFileAtomic(runDir, "WORKFLOW.md", workflowBytes);
  const workflow = joinPath(runDir, "WORKFLOW.md");
  if (!readFileSync(workflow).equals(workflowBytes)) {
    throw new CliError(`staged workflow at '${workflow}' does not match the canonical copy; sandbox was retained`);
  }
  const { observedRun } = await dispatchInitPublication({ runDir, sandboxPath: S, candidate: run, finalGuard: proveContainedBranch });
  return emit(flags, {
    run_id: observedRun.run_id, run_dir: runDir, workflow, sandbox_path: proof.sandboxPath,
    branch: observedRun.branch, worktree: observedRun.worktree, pr_base: observedRun.pr_base,
    status: observedRun.status, mode: observedRun.mode,
  });
}

function preflightInit(positional, flags) {
  const refusal = (message, cause) => new CliError(`${message}; no sandbox path was derived or created`, cause ? { cause } : undefined);
  if (positional.length !== 1) throw refusal("factory init requires exactly one <run-id>");
  if (flags.repo !== undefined && (typeof flags.repo !== "string" || !flags.repo.trim())) throw refusal("--repo must be a non-empty string");
  // Accepted alias, not a guard: `issue_key` is the field name every reader sees, so `--issue-key` is the
  // spelling reached for first -- mimir 1606's driver did, got `unknown option`, and recovered by dropping
  // the flag, so a run that had read its real issue recorded none. Disagreement refuses, because the key is
  // appended as `Closes #<key>` and preferring one silently would close a stranger's issue.
  if (flags.issue !== undefined && flags.issueKey !== undefined && flags.issue !== flags.issueKey) throw refusal("--issue and --issue-key disagree; pass one");
  // Enforcement: the publishing identity is the expectation every publication guard compares the observed
  // `gh api /user` login against, so a run without one publishes unchecked. It used to be a required key in
  // the checked-in `.factory.json`, which cannot hold two values for one repository published from two
  // environments -- 0.7.5 tried an environment override read by the driver, and the driver never looked.
  // Resolved here instead, in code, so no agent has to comply: the flag wins, then the environment.
  // Absence refuses rather than skipping the guard, because a forgotten value must not silently publish
  // as whatever credential the host happens to carry.
  // `??` was wrong here: it falls through only on nullish, so `--publishing-identity ""` -- what an unbound
  // shell variable expands to -- would mask a perfectly good inherited value and refuse the run. Both
  // sources are held to the same rule instead: a source counts only if it carries at least one character,
  // and the flag wins over the environment only when it actually supplies one.
  const publishingIdentity = [flags.publishingIdentity, process.env.FACTORY_PUBLISHING_IDENTITY]
    .find((candidate) => typeof candidate === "string" && candidate.length > 0);
  if (publishingIdentity === undefined) {
    throw refusal("factory init requires a publishing identity; pass --publishing-identity <account> or set FACTORY_PUBLISHING_IDENTITY");
  }
  const runId = positional[0];
  try {
    const at = stamp(flags);
    return validateRun({
      version: SCHEMA_VERSION,
      run_id: runId,
      issue_key: flags.issue ?? flags.issueKey ?? null,
        publishing_identity: publishingIdentity,
      branch: flags.branch ?? `feature/${runId}`,
      worktree: flags.worktree ?? ".",
      pr_base: flags.prBase ?? null,
      created_at: at,
      updated_at: at,
      status: "running",
      mode: flags.mode ?? "interactive",
      max_parallel_slices: integer(flags.maxParallelSlices, 3, "--max-parallel-slices"),
      max_retries: integer(flags.maxRetries, 3, "--max-retries"),
      retry_extensions: [],
      gates: {},
      steps: [],
      slices: [],
      validator: null,
      terminal_result: null,
      pr_url: null,
      plan_digest: null,
    });
  } catch (error) {
    throw refusal(error.message, error);
  }
}

function manifestPresence(path, { lstat }) {
  try {
    lstat(path);
    return "present";
  } catch (error) {
    if (error?.code === "ENOENT") return "absent";
    if (error?.code === "ENOTDIR") return "blocked";
    throw error;
  }
}

function directoryState(path, { lstat, realpath }) {
  let stats;
  try {
    stats = lstat(path);
  } catch (error) {
    if (error?.code === "ENOENT") return { kind: "absent" };
    throw error;
  }
  if (stats.isSymbolicLink()) return { kind: "unsafe", type: "a symbolic link" };
  if (!stats.isDirectory()) return { kind: "unsafe", type: stats.isFile() ? "a regular file" : "an unsafe filesystem entry" };
  if (realpath(path) !== path) return { kind: "unsafe", type: "a non-canonical directory" };
  return { kind: "directory" };
}

function exactDirectory(path, operations) {
  const state = directoryState(path, operations);
  if (state.kind !== "directory") throw new Error(`unsafe directory '${path}'`);
}

function integer(value, fallback, flag) {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new CliError(`${flag} must be a positive integer`);
  return parsed;
}

function stamp(flags) {
  const at = flags.now !== undefined ? Date.parse(flags.now) : Date.now();
  if (!Number.isFinite(at)) throw new CliError("--now must be an ISO timestamp");
  return new Date(at).toISOString();
}

function emit(flags, payload) {
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    for (const [name, value] of Object.entries(payload)) {
      if (value === null || value === undefined) continue;
      process.stdout.write(`${name}: ${typeof value === "object" ? JSON.stringify(value) : value}\n`);
    }
  }
  return payload;
}

function usage() {
  process.stdout.write(`factory — durable control plane for /feature runs

  factory init <run-id> [--branch B=feature/<run-id>] [--worktree W=.] [--pr-base TARGET] [--issue KEY] [--mode interactive|headless|autonomous]
  factory status <run-id> [--json]
  factory amend-paths <run-id> <slice-id> --add PATH [--add PATH ...] --reason TEXT --session ID [--now ISO]
  factory handoff <run-id> <from-slice> <to-slice> --item TEXT [--item TEXT ...] --reason TEXT --session ID [--now ISO]
  factory grant-retry <run-id> <slice-id> --scope slice|all [--max-retries N] --reason TEXT --session ID [--now ISO]
  factory decide <run-id> --text TEXT --session ID [--now ISO]
  factory resume <run-id> --session ID [--now ISO]
  factory restore <run-id> --repo OPERATOR --from refs/remotes/REMOTE/BRANCH [--now ISO]
  factory snapshot <run-id> --repo OPERATOR
  factory identity <run-id> [--repo PATH] [--json]
  factory remediate <run-id> --finding REF --path PATH [--path PATH ...] --reason TEXT --session ID [--now ISO]
  factory grant-remediation <run-id> --reason TEXT --session ID [--now ISO]   (operator, parked run: one more remediation)
  factory override-validator <run-id> --reason TEXT --session ID [--now ISO]  (operator, parked run: publish the NO-GO's head)
  factory lock <run-id> <claim|steal|release> --session ID [--ttl-ms N]
  factory heartbeat <run-id> --session ID
  factory gate <run-id> <${GATE_NAMES.join("|")}> <${GATE_STATUSES.join("|")}> [--artifact REF]
  factory step <run-id> <agent> <${STEP_STATUSES.join("|")}> [--attempts N] [--review-ref REF] [--evidence-ref REF]
  factory validator <run-id> --report REF   (verdict and head come from reviews/implementation-validator.json)
  factory terminal <run-id> <${TERMINAL_STATUSES.join("|")}> --reason TEXT
  factory effective-push <bootstrap|check> <operator-repository> <sandbox-repository>

State commands take [--repo PATH] and [--json]. effective-push accepts no options. Unknown options are errors.
`);
  return null;
}

// A refusal raised inside a transition reaches here wrapped by the atomic writer,
// whose own message is generic. Printing only `error.message` would report every
// refusal as "protected file commit failed" and hide the reason the operator needs,
// so the cause chain is printed. This was caught by an end-to-end test rather than
// by reading the code.
export function describeError(error, depth = 0) {
  const lines = [];
  let current = error;
  let indent = "";
  while (current && depth < 5) {
    const message = String(current.message ?? current);
    // The wrapper adds nothing once its cause is shown; skip it rather than lead
    // with it.
    if (!(indent === "" && current.cause && message === "protected file commit failed")) {
      lines.push(`${indent}${message}`);
      indent = `${indent}  `;
    }
    current = current.cause;
    depth += 1;
  }
  return lines.join("\n");
}

// Invoked as a program rather than imported. Compared through realpath and pathToFileURL, not by
// building a `file://` string by hand: `process.argv[1]` is the path as typed, while
// `import.meta.url` is resolved, so a symlink anywhere in it makes the two differ and the CLI exits
// 0 having done nothing. That is not exotic — on macOS every temp directory is /var -> /private/var,
// and npm bin shims are symlinks. It was invisible to the whole suite because every test invokes the
// CLI through an already-resolved absolute path; the packed-tarball test found it immediately.
const invokedAsProgram = () => {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
};

if (invokedAsProgram()) {
  run(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${describeError(error)}\n`);
    process.exitCode = 1;
  });
}
