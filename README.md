# feature-factory

A durable, observed control plane for running a feature from idea to pull request through a chain of
focused agents, with human approval gates.

Four packages:

| Package | What it is |
| --- | --- |
| [`packages/feature-factory`](packages/feature-factory) | The host-agnostic factory: the `factory` CLI, the canonical `WORKFLOW.md`, and the agent definitions. Zero dependencies. |
| [`packages/opencode-feature-factory`](packages/opencode-feature-factory) | The OpenCode adapter: its platform `SKILL.md`, server plugin, and sidebar. Reads run state; never writes it. |
| [`packages/prime-agent-feature-factory`](packages/prime-agent-feature-factory) | The Prime Agent adapter (Prime 0.10+): its platform `SKILL.md`, install-context script and unattended launcher. |
| [`packages/opencode2-feature-factory`](packages/opencode2-feature-factory) | The OpenCode 2.0 adapter: its platform `SKILL.md`, server plugin, and CLI sidebar. V1 plugins don't run in 2.0, so it's a separate package. |

The factory owns the workflow contract. Each adapter owns its host-specific `SKILL.md` and ships an
exact build-time copy of the factory's `WORKFLOW.md` beside it. This repository is a workspace root and
publishes nothing itself.

## Why it exists

The whole system is one canonical workflow's worth of prose plus the smallest amount of code that
prose cannot enforce. The dividing line is deliberate:

- **Agents cannot reliably hand-write a schema-perfect `run.json`.** So every state change goes
  through a checked transition — `lock → read → validate → apply → validate → compare-and-swap →
  rename` — and nothing else writes the manifest.
- **Verification exists only where its absence produces a false green.** In an interactive run a
  human sees the diff. In an autonomous run nobody does, so a review must name the commit it
  judged, a merge must prove it contributed only what was reviewed, and a test result must have
  been observed rather than reported.

Everything else is instructions. The rule is: *enforce what can produce a false green, instruct the
rest.*

## Infrastructure failures and attempts

A confirmed host-origin availability or transport failure does not spend a specialist attempt. The active
driver permits a same-attempt recovery for the canonical role and subject, after a backoff of 1, 2, 4, 8
and then 16 minutes, only when the host proves execution never started or can recover the same
child/session. Unbudgeted research and design create no attempt and get at most one recovery. Otherwise a
sixth consecutive failure parks the run. The count is memory-only and resets with the driver,
but resume and reset never prove that prior work did not start: the next driver must recover or prove the
same prior invocation safe before dispatch. Child text, unknown errors, and excluded auth, quota,
rate-limit, and configuration failures never trigger a free retry or duplicate possibly-started work.

## The chain

```
INTAKE ─▶ [GATE 1: Story] ─▶ RESEARCH + DESIGN ─▶ SPEC ─▶ DECOMPOSE ─▶ [GATE 2: Brief + Plan]
       ─▶ BUILD  (waves of parallel slices; per-slice OBSERVE ▶ REVIEW ▶ serial MERGE)
       ─▶ INTEGRATE: TEST + VALIDATE (on the merged feature branch)
       ─▶ [GATE 3: Pre-PR] ─▶ PR (draft per pr_draft)
```

Builds run in parallel; merges are serial, which is what makes the parallelism safe. The
orchestrator owns the worktrees and every state change. Subagents do work and report claims, and a
claim is re-derived from the repository before it is believed.

## Install

Install the factory directly when you need its host-agnostic CLI, workflow, and agent definitions:

```sh
npm install feature-factory
```

A host integration should come from an adapter rather than from the factory package. The adapter
depends on `feature-factory`, supplies the host-specific `SKILL.md`, and bundles the exact workflow
copy that skill loads.

For OpenCode, install the adapter where the host's modules resolve and name it in
`~/.config/opencode/tui.json`:

```sh
npm install opencode-feature-factory
```

```jsonc
{
  "plugin": ["opencode-feature-factory"]
}
```

