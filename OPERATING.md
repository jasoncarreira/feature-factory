# Operating the factory unattended

Written from one long session of autonomous runs: seventeen issues shipped, and roughly a dozen runs
lost. Every lost run traced to the *issue text*, not the machinery. This document is mostly about that,
and about which monitoring signals lie to you.

## 1. The binding constraint is the issue, not the factory

A run reads its issue **once, at Gate 1**. From then on the story artifact binds. Editing the issue
mid-run reaches nobody — that was tried twice and both times the run shipped the superseded design.

So everything a run needs must be in the issue *before launch*:

- **Measure host mechanisms before writing the issue.** An issue asserting unverified behaviour costs a
  full cycle. Attempts were lost to an API quoted from type declarations that did not exist, a cleanup
  step that could not be implemented under the issue's own rules, a fallback for a case another change
  had already made impossible, and a permission map that silently removed the capability it claimed to
  grant.
- **Count the unresolved decisions.** Budget roughly one review round each. An issue whose own story
  listed ten open decisions burned three `spec-writer` attempts and could not converge; retrying does
  not fix that, splitting does.
- **State scope locks as prohibitions a reviewer can check by absence.** "No quarantine,
  ownership-evidence, or recursive-removal machinery" works. "Be careful with cleanup" does not.
- **Say which facts are given.** Mark measured host behaviour as an accepted external premise, or a
  reviewer will reasonably demand in-repository proof of something no repository test can establish —
  and the run will go looking for it outside the tree, which hangs (§5).
- **Corrections belong in the body, never a comment.** `gh issue view` returns the body.
- **Say "read only inside the tree" — and say what to do when it isn't there.** The bare prohibition is
  wrong often enough to be dangerous: a dependency's source genuinely may not be in the repository. The
  form that works is *if the API you need is not in the tree, the dependency is not declared yet: declare
  it, install it, and read it there.* A run given only the prohibition went looking anyway and wedged for
  65 minutes on an unscoped search; a run given neither read the host's installed CLI and ended its turn.

### Infrastructure failures do not spend attempts

Only a host-origin invocation error qualifies, and only when no complete response exists and its structured
error or cause reports a canonical availability status, transport code, or a host-owned terminal error or
cause leaf exactly equal, ignoring ASCII case, to `socket closed unexpectedly`, `connection reset by
server`, `socket hang up`, `service unavailable (503)`, `AI_APICallError: Service Unavailable (503)`, or
`Our servers are currently overloaded. Please try again later.` A qualifying failure keeps the current
attempt and, after a backoff of 1, 2, 4, 8 and then 16 minutes, permits a safe same-session recovery, or a
same-input re-dispatch only when the host proves execution never started. A sixth consecutive failure for
the same canonical role and subject parks the run, about half an hour into an outage. Unbudgeted research
and design calls keep a single recovery. This count is memory-only and resets with the active
driver, but the later-driver guard still requires recovery or no-start proof before dispatch. Unknown or
excluded errors also preserve a budgeted attempt, create none for unbudgeted work, and park immediately;
never duplicate a possibly started child or classify words found in model output as infrastructure.

## 2. Launching

### Repository command configuration

The repository operator may create an optional `$O/.factory.json`, where `O` is the physically
resolved Git top level of the invocation checkout:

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

The root object has two required properties, `resolve` and `verify`, and nine optional properties:
`publish`, `pr_draft`, `verify_timeout_ms`, `verify_unavailable_exit`, `verify_scope`, `bootstrap`, `bootstrap_timeout_ms`, `max_retries`, and `mcp_servers`. Required commands and
any present `publish` or `bootstrap` are non-empty strings. There is no `publishing_identity` key, and a file carrying one is malformed
because the optional set is closed. A present `pr_draft` must be a JSON boolean and omission means `true`.
Both timeouts must be positive safe integers. `bootstrap_timeout_ms`
requires `bootstrap`. Each omitted timeout independently defaults to `900000` milliseconds and neither
shares the other's budget. A command may name credentials supplied through inherited environment, but
credential values must not appear in the file.
A present `max_retries` must be a positive integer. It is the run's attempt budget when `init` runs
without `--max-retries`, which still outranks it; omission leaves the default `3`.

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

The named forms are `.factory.json entry 'pr_draft' must be a boolean`, `.factory.json entry 'bootstrap' must be a non-empty string`, `.factory.json entry 'bootstrap_timeout_ms' requires a declared bootstrap command`, `.factory.json entry 'bootstrap_timeout_ms' must be a positive integer`, `.factory.json entry 'verify_timeout_ms' must be a positive integer`, `.factory.json entry 'publish' must be a non-empty string`, `.factory.json entry 'max_retries' must be a positive integer`, `.factory.json entry 'verify_unavailable_exit' must be an integer from 1 to 255`, and `.factory.json entry 'verify_scope' must be "slice" or "integration"`.

`resolve`, `bootstrap`, and `verify` are consumed now, and the run's recorded `publishing_identity` is compared at the publication guards. Step 6 resolves one selection: a nonblank inherited `FACTORY_PUBLISHING_COMMAND` selects its exact string; that variable set blank or whitespace selects the default; when it is unset, configured `publish` wins if present; otherwise the default wins. Only a selected nondefault command replaces PR creation, after the factory-owned exact push and post-push identity guard.
Effective push-target capture and comparison are active through the package-owned `factory effective-push` command; they are not deferred to configured `publish`.
After mode admission, `resolve` runs as one ordinary shell step with its
configured string submitted unchanged, exact cwd `O`, the inherited environment plus `FACTORY_INPUT`,
and no positional argument or structured stdin. `FACTORY_INPUT` is the exact admitted request remainder,
including its original whitespace and bytes. Exit zero with no stdout means the input was not recognized;
the factory continues ticket, design, or free-text classification. There is no built-in recognizer to
fall back to.
Exit zero with stdout uses those exact bytes directly as `ISSUE_PAYLOAD`. The payload must be one JSON
object with a valid canonical top-level string `run_id`, a non-empty string `title`, and a string `body`;
the factory validates all three, before binding the run id or dispatching anything, without
extracting, wrapping, reserializing, or changing the payload, then writes the Gate 1 story from that
same stdout. The value must match `^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$`; a digit-only value must be
positive decimal without leading zeroes.

A present malformed file or malformed non-empty resolver payload refuses, respectively:

```text
invalid factory config: .factory.json; no session or run created.
invalid factory config: .factory.json entry 'bootstrap' must be a non-empty string; no session or run created.
invalid factory config: .factory.json entry 'bootstrap_timeout_ms' requires a declared bootstrap command; no session or run created.
invalid factory config: .factory.json entry 'bootstrap_timeout_ms' must be a positive integer; no session or run created.
invalid factory config: .factory.json entry 'verify_timeout_ms' must be a positive integer; no session or run created.
factory config entry 'resolve' returned malformed payload for reference <reference>; no session or run created.
```

A configured resolver failure refuses, naming the reference — `FACTORY_INPUT` as admitted, truncated to
200 characters — because an operator resolving several references cannot otherwise tell which one failed:

```text
factory config entry 'resolve' failed for reference <reference> with exit status <status>; no session or run created.
factory config entry 'resolve' failed for reference <reference>; exit status unavailable; no session or run created.
```

An absent config file means no resolver is declared, and nothing is recognized or fetched: the skill
carries no tracker grammar and no fetch command. Reference intake exists only where a repository declares
it. **This repository declares its own**, in a committed `.factory.json`, so `205`, `#205`, and
`https://github.com/jasoncarreira/feature-factory/issues/205` still select run `205` — through
that declaration rather than through anything built in. A repository without one can still start a run
from free text; it just cannot start one from a reference.