The host reads the sidebar entry from `exports["./tui"]`; the package root is the server plugin and
has no sidebar hook, so it is never mistaken for one.

For Prime Agent:

```sh
prime-agent package install npm:prime-agent-feature-factory
```

That command installs the adapter and its `feature-factory` runtime dependency. It requires Prime Agent
0.10 or newer. Run it interactively as `/skill:feature [--autonomous | --headless] <request>`, or unattended
with the package's `bin/launch.js`. `prime-agent -p` cannot drive a run on Prime 0.10; see
[OPERATING.md](OPERATING.md). The adapter rejects `--background` before creating or changing a run.

For Claude Code, from the marketplace in this repository:

```text
/plugin marketplace add jasoncarreira/feature-factory
/plugin install feature-factory@feature-factory
```

The plugin `claude-code-feature-factory` bundles its own copy of the factory CLI, so it has no
dependency to install. Run it interactively as `/feature-factory:feature [--autonomous | --headless]
<request>`, or unattended with the package's `launcher/launch.js`, which starts an isolated, detached
`claude -p` session; see its [README](packages/claude-code-feature-factory/README.md).

For Codex, unattended:

```sh
npm install -g codex-feature-factory
node "$(npm root -g)/codex-feature-factory/launcher/launch.js" --cwd <repo> -- --autonomous <issue-number>
```

The package bundles its own copy of the factory CLI. The launcher gives each run a Codex home of its
own, with your sign-in shared and none of your Codex configuration, and starts a detached `codex exec`.
Interactively, install the plugin from this repository's marketplace and then the specialist agents,
which a Codex plugin cannot carry; see its [README](packages/codex-feature-factory/README.md).

## Repository command configuration

A repository operator may provide optional `$O/.factory.json`, where `O` is the physically
resolved Git top level:

```json
{
  "resolve": "<non-empty shell command>",
  "verify": "<non-empty shell command>",
  "publish": "<non-empty shell command>",
  "pr_draft": true,
  "verify_timeout_ms": 900000,
  "bootstrap": "<non-empty shell command>",
  "bootstrap_timeout_ms": 900000
}
```

The root has two required properties, `resolve` and `verify`, and nine optional properties: `publish`,
`pr_draft`, `verify_timeout_ms`, `verify_unavailable_exit`, `verify_scope`, `bootstrap`, `bootstrap_timeout_ms`, `max_retries`, and `mcp_servers`. Required commands and any present
`publish` or `bootstrap` are non-empty strings. There is no `publishing_identity` key, and a file carrying one is malformed because the
optional set is closed. A present `pr_draft` must be a JSON boolean and omission means `true`.
Both timeouts are positive safe integers. `bootstrap_timeout_ms` requires `bootstrap`.
A present `max_retries` must be a positive integer. It is the run's attempt budget when `init` runs
without `--max-retries`, which still outranks it; omission leaves the default `3`.
Each omitted timeout independently defaults to `900000`; neither shares the other's budget. The file is
operator-owned, committed, and protected as a privileged path: a run cannot create, write, merge,
archive, package, or repair it.

The publishing identity is not a config key. `factory init` resolves it from `--publishing-identity
<account>` or the inherited `FACTORY_PUBLISHING_IDENTITY`, refuses when neither supplies at least one
character, and records the resolved value immutably in `run.json`, where `status --json` reports it as
`publishing_identity`. The account a run publishes as is a property of the environment it runs in, not of
the repository, and a tracked file cannot hold two values for one repository published from both a
maintainer's checkout and an automated host. Absence refuses rather than skipping the guard, so a forgotten
value stops the run instead of publishing under whatever credential the host happens to carry. Never derive
it from `gh`, the token, stored authentication, or Git configuration: an expectation read from the
credential being checked would always match.

Validation refuses the first matching defect in this order: unreadable or invalid JSON, a non-object root, or unknown keys; invalid `pr_draft`; invalid `bootstrap`; `bootstrap_timeout_ms` without `bootstrap`; invalid `bootstrap_timeout_ms`; invalid `verify_timeout_ms`; missing or invalid required entries; invalid `publish`; invalid `max_retries`; invalid `mcp_servers`; invalid `verify_unavailable_exit`; then invalid `verify_scope`.

The named forms are `.factory.json entry 'pr_draft' must be a boolean`, `.factory.json entry 'bootstrap' must be a non-empty string`, `.factory.json entry 'bootstrap_timeout_ms' requires a declared bootstrap command`, `.factory.json entry 'bootstrap_timeout_ms' must be a positive integer`, `.factory.json entry 'verify_timeout_ms' must be a positive integer`, `.factory.json entry 'max_retries' must be a positive integer`, `.factory.json entry 'verify_unavailable_exit' must be an integer from 1 to 255`, and `.factory.json entry 'verify_scope' must be "slice" or "integration"`.

`resolve`, `bootstrap`, and `verify` are consumed now. `resolve` runs as one ordinary shell step with the configured string submitted
unchanged, repository-root cwd, inherited environment plus the exact admitted request in
`FACTORY_INPUT`, and no positional argument or structured stdin. Empty stdout means the input was not
recognized. Non-empty stdout is the direct,
unchanged `ISSUE_PAYLOAD`: one JSON object containing a valid canonical top-level string `run_id`, a
non-empty string `title`, and a string `body` — all three validated before the run id is bound or anything
is dispatched — where `run_id`
selects the run and reaches the driver's Gate 1 story without extraction, wrapping, reserialization,
or normalization. The value matches `^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$`; digit-only values are positive
decimal without leading zeroes.

A `needs-human` terminalization is followed by a control-plane snapshot: the driver copies the run
directory to `$O/.factory/.parked/<R>` immediately after recording the park. A parked run waits for
outside intervention, and its control plane otherwise exists only inside the sandbox, so anything that
removed the sandbox destroyed the manifest and every accepted gate with it. `.parked` cannot be a run
id, so a snapshot never occupies the completed archive at `$O/.factory/<R>` and never blocks
re-initialising the same run id. It is published by a staged, verified swap, so a failed later park cannot degrade the last good
snapshot. A failed snapshot is reported and never prevents the park. `blocked`
and `partial` are not snapshotted. A retained sandbox resumes directly; when that sandbox is lost,
`factory restore <R> --repo <O> --from refs/remotes/<remote>/<feature-branch>` rebuilds a parked,
lockless sandbox from the snapshot and the exact feature ref still advertised by the operator effective push endpoint. It reports every active slice reset
to `pending` rather than claiming branch-local work survived.

Qualified status reports `park_snapshot` for an unchanged live park: the published path, or `null` when no
matching snapshot exists. A restored generation deliberately reports `null` because its manifest and path
bindings changed; `status.restore` carries its source digest, feature commit, resets, and invalidations.
Malformed config, malformed payload, a non-zero exit, or unavailable exit status refuses before any
run effect and never falls back. Resolver diagnostics name `resolve`, the status classification, and the admitted reference bounded to 200
characters; neither
the configured or expanded command line, shell diagnostics, nor credentials are printed, logged, or
persisted. Credential values stay in inherited environment variables and never in the config. The
resolver contract adds no bridge, parser service, command runner, capture or stderr policy, output
channel or size policy, buffering, truncation, redaction, timeout, retry, cache, payload transport, or
session behavior.

### Sandbox bootstrap

Only the CLI executes configured `bootstrap`: once during fresh init after clone, containment, and PR-base observation but before manifest publication, and again on every explicit resume while the run remains parked. It also runs immediately before every configured `verify` execution, in the slice or integration worktree that verify runs in, so `verify` always sees bootstrap output installed from the tree it checks. The exact configured string runs unchanged with `shell: true`, inherited environment and stdin, cwd exactly the selected sandbox, and child stdout and stderr both routed to CLI stderr. Init JSON stdout therefore remains exactly one response object. Bootstrap has its own configured timeout or independent `900000` millisecond default, with no retry and no use of the verify budget.