Resolver diagnostics never print, quote, log, or persist a configured command, its expanded command
line, shell diagnostics, or credentials. The resolver contract adds no config bridge or parser service,
command runner, payload transport, capture or stderr policy, output channel or size policy, buffering,
truncation, redaction, timeout, retry, cache, or session behavior.

The entries have these execution contracts:

| entry | input and return contract | failure meaning | status |
| --- | --- | --- | --- |
| `bootstrap` | The exact string runs unchanged with `shell: true`, cwd exactly the selected sandbox, inherited environment and stdin, and child stdout and stderr both routed to CLI stderr. Each attempt gets the independent configured timeout or `900000` millisecond default. | Clean numeric zero succeeds. Tracked-state observation failure outranks named dirty worktree/index paths, which outrank unavailable or nonzero exit. | CLI-owned once during fresh init after clone, containment, and PR-base observation but before manifest publication, and again on every explicit resume while parked. No retry. |
| `verify` | The unchanged string runs as an ordinary shell command in the exact recorded integration-worktree cwd with inherited environment and stdio; no structured stdin or factory payload. Each attempt gets the full configured timeout. Stdout and stderr are visible, informational, and unparsed rather than captured or persisted. | Numeric child exit status is authoritative. Zero succeeds; non-zero means repository verification failed; no numeric status is unavailable. | Invoked after each newly recorded merge with at most two executions per merge or replay invocation. |
| `publish` | Optional candidate string run as one shell step in `RUN_REPO`, with no stdin or positional arguments and inherited environment plus exact `PR_BASE`, `FEATURE_BRANCH`, `PR_DRAFT`, `PR_TITLE`, and absolute `PR_BODY_FILE`. The last nonempty stdout line must be an absolute HTTPS URL. | Zero plus that URL is recordable; every other result is indeterminate and parks with exact reason `selected publishing command outcome indeterminate; re-observe whether the pull request exists before retry`, without fallback or `factory pr`. | Selected only by the Step 6 environment/file/default precedence; when selected, replaces only `gh pr create` after the factory-owned exact push and post-push identity guard. |
| `publishing_identity` | No runtime input; read the value `status` reports for the run | Exact case-sensitive string compared with the observed login | Absent at init refuses before any sandbox exists; mismatch or unobservable identity parks the run | Active at the three guards; only a manifest written before 0.8.0 can report `null` and skip them. |

Bootstrap cleanliness checks tracked worktree and index paths only, so untracked dependency installation is allowed. Clean zero publishes paired top-level `bootstrap_command` and `bootstrap_exit` evidence; the command is exact and the result is a non-negative integer or `null`. Ordinary transitions preserve the pair, while status response shape stays unchanged.

A failed, timed-out, dirty, or unobservable fresh init emits no JSON stdout, retains the deterministic sandbox, and leaves `run.json` absent. Configured resume binds exact raw manifest bytes, validated parked state, a forward timestamp, and the exact fresh owner before execution while status remains `needs-human`. Clean zero records evidence and unparks while preserving progress and the historical result. Ordinary failure with intact bindings records integer or `null`, advances the timestamp, remains parked, preserves progress and the historical result, and refuses; the next explicit resume reruns bootstrap. Manifest-byte or owner binding loss preserves current state and owner, records no evidence, and does not unpark. Claim, force-steal, heartbeat refresh, and release serialize with manifest publication through `run-json.lock`.

When both bootstrap keys are absent, init and resume are exact no-ops for bootstrap: no execution, manifest fields, output, or response-shape change.

Bootstrap never runs during resolver intake, merge verification or replay, direct repository verification, slice observation, Gate 3, effective push, configured publication, push, or PR creation. Bootstrap does not mediate configured publication, effective-push, push, PR, or Gate 3 behavior.

Publishing identity is checked immediately after verified post-lock ownership, or immediately after an
explicit resume is verified running with the same fresh owner and before reconciliation or other work;
immediately before `git push`, after effective push-target equality; and immediately before the selected
PR-creation command, after the factory-owned exact push is known successful. No operation may intervene
across any guard boundary. There is no separate guard before `factory pr`. `publishing_identity` is a recorded run field reported by `status`, resolved by `init` from a flag or the environment. The independent `factory effective-push` command adds no state or flag. Existing push, `factory pr`, Gate 3, merge, and approval semantics remain unchanged.

Before each guard, inherited `GH_TOKEN` must exist and contain at least one character. Missing or empty
parks identity as unobservable without invoking `gh`, the network, stored authentication, credential
queries, or any fallback. A prepared environment submits exactly this command as one
ordinary host shell step with cwd exactly `RUN_REPO`, inherited environment, and no stdin:

```sh
factory identity "$R" --json --repo "$RUN_REPO"
```

The CLI runs the read-only network probe `gh api --method GET /user --jq .login` itself, with separate
stdout and stderr pipes, so a host whose shell tool combines the two streams can still run the guard. It
returns JSON whose `reason` is null on a match and is otherwise the complete rendered park reason.

The CLI reads the probe's exact stdout bytes, exact stderr bytes, and numeric status. Identity is
observable only for numeric zero, exactly zero stderr bytes, and exactly one ASCII login matching
`^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$` followed by exactly one LF byte. Remove only that LF,
then compare the raw declared and observed strings exactly and case-sensitively. Do not trim, normalize,
retry, capture through shell indirection, or use `gh auth status`; machine-active authentication is not
proof of the publishing identity.

The refusal reasons are:

```text
publishing identity mismatch: declared <declared-ascii-json>, observed <observed-ascii-json>; authenticate as <declared-ascii-json> and retry.
publishing identity unobservable: declared <declared-ascii-json>; launch with inherited GH_TOKEN for <declared-ascii-json> as documented in OPERATING.md and retry.
```

Values use deterministic ASCII-only JSON-string rendering, including lowercase `\uXXXX` escapes for
code units outside printable ASCII. The complete rendered reason is transported as one shell-safe argv
token and the sole `--reason` value. Never expose the token, raw stdout or stderr, diagnostics, status,
targets, helper output, or environment, and never manage credentials or transport.

On either refusal, quiesce outstanding work, park through existing `needs-human`, verify the persisted
reason byte-for-byte and the owner, release only that owner, verify the lock absent with null owner, and
retain the sandbox. After fixing the environment, a later driver must bind the retained sandbox; repeat
all selection, manifest, containment, config, effective-push, provenance, branch, worktree, cleanliness
or recovery, and exact-ref prechecks; claim with that driver's own `FACTORY_SESSION_ID`; verify the fresh
owner and the unchanged parked state; and run exactly:

```sh
factory resume "$R" --session "$FACTORY_SESSION_ID" --repo "$RUN_REPO"
```

After resume it verifies running status, unchanged historical result, the real next action, and the same
fresh owner; performs only existing post-resume reconciliation; and continues from the newly qualified
`status.next`. Never reuse the released session. A parking, durable-reason, owner, release, or unlock
verification failure reports retained-lock error rather than claiming safe resumability.

The merge record commits before `verify` begins. A successful observation is written through the existing
canonical `evidence/test-verifier.json` schema against the current merged head and the immutable base of
the first root slice. A non-zero or unavailable result, a malformed present config, or a non-ready
observation leaves the merged slice, its merge commit, its evidence, and its review unchanged and stops
the driver before it consults or activates the next wave. It never reopens, re-seeds, or re-dispatches
the merged slice.

Defects are not repaired on the integration branch: a qualifying one opens a remediation slice, and
any other terminalizes `needs-human`. Dirty or moved replay safety failures, invalid config, unobservable
state, and malformed, stale, foreign, wrong-command, missing-field, or internally inconsistent evidence do the same.
Clean, unchanged second-unavailable repository verification is explicitly excluded: it follows the
nonterminal exhausted/release contract below. Only a merged remediation slice or a recorded base sync
changes the head that a repository verification runs against again.

Canonical evidence has exactly four classifications. `green` has exact run, `test-verifier` subject,
current merged head, and unchanged `verify` command binding, observed integer exit zero, and
`review_ready: true`. `failed` has that exact binding with observed nonzero integer exit, or observed zero
that is not review-ready. `unavailable` has that exact binding and canonical `observed: false`,
`exit: null`, and `skipped_reason: null`. Missing, unreadable, malformed, foreign, stale-head,
wrong-command, missing-field, or internally inconsistent evidence is `unknown`. Only `unavailable` may
execute again; failed and unknown evidence never does.

On a first unavailable merge result, replay freshly proves the
exact integration worktree on the recorded feature branch, unchanged recorded merge SHA at `HEAD`, and a
clean tree before one retry. Dirty, moved, unobservable, malformed, stale, foreign, wrong-command, or
inconsistent state never executes. Each attempt receives the full timeout; there is no aggregate timer,
third attempt, output capture, fallback, partial suite, or persistent counter. The timeout and retry are
verify-only: resolver, slice observation, and Gate 3 remain unchanged.

After two clean, unchanged unavailable executions, the current merge/replay CLI invocation and enclosing
driver invocation terminate, but the irreversible `factory terminal` transition does not run. Durable
state remains `running` with `terminal_result` unchanged — `null` for a run that has never parked, the
preserved historical result for a resumed one. The driver stops dispatch and `status.next`, awaits
all specialist tasks, stops and awaits all heartbeats, releases exactly its owning session, then requires
qualified status to prove that durable state and that the session no longer owns the lock. In the normal
uncontended path the lock must be absent before it reports `repository-verify-exhausted`.

If release or qualified ownership verification fails, the driver reports `retained-lock-error` with the
actual status, terminal result, lock, and error, retains the repository, stops all orchestration, and
makes no resumability claim. A later invocation repeats normal run selection, manifest, provenance,
branch, worktree, effective-push, and operator-ref checks; claims with its actual host-exported session
ID; verifies that exact ownership; and only then replays the same-SHA merge before following
`status.next`. The session ID may equal the prior value because verified absence and a new verified claim,
not string inequality, establish freshness. Green and failed same-SHA evidence remains non-executing;
unknown or unsafe state retains `needs-human` routing. Gate 3 remains separately fresh.

An absent `.factory.json` remains silent compatibility behavior. At intake it declares no resolver; init
and resume perform no bootstrap. After
a recorded merge it runs no repository verification, writes no canonical evidence, emits no additional
output, and returns the same merge result as before this consumer existed. A malformed present file still
fails closed.

Post-merge verification does not replace Gate 3. Gate 3 always runs a fresh, independent integrated
`test-verifier` observation at the current head through the existing command path, overwriting canonical
evidence without sharing or optimizing from the post-merge result even when the head is unchanged.

The live file is operator-owned: committed, so every clone and sandbox carries it, and protected by the
privileged-path policy rather than by being unversioned. It was `.factory/config.json` until that path
proved unusable — `.factory/` is gitignored, so the declaration could not be committed and never reached
a sandbox clone. A feature run
does not create, write, merge, archive, or package it.

### Running `verify` on CI

`verify` is one shell command and the factory reads only its exit status, so it may hand the suite to CI
instead of running it locally. Two optional keys exist for that, and the script is the repository's. This is
instruction: the factory cannot see inside the script, so what makes its exit honest is the script's own work.

- `verify_unavailable_exit` names the exit status that means "CI could not be reached or did not run", as
  distinct from "the tests failed". At slice or Step 5 observation it refuses without spending an attempt, as a
  verify with no exit status (its timeout) does; after a merge it takes the unavailable path, one more execution
  and then an orderly stop that a later invocation reconciles. Pick a status the suite never exits with on its own; `75` (`EX_TEMPFAIL`) is the usual choice.
- `verify_scope: "integration"` skips the verify at slice observation, merges and base syncs, and runs it once
  in Step 5's `test-verifier` observation on the integration head, so a run costs one CI run instead of one per
  slice and merge, and a sync with the PR base after the last merge adds none. Publication requires that run to
  have passed at the published head. Each slice still runs its ratified `test_plan` locally. A slice that breaks
  something only the full suite covers is then found at Step 5, where it becomes a remediation slice or parks
  the run.

The script must report on the exact commit it was given. It runs with `HEAD` at the slice, merge, or integration-head commit, and the
sandbox's push URL is the operator checkout's real remote, so it can push `HEAD` to a branch only it uses, wait for
the required checks on that commit's sha, exit `0` only when every one passed, and delete the branch. Waiting on
"the latest run for the branch" instead of the run for that sha can report a stale green, which is the one way
this setup produces a false pass. Give `verify_timeout_ms` room for CI queueing, and push the commits a run
would land anyway, because the branch is briefly visible to anyone who can see the remote.

### Project MCP servers

`mcp_servers` in `.factory.json` names the MCP servers specialists should use, such as a code-intelligence
server, by the name each host gives them; `*` matches any run of characters:

```json
{ "resolve": "…", "verify": "…", "mcp_servers": ["trellis"] }
```

The factory holds names, not definitions. Each server is configured in the host, the same way you would for
an interactive session, under the name the list uses. Every dispatch prompt then names the servers and tells
the specialist to pass its own worktree to any workspace or path argument, so a code-aware server describes
the specialist's checkout, uncommitted edits included, and not yours. Make that argument required in the
server where you can: a call that omits it then fails instead of answering about another tree.

| Host | Where the server is defined | What the adapter does |
|---|---|---|
| Claude Code | the repository's `.mcp.json` | Specialists inherit the session's tools minus a denylist, so they reach every server the session has. The launcher loads only the `.mcp.json` servers the list matches, alongside `--strict-mcp-config`, and allows their tools. |
| OpenCode 1 | the `mcp` block of `opencode.json` | Nothing: specialists already inherit MCP tools, without a permission prompt. |
| OpenCode 2 | `mcp.servers` in `opencode.json` (`oc2 mcp add`) | Nothing from 0.14.1: specialists inherit MCP tools. Before it, every unnamed tool asked for approval. |
| Prime 0.10 | `prime-agent mcp add`, user-level only | Nothing: an `rlm.spawn` child calls servers through its `mcp` helper. |