After every attempt, the CLI checks tracked worktree and index paths only and ignores untracked dependency output. Unobservable tracked state refuses before dirty tracked paths; dirty paths refuse before unavailable or nonzero exit, and diagnostics name exact repository-relative paths. A clean numeric zero stores paired `bootstrap_command` and `bootstrap_exit` manifest evidence. The command is exact; the exit is a non-negative integer or `null`. Ordinary transitions preserve the pair, and status output does not expose it.

A failed, timed-out, dirty, or unobservable fresh init emits no JSON stdout, retains the deterministic sandbox, and leaves `run.json` absent. Configured resume first binds exact raw manifest bytes, validated parked state, a forward timestamp, and the exact fresh owner. Clean zero records evidence and unparks while preserving progress and the historical terminal result. Ordinary failure with intact bindings records integer or `null` evidence, advances the timestamp, remains `needs-human`, preserves progress and the historical result, and refuses so a later explicit resume reruns bootstrap. Byte mutation or owner loss preserves current state and ownership, records no evidence, and does not unpark. Factory claim, force-steal, heartbeat refresh, and release serialize with resume publication through `run-json.lock`.

When both bootstrap keys are absent, init and resume are exact no-ops for bootstrap: no execution, manifest fields, output, or response-shape change.

Bootstrap never runs during resolver intake, merge verification or replay, direct repository verification, slice observation, Gate 3, effective push, configured publication, push, or PR creation. Bootstrap does not mediate configured publication, effective-push, push, PR, or Gate 3 behavior.

After a slice merge is successfully and atomically recorded, `verify` starts in the exact recorded
integration worktree. The configured string is submitted unchanged as one ordinary shell command with
that worktree as cwd and the process environment and stdio inherited. Stdout and stderr remain visible,
informational, and unparsed; they are not captured or persisted. The numeric child exit status is
authoritative: zero succeeds and non-zero fails repository verification. No numeric status is canonical
unavailable evidence. Each repository shell attempt receives the full configured timeout, and one merge
or replay invocation executes at most twice: only a first unavailable result may retry, after a fresh
proof that the integration worktree, immutable merge SHA at `HEAD`, and clean tree are unchanged. The
timeout and retry do not apply to resolver, slice, or Gate 3 commands. The result uses the existing
canonical `evidence/test-verifier.json` schema, bound to the current merged head and the run's immutable
root base.

If `.factory.json` is absent, intake still declares no resolver and recognizes or fetches no reference;
init and resume perform no bootstrap; after a recorded merge, absence silently preserves the previous merge response and progression, with no
repository command, evidence write, or new output. A post-record verification failure does not roll back
or rewrite the merged row or its slice evidence and review. It stops before the next wave. Production
defects outside the remediation route, dirty or moved replay safety failures, invalid config, unobservable
state, and malformed, stale, foreign, wrong-command, missing-field, or internally inconsistent evidence
route to durable `needs-human`. Clean, unchanged second-unavailable repository verification does not: it
uses the nonterminal exhausted/release contract below.

Canonical evidence has four closed classifications. `green` has exact run, `test-verifier` subject,
current merged head, and unchanged `verify` command binding, observed integer exit zero, and
`review_ready: true`. `failed` has that exact binding with observed nonzero integer exit, or observed zero
that is not review-ready. `unavailable` has that exact binding and canonical `observed: false`,
`exit: null`, and `skipped_reason: null`. Everything missing, unreadable, malformed, foreign, stale-head,
wrong-command, missing-field, or internally inconsistent is `unknown`. Only `unavailable` may execute
again. A later driver invocation may replay the exact same-SHA merge command only with
a freshly verified exact integration worktree on the recorded feature branch, the immutable merge SHA
still at `HEAD`, and a freshly observed clean tree. Green and failed results are reused, while unknown
evidence remains non-executing and routes to `needs-human`. The merged slice is never reopened,
re-seeded, re-observed, remerged, or re-dispatched.

Two clean, unchanged unavailable executions end only the current merge/replay CLI invocation and its
enclosing driver invocation; they do not invoke the irreversible `factory terminal` transition. The
driver awaits all specialist tasks, stops and awaits heartbeats, releases its owning session, and uses
qualified status to prove `status: "running"`, an unchanged `terminal_result`, and no remaining ownership before
reporting `repository-verify-exhausted`. A failed release or unverified ownership reports
`retained-lock-error` without claiming resumability. A later invocation repeats every normal selection,
manifest, provenance, branch, worktree, push-target, and operator-ref guard, claims with its actual
host-exported session ID, verifies ownership, and only then reconciles the same SHA. The new session value
may equal the old one; verified release and a new verified claim establish freshness.

Gate 3 always performs its own fresh integrated `test-verifier` observation at the current head using
the existing command mode. It overwrites the canonical evidence independently and never shares,
substitutes, or optimizes from post-merge evidence, even when the head has not moved.

`resolve` and `verify` are consumed now, and the run's recorded `publishing_identity` is compared at the publication guards. Step 6 resolves one selection: a nonblank inherited `FACTORY_PUBLISHING_COMMAND` selects its exact string; that variable set blank or whitespace selects the default; when it is unset, configured `publish` wins if present; otherwise the default wins. Only a selected nondefault command replaces PR creation, after the factory-owned exact push and post-push identity guard. It receives exact `PR_BASE`, `FEATURE_BRANCH`, `PR_DRAFT`, `PR_TITLE`, and absolute `PR_BODY_FILE` environment values. Only exit zero with an absolute HTTPS URL on the last nonempty stdout line is recordable; every other result parks with exact reason `selected publishing command outcome indeterminate; re-observe whether the pull request exists before retry` and no fallback.
Effective push-target capture and comparison are active through the package-owned `factory effective-push` command; they are not deferred to configured `publish`.
The recorded `publishing_identity` is read from `status` exactly as reported, without trimming,
normalization, case-folding, or reserialization. `init` refuses when neither the flag nor the environment
supplies at least one character, so a created run always carries one; only a manifest written before 0.8.0
can report `null`. `publishing_identity` is a recorded run field reported by `status`, resolved by `init` from a flag or the environment. The independent `factory effective-push` command adds no state or flag.

With a recorded identity, every mode checks it at exactly three boundaries: immediately
after verified post-lock ownership, or immediately after an explicit resume is verified running with
the same fresh owner and before reconciliation or other work; immediately before `git push`, after
effective push-target equality; and immediately before the selected PR-creation command, after the
factory-owned exact push is known successful. No operation intervenes across a guard boundary. Only a manifest written before 0.8.0, which can
report `null`, skips all three guards; an absent config does not affect them.

Before each guard, inherited `GH_TOKEN` must exist and contain at least one character. Missing or empty
means identity is unobservable without invoking `gh`, the network, stored authentication, credential
queries, or any fallback. A prepared environment submits exactly this command as one
ordinary host shell step with cwd exactly `RUN_REPO`, inherited environment, and no stdin:

```sh
factory identity "$R" --json --repo "$RUN_REPO"
```

The CLI runs the read-only network probe `gh api --method GET /user --jq .login` itself, with separate
stdout and stderr pipes, so a host whose shell tool combines the two streams can still run the guard. It
returns JSON whose `reason` is null on a match and is otherwise the complete rendered park reason.

The probe's stdout bytes, stderr bytes, and numeric status are parsed strictly. Only numeric zero, empty
stderr, and exactly one ASCII GitHub login plus one LF are observable; the required LF alone is removed,
then the raw login is compared exactly and case-sensitively with the raw declaration. `gh auth status`
does not prove the publishing identity.