All four were verified live in November 2026 with a marker server whose calls only it could answer. The first
OpenCode 2 probe ran with `--auto`, which approves every ask, and so missed that the adapter's agents asked for
`read`, `grep`, `skill` and every MCP tool; a daemon session waited forever on the first one (Worklink #2126).
0.14.1 was verified without `--auto`, on OpenCode 2.2.7. Probe the way the run will execute. On Prime,
give `mcp add` an absolute command path: a bare `node` resolved to a mise shim that failed under a daemon
started with a different HOME, and the server never came up.

The list is instruction. An extra server cannot make a run claim success it did not earn, so no host denies
the servers it does not name. OpenCode could (`"<server>_*": "deny"` works per agent on both versions);
Claude Code honours no wildcard in `disallowedTools`, and Prime's spawn takes no tool settings.

### Publishing one repository as two identities

The account a run publishes as comes from the environment, never from a checked-in file, so one repository
can be published by hand as one account and by an automated host as another. Supply it per environment:

```sh
# a maintainer's own checkout
export FACTORY_PUBLISHING_IDENTITY=jasoncarreira

# the automated host, set beside GH_TOKEN so the two cannot drift
FACTORY_PUBLISHING_IDENTITY=mimir-carreira
```

Or pass `--publishing-identity <account>` to `factory init` for a scripted invocation. The flag wins over
the environment; `init` records the resolved value in `run.json` and `status --json` reports it, so a
supervising controller can verify what a run will publish as before trusting it, instead of discovering a
mismatch at the first guard.

**Absence refuses.** `init` creates no sandbox and no run when neither source supplies at least one
character. That is deliberate: a forgotten value must stop the run rather than let it publish under
whatever credential the host happens to carry. Put it somewhere durable — a shell profile for a hand-run
checkout, the image or the dispatched environment for a host — because it is now required rather than
advisory.

**There is no `.factory.json` fallback**, and adding a `publishing_identity` key back to that file makes it
malformed: the optional property set is closed. A tracked file cannot hold two values for one repository
published from two environments, which is exactly why the value moved out of it.

### Where a host starts the driver

A host that launches run drivers, such as a daemon, a queue or a supervisor, has two rules. It starts the driver in the operator checkout, and it lets the driver run `factory init` itself.
The run's sandbox is then created inside that checkout, at `.factory-sandboxes/<run>`. Every adapter in this
repository assumes that layout.

Worklink #2126 stalled because of two departures from those rules, made together:

- **The driver started in the sandbox.** The driver takes the operator checkout `O` to be the checkout it
  starts in, so in the sandbox `O` was the sandbox itself. The resume guard requires the feature branch to
  be absent from `O`. It found the run's own branch there and refused, as it should.
- **The host initialized the run.** The driver then only ever resumes a run it did not create. In the
  workflow's handoff, the receiving driver derives the run ID and initializes the run itself.

Do not confine the driver to the sandbox, even with `O` passed in, because the driver must write to `O`. It
publishes a parked run to `$O/.factory/.parked/<run>`. After the pull request is recorded, it archives the
sandbox and removes it, working from `O`. Confine the driver to the operator checkout instead; the sandbox
sits inside it. A host that needs the sandbox path should read `sandbox_path` from
`factory status <run> --json` after init, not compute it in advance.

This rule is instruction, not enforcement. A driver started in the wrong place cannot produce a false green,
because the guard above stops the run before it has any effect.

### Launch command

The parent shell, launcher, or supervisor must inject and export a nonempty `GH_TOKEN` for the declared
account before this recipe begins. Do not derive it from the machine-active account. On another machine,
apply the same ephemeral helper configuration so Git and `gh` consume the one inherited token:

### An unattended run hangs on a permission prompt, silently

`opencode run` is headless, so a permission it decides to *ask* about has nobody to answer. The run does not
fail — it stops, mid-step, with the driver process alive and burning a trickle of CPU. Observed on a live run:

```
level=INFO message=asking permission=external_directory patterns=["/Users/…/.asdf/i…"]
```

Nothing followed for the next hour. The process stayed up, its cumulative CPU kept advancing at an idle trickle,
and the lock aged to `dead_lock: true` — so **neither process liveness nor advancing CPU is proof of progress.**

The signal that catches *this* failure is specific: **an unresolved `message=asking` line.** Grep the driver log
for it, and if nothing resolves it, the run is waiting on a human who is not there. Do not reach for
`run.json.updated_at`, which §3 correctly lists as misleading — it moves only at transitions, so a healthy long
build looks identically stalled. And note that this failure *defeats* §3's general check as well: the log kept
moving while the run did not, because background housekeeping still writes to it. The wedged run's last real entry
was the `asking` line at 23:58, and a `cleanup prune=7.days` line landed at 00:09 with the run already dead in the
water.

The prompt happens when the agent reaches outside the project directory. In this case it went looking for the
installed factory packages under `~/.asdf/installs/…` rather than treating the upstream facts recorded in its
issue as given.

**Two independent guards, and use both.** They compose: an explicit deny is not something `--auto` can approve.

- **Pre-deny the reads that should never happen.** An opencode permission is either a string or a
  pattern-to-effect map, and `external_directory` ships as `{"*": "ask"}`, which is what asks. Declaring
  `"external_directory": "deny"` (or `{"*": "deny"}`) turns the hang into a refusal the agent can act on, which is
  also this repository's read-scope rule enforced rather than merely instructed. Values are `allow`, `ask`, `deny`.
- **Pass `--auto`** so a prompt this repository has not anticipated does not stop an unattended run either. Its
  own help calls it dangerous, and it is: it auto-approves anything not explicitly denied. That is the argument
  for pairing it with the deny above rather than using it alone.

Say the same thing in the issue as well, because instruction is what stops the agent wanting the read in the first
place: *if the API you need is not in the tree, the dependency is not declared yet — declare it, install it, and
read it there*, and mark measured host behaviour as an accepted external premise so a run does not go hunting for
proof of something it already has.

```sh
if [ -z "${GH_TOKEN:-}" ]; then
  printf '%s\n' 'GH_TOKEN must be inherited and nonempty' >&2
  exit 1
fi
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=credential.helper \
  GIT_CONFIG_VALUE_0='!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f'

opencode run --log-level DEBUG --print-logs --auto --dir <repo> \
  --command feature " --autonomous <issue-number>"
```

Under Prime Agent, this section describes **Prime 0.10 and later** (the Rust host), which
`prime-agent-feature-factory` 0.12.0 targets. Earlier adapter versions targeted Prime 0.9 and do not work on
0.10, and 0.12.0 is neither tested nor supported on 0.9. The forms below were run against v0.10.0 and v0.10.1
binaries in an isolated daemon. Prefer 0.10.1: 0.10.0's TUI blanks in iTerm2's fullscreen view.

**Still on Prime 0.9.8?** Stay on adapter 0.11.x and launch from a TUI kept alive in tmux, never `-p`, which
0.9.8 closes when its launcher exits. That recipe, which drove Trellis #136, is in this file as of PR #403
(`git show 8ccfd5b7:OPERATING.md`).

**What Prime 0.10 changed, and why the launch is different.**
- **No extensions.** Prime 0.10 loads no JavaScript extensions, so the `/feature` command and the
  `feature_factory_context` tool are gone. Invoke the skill as `/skill:feature …`; it reads its install
  context by running the package's `bin/context.js`.
- **`-e` and `-ne`** are now `Unknown option` errors.
- **The library entry point is gone.** `import { DaemonClient } from "prime-agent"` no longer exists.
- **`-p` cannot drive a run.** It runs the session in-process. On 0.10.0 `rlm.spawn` raises `rlm.spawn
  requires a daemon-backed session` there, and neither `agent_message` nor `agent_observe` exists. 0.10.1
  runs subagents inline under `-p` and has `agent_message`, but still registers `agent_observe` only in a
  daemon worker. Either way the skill refuses before creating anything.
- **Only a session inside a daemon worker can drive a run.** The package's launcher creates one:

```sh
export FACTORY_PUBLISHING_IDENTITY=<account> GH_TOKEN=<token for that account>   # plus the helper above
node "$(npm root -g)/prime-agent-feature-factory/bin/launch.js" --cwd <repo> \
  -- --autonomous [--base <branch>] <issue-number> < /dev/null
```

It starts a Prime daemon on a fresh socket of its own (`${TMPDIR:-/tmp}/prime-agent-<uid>/feature-<id>.sock`),
creates a **resident** session there with the autonomous budget, prompts it with `/skill:feature <arguments>`,
prints one JSON line with `socket`, `activeSessionId` and a ready `stop` command, and exits. The run carries on
without it. Anything after `--` is the request exactly as `/skill:feature` would receive it, and its leading
`--autonomous` selects the run mode.

**If the launch exits 1 after creating the session, it still prints that line,** with `"prompt"` added:
`"refused"` means the daemon declined the prompt and the session is idle, so stop it; `"unconfirmed"` means
the acknowledgement was lost and the run may be working. Check it with `prime-agent list --json` on that
socket before stopping it or launching again. The launcher never re-sends an unconfirmed prompt, because a
second one could start a second driver.

- **A resident session outlives its client.** The default `client_owned` lifecycle dies with the connection,
  which is also why `--mode acp` cannot detach: closing its stdin cancels the turn.
- **The run's credentials.** `GH_TOKEN`, `FACTORY_PUBLISHING_IDENTITY` and the credential helper must be in
  the launcher's environment. The launcher sends that environment as the create's `launchEnv`, minus
  Prime's internal variables, and 0.10.1 applies it to the session's worker. Verified: a variable the
  daemon did not boot with reached the worker, and without `launchEnv` it did not. 0.10.0 ignores
  `launchEnv` and gives a session the daemon's boot environment, apart from `HERDR_*` pane identity.
- **Why its own daemon.** On 0.10.0 a daemon started with the run's environment is the only way the
  credentials reach the session. On either version it keeps an unattended run off an interactive daemon
  carrying hundreds of idle sessions. `--socket <path>` reuses a daemon you started yourself. On 0.10.0
  that daemon must have booted with the run's environment.
- **The default budget is 600 turns, 200 continuations, 6,000,000 tokens and six hours.**
  `--max-turns`, `--max-continuations`, `--max-tokens` and `--timeout-ms` override them; see "Raise every
  autonomous limit" below.
- **Detached.** The daemon is started in its own session (`setsid`), so killing the supervising shell or
  process group does not take the run with it.

**Stop a run with the printed command**, `PRIME_AGENT_DAEMON_SOCKET=<socket> prime-agent stop <activeSessionId>`.
It stops the session and the children it spawned. **Never end a run with `prime-agent shutdown`**. On 0.10.0
it stops every daemon under the same socket directory, the operator's interactive daemon included. 0.10.1
scopes it to the daemon it points at (prime-agent #3601), but the launcher's sockets share that directory and
the narrower behaviour was not tested here. The run's daemon
stays up and idle after the run terminalizes.

**Self-hosted runs are not yet verified on Prime 0.10.** The launcher's `--skill <path>` adds a skill to the
session but does not turn discovery off, and a daemon `create` has no setting that does. On a machine where
the adapter is installed, a run targeting this repository therefore sees two `feature` skills. The installed
one would hand the driver installed agent and CLI paths, which this repository's read-scope rule refuses.
Until that is tested, run self-hosted work where the adapter is not installed globally, or under the
OpenCode adapter.

Judge liveness by `factory status --json` plus a session file that keeps growing, never by
`prime-agent list`. Daemon logs are at `~/.prime/agent/logs/<socket name>.<hash>.log`. `prime-agent list
--json` (with `PRIME_AGENT_DAEMON_SOCKET` set to the run's socket) shows the session with its `cwd`,
`sessionId` and `activity`.

**Redirect stdin from `/dev/null`.** A supervised launch inherits a pipe that never reaches EOF, and the CLI
reads stdin for piped input, so it blocks before emitting a byte: hangs until killed, exit 124, zero bytes on
both streams. Measured on Prime 0.9. The launcher does not read stdin, but its daemon is a Prime process, so
keep the redirect.

**Raise every autonomous limit.** Prime's own defaults are
12 assistant turns, 3 continuations, 80,000 tokens and a 30-minute wall clock. None of those reach Gate 2 on a real issue, and a run that stops on a limit is
indistinguishable from a stall. The launcher always sends all four of its own, because a budget named at
create time leaves every unnamed limit **unlimited**, not at Prime's defaults.

**Daemon health is a precondition, not a detail.** Measured on Prime 0.9: a daemon carrying a dozen idle
sessions logs `Idle eviction sweep failed: Error: Timed out draining daemon mutations for idle eviction`
every few minutes, then drops new clients with `Daemon worker client closed`. A fresh daemon per run avoids
that for the run itself. Check an interactive daemon with `prime-agent doctor --json` before relying on it.

**When a launch produces nothing**, read the session rather than theorising about the tool. With the run's
socket set, `prime-agent list --json` shows whether the session exists and is busy. Its session file (the
`sessionFile` in that listing) shows whether the prompt arrived as a `<skill name="feature" …>` block with the
request after it, and what the first cell reported.

Under Claude Code, `claude-code-feature-factory` launches unattended with its own launcher:

```sh
GH_TOKEN=… FACTORY_PUBLISHING_IDENTITY=<account> \
  node "$(npm root -g)/claude-code-feature-factory/launcher/launch.js" --cwd <repo> -- --autonomous <issue-number>
```

It starts `claude -p` detached in its own process group and prints the session id, pid, log path and a
`stop` command; the stream-JSON transcript in that log is where to read a run. Unlike Prime 0.10, `-p` can
drive a run here, because the Agent tool works in a print session. The launcher's flags matter more than
the mode:

- **`--setting-sources project`:** without it a `-p` run inherits your user permission settings. A Bash
  command the run was never allowed ran in testing because the operator's own settings allowed it.
- **`--strict-mcp-config`:** without it your MCP connectors load, and a connector's instructions reached a
  subagent's context. It also hides the repository's `.mcp.json`, so the launcher passes back the servers
  `.factory.json` names in `mcp_servers` with `--mcp-config` and allows them, and prints them as
  `mcp_servers`. A claude.ai connector cannot be loaded this way; name a server `.mcp.json` defines. An
  entry that matches nothing, or a missing or unreadable `.mcp.json`, is printed as `mcp_warnings` and on
  stderr. The run starts anyway, so read the warning before trusting what its specialists were told.
- **`--permission-prompts none`:** anything not allowed is denied within seconds and listed in the
  transcript's `permission_denials`, so a Claude Code run cannot hang on a prompt the way an OpenCode run
  can.

Verified on Claude Code 2.1.310: the plugin loads its subagents and the skill, the substituted CLI path and
session id are the real ones, and a run reaches init, claims its lock as `claude-code:<session id>`, and parks
on the identity guard when no `GH_TOKEN` is inherited. With one, an autonomous run of a three-criterion issue on a
scratch repository completed in four minutes for $4.71: ten foreground dispatches on the models their files name
(Opus 5.5 for spec, plan and review, Sonnet 5.5 for research, build and test), no permission denials, and a
published PR. Its plan had one slice, so a parallel wave is not yet verified.

Under Codex, `codex-feature-factory` launches unattended with its own launcher:

```sh
GH_TOKEN=… FACTORY_PUBLISHING_IDENTITY=<account> \
  node "$(npm root -g)/codex-feature-factory/launcher/launch.js" --cwd <repo> [--model <model>] -- --autonomous <issue-number>
```

It builds a Codex home for the run under `~/.feature-factory/codex/`, starts `codex exec --json` detached with
`CODEX_HOME` pointing there, and prints the thread id, pid, log path, the home, a `stop` command and a
`resume` command. The run never reads `~/.codex`, so none of your config, profiles, MCP servers, hooks,
agents or plugins reach it. What the launcher puts in the home closes the traps found on Codex 0.179.0:

- **Sign-in is shared by symlink.** `auth.json` and `auth.lock` link to yours. Codex writes a refreshed
  token through the link, and the shared lock orders that write with your own sessions, so a run never
  holds a stale copy of a rotated token. Run `codex login` first if you have not.
- **`approval_policy = "never"` in config, not `-a never`.** The flag is silently ignored before `exec`.
- **`sandbox_mode = "danger-full-access"`.** The workspace sandbox refuses `git commit` and the network
  `gh` needs. As on Claude Code, the run's shell is unrestricted because its commands are the repository's own.
- **The role guard.** A Codex subagent inherits the session's sandbox and tools, so a PreToolUse hook holds
  each specialist to its role: no delegation for any of them, no `apply_patch` for a read-only role, and no
  shell for a role without one. Codex skips an untrusted hook silently, so the launcher passes
  `--dangerously-bypass-hook-trust`, which concerns hooks only. A resume needs it too; use the printed
  command.
- **Your own skills are disabled by path.** Codex reads `~/.agents/skills` whatever `CODEX_HOME` is.
- **`remote_plugin = false`.** A fresh home otherwise downloads the curated plugin catalog, whose skills
  and connectors would reach the run.
- **The `.factory.json` MCP servers** are translated from `.mcp.json` into the home's config with their tools
  approved, and printed as `mcp_servers`, with `mcp_warnings` as on Claude Code.

Specialists run at the effort their files name, on the OpenAI counterpart of their Claude family: `opus` is
`gpt-6.2-sol`, `sonnet` is `gpt-6.1-terra`, `haiku` is `gpt-6-luna` and `fable` is `gpt-6.3-astra`. Codex holds
a role's model fixed, so `--model` sets only the driver's. The homes are kept for `resume`; delete one when
its run is finished.

Verified on Codex 0.179.0 with probes rather than a full run: the skill and agents load from a launcher-built
home, the hook refuses a read-only specialist's `apply_patch` and sees no `agent_type` on the driver's calls,
`CODEX_THREAD_ID` is the thread id, and a run signs in through the symlinks.

The Git credential helper reads the inherited `GH_TOKEN` as its password, while `gh` reads that same
inherited variable directly. The real identity probe is a read-only network request, so a locally active
machine account, cached login, or successful `gh auth status` is not a prepared environment. Credential
acquisition, storage, installation, and repair remain operator responsibilities outside this recipe; the
factory does none of them.

Publishing-identity verification is enforcement because it prevents false-green or wrong-account
publication. Supplying the token and installing this helper recipe are instruction only, not factory
credential provisioning or a helper-setup guard.

**An unprepared launch refuses, and that is the decision rather than a gap.** A run with no inherited
`GH_TOKEN` stops at the first identity guard and says so, naming the declared account. It does not fall
back, retry, or publish as whoever happens to be machine-active.

The obvious-looking alternative was considered and rejected: have the run derive the token itself from
the declared identity, so that any invocation is correct without preparation —

```sh
# rejected: this is a factory credential manager wearing a one-liner
PUBLISHING_TOKEN="$(gh auth token --user "$DECLARED_PUBLISHING_IDENTITY")"
GH_TOKEN="$PUBLISHING_TOKEN" gh pr create ...
```

It works, and it is what makes an unprepared launch publish. The line it crosses is not whether a run
holds a credential — a prepared run plainly does. The launcher injects `GH_TOKEN`, the run inspects that
inherited value, and both publication effects consume it. **The distinction is acquisition and selection
versus consumption.**

Today the factory consumes a credential it was explicitly given, and never chooses one. It does not read
the operator's keyring, does not enumerate authenticated accounts, does not decide which of them the
declared identity corresponds to, and does not fall back when the answer is inconvenient. The rejected
design adds all four: the factory would reach into ambient stored authentication and select a secret on
the operator's behalf, on every publication.

That is a materially larger trust boundary than passing along a value the operator handed over, and it is
the one the repository declined. The cost of declining is that an unprepared launch produces an error
message instead of a pull request.

**That choice is enforced, not merely described.** At the three identity guards the skill forbids `gh
auth`, a `GH_TOKEN=` assignment in argv, command substitution, and any retry or fallback, and
`packages/feature-factory/test/effective-push.test.js` fails on each. An attempt to add the snippet above
is rejected by the suite within seconds — which is how this note came to be written.

If the tradeoff is ever revisited, it is a policy reversal and belongs in its own issue: the guards and
their tests both encode the current answer, and the disclosure question has to be faced directly rather
than arrived at as a side effect of making launches easier.

Three details, each of which cost something:

- **The leading space** before `--autonomous`. The launcher's argument parser consumes the flag
  otherwise, and `--` makes the host crash. The skill's mode admission tolerates the space.
- **The credential pin.** The machine-active `gh` account flips as a side effect of unrelated work. Two
  runs built correct code, passed every gate, and terminalized without a PR on HTTP 403. The inherited
  token and shared helper make Git publication and the forge command independent of machine state.
- **`--log-level DEBUG --print-logs`.** The only instrument that distinguishes a stalled run from a slow
  one. Attach it always.
- **Keep the host awake.** A batch queued overnight ran one issue and then sat idle until the machine woke
  nine hours later. Hold sleep off around the queue, or expect to lose the night — nothing in the factory
  reports this, because from its side no time passed at all.
- **Detach each run from whatever supervises it.** `nohup` ignores SIGHUP but does not leave the process
  group, so killing a supervisor kills the runs it started. One run died that way with a twenty-line log
  reading `init` … `cleanup`, which looks like a crash on startup and is not. Give each run its own
  session, or start it as an independently tracked job.

## 3. Signals that lie

| signal | verdict |
| --- | --- |
| manifest `updated_at` | **misleading** — moves only at transitions, so a long build looks dead |
| lock heartbeat freshness | **misleading** — reads fresh for its whole TTL after a stall |
| debug-log idle time | fine up to ~20 minutes; output is block-buffered to the file |
| `grep "asking id="` | **ambiguous** — also matches an issue body quoting a log excerpt |
| `grep "message=asking id=per_"` | reliable: a real permission request |
| `pgrep -f "opencode run"` | **matches your own monitor script** |
| `pgrep -f "bin/opencode run"` | real processes only |
| `running` + no process | a genuine orphan; needs a lock release |
| `needs-human` + no process | **parked, not crashed** — a person is being waited on; resumable |
| `pgrep -f "bin/opencode run"` for a TUI-driven run | **finds nothing** — its driver is the TUI process |
| matching package versions | **proves nothing** — see §7 |
| `duplicate skill name" name=feature` | the run may be following a different skill entirely — see §7 |

That last row is the one to internalise. It is a `WARN` among hundreds of `WARN`s, it scrolls past during
startup, and it is the only notice you get that the run is not executing the skill you installed.

The reliable health check is: a live process, a debug log that has moved within ~20 minutes, and zero
real permission requests.

**Distinguish parked from crashed before touching anything.** They look identical to a process check and
call for opposite responses: an orphan needs its lock released and a relaunch, a parked run needs its
*cause* fixed and then a resume. Read the status, not the absence of a process.

**A run started in the TUI is invisible to the run-command pattern**, because its driver is the TUI
itself. Checking `pgrep -f "bin/opencode run"` for such a run reports zero and reads exactly like a
crash — that nearly got a healthy run declared dead. For a TUI-driven run, check the lock's session and
its child processes instead.

## 4. Recovery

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

**A lost parked sandbox** — canonical snapshot present, derived sandbox absent:

```sh
factory restore <run-id> --repo "$O" \
  --from "refs/remotes/<remote>/<recorded-feature-branch>" --json
```

Fetch the feature branch from the operator effective push endpoint into that exact remote-tracking ref
first. Restore refuses an arbitrary commit or local-only branch, a destination collision, a moved
source/ref, an unresolved preserved merged-slice or head-bound SHA, or an unproved merge. It copies
contained symlinks without following them, refuses escaping links, and omits the plane-root `factory.lock`
plus prior-generation canonical verifier records. It resets unmerged physical bindings to `pending`,
invalidates Gate 3 and verifier state, and publishes `run.json` last. It never runs repository-configured
bootstrap or resumes. Review `reset_slices` and `invalidated`, then use the new `sandbox_path` for the
ordinary claim and resume sequence below. Keep the source snapshot unchanged.

**A crashed run** — `running`, nothing alive:

```sh
kill <pid>                                    # by PID; never pattern-kill
factory lock <run-id> release --session <session-from-the-lock-file>
rm -rf .factory-sandboxes/<run-id>            # only after confirming the work is merged or worthless
```

**A parked run** — `needs-human` — is different, and this changed recently. It used to be terminal, which
meant a human who fixed the cause had nowhere to put the fix: every park became hand-finishing, and three
runs were finished by hand for causes as small as a wrong number in an issue. `needs-human` is now a
*resumable stop*. Fix the external cause, then resume:

```sh
factory lock <run-id> claim --session "$SESSION_ID" --branch <branch> --repo <sandbox>
# After verifying the fresh owner and unchanged parked result, optionally record a decision:
factory decide <run-id> --text <decision> --session "$SESSION_ID" --repo <sandbox>
# Only for a verified missing-path cause on an unmerged slice:
factory amend-paths <run-id> <slice-id> --add <path> [--add <path> ...] --reason <text> --session "$SESSION_ID" --repo <sandbox>
factory resume <run-id> --session "$SESSION_ID" --repo <sandbox>
```

Resume proves ownership: it refuses without a session, with no lock, with a stale one, or with a lock held
by anyone else. Claim first and verify the exact fresh owner. Ordinarily resume next. When the durable
cause is a required nonprivileged path omitted from an existing unmerged slice, the operator may first
verify the disclosure and run `amend-paths`; it leaves the run parked, preserves the original result,
appends the paths in request order, and records the verbatim reason, session, and timestamp. Then invoke
the same separate resume command. Resume itself never amends paths, changes the immutable `test_plan`, or
reseeds. Malformed, privileged, duplicate, already-owned, replayed, and merged-slice amendments refuse
without changing the manifest, and merge continues to refuse any unamended or privileged path. The
original reason stays recorded after the stop is cleared.

When a park asks you to move a reviewer's requirement from one slice to a later one, record it with
`factory handoff <run-id> <from-slice> <to-slice> --item <requirement> [--item ...] --reason <text> --session "$SESSION_ID" --repo <sandbox>`
rather than in decision text. The record is what the receiver's merge and the validator are held to. It
leaves the run parked and refuses a receiver that has already merged.

**When a park has no in-band route left,** two more operator commands answer it. Both leave the run parked,
need the same fresh lock and a reason, and are followed by the same explicit resume. Neither is ever the
driver's to run. Both came from mimirbot epic 3, whose slices all merged and which still could not finish:

- `factory grant-remediation <run-id> --reason <text> --session "$SESSION_ID" --repo <sandbox>` allows one
  more remediation slice past the limit of 2. Each grant is recorded, and `factory status` shows
  `remediations` as `{opened, limit, granted}`. A remediation still opens only before Gate 3 does.
- `factory override-validator <run-id> --reason <text> --session "$SESSION_ID" --repo <sandbox>` publishes
  the head a validator NO-GO judged, despite the NO-GO. The verdict stays recorded, and the override names
  that head and your reason. Gate 3 and `factory pr` then accept the verdict for that head only. A commit
  after the verdict, or any fresh verdict, needs a new verdict and, for another override, a new park. The
  driver opens the PR with "Published over validator NO-GO by operator override", followed by the
  findings, the judged head and your reason, so whoever merges sees the NO-GO first.

`decide` leaves the run parked. Read the immutable cumulative artifact named by
`operator_decision.artifact` in the manifest, not an unreferenced file left by failed publication.
Its `artifacts/operator-decisions-<sha256hex>.md` name and digest identify recorded bytes, not proof of
application. Apply the decision only to named permitted choices and report how; it cannot change
ratified paths, `test_plan`, gates, or safety authority. Recheck the same fresh owner, parked status,
original result, and recorded bytes before explicit resume. If staying parked after a decision or
amendment, refresh the snapshot with the workflow's existing parked-snapshot procedure and report its
path or failure. Neither command automatically archives the update.

Explicit `factory resume` copies the current packaged `WORKFLOW.md` into the staged contract before
unparking; a copy failure leaves the run parked. After success, read it in full as part of resume
verification, before reconciliation, dispatch, or applying decisions. Keep the publishing-identity guard
between that verification and reconciliation. An operator may instruct a driver using an older staged
contract to follow this updated sequence, read the decision, and use the current no-default-code-ceiling
rule. Preserve run state; no migration or reset is needed. This does not upgrade the retained CLI or
configuration.
If the retained sandbox declares `bootstrap`, explicit resume runs it before changing parked status. A failed ordinary attempt remains parked and records its exact command plus integer or unavailable result; after fixing the external dependency, repeat the same explicit resume and require clean zero before continuing. Never edit `run.json` or replace the retained sandbox to bypass bootstrap.

**Where the cause lives decides whether resume can help.** External causes and one narrow durable
ownership omission have supported paths.

*Outside the sandbox* — a host timeout, a service outage, missing credentials, an unclean worktree, a
file the operator can commit — fix it and resume the retained sandbox. That is the path above, and it is
the reason `needs-human` stopped being terminal.

*Inside the sandbox* — an omitted unmerged-slice ownership path may use the verified amendment above;
this changes only authorization history, not source or factory code. If its `bin/factory.js` or
`.factory.json` predates a required executable fix, the workflow refresh above does not repair it. A sandbox executes its own
copy of these files; it is a clone, not a view, so a fix installed on the host or committed to the operator
checkout never reaches it. Nor can the run acquire a fresh one: resume binds the retained sandbox, and
`factory init` refuses outright while that manifest exists (`run '<id>' already exists at '<sandbox
manifest>'`).

The only route is to **abandon the run and start a new one**:

```sh
rm -rf .factory-sandboxes/<run-id>     # takes the manifest with it -- the control plane lives inside
# then launch the issue again as a fresh run
```

**That discards everything held only in that sandbox**, including merged slices whose branches were
never pushed. Confirm nothing is alive on the run first, then check what the sandbox still holds and push
anything worth keeping. Confirm merge state by asking "is this PR merged?" — **not** by comparing commits,
because squash merges make the originals unrecognisable. One run lost two merged prose slices this way,
cheaply; a run further along would not be.

This distinction cost an hour three separate ways: a stale `.factory.json` verify command, a missing
`.gitignore` entry, and a sandbox CLI with no `resume` command at all. In each case the fix was already
on the host and could not reach the run.

`completed`, `partial` and `blocked` remain final; only `needs-human` re-enters.

### A production defect found after every slice has merged

Most such findings now have an in-band route: `factory remediate` opens a reviewed fix slice inside the
paths merged slices already own, up to two per run, before Gate 3 opens (see "Remediation slice" in
`WORKFLOW.md`). An operator can open one on a parked run and then resume it. The manual recipe below is for
the cases that route refuses: a fix that needs paths no merged slice owns, a run past its remediation limit,
or a finding raised once Gate 3 is open.

Integrated acceptance runs after the last slice merges, and it can find a defect whose fix touches
production source. The factory will not fix that on the integration branch: a merged slice is never
dispatched again, and the fix goes through a remediation slice when it qualifies. Both rules protect one guarantee — every production line reached the
branch through a reviewed slice — and repairing production on the integration branch would break it. So
the run parks `needs-human` with the defect named, and hands you the decision rather than taking it.

**Take ownership before you touch anything.** Confirm the sandbox still exists — a snapshot under
`$O/.factory/.parked/<R>` is evidence for recovery, not a resumable run — then claim a fresh lock, verify
you hold it, and re-read qualified status to confirm the run is still parked with the same terminal
result. Only then edit. A parked run is claimable by anyone until someone claims it, so editing first
leaves a window in which another driver claims and resumes the run while your fix is half-written, and
the lock protects nothing it was there to protect. Nobody is attacking you; two operators and a
still-running driver are enough.

Fix it on the run's recorded feature branch, inside that sandbox. Not on the slice branch: that slice is
`merged`, its merge proof was taken against its reviewed commit, and it will never be dispatched again,
so a commit there is a divergent branch nothing picks up. Add the regression coverage in the same commit.
Gate 3 re-observes the integrated suite, so a fix without a test that would have caught the defect runs
green and proves only that the suite still passes.

Then verify you still hold the lock and that the parked result is unchanged, and resume. Gate 3
re-observes at the new head. If Gate 3 was already approved before your commit moved that head, approve
it again: publication compares the recorded `reviewed_head` and refuses an approval naming the commit
before your fix.

What you accept by doing this is that your commit did not go through a slice review. That is the entire
content of the handoff — the factory declines to ship production it cannot show was reviewed, stops, and
you are the reviewer it stopped for. Say so in the commit message, so the next reader knows which line
arrived that way and why.

chainlink-1304 is the worked example. One slice, merged clean at zero findings on its third attempt, and
then integrated acceptance found an equality test accepting booleans where an identity check was meant,
plus a recovery path that could swallow read failures without a durable notice. Both in production
source, both real, and the second review was the only thing that caught them. That is the argument for
fixing and resuming rather than for reviewing less.

## 5. Failure modes to expect

**A subagent reading outside the repository hangs forever — unless the read is denied in advance.** No error,
no terminal state, no telemetry; every signal reads "working". The claim that used to stand here — that every
deciding mechanism was inert, including `external_directory` config "in every form" — **is no longer true and was
retired after measurement.** Measured on opencode 1.18.18, against a **subagent**, because that is the mode that hangs — a primary is
auto-rejected and survives, so evidence from a primary proves nothing about this failure. One variable changed
between the two runs, the subagent's own `external_directory` setting:

```
deny declared:  evaluated permission=external_directory pattern=/etc/*
                (no `asking` line)  ->  subagent replied REFUSED  ->  exit 0

deny removed:   evaluated permission=external_directory pattern=/etc/*
                asking id=per_… permission=external_directory patterns=["/etc/*"]
                (nothing further)   ->  exit 124, hung
```

The second run is this failure reproduced on demand, which is what makes the first one mean something. The same
pair on a primary agent ends in a failed read rather than a hang, consistent with the note below.

So declare the deny (this package now ships it for every factory agent) and pass `--auto` for prompts nobody
anticipated; `--auto` cannot approve an explicit deny, which is why the pair is safe where the flag alone is not.
Keep mitigating in the issue as well, because a refused read still costs an attempt: read only inside the tree,
vendored dependencies are inside it, and a refused read is expected rather than fatal.

A **primary** session's request is auto-rejected instead of hanging, which is survivable — but a run
that treats the refusal as fatal will end its turn, which is the next item.

**A run can end its turn without terminalizing**, leaving `status: running`, a step marked in flight,
and nothing alive. Two clean reproductions. Recovery is §4.

**A command that outruns the shell default is killed at 120000 ms**, and the message says so plainly if
you read far enough into the log. A repository test suite is the one command in a run whose duration the
repository sets, not the factory: 129s here, 5m40s in a larger repo. Both exceed the default. Declare
`verify_timeout_ms` when a suite needs longer. Three runs stalled on this before the number was found,
2,486 lines into a debug log.

**Publication can fail after all the work succeeds.** Gates approved, slices merged, then HTTP 403. The
run records the reason accurately rather than claiming success; the branch is pushable by hand.

## 6. Concurrency

Concurrent runs work. Each gets its own sandbox and lock, and slices within a run build in parallel when
they are file-disjoint.

A run's sandbox is a **snapshot of the base branch at clone time**, so a run cannot see a merge that
lands while it works. Do **not** merge the base branch inside a run to compensate: that can turn correct,
tested work into no PR, and it breaks the link between what was reviewed and what is published. Let CI
test the merge and reconcile on the pull request — that is what the pull-request workflow is for.

Expect to reconcile the second of two PRs that touch the same file. It cost about fifteen minutes once.

## 7. Installing

Version equality is **not** content equality. Installation from a local pack means a merge after a
version bump leaves the installed copy reporting the same version with different contents. Verify by
content:

```sh
grep -c '<symbol-the-new-code-introduces>' ~/.config/opencode/node_modules/<package>/<file>
```

**The file the agent reads may not be the file you installed.** Two copies of the same skill can be
registered at once, and the stale one can win. This cost two runs, and the first diagnosis was wrong in an
instructive way: the run refused a payload its skill explicitly permits, in the exact manner its skill
explicitly forbids. That reads unmistakably as a model ignoring its instructions. It was obeying a
*different* skill — a version published to the registry long ago, present because the host config named
the plugin twice, once by path and once as a bare package name that resolves to `@latest`.

Triage, when a run refuses on a rule you cannot find in your skill: **grep for the words it used.**

```sh
grep -c '<phrase from the refusal>' <installed skill> <every other registered copy>
```

Vocabulary present in one copy and absent from the other identifies which file was in force, in one
command. It beats any amount of reasoning about why the model misbehaved, because the premise of that
reasoning is false. Here the refusal cited a flag that had not existed for many versions, which is the
tell: **a rule referring to machinery you do not have is not your rule.**

Then look at what else that copy shipped. The stale one carried its own `assets/agent/*.md`, including a
reviewer that does not exist in the current lineage — so every stage would have run against agent
definitions from a dead lineage, not merely a stale skill. Prefer packages that ship no skill or agent
assets at all: nothing to shadow with is better than shadowing detected.

**Installing a fix does not reach a run already in flight.** A sandbox is a `git clone --local` taken at
bootstrap, and the run uses what is inside it: its own `bin/factory.js`, its own skill, its own
`.factory.json`. So "I installed the fix and resumed" is not a recovery — the resumed run re-executes the
old code. A fix reaches only runs whose sandbox was cloned after it landed.

**Never reinstall while a run is live.** Swapping CLI flags under an orchestrator that is following the
previously installed skill breaks it mid-flight.

## 8. Reviewing what came back

The gates and the reviewer catch a great deal. Two classes they structurally cannot:

- **Ambient-environment dependencies.** A fixture that borrows something from the environment — a git
  committer identity, a global config — passes on every machine that has it and fails only where it
  matters. Reading the fixture will not reveal it; running without the ambient value will.
- **A permission that is not a capability.** A grant can resolve perfectly in the permission output
  while the tool it governs is withheld. Assert the capability alongside the permission, or the test
  passes while the feature is broken.

And one habit worth keeping: when a claim's *comment* asserts more than its *assertions* check, only
someone reading both will notice. Prefer assertions that fail for the reason the comment gives.