A mismatch names the safely rendered declared and observed values and says to authenticate as the
declared account; an unobservable result names the safely rendered declaration and says to launch with
inherited `GH_TOKEN` for it. Values use deterministic ASCII-only JSON-string rendering, including
lowercase `\uXXXX` escapes outside printable ASCII. The complete rendered reason is transported as one
shell-safe argv token and the sole `--reason` value. The token, raw stdout or stderr, diagnostics, status,
targets, helper output, and environment are never exposed, and the factory never manages credentials or
transport.

Either refusal quiesces outstanding work, parks through existing `needs-human`, verifies the exact
persisted reason and owner, releases that owner, verifies the lock absent, and retains the sandbox. After
the environment is fixed, a later driver binds the retained sandbox and repeats every selection,
manifest, containment, config, effective-push, provenance, branch, worktree, cleanliness or recovery,
and exact-ref precheck; makes and verifies a fresh claim with its own `FACTORY_SESSION_ID`; runs exactly
`factory resume "$R" --session "$FACTORY_SESSION_ID" --repo "$RUN_REPO"`; verifies running status, the
unchanged historical result, real next action, and same owner; performs existing post-resume
reconciliation; and continues only from the newly qualified `status.next`. It never reuses the released
session.

Publishing-identity verification is enforcement because it prevents false-green or wrong-account
publication. Credential provisioning and helper setup are instruction only. Existing push,
`factory pr`, Gate 3, merge, and approval semantics remain unchanged. See
[OPERATING.md](OPERATING.md) for the shared inherited-token helper recipe; it does not acquire, store,
install, or repair credentials.

## The CLI

Fourteen commands. Every one that changes state is a single checked transition, and an unknown flag is
an error rather than a silently ignored typo.

```
factory init <run-id> [--branch B] [--worktree W] [--pr-base TARGET] [--issue KEY] [--mode interactive|headless|autonomous]
factory status <run-id> [--json]
factory amend-paths <run-id> <slice-id> --add PATH [--add PATH ...] --reason TEXT --session ID
factory handoff <run-id> <from-slice> <to-slice> --item TEXT [--item TEXT ...] --reason TEXT --session ID
factory resume <run-id> --session ID [--now ISO]
factory lock <run-id> <claim|steal|release> --session ID [--ttl-ms N]
factory heartbeat <run-id> --session ID
factory gate <run-id> <story|brief|pre_pr> <pending|approved|changes|stop> [--artifact REF]
factory step <run-id> <agent> <running|accepted|rejected|blocked> [--attempts N]
factory slices-seed <run-id> --from plan/slices.json
factory slice <run-id> <slice-id> <pending|running|review|merged|blocked> [...]
factory observe <run-id> <subject> --worktree W --base SHA [--test-cmd CMD] [--claim FILE]
factory validator <run-id> --report REF
factory pr <run-id> --url URL
factory terminal <run-id> <completed|blocked|partial|needs-human> --reason TEXT
factory effective-push <bootstrap|check> <operator-repository> <sandbox-repository>
```

The usage lines above keep the compact advertised command shape. State commands also accept `--repo
PATH` and `--json`; `effective-push` accepts no options. Unknown flags are errors.

For a fresh run, call init with the canonical operator checkout `O` as `--repo O`. Init derives the
single destination `S = O/.factory-sandboxes/<run-id>`, pre-reserves an empty `S`, makes exactly one
`git clone --local -- O S` attempt, and completes the physical containment proof before publishing
`run.json`. There is no fallback clone, staging location, or second attempt.

On success, JSON output returns its canonical `sandbox_path` and absolute `run_dir`. Pass that returned
`sandbox_path` as `--repo S` to status and every later factory command; commands do not redirect an
operator checkout to its sandbox:

```sh
factory init "$R" --branch "$FEATURE_BRANCH" --repo "$O" --json
factory status "$R" --json --repo "$S"
```

A destination or manifest collision is retained for inspection. The deterministic path is never
reused, retried, or deleted during bootstrap or refusal. Resume a valid sandbox manifest with
`--repo S`; surface invalid state instead of replacing it. `O/.factory/<run-id>` is supported only as
a legacy direct-run location, resumed with `--repo O`, and is never migrated or backfilled by init.

After selecting a fresh or resumed sandbox, the orchestrator invokes the package-owned effective-push
guard and establishes feature-branch provenance. `bootstrap` aligns the fresh sandbox, recaptures both
targets, and compares them; `check` freshly captures and compares without configuration.
Branch creation or recovery and provenance checks finish before a lock is claimed or an agent is dispatched. A
push-target mismatch reports only the mismatch and `S`; neither effective target is printed, persisted, or included in an error cause, and the sandbox is retained.

Run state under `S/.factory/<run-id>/run.json` should be gitignored — if it is tracked, every slice diff
carries manifest churn and every merge trips the privileged-path refusal.

`branch` is the feature branch the run builds and pushes. `pr_base` is the intended moving branch
that the pull request targets; it is not a slice `base_ref` SHA. By default, init records the symbolic
branch checked out in the configured worktree, resolved from `--repo`, even when the process is
running elsewhere. `--pr-base` is an explicit override and bypasses that observation. Without an
override, detached HEAD or an unobservable configured worktree fails closed. The recorded value is
immutable and appears in both plain and JSON status.

Initialization and manifest publication are create-only. If `run.json` already exists, use qualified
status against the selected repository and resume instead of running init again. Existing sandbox and
legacy manifests are never overwritten or backfilled. A scaffold-only or partially created `S` without
`run.json` is a retained collision, not a retryable destination.

A current `needs-human` run is parked and explicitly resumable; only `completed`, `partial`, and
`blocked` are final. Fix the external cause and retain the original result. Resume in this order:

1. Bind the intended retained sandbox, validate the selected manifest, and prove physical containment.
2. Run the post-selection operator exact-ref-absent guard.
3. Complete the existing effective-push proof.
4. Accept the feature branch only after provenance, worktree binding, seed ancestry, cleanliness or recovery, and every existing operator-ref recheck passes in order.
5. Immediately before claiming, rerun the final operator exact-ref-absent guard.
6. Claim with the current host session or perform a justified steal, then verify fresh ownership, parked status, and the deeply unchanged result. If verified missing ownership on an unmerged slice caused the stop, optionally run `factory amend-paths <run-id> <slice-id> --add PATH [--add PATH ...] --reason TEXT --session ID --repo S` and verify the same parked result, owner, original path prefix, ordered additions, and matching history.
7. Run `factory resume <run-id> --session ID --repo S`, then verify running status, unchanged historical result, the real next action, and the same fresh owner. Resume itself never amends paths, changes `test_plan`, or reseeds.
8. Run only existing post-lock reconciliation for any already-recorded merge, including its evidence and repository verification.
9. Continue solely from the newly qualified `status.next`, never from the pre-resume read or reason text.

While parked, status and lock qualification remain available, but every effectful gate, step, seed,
slice, observe, validator, terminal-rewrite, and PR command refuses before effects. Without configured
bootstrap, resume changes only `status` and `updated_at`; with it, resume also records paired
`bootstrap_command` and `bootstrap_exit` under byte- and owner-bound publication. A resumed recorded merge replays the existing
clean-head and retry-safety checks before progression. An unfixed cause may park the run again with the same reason.

`handoff` moves a reviewer's requirement that a slice cannot meet from its base to a later, unmerged slice
that can. It runs on a running or parked run, and an autonomous driver uses it without parking. The receiver's
merge refuses until its approving review lists the `handoff-N` id in `handoffs_delivered`, and an approving
implementation-validator verdict refuses until it lists every handoff in the run.

On a running run, `amend-paths` is also the driver's in-band route: it applies without parking unless another
slice in `running` or `review` already owns a requested path, and no slice activates onto a path an active slice
owns. `amend-paths` is the one optional parked mutation. It requires the exact fresh owning session and an
existing unmerged slice, keeps status and terminal result unchanged, and appends nonempty lexical
repository-relative paths plus a durable record containing the ordered additions, verbatim reason,
session, and timestamp. It does not normalize or require path existence, and another slice may own the
same path. Malformed, absolute, traversing, privileged, duplicate, target-already-owned, replayed, and
merged-slice requests refuse atomically. The seeded prefix and `test_plan` remain immutable, no reseed is
available, and merge still refuses unamended or privileged paths.

The orchestrator creates the external PR with the recorded values before recording its URL. Whether it is
a draft is the repository's `pr_draft` setting, reported by `status`; `--draft` belongs to `pr_draft: true`
and is omitted for `pr_draft: false`:

```sh
factory status <run-id> --json
gh pr create [--draft] --base "<pr_base>" --head "<branch>" --title "<title>" --body-file "<body-file>"
factory pr <run-id> --url <pr-url>
```

For a pre-change manifest whose `pr_base` is absent or null, a human/operator must choose or confirm
the exact target passed to `gh --base`. Do not infer or backfill it. The factory records delivery
intent but does not query the forge to verify the PR's actual base.

## What it refuses

Enforced, not suggested. Each is a mechanism with a test that fails when the mechanism is removed:

- A review must record the 40-character commit it judged, and is refused against any other head.
- A merge must be a two-parent merge that contributed no unreviewed path, with content on every
  reviewed path identical to the reviewed commit.
- A slice may only change its seeded paths plus durable audited amendments, and never an unamended or
  privileged control-plane path. An amendment is audited, not authorized: it requires a parked run and a
  freshly verified owning session, both of which the owning driver can create, so the record of what was
  added and why is what makes it attributable. What is enforced is the path check itself.
- Evidence must be observed on a clean worktree that did not move while the tests ran.
- Whether a slice may ship untested is ratified in its `test_plan` at seeding — there is no flag
  that waives tests at observation time.
- Publication requires all three gates currently approved, every slice merged, an observed green
  test-verifier run, and — for a multi-slice run — an approving validator verdict bound to the branch's
  current head. A single-slice run does not require a verdict, though a recorded one still binds.
- A run has exactly one PR, and recording the same one twice is idempotent.

## Non-goals

These are refusals, not deferrals, and `packages/feature-factory/test/ceiling.test.js` fails if any
reappears — including as prose in an agent prompt:

post-PR remediation · continuation and checkpoint runs · integration amendments · a steering
machine · cost attribution · delivery envelopes · dispatch claim/closure · nonces, completion
tokens and hash chains · a reviewer panel with a verdict lattice · a security-reviewer stage.

## Development

```sh
npm install          # all three workspaces
npm test             # all three packages and pack checks
npm run test:factory
npm run test:opencode
npm run test:prime
```

Run sandboxes are gitignored. Sandbox deletion is allowed only during the verified Step 7 completed
handoff, after the pull request is recorded and local-ref fetch, control-plane archive, and archive
verification all succeed. Bootstrap failures, collisions, push mismatches, and non-completed outcomes
retain their sandbox for inspection.

`test/ceiling.test.js` is the scope lock. It asserts the exact command set, the exact `run.json` key
set, the family list, the absence of every dropped subsystem, that the canonical workflow invokes only
commands and flags the CLI accepts, that every specialist it dispatches ships, and a hard line budget
on production source. Widening any of it means editing that file, which is the point — the decision
shows up in a diff instead of arriving as a reasonable-sounding addition.

The design documents that argued for this scope have been removed; what they decided is enforced in that test
and explained where it is enforced, which is the only place a decision keeps working.

## License

MIT
