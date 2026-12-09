// What actually ships.
//
// A workspace-level release check rather than either package's unit test, because it is about
// tarballs and the two are only meaningful together. It lives here so `npm test` runs it and neither
// package's suite has to know how the other is published.
//
// It exists because three release blockers in one review round were invisible to 99 passing tests:
// the opencode package's `files` omitted `observe/`, which both entrypoints import, so installing it
// failed outright; and the factory package's `files` omitted `agents/`, so a consumer could not run
// the chain its README documents. The predecessor had a pack smoke test that would have caught
// exactly that, and deleting it in the same change that broke the manifests is what let them through.
//
// **Runtime checks use a real `npm install` of the local tarballs.** An earlier version extracted
// them instead, justified in a comment by the claim that installing unpublished packages would go to
// the registry and fail. That claim was never tested and is false — npm resolves
// `feature-factory@0.1.0` from the sibling tarball on the same command line, writes the dependency,
// and creates the `.bin/factory` shim. Extraction is kept only for the file inventory, where no
// resolution is involved and an install would just be slower.
//
// Installing rather than extracting is what makes two contracts testable at all: **bare specifiers**
// exercise `exports` names and conditions, which importing a manifest's target path silently
// bypasses; and **`node_modules/.bin/factory`** is a symlink, which is the exact shape that broke the
// CLI's entry guard.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES = ["feature-factory", "opencode-feature-factory", "prime-agent-feature-factory", "opencode2-feature-factory", "claude-code-feature-factory"];
// The OpenCode 1.x and 2.0 adapters cannot share one consumer: their `@opentui/solid` peer ranges do not
// overlap. The 2.0 adapter is installed into its own consumer below. The Claude Code plugin carries its own
// copy of the CLI and depends on nothing, so it is checked from its tarball rather than installed.
const INSTALLED = PACKAGES.filter((name) => name !== "opencode2-feature-factory" && name !== "claude-code-feature-factory");
const PACKED_BOOTSTRAP_COMMAND = "node -e \"const f=require('fs');f.writeFileSync('packed-bootstrap-cwd',process.cwd());console.log('packed-bootstrap-out');console.error('packed-bootstrap-err')\"";
const CONFIG_SCHEMA = `{
  "resolve": "<non-empty shell command>",
  "verify": "<non-empty shell command>",
  "publish": "<non-empty shell command>",
  "pr_draft": true,
  "verify_timeout_ms": 900000,
  "bootstrap": "<non-empty shell command>",
  "bootstrap_timeout_ms": 900000
}`;
const SKILL_CONTRACTS = [
  ["an unavailable slice verify is not a review finding", (text) => text.includes("That is not a review finding: do not review, reject, or retry the slice."), "That is not a review finding"],
  ["integration scope defers the verify to the last merge", (text) => text.includes("a merge, its replay, and a base sync run nothing until every slice is merged."), "run nothing until every slice is merged"],
  ["the declared repository-config schema", (text) => text.includes(CONFIG_SCHEMA), CONFIG_SCHEMA],
  ["commands, identity, and optional entries are typed", (text) => /two required own properties `resolve` and `verify`,\s+plus only the optional own properties `publish`, `pr_draft`, `verify_timeout_ms`, `verify_unavailable_exit`, `verify_scope`, `bootstrap`,\s+`bootstrap_timeout_ms`, `max_retries`, and `mcp_servers`[\s\S]*`resolve`, `verify`, `publish`, and `bootstrap` are command strings[\s\S]*There is no `publishing_identity` key: the account a run publishes as is a\s+property of the environment it runs in/u.test(text), "There is no `publishing_identity` key"],
  ["bootstrap and verify have independent defaults", (text) => /`verify_timeout_ms` and `bootstrap_timeout_ms` each independently default to `900000` milliseconds;\s+neither timeout shares or consumes the other's budget/u.test(text), "`verify_timeout_ms` and `bootstrap_timeout_ms` each independently default to `900000` milliseconds;"],
  ["config validation uses runtime first-match order", (text) => text.includes("Validation refuses the first matching defect in this order: unreadable or invalid JSON, a non-object root, or unknown keys; invalid `pr_draft`; invalid `bootstrap`; `bootstrap_timeout_ms` without `bootstrap`; invalid `bootstrap_timeout_ms`; invalid `verify_timeout_ms`; missing or invalid required entries; invalid `publish`; invalid `max_retries`; invalid `mcp_servers`; invalid `verify_unavailable_exit`; then invalid `verify_scope`."), "Validation refuses the first matching defect in this order: unreadable or invalid JSON, a non-object root, or unknown keys; invalid `pr_draft`; invalid `bootstrap`; `bootstrap_timeout_ms` without `bootstrap`; invalid `bootstrap_timeout_ms`; invalid `verify_timeout_ms`; missing or invalid required entries; invalid `publish`; invalid `max_retries`; invalid `mcp_servers`; invalid `verify_unavailable_exit`; then invalid `verify_scope`."],
  ["bootstrap is CLI-owned", (text) => text.includes("Configured `bootstrap` is consumed only by CLI-owned fresh init and explicit resume; the workflow consumer validates it but never executes it itself."), "Configured `bootstrap` is consumed only by CLI-owned fresh init and explicit resume; the workflow consumer validates it but never executes it itself."],
  ["bootstrap absence is an exact no-op", (text) => text.includes("When both bootstrap keys are absent, init and resume are exact no-ops for bootstrap: no execution, manifest fields, output, or response-shape change."), "When both bootstrap keys are absent, init and resume are exact no-ops for bootstrap: no execution, manifest fields, output, or response-shape change."],
  ["bootstrap output stays on CLI stderr", (text) => text.includes("child stdout and stderr both routed to CLI stderr"), "child stdout and stderr both routed to CLI stderr"],
  ["tracked-only bootstrap cleanliness is explicit", (text) => text.includes("Bootstrap cleanliness examines tracked worktree and index paths only; untracked dependency output is ignored."), "Bootstrap cleanliness examines tracked worktree and index paths only; untracked dependency output is ignored."],
  ["bootstrap manifest evidence is paired", (text) => text.includes("A successful configured attempt stores the exact command in `bootstrap_command` and the numeric result in paired `bootstrap_exit`."), "A successful configured attempt stores the exact command in `bootstrap_command` and the numeric result in paired `bootstrap_exit`."],
  ["failed init retains no manifest", (text) => text.includes("A configured fresh-init failure retains the deterministic sandbox, emits no init JSON stdout, and leaves `run.json` absent."), "A configured fresh-init failure retains the deterministic sandbox, emits no init JSON stdout, and leaves `run.json` absent."],
  ["configured resume binds bytes and owner writes", (text) => /For configured order 7, the CLI binds the exact raw `run\.json` bytes[\s\S]*Every factory-mediated claim, force-steal, refresh, and release holds `run-json\.lock`[\s\S]*A clean zero records the command and exit `0`[\s\S]*ordinary failure with intact bindings records the exact command and integer or `null` result/u.test(text), "For configured order 7, the CLI binds the exact raw `run.json` bytes"],
  ["bootstrap exclusions preserve established consumers", (text) => /immediately before every configured `verify` execution in the tree that verify runs in[\s\S]*Never invoked by the resolver, effective push, publication, or a replay that reuses recorded verify evidence/u.test(text), "Never invoked by the resolver, effective push, publication, or a replay that reuses recorded verify evidence."],
  ["resolve uses an ordinary shell in the repository root", (text) => /configured string unchanged as one ordinary shell step, with exact cwd `O`, the inherited\s+environment plus `FACTORY_INPUT`/u.test(text)],
  ["empty stdout means not recognized", (text) => /Exit zero with exactly zero stdout bytes means the resolver did not recognize an issue reference/u.test(text)],
  ["stdout is the unchanged payload with a canonical run id, a title and a body", (text) => /stdout itself is `ISSUE_PAYLOAD`[\s\S]*canonical top-level string `run_id`, a non-empty string `title`, and a string `body`[\s\S]*same stdout bytes unchanged as `ISSUE_PAYLOAD`: you write the Gate 1 story from it yourself/u.test(text)],
  ["the payload shape is validated before anything is dispatched", (text) => /Validate `run_id`, `title`, and `body` — presence and type — before binding `R`/u.test(text)],
  ["an absent config declares no resolver at all", (text) => /An absent `\$O\/\.factory\.json` means this repository declares no resolver/u.test(text)],
  ["no tracker grammar or fetch command ships in the skill", (text) => !/\bgh\s+(?:repo|issue)\b/u.test(text)],
  ["malformed config refuses closed", (text) => text.includes("invalid factory config: .factory.json; no session or run created.")],
  ["malformed payload refuses closed, naming the reference", (text) => text.includes("factory config entry 'resolve' returned malformed payload for reference <reference>; no session or run created.")],
  ["an observed status is reported without fallback, naming the reference", (text) => text.includes("factory config entry 'resolve' failed for reference <reference> with exit status <status>; no session or run created.")],
  ["an unavailable status is reported without fallback, naming the reference", (text) => text.includes("factory config entry 'resolve' failed for reference <reference>; exit status unavailable; no session or run created.")],
  ["commands and credentials are never disclosed", (text) => /Never print,\s+quote, reproduce, log, or persist the configured command string, an expanded or resolved command line,\s+credentials, or shell\/tool diagnostics/u.test(text)],
  ["no resolver bridge, parser, capture, session, or output mechanism is added", (text) => /For configured resolver execution, add no helper module,\s+command runner, parser service[\s\S]*plugin bridge,[\s\S]*For `resolve`, use the ordinary shell result directly\. Add no stderr redirection or suppression rule,\s+separate capture policy, output channel, buffering, truncation, redaction, output-size limit[\s\S]*session/u.test(text)],
  ["one selection replaces only PR creation after protected push", (text) => /Step 6 resolves exactly one publishing selection[\s\S]*Only a selected nondefault command replaces the driver's `gh pr create`; the factory-owned exact\s+push and post-push identity guard remain unchanged/u.test(text), "Step 6 resolves exactly one publishing selection"],
  ["effective push is package-owned rather than deferred", (text) => text.includes("Effective push-target capture and comparison are active through the package-owned <code>factory effective-push</code> command; they are not deferred to configured `publish`."), "Effective push-target capture and comparison are active through the package-owned <code>factory effective-push</code> command; they are not deferred to configured `publish`."],
  ["verify uses the exact integration worktree and inherited process context", (text) => /`verify` \| Ordinary shell step in the exact integration-worktree cwd with inherited environment[\s\S]*stdout and stderr are routed to CLI stderr, informational, and unparsed[\s\S]*Exit status is authoritative/u.test(text)],
  ["verify runs after the atomic merge record and writes canonical evidence", (text) => /After\s+the atomic merged transition[\s\S]*runs that unchanged ordinary shell command in `INTEGRATION_WORKTREE` with inherited environment and\s+stdio and writes canonical `evidence\/test-verifier\.json`/u.test(text)],
  ["verify has exact closed classification and canonical unavailable evidence", (text) => /Classify it into exactly four outcomes:[\s\S]*`green`: exact run, subject, current head, and unchanged `verify` command binding, observed integer\s+exit zero, and `review_ready: true`[\s\S]*`failed`: the same exact binding with an observed nonzero integer exit, or observed zero that is not\s+review-ready[\s\S]*`unavailable`: the same exact binding with canonical `observed: false`, `exit: null`, and\s+`skipped_reason: null`[\s\S]*`unknown`: missing, unreadable, malformed, foreign, stale-head, wrong-command, missing-field, or\s+internally inconsistent evidence[\s\S]*only replay-eligible class/u.test(text)],
  ["safe replay has every fresh proof while unsafe state parks for the same safe resume", (text) => /Only matching `unavailable` evidence, no active\s+repair record, a freshly verified exact integration worktree on the recorded feature branch, current\s+integration `HEAD` equal to that row's immutable merge SHA, and a freshly observable clean tree authorize\s+replay[\s\S]*Dirty, moved, or unobservable replay\s+safety state and malformed, foreign, stale-head, wrong-command, missing-field, or internally inconsistent\s+evidence never execute\.[\s\S]*Unsafe verification evidence parks top-level needs-human; explicit resume must replay the existing reconciliation path\.[\s\S]*Clean, unchanged second-unavailable\s+exhaustion is the sole nonterminal exception[\s\S]*Top-level needs-human remains parked while replay safety is false; explicit resume does not bypass the same safety check\./u.test(text)],
  ["clean exhaustion quiesces and verifies release", (text) => /terminalize means terminate the current `factory slice … merged` CLI invocation[\s\S]*does not mean the irreversible\s+factory terminal transition[\s\S]*Await every in-flight specialist task[\s\S]*await every heartbeat already in flight[\s\S]*Outcome: repository-verify-exhausted[\s\S]*Outcome: retained-lock-error/u.test(text)],
  ["restart repeats guards and verifies an identity-agnostic new claim before replay", (text) => /later driver invocation repeats normal run selection, manifest validation, provenance, branch,\s+worktree, effective-push, and operator-ref guards[\s\S]*binds `SESSION_ID` to the actual stable host-adapter identity[\s\S]*reports that exact session as owner[\s\S]*Only then may it perform same-SHA reconciliation[\s\S]*never require session-ID inequality/u.test(text)],
  ["absent config preserves merge behavior silently", (text) => /An absent config preserves\s+the old response and emits nothing new/u.test(text)],
  ["a post-record failure preserves the merged slice and forbids its reopening, reseeding, re-observation, or redispatch", (text) => /If the row is `merged` at exactly\s+`MERGE_COMMIT`, preserve its evidence, review, refs, attempts, paths, test plan, and merge commit;[\s\S]*stop before `status\.next`, wave calculation,\s+activation, reopen, reseed, slice re-observation, or redispatch\. Never reopen or redispatch a\s+merged slice\./u.test(text)],
  // Issue 303 replaced the absolute form of this rule, and the assertion follows it rather than being deleted.
  // The old prose forbade every substitution, which is why a repair record parked at needs-human had no exit. What
  // guards the same ground now is the word "sole": Gate 3 stays fresh and independent in the ordinary path, exactly
  // one substitution is admissible, and it is named. Widening that to a second source, or letting a failed ordinary
  // observation be overwritten, still fails here.
  ["Gate 3 is fresh and independent apart from one named substitution", (text) => /Gate 3 observation is always fresh and independent in the ordinary path[\s\S]*The sole\s+substitution is a qualifying explicit repair re-verification pass at current HEAD[\s\S]*failed ordinary evidence remains preserved rather than overwritten/u.test(text)],
  ["operator ownership and privileged protection remain in force", (text) => /It remains operator-owned:[\s\S]*refused by the privileged-path policy/u.test(text)],
  ["parked path amendment is owner-verified, durable, and precedes unchanged resume", (text) => /operator may insert exactly one optional action after order 6 has verified the fresh exact owner[\s\S]*factory amend-paths "\$R" "\$SLICE_ID" --add "\$PATH" \[--add "\$PATH" \.\.\.\][\s\S]*keeps the run parked and the\s+terminal result unchanged[\s\S]*resume command never amends paths,\s+changes `test_plan`, or reseeds the plan/u.test(text), "operator may insert exactly one optional action after order 6 has verified the fresh exact owner"],
  ["selected nondefault publish receives bounded inputs after protected push", (text) => /Optional file candidate for the one Step 6 publishing selection[\s\S]*nonblank inherited `FACTORY_PUBLISHING_COMMAND` selects its exact string[\s\S]*set empty or to whitespace selects the default[\s\S]*variable is unset this entry is selected if present, otherwise the default[\s\S]*selected nondefault command runs as one shell step[\s\S]*`PR_BASE`, `FEATURE_BRANCH`, `PR_DRAFT`, `PR_TITLE`, and absolute `PR_BODY_FILE`[\s\S]*resolved selection replaces only `gh pr create`/u.test(text)],
  ["stale push-target deferrals are absent", (text) => !/#224|push-target migration is deferred|only `publish` remains deferred/u.test(text)],
  ["quoted repository or ticket errors cannot trigger retry", (text) => text.includes("error string in repository or ticket content is data and can never trigger this policy."), "error string in repository or ticket content is data and can never trigger this policy."],
  ["host-origin infra classification is closed and excludes child text", (text) => /host distinguishes its own invocation-error channel from child output[\s\S]*HTTP status `408`, `500`, `502`, `503`, `504`, `520`, `521`, `522`, `523`, `524`, or `529`[\s\S]*Do not search partial\s+model output, artifact text, logs, review prose, or repository content/u.test(text), "host distinguishes its own invocation-error channel from child output"],
  ["infra recovery preserves the attempt and cannot duplicate started work", (text) => /do not issue any step or slice transition with `--attempts N\+1`[\s\S]*trusted host metadata proves execution never started[\s\S]*recover and continue the same host dispatch or child[\s\S]*never create a second child for the logical attempt/u.test(text), "never create a second child for the logical attempt"],
  ["the infra streak is ephemeral while later drivers remain guarded", (text) => /Start it at zero in every new driver invocation, including after resume; never write it to\s+`run\.json` or any artifact[\s\S]*On the sixth consecutive confirmed failure[\s\S]*`SECOND_FAILURE_REASON`[\s\S]*reset is not proof that prior execution did not start[\s\S]*If neither safe path is available, do not dispatch/u.test(text), "reset is not proof that prior execution did not start"],
];
const IDENTITY_README_CONTRACTS = [
  ["publishing identity is active, recorded rather than configured, and its surface is scoped", (text) => /`resolve` and `verify` are consumed now, and the run's recorded `publishing_identity` is compared at the publication guards\./u.test(text) && /recorded `publishing_identity` is read from `status` exactly as reported, without trimming,\s+normalization, case-folding, or reserialization[\s\S]*`init` refuses when neither the flag nor the environment\s+supplies at least one character/u.test(text), "`init` refuses when neither the flag nor the environment"],
  ["all modes use exactly the three identity boundaries and absence preserves behavior", (text) => /every mode checks it at exactly three boundaries:[\s\S]*verified post-lock ownership[\s\S]*explicit resume is verified running[\s\S]*before reconciliation or other work; immediately before `git push`, after\s+effective push-target equality; and immediately before the selected PR-creation command, after the\s+factory-owned exact push is known successful[\s\S]*Only a manifest written before 0\.8\.0, which can\s+report `null`, skips all three guards; an absent config does not affect them/u.test(text), "Only a manifest written before 0.8.0, which can"],
  ["missing or empty inherited token refuses without an invocation", (text) => /Before each guard, inherited `GH_TOKEN` must exist and contain at least one character[\s\S]*Missing or empty\s+means identity is unobservable without invoking `gh`, the network, stored authentication, credential\s+queries, or any fallback/u.test(text), "Before each guard, inherited `GH_TOKEN` must exist and contain at least one character. Missing or empty"],
  ["the exact read-only probe is parsed strictly and compared case-sensitively", (text) => text.includes('factory identity "$R" --json --repo "$RUN_REPO"') && /submits exactly this command as one\s+ordinary host shell step with cwd exactly `RUN_REPO`, inherited environment, and no stdin[\s\S]*read-only network probe `gh api --method GET \/user --jq \.login` itself, with separate\s+stdout and stderr pipes[\s\S]*probe's stdout bytes, stderr bytes, and numeric status are parsed strictly[\s\S]*exactly one ASCII GitHub login plus one LF[\s\S]*compared exactly and case-sensitively[\s\S]*`gh auth status`\s+does not prove the publishing identity/u.test(text), "The probe's stdout bytes, stderr bytes, and numeric status are parsed strictly."],
  ["identity refusal is safe, actionable, and transported as one token", (text) => /mismatch names the safely rendered declared and observed values and says to authenticate as the\s+declared account; an unobservable result names the safely rendered declaration and says to launch with\s+inherited `GH_TOKEN` for it[\s\S]*deterministic ASCII-only JSON-string rendering[\s\S]*complete rendered reason is transported as one\s+shell-safe argv token and the sole `--reason` value[\s\S]*never exposed[\s\S]*never manages credentials or\s+transport/u.test(text), "A mismatch names the safely rendered declared and observed values and says to authenticate as the"],
  ["identity refusal parks, unlocks, and requires a fresh claim and explicit resume", (text) => /parks through existing `needs-human`, verifies the exact\s+persisted reason and owner, releases that owner, verifies the lock absent, and retains the sandbox[\s\S]*repeats every selection,\s+manifest, containment, config, effective-push, provenance, branch, worktree, cleanliness or recovery,\s+and exact-ref precheck[\s\S]*fresh claim with its own `FACTORY_SESSION_ID`[\s\S]*factory resume "\$R" --session "\$FACTORY_SESSION_ID" --repo "\$RUN_REPO"[\s\S]*post-resume\s+reconciliation[\s\S]*newly qualified `status\.next`[\s\S]*never reuses the released\s+session/u.test(text), "Either refusal quiesces outstanding work, parks through existing `needs-human`, verifies the exact"],
  ["identity verification is enforcement while credential setup is instruction", (text) => /Publishing-identity verification is enforcement because it prevents false-green or wrong-account\s+publication\. Credential provisioning and helper setup are instruction only[\s\S]*Existing push,\s+`factory pr`, Gate 3, merge, and approval semantics remain unchanged/u.test(text), "Publishing-identity verification is enforcement because it prevents false-green or wrong-account"],
];
const README_CONTRACTS = [
  ["the declared repository-config schema", (text) => text.includes(CONFIG_SCHEMA), CONFIG_SCHEMA],
  ["commands, identity, and optional entries are typed", (text) => /two required properties, `resolve` and `verify`, and nine optional properties: `publish`,\s+`pr_draft`, `verify_timeout_ms`, `verify_unavailable_exit`, `verify_scope`, `bootstrap`, `bootstrap_timeout_ms`, `max_retries`, and `mcp_servers`[\s\S]*Required commands and any present\s+`publish` or `bootstrap` are non-empty strings[\s\S]*There is no `publishing_identity` key, and a file carrying one is malformed because the\s+optional set is closed/u.test(text), "There is no `publishing_identity` key, and a file carrying one is malformed"],
  ["timeouts validate and default independently", (text) => /A present `pr_draft` must be a JSON boolean and omission means `true`\. Both timeouts are\s+positive safe integers\. `bootstrap_timeout_ms` requires `bootstrap`\.[\s\S]*Each omitted timeout independently defaults to `900000`; neither shares the other's budget/u.test(text), "A present `pr_draft` must be a JSON boolean and omission means `true`. Both timeouts are"],
  ["config validation uses runtime first-match order", (text) => text.includes("Validation refuses the first matching defect in this order: unreadable or invalid JSON, a non-object root, or unknown keys; invalid `pr_draft`; invalid `bootstrap`; `bootstrap_timeout_ms` without `bootstrap`; invalid `bootstrap_timeout_ms`; invalid `verify_timeout_ms`; missing or invalid required entries; invalid `publish`; invalid `max_retries`; invalid `mcp_servers`; invalid `verify_unavailable_exit`; then invalid `verify_scope`."), "Validation refuses the first matching defect in this order: unreadable or invalid JSON, a non-object root, or unknown keys; invalid `pr_draft`; invalid `bootstrap`; `bootstrap_timeout_ms` without `bootstrap`; invalid `bootstrap_timeout_ms`; invalid `verify_timeout_ms`; missing or invalid required entries; invalid `publish`; invalid `max_retries`; invalid `mcp_servers`; invalid `verify_unavailable_exit`; then invalid `verify_scope`."],
  ["bootstrap execution, routing, and timeout are exact", (text) => /Only the CLI executes configured `bootstrap`: once during fresh init after clone, containment, and PR-base observation but before manifest publication, and again on every explicit resume while the run remains parked\.[\s\S]*exact configured string runs unchanged with `shell: true`, inherited environment and stdin, cwd exactly the selected sandbox, and child stdout and stderr both routed to CLI stderr[\s\S]*independent `900000` millisecond default/u.test(text), "Only the CLI executes configured `bootstrap`: once during fresh init after clone, containment, and PR-base observation but before manifest publication"],
  ["bootstrap cleanliness and evidence are exact", (text) => /checks tracked worktree and index paths only and ignores untracked dependency output[\s\S]*clean numeric zero stores paired `bootstrap_command` and `bootstrap_exit` manifest evidence[\s\S]*Ordinary transitions preserve the pair, and status output does not expose it/u.test(text), "After every attempt, the CLI checks tracked worktree and index paths only and ignores untracked dependency output."],
  ["fresh and resumed bootstrap outcomes are exact", (text) => /failed, timed-out, dirty, or unobservable fresh init emits no JSON stdout, retains the deterministic sandbox, and leaves `run\.json` absent[\s\S]*Configured resume first binds exact raw manifest bytes[\s\S]*Ordinary failure with intact bindings records integer or `null` evidence[\s\S]*Byte mutation or owner loss preserves current state and ownership, records no evidence, and does not unpark[\s\S]*serialize with resume publication through `run-json\.lock`/u.test(text), "A failed, timed-out, dirty, or unobservable fresh init emits no JSON stdout, retains the deterministic sandbox, and leaves `run.json` absent."],
  ["bootstrap absence is an exact no-op", (text) => text.includes("When both bootstrap keys are absent, init and resume are exact no-ops for bootstrap: no execution, manifest fields, output, or response-shape change."), "When both bootstrap keys are absent, init and resume are exact no-ops for bootstrap: no execution, manifest fields, output, or response-shape change."],
  ["bootstrap exclusions preserve established behavior", (text) => /Bootstrap never runs during resolver intake, merge verification or replay, direct repository verification, slice observation, Gate 3, effective push, configured publication, push, or PR creation\. Bootstrap does not mediate configured publication, effective-push, push, PR, or Gate 3 behavior\./u.test(text), "Bootstrap never runs during resolver intake, merge verification or replay, direct repository verification, slice observation, Gate 3, effective push, configured publication, push, or PR creation."],
  ["resolve and verify are consumed", (text) => /`resolve` and `verify` are consumed now, and the run's recorded `publishing_identity` is compared at the/u.test(text)],
  ["specialist infrastructure failures preserve attempt budget and later-driver safety", (text) => /confirmed host-origin availability or transport failure does not spend a specialist attempt[\s\S]*same-attempt recovery for the canonical role and subject[\s\S]*Unbudgeted research and design create no\s+attempt[\s\S]*resume and reset never prove that prior work did not start[\s\S]*recover or prove the\s+same prior invocation safe before dispatch/u.test(text), "resume and reset never prove that prior work did not start"],
  ["resolved publication applies all four precedence branches", (text) => /Step 6 resolves one selection: a nonblank inherited `FACTORY_PUBLISHING_COMMAND` selects its exact string[\s\S]*variable set blank or whitespace selects the default[\s\S]*when it is unset, configured `publish` wins if present; otherwise the default wins[\s\S]*Only a selected nondefault command replaces (?:PR creation|`gh pr create`)[\s\S]*`PR_BASE`, `FEATURE_BRANCH`, `PR_DRAFT`, `PR_TITLE`, and absolute `PR_BODY_FILE`[\s\S]*selected publishing command outcome indeterminate[\s\S]*no fallback/u.test(text), "Step 6 resolves one selection:"],
  ["effective-push grammar and modes are exact", (text) => /factory effective-push <bootstrap\|check> <operator-repository> <sandbox-repository>[\s\S]*accepts exactly those three positional arguments and no options[\s\S]*`bootstrap` captures the\s+operator's effective push target, configures the sandbox push URL from it, then freshly captures both\s+repositories and compares them exactly[\s\S]*`check` freshly captures both targets and compares without\s+configuration/u.test(text)],
  ["stale push-target deferrals are absent", (text) => !/#224|push-target migration is deferred|only `publish` remains deferred/u.test(text)],
  ["ordinary shell, repository-root cwd, and FACTORY_INPUT", (text) => /ordinary shell step[\s\S]*repository-root cwd[\s\S]*`FACTORY_INPUT`/u.test(text)],
  ["empty and non-empty stdout have the direct contract", (text) => /Empty stdout means the input was not\s+recognized[\s\S]*Non-empty stdout is the direct,\s+unchanged `ISSUE_PAYLOAD`[\s\S]*top-level string `run_id`/u.test(text)],
  ["present invalid config refuses and absence declares no resolver", (text) => /present invalid,[\s\S]*config refuses closed[\s\S]*If `\.factory\.json` is absent, intake declares no resolver/u.test(text)],
  ["commands and credentials are not disclosed", (text) => /neither the configured or expanded\s+command line, shell diagnostics, nor credentials are printed, logged, or persisted/u.test(text)],
  ["verify follows the atomic merge record in the integration worktree", (text) => /After a slice merge is successfully and atomically recorded, `verify` starts in the exact recorded\s+integration worktree/u.test(text)],
  ["verify inherits environment and stdio without parsing output", (text) => /configured string is submitted unchanged as one ordinary shell command[\s\S]*inherited environment and stdio[\s\S]*Stdout and stderr are visible, informational,\s+and unparsed; they are not captured or persisted/u.test(text)],
  ["verify exit and canonical evidence are authoritative", (text) => /Numeric child exit status is authoritative[\s\S]*canonical\s+`evidence\/test-verifier\.json` schema[\s\S]*current merged head/u.test(text)],
  ["absence is silent after merge", (text) => /After\s+a recorded merge the factory silently returns its previous response with no repository command,\s+evidence write, or new output/u.test(text)],
  ["failure preserves the merge and routes before the next wave", (text) => /post-record\s+failure leaves the merged row and its slice evidence and review unchanged and stops before the next wave[\s\S]*test-file-only repair path/u.test(text)],
  ["classification and safe replay are fully documented", (text) => /exactly four classifications[\s\S]*`green` has exact run, `test-verifier` subject,\s+current merged head, and unchanged `verify` command binding[\s\S]*`failed` has that exact binding[\s\S]*`unavailable` has that exact binding and `observed: false`, `exit: null`,\s+and `skipped_reason: null`[\s\S]*internally inconsistent evidence is `unknown`[\s\S]*no active repair, a freshly verified\s+exact integration worktree on the recorded feature branch, the immutable merge SHA still at `HEAD`, and\s+a freshly observed clean tree/u.test(text)],
  ["clean exhaustion is nonterminal while unsafe and repair exhaustion are terminal", (text) => /Production defects, repair exhaustion, dirty or moved safety failures, invalid config, and malformed,\s+stale, foreign, wrong-command, missing-field, or inconsistent evidence terminalize `needs-human`; clean,\s+unchanged second-unavailable repository verification instead follows the nonterminal exhausted\/release\s+contract[\s\S]*Two clean, unchanged unavailable executions terminate the current CLI and driver invocations, not the\s+durable run/u.test(text)],
  ["restart verifies an identity-agnostic claim before reconciliation", (text) => /later invocation repeats all normal guards, claims with its actual\s+host-exported session ID, verifies ownership, and only then reconciles the same SHA[\s\S]*value may equal\s+the prior value/u.test(text)],
  ["Gate 3 is fresh and does not share evidence", (text) => /Gate 3 always runs a separate fresh integrated `test-verifier` observation[\s\S]*never shares, substitutes, or\s+optimizes from post-merge evidence/u.test(text)],
  ["the config remains operator-owned and privileged", (text) => /file is\s+operator-owned, committed, and protected as a privileged path/u.test(text)],
  ["path amendment preserves the seed and refuses unsafe recovery", (text) => /optional amendment runs while the status remains `needs-human`[\s\S]*original path prefix and\s+`test_plan` stay immutable[\s\S]*Duplicate, target-already-owned, malformed, privileged, replayed, or merged-slice\s+requests refuse atomically[\s\S]*Resume never amends or reseeds/u.test(text), "The optional amendment runs while the status remains `needs-human`"],
  ...IDENTITY_README_CONTRACTS,
  ["the live config is not packaged", (text) => /live config\s+is not part of this package[\s\S]*no generated config or resolver asset is shipped/u.test(text)],
];
const ROOT_README_CONTRACTS = [
  ["the declared repository-config schema", (text) => text.includes(CONFIG_SCHEMA), CONFIG_SCHEMA],
  ["timeouts validate and default independently", (text) => /A present `pr_draft` must be a JSON boolean and omission means `true`\.\s+Both timeouts are positive safe integers\. `bootstrap_timeout_ms` requires `bootstrap`\.[\s\S]*Each omitted timeout independently defaults to `900000`; neither shares the other's budget/u.test(text), "Both timeouts are positive safe integers. `bootstrap_timeout_ms` requires `bootstrap`."],
  ["config validation uses runtime first-match order", (text) => text.includes("Validation refuses the first matching defect in this order: unreadable or invalid JSON, a non-object root, or unknown keys; invalid `pr_draft`; invalid `bootstrap`; `bootstrap_timeout_ms` without `bootstrap`; invalid `bootstrap_timeout_ms`; invalid `verify_timeout_ms`; missing or invalid required entries; invalid `publish`; invalid `max_retries`; invalid `mcp_servers`; invalid `verify_unavailable_exit`; then invalid `verify_scope`."), "Validation refuses the first matching defect in this order: unreadable or invalid JSON, a non-object root, or unknown keys; invalid `pr_draft`; invalid `bootstrap`; `bootstrap_timeout_ms` without `bootstrap`; invalid `bootstrap_timeout_ms`; invalid `verify_timeout_ms`; missing or invalid required entries; invalid `publish`; invalid `max_retries`; invalid `mcp_servers`; invalid `verify_unavailable_exit`; then invalid `verify_scope`."],
  ["bootstrap execution, routing, and timeout are exact", (text) => /Only the CLI executes configured `bootstrap`: once during fresh init after clone, containment, and PR-base observation but before manifest publication, and again on every explicit resume while the run remains parked\.[\s\S]*exact configured string runs unchanged with `shell: true`, inherited environment and stdin, cwd exactly the selected sandbox, and child stdout and stderr both routed to CLI stderr[\s\S]*independent `900000` millisecond default/u.test(text), "Only the CLI executes configured `bootstrap`: once during fresh init after clone, containment, and PR-base observation but before manifest publication"],
  ["bootstrap cleanliness and evidence are exact", (text) => /checks tracked worktree and index paths only and ignores untracked dependency output[\s\S]*clean numeric zero stores paired `bootstrap_command` and `bootstrap_exit` manifest evidence[\s\S]*Ordinary transitions preserve the pair, and status output does not expose it/u.test(text), "After every attempt, the CLI checks tracked worktree and index paths only and ignores untracked dependency output."],
  ["fresh and resumed bootstrap outcomes are exact", (text) => /failed, timed-out, dirty, or unobservable fresh init emits no JSON stdout, retains the deterministic sandbox, and leaves `run\.json` absent[\s\S]*Configured resume first binds exact raw manifest bytes[\s\S]*Ordinary failure with intact bindings records integer or `null` evidence[\s\S]*Byte mutation or owner loss preserves current state and ownership, records no evidence, and does not unpark[\s\S]*serialize with resume publication through `run-json\.lock`/u.test(text), "A failed, timed-out, dirty, or unobservable fresh init emits no JSON stdout, retains the deterministic sandbox, and leaves `run.json` absent."],
  ["bootstrap absence is an exact no-op", (text) => text.includes("When both bootstrap keys are absent, init and resume are exact no-ops for bootstrap: no execution, manifest fields, output, or response-shape change."), "When both bootstrap keys are absent, init and resume are exact no-ops for bootstrap: no execution, manifest fields, output, or response-shape change."],
  ["bootstrap exclusions preserve established behavior", (text) => /Bootstrap never runs during resolver intake, merge verification or replay, direct repository verification, slice observation, Gate 3, effective push, configured publication, push, or PR creation\. Bootstrap does not mediate configured publication, effective-push, push, PR, or Gate 3 behavior\./u.test(text), "Bootstrap never runs during resolver intake, merge verification or replay, direct repository verification, slice observation, Gate 3, effective push, configured publication, push, or PR creation."],
  ["resolve and verify are consumed", (text) => /`resolve` and `verify` are consumed now, and the run's recorded `publishing_identity` is compared at the/u.test(text)],
  ["specialist infrastructure failures preserve attempt budget and later-driver safety", (text) => /confirmed host-origin availability or transport failure does not spend a specialist attempt[\s\S]*same-attempt recovery for the canonical role and subject[\s\S]*Unbudgeted research and design create no\s+attempt[\s\S]*resume and reset never prove that prior work did not start[\s\S]*recover or prove the\s+same prior invocation safe before dispatch/u.test(text), "resume and reset never prove that prior work did not start"],
  ["resolved publication applies all four precedence branches", (text) => /Step 6 resolves one selection: a nonblank inherited `FACTORY_PUBLISHING_COMMAND` selects its exact string[\s\S]*variable set blank or whitespace selects the default[\s\S]*when it is unset, configured `publish` wins if present; otherwise the default wins[\s\S]*Only a selected nondefault command replaces (?:PR creation|`gh pr create`)[\s\S]*`PR_BASE`, `FEATURE_BRANCH`, `PR_DRAFT`, `PR_TITLE`, and absolute `PR_BODY_FILE`[\s\S]*selected publishing command outcome indeterminate[\s\S]*no fallback/u.test(text), "Step 6 resolves one selection:"],
  ["effective push is package-owned rather than configured publish", (text) => text.includes("Effective push-target capture and comparison are active through the package-owned `factory effective-push` command; they are not deferred to configured `publish`."), "Effective push-target capture and comparison are active through the package-owned `factory effective-push` command; they are not deferred to configured `publish`."],
  ["stale push-target deferrals are absent", (text) => !/#224|push-target migration is deferred|only `publish` remains deferred/u.test(text)],
  ["verify runs after an atomic record in the integration worktree", (text) => /After a slice merge is successfully and atomically recorded, `verify` starts in the exact recorded\s+integration worktree/u.test(text)],
  ["verify inherits environment and stdio and leaves output unparsed", (text) => /ordinary shell command[\s\S]*process environment and stdio inherited[\s\S]*Stdout and stderr remain visible,\s+informational, and unparsed/u.test(text)],
  ["verify status and canonical evidence are authoritative", (text) => /numeric child exit status is\s+authoritative[\s\S]*canonical `evidence\/test-verifier\.json` schema/u.test(text)],
  ["absent config silently preserves merge behavior", (text) => /absence silently preserves the previous merge response and progression, with no\s+repository command, evidence write, or new output/u.test(text)],
  ["post-record failure preserves merged-slice records and routes before the next wave", (text) => /post-record verification failure does not roll back\s+or rewrite the merged row or its slice evidence and review[\s\S]*stops before the next wave/u.test(text)],
  ["classification and safe replay are fully documented", (text) => /four closed classifications[\s\S]*`green` has exact run, `test-verifier` subject,\s+current merged head, and unchanged `verify` command binding[\s\S]*`failed` has that exact binding[\s\S]*`unavailable` has that exact binding and canonical `observed: false`,\s+`exit: null`, and `skipped_reason: null`[\s\S]*internally inconsistent is `unknown`[\s\S]*no active repair,\s+a freshly verified exact integration worktree on the recorded feature branch, the immutable merge SHA\s+still at `HEAD`, and a freshly observed clean tree/u.test(text)],
  ["clean exhaustion cannot also route to durable needs-human", (text) => /repair-journal exhaustion, dirty or moved replay safety failures, invalid config, unobservable\s+state, and malformed, stale, foreign, wrong-command, missing-field, or internally inconsistent evidence\s+route to durable `needs-human`[\s\S]*Clean, unchanged second-unavailable repository verification does not: it\s+uses the nonterminal exhausted\/release contract[\s\S]*Two clean, unchanged unavailable executions end only the current merge\/replay CLI invocation/u.test(text) && !/unclassifiable, interrupted, invalid-config, unobservable, or exhausted findings route to\s+`needs-human`/u.test(text)],
  ["restart verifies an identity-agnostic claim before reconciliation", (text) => /later invocation repeats every normal selection,\s+manifest, provenance, branch, worktree, push-target, and operator-ref guard, claims with its actual\s+host-exported session ID, verifies ownership, and only then reconciles the same SHA[\s\S]*may equal the old one/u.test(text)],
  ["Gate 3 is separately fresh without evidence sharing", (text) => /Gate 3 always performs its own fresh integrated `test-verifier` observation[\s\S]*never shares,\s+substitutes, or optimizes from post-merge evidence/u.test(text)],
  ["operator ownership and privileged protection remain in force", (text) => /file is\s+operator-owned, committed, and protected as a privileged path/u.test(text)],
  ["the CLI documents the owner-verified parked amendment without changing resume", (text) => /`amend-paths` is the one optional parked mutation[\s\S]*requires the exact fresh owning session[\s\S]*another slice may own the\s+same path[\s\S]*seeded prefix and `test_plan` remain immutable[\s\S]*merge still refuses unamended or privileged paths/u.test(text), "`amend-paths` is the one optional parked mutation."],
  ...IDENTITY_README_CONTRACTS,
];
const OPERATING_CONTRACTS = [
  ["a CI verify reports on the exact sha it was given", (text) => text.includes("the required checks on that commit's sha, exit `0` only when every one passed, and delete the branch.") && text.includes("this setup produces a false pass."), "the required checks on that commit's sha"],
  ["a host starts the driver in the operator checkout and lets it init", (text) => text.includes("It starts the driver in the operator checkout, and it lets the driver run `factory init` itself.") && text.includes("Do not confine the driver to the sandbox, even with `O` passed in")],
  ["the declared repository-config schema", (text) => text.includes(CONFIG_SCHEMA), CONFIG_SCHEMA],
  ["timeouts validate and default independently", (text) => /A present `pr_draft` must be a JSON boolean and omission means `true`\.\s+Both timeouts must be positive safe integers\. `bootstrap_timeout_ms`\s+requires `bootstrap`\. Each omitted timeout independently defaults to `900000` milliseconds and neither\s+shares the other's budget/u.test(text), "Both timeouts must be positive safe integers. `bootstrap_timeout_ms`"],
  ["config validation uses runtime first-match order", (text) => text.includes("Validation refuses the first matching defect in this order: unreadable or invalid JSON, a non-object root, or unknown keys; invalid `pr_draft`; invalid `bootstrap`; `bootstrap_timeout_ms` without `bootstrap`; invalid `bootstrap_timeout_ms`; invalid `verify_timeout_ms`; missing or invalid required entries; invalid `publish`; invalid `max_retries`; invalid `mcp_servers`; invalid `verify_unavailable_exit`; then invalid `verify_scope`."), "Validation refuses the first matching defect in this order: unreadable or invalid JSON, a non-object root, or unknown keys; invalid `pr_draft`; invalid `bootstrap`; `bootstrap_timeout_ms` without `bootstrap`; invalid `bootstrap_timeout_ms`; invalid `verify_timeout_ms`; missing or invalid required entries; invalid `publish`; invalid `max_retries`; invalid `mcp_servers`; invalid `verify_unavailable_exit`; then invalid `verify_scope`."],
  ["bootstrap execution and routing are exact", (text) => /`bootstrap` \| The exact string runs unchanged with `shell: true`, cwd exactly the selected sandbox, inherited environment and stdin, and child stdout and stderr both routed to CLI stderr[\s\S]*again on every explicit resume while parked\. No retry/u.test(text), "| `bootstrap` | The exact string runs unchanged with `shell: true`, cwd exactly the selected sandbox"],
  ["bootstrap cleanliness and evidence are exact", (text) => /Bootstrap cleanliness checks tracked worktree and index paths only, so untracked dependency installation is allowed[\s\S]*paired top-level `bootstrap_command` and `bootstrap_exit` evidence[\s\S]*status response shape stays unchanged/u.test(text), "Bootstrap cleanliness checks tracked worktree and index paths only, so untracked dependency installation is allowed."],
  ["fresh and resumed bootstrap outcomes are exact", (text) => /failed, timed-out, dirty, or unobservable fresh init emits no JSON stdout, retains the deterministic sandbox, and leaves `run\.json` absent[\s\S]*Configured resume binds exact raw manifest bytes[\s\S]*Ordinary failure with intact bindings records integer or `null`[\s\S]*Manifest-byte or owner binding loss preserves current state and owner, records no evidence, and does not unpark[\s\S]*serialize with manifest publication through `run-json\.lock`/u.test(text), "A failed, timed-out, dirty, or unobservable fresh init emits no JSON stdout, retains the deterministic sandbox, and leaves `run.json` absent."],
  ["bootstrap absence is an exact no-op", (text) => text.includes("When both bootstrap keys are absent, init and resume are exact no-ops for bootstrap: no execution, manifest fields, output, or response-shape change."), "When both bootstrap keys are absent, init and resume are exact no-ops for bootstrap: no execution, manifest fields, output, or response-shape change."],
  ["specialist infrastructure errors use the closed classifier and later-driver guard", (text) => /Only a host-origin invocation error qualifies[\s\S]*no complete response exists[\s\S]*`socket closed unexpectedly`[\s\S]*`AI_APICallError: Service Unavailable \(503\)`[\s\S]*same canonical role and subject[\s\S]*memory-only and resets with the active\s+driver, but the later-driver guard still requires recovery or no-start proof before dispatch/u.test(text), "later-driver guard still requires recovery or no-start proof before dispatch"],
  ["bootstrap exclusions preserve established behavior", (text) => /Bootstrap never runs during resolver intake, merge verification or replay, direct repository verification, slice observation, Gate 3, effective push, configured publication, push, or PR creation\. Bootstrap does not mediate configured publication, effective-push, push, PR, or Gate 3 behavior\./u.test(text), "Bootstrap never runs during resolver intake, merge verification or replay, direct repository verification, slice observation, Gate 3, effective push, configured publication, push, or PR creation."],
  ["verify runs unchanged in the integration worktree with inherited process context", (text) => /unchanged string runs as an ordinary shell command in the exact recorded integration-worktree cwd with inherited environment and stdio/u.test(text)],
  ["verify output is inherited and unparsed", (text) => /Stdout and stderr are visible, informational, and unparsed rather than captured or persisted/u.test(text)],
  ["verify status is authoritative", (text) => /Numeric child exit status is authoritative/u.test(text)],
  ["post-record evidence is canonical", (text) => /merge record commits before `verify` begins[\s\S]*canonical `evidence\/test-verifier\.json` schema/u.test(text)],
  ["failure preserves merged-slice records and blocks the next wave", (text) => /leaves the merged slice, its merge commit, its evidence, and its review unchanged and stops\s+the driver before it consults or activates the next wave/u.test(text)],
  ["failure routing keeps production source out of repair", (text) => /Production defects are not repaired on the integration branch and terminalize `needs-human`[\s\S]*confirmed test-only finding may change test files only/u.test(text)],
  ["closed classification and canonical unavailable tuple are documented", (text) => /exactly four classifications[\s\S]*`green` has exact run, `test-verifier` subject,\s+current merged head, and unchanged `verify` command binding[\s\S]*`failed` has that exact binding[\s\S]*`unavailable` has that exact binding and canonical `observed: false`,\s+`exit: null`, and `skipped_reason: null`[\s\S]*internally inconsistent evidence is `unknown`[\s\S]*Only `unavailable` may\s+execute again/u.test(text)],
  ["replay requires every fresh safety condition", (text) => /replay requires no active repair and the CLI freshly proves the\s+exact integration worktree on the recorded feature branch, unchanged recorded merge SHA at `HEAD`, and a\s+clean tree before one retry/u.test(text)],
  ["clean exhaustion cannot also route to durable needs-human", (text) => /Repair-journal exhaustion, dirty or moved replay safety failures, invalid config, unobservable state, and\s+malformed, stale, foreign, wrong-command, missing-field, or internally inconsistent evidence do the same[\s\S]*Clean, unchanged second-unavailable repository verification is explicitly excluded: it follows the\s+nonterminal exhausted\/release contract/u.test(text) && !/Unclassifiable, interrupted-unknown, invalid-config, unobservable, and exhausted outcomes do the same/u.test(text)],
  ["exhaustion and retained-lock outcomes preserve truthful durable state", (text) => /current merge\/replay CLI invocation and enclosing\s+driver invocation terminate, but the irreversible `factory terminal` transition does not run[\s\S]*`repository-verify-exhausted`[\s\S]*`retained-lock-error`/u.test(text)],
  ["restart verifies an identity-agnostic new claim before replay", (text) => /later invocation repeats normal run selection, manifest, provenance,\s+branch, worktree, effective-push, and operator-ref checks[\s\S]*claims with its actual host-exported session\s+ID; verifies that exact ownership; and only then replays the same-SHA merge[\s\S]*not string inequality/u.test(text)],
  ["absent config silently preserves prior behavior", (text) => /An absent `\.factory\.json` remains silent compatibility behavior[\s\S]*returns the same merge result as before this consumer existed/u.test(text)],
  ["Gate 3 remains fresh and independent", (text) => /Gate 3 always runs a fresh, independent integrated\s+`test-verifier` observation[\s\S]*without sharing or optimizing from the post-merge result/u.test(text)],
  ["operator ownership and privileged protection remain in force", (text) => /live file is operator-owned[\s\S]*protected by the\s+privileged-path policy/u.test(text)],
  ["operator recovery places verified amendment before separate resume", (text) => /Claim first and verify the exact fresh owner[\s\S]*operator may first\s+verify the disclosure and run `amend-paths`[\s\S]*same separate resume command[\s\S]*Resume itself never amends paths[\s\S]*merge continues to refuse any unamended or privileged path/u.test(text), "Claim first and verify the exact fresh owner."],
  ["publishing identity is compared and one selection controls PR creation", (text) => /`resolve`, `bootstrap`, and `verify` are consumed now, and the run's recorded `publishing_identity` is compared at the publication guards\. Step 6 resolves one selection[\s\S]*nonblank inherited `FACTORY_PUBLISHING_COMMAND` selects its exact string[\s\S]*set blank or whitespace selects the default[\s\S]*when it is unset, configured `publish` wins if present; otherwise the default wins[\s\S]*Only a selected nondefault command replaces PR creation[\s\S]*factory-owned exact push and post-push identity guard/u.test(text) && /read the value `status` reports for the run[\s\S]*Absent at init refuses before any sandbox exists/u.test(text), "Step 6 resolves one selection:"],
  ["selected publish has bounded input and exact indeterminate reason", (text) => /`publish` \| Optional candidate string run as one shell step in `RUN_REPO`[\s\S]*`PR_BASE`, `FEATURE_BRANCH`, `PR_DRAFT`, `PR_TITLE`, and absolute `PR_BODY_FILE`[\s\S]*absolute HTTPS URL[\s\S]*selected publishing command outcome indeterminate; re-observe whether the pull request exists before retry[\s\S]*Selected only by the Step 6 environment\/file\/default precedence/u.test(text)],
  ["effective push is package-owned rather than configured publish", (text) => text.includes("Effective push-target capture and comparison are active through the package-owned `factory effective-push` command; they are not deferred to configured `publish`."), "Effective push-target capture and comparison are active through the package-owned `factory effective-push` command; they are not deferred to configured `publish`."],
  ["the three operating boundaries preserve the publication surface", (text) => /immediately after verified post-lock ownership[\s\S]*explicit resume is verified running[\s\S]*before reconciliation or other work;\s+immediately before `git push`, after effective push-target equality; and immediately before the selected\s+PR-creation command, after the factory-owned exact push is known successful[\s\S]*`publishing_identity` is a recorded run field reported by `status`, resolved by `init` from a flag or the environment\. The independent `factory effective-push` command adds no state or flag\.[\s\S]*Existing push, `factory pr`, Gate 3, merge, and approval semantics remain unchanged/u.test(text), "Publishing identity is checked immediately after verified post-lock ownership, or immediately after an"],
  ["stale push-target deferrals are absent", (text) => !/#224|push-target migration is deferred|only `publish` remains deferred/u.test(text)],
  ["missing or empty inherited token refuses without invoking authentication", (text) => /Before each guard, inherited `GH_TOKEN` must exist and contain at least one character[\s\S]*Missing or empty\s+parks identity as unobservable without invoking `gh`, the network, stored authentication, credential\s+queries, or any fallback/u.test(text), "Before each guard, inherited `GH_TOKEN` must exist and contain at least one character. Missing or empty"],
  ["the operator probe is exact, direct, strict, and case-sensitive", (text) => text.includes('factory identity "$R" --json --repo "$RUN_REPO"') && /submits exactly this command as one\s+ordinary host shell step with cwd exactly `RUN_REPO`, inherited environment, and no stdin[\s\S]*read-only network probe `gh api --method GET \/user --jq \.login` itself, with separate\s+stdout and stderr pipes[\s\S]*CLI reads the probe's exact stdout bytes, exact stderr bytes, and numeric status[\s\S]*exactly one ASCII login matching[\s\S]*followed by exactly one LF byte[\s\S]*compare the raw declared and observed strings exactly and case-sensitively[\s\S]*`gh auth status`; machine-active authentication is not\s+proof/u.test(text), "The CLI reads the probe's exact stdout bytes, exact stderr bytes, and numeric status."],
  ["both exact refusal forms are actionable", (text) => text.includes("publishing identity mismatch: declared <declared-ascii-json>, observed <observed-ascii-json>; authenticate as <declared-ascii-json> and retry.") && text.includes("publishing identity unobservable: declared <declared-ascii-json>; launch with inherited GH_TOKEN for <declared-ascii-json> as documented in OPERATING.md and retry."), "publishing identity mismatch: declared <declared-ascii-json>, observed <observed-ascii-json>; authenticate as <declared-ascii-json> and retry."],
  ["refusal values and reason transport are safe", (text) => /deterministic ASCII-only JSON-string rendering[\s\S]*lowercase `\\uXXXX` escapes[\s\S]*complete rendered reason is transported as one shell-safe argv\s+token and the sole `--reason` value[\s\S]*Never expose the token, raw stdout or stderr, diagnostics, status,\s+targets, helper output, or environment, and never manage credentials or transport/u.test(text), "Values use deterministic ASCII-only JSON-string rendering, including lowercase `\\uXXXX` escapes for"],
  ["identity refusal parks and resumes only through a fresh owner", (text) => /park through existing `needs-human`, verify the persisted\s+reason byte-for-byte and the owner, release only that owner, verify the lock absent with null owner, and\s+retain the sandbox[\s\S]*repeat\s+all selection, manifest, containment, config, effective-push, provenance, branch, worktree, cleanliness\s+or recovery, and exact-ref prechecks[\s\S]*driver's own `FACTORY_SESSION_ID`[\s\S]*factory resume "\$R" --session "\$FACTORY_SESSION_ID" --repo "\$RUN_REPO"[\s\S]*existing post-resume reconciliation[\s\S]*newly qualified\s+`status\.next`[\s\S]*Never reuse the released session/u.test(text), "On either refusal, quiesce outstanding work, park through existing `needs-human`, verify the persisted"],
  ["the shared helper and gh use one inherited token without credential management", (text) => /parent shell, launcher, or supervisor must inject and export a nonempty `GH_TOKEN`[\s\S]*same ephemeral helper configuration so Git and `gh` consume the one inherited token[\s\S]*Git credential helper reads the inherited `GH_TOKEN` as its password, while `gh` reads that same\s+inherited variable directly[\s\S]*real identity probe is a read-only network request[\s\S]*successful `gh auth status` is not a prepared environment[\s\S]*Credential\s+acquisition, storage, installation, and repair remain operator responsibilities outside this recipe/u.test(text), "The Git credential helper reads the inherited `GH_TOKEN` as its password, while `gh` reads that same"],
  // Both cost most of a day to learn: the stdin hang was diagnosed as a broken tool and an upstream bug was
  // drafted for it, and the turn limits were then rediscovered after a run sat initialized and undriven for
  // three hours. Pinned so the recipe cannot lose them quietly.
  ["an unattended launch closes stdin", (text) => text.includes("**Redirect stdin from `/dev/null`.**")
    && text.includes("it blocks before emitting a byte"), "**Redirect stdin from `/dev/null`.**"],
  ["the autonomous defaults are named as insufficient", (text) => text.includes("**Raise every autonomous limit.**")
    && text.includes("12 assistant turns, 3 continuations, 80,000 tokens and a 30-minute wall"),
    "12 assistant turns, 3 continuations, 80,000 tokens and a 30-minute wall"],
  ["identity verification is enforcement and helper setup is instruction", (text) => /Publishing-identity verification is enforcement because it prevents false-green or wrong-account\s+publication\. Supplying the token and installing this helper recipe are instruction only/u.test(text), "Publishing-identity verification is enforcement because it prevents false-green or wrong-account"],
];

const OPENCODE_SKILL_CONTRACTS = [
  ["publish presence is only one selection candidate", (text) => /`publish` was required and invoked nowhere until this release[\s\S]*contributes only the file candidate\s+to the one Step 6 publishing selection[\s\S]*presence alone never executes this entry/u.test(text), "presence alone never executes this entry"],
  ["headless gates use the full parked-stop sequence", (text) => /headless run reached a human gate[\s\S]*quiesce outstanding work, terminalize, attempt the\s+parked control-plane snapshot, release the verified owner, prove the lock absent with null owner[\s\S]*report only\s+`Outcome: retained-lock-error` if release or unlock verification fails/u.test(text), "prove the lock absent with null owner"],
];
const CHANGELOG_CONTRACTS = [
  ["publication selection and fixed reason are recorded", (text) => /Configured publication is optional and real[\s\S]*exact nonblank inherited override[\s\S]*set blank or whitespace override[\s\S]*configured `publish` when\s+present[\s\S]*default when neither source exists[\s\S]*selected publishing command outcome indeterminate; re-observe whether the pull request exists before retry/u.test(text), "selects the default when neither source exists"],
  ["the release records operator recovery, Prime dispatch, validator behavior, and infrastructure safety", (text) => /Post-merge production defects have an explicit operator exit \(#342\)[\s\S]*Prime specialist dispatch is live again \(#345\)[\s\S]*single-slice run skips only the duplicate validator verdict \(#346\)[\s\S]*Specialist transport failures preserve the work-attempt budget \(#349, #350\)/u.test(text), "Post-merge production defects have an explicit operator exit (#342)"],
];

function assertContracts(text, contracts, artifact) {
  for (const [contract, matches, negativeControl] of contracts) {
    assert.equal(matches(text), true, `${artifact} must preserve the contract that ${contract}`);
    if (negativeControl !== undefined) {
      assert.equal(matches(text.replace(negativeControl, "")), false,
        `${artifact} negative control must fail for the reason that ${contract}`);
    }
  }
}

function assertResumeInvocations(text, artifact, checkNegativeControl = true) {
  const invocations = [...text.matchAll(/`factory resume [^`]*`/gu)].map(([invocation]) => invocation);
  assert.ok(invocations.length > 0, `${artifact} must document an executable factory resume invocation`);
  for (const invocation of invocations) {
    assert.ok(invocation.includes("--session"), `${artifact} resume invocation must pass --session: ${invocation}`);
  }
  if (checkNegativeControl) {
    for (const invocation of invocations) {
      const broken = text.replace(invocation, invocation.replace("--session", "--owner"));
      assert.throws(
        () => assertResumeInvocations(broken, artifact, false),
        /must pass --session/u,
        `${artifact} needs its own negative control for the session requirement`,
      );
    }
  }
}

function pack(name, destination) {
  const output = execFileSync("npm", ["pack", "--json", "--pack-destination", destination],
    { cwd: join(root, "packages", name), encoding: "utf8" });
  const [metadata] = JSON.parse(output);
  return { tarball: join(destination, metadata.filename), files: metadata.files.map((file) => file.path) };
}

// A consumer with both tarballs really installed. Both go on one command line so npm can satisfy the
// inter-package dependency locally instead of reaching for the registry.
function installConsumer(dir, names = INSTALLED) {
  mkdirSync(dir, { recursive: true });
  const packed = Object.fromEntries(names.map((name) => [name, pack(name, dir)]));
  const consumer = join(dir, "consumer");
  mkdirSync(consumer, { recursive: true });
  writeFileSync(join(consumer, "package.json"),
    JSON.stringify({ name: "pack-consumer", type: "module", private: true }));
  execFileSync("npm", ["install", "--silent", "--no-audit", "--no-fund",
    ...names.map((name) => packed[name].tarball)], { cwd: consumer, encoding: "utf8" });
  return { consumer, packed };
}

// Imports run inside the consumer so bare specifiers resolve through its node_modules, the way a
// dependent's code would. A subprocess is the only honest way to do that from here.
function importInConsumer(consumer, script) {
  return execFileSync("node", ["--input-type=module", "-e", script], { cwd: consumer, encoding: "utf8" });
}

function commitOperatorRepository(consumer) {
  writeFileSync(join(consumer, ".gitignore"), "node_modules/\n.factory/\n.factory-sandboxes/\n");
  writeFileSync(join(consumer, "operator.txt"), "committed operator fixture\n");
  writeFileSync(join(consumer, ".factory.json"), `${JSON.stringify({
    resolve: "true", verify: "true", publish: "true",
    bootstrap: PACKED_BOOTSTRAP_COMMAND, bootstrap_timeout_ms: 120000,
  }, null, 2)}\n`);
  execFileSync("git", ["init", "--initial-branch=main"], { cwd: consumer, encoding: "utf8" });
  execFileSync("git", ["config", "user.name", "Factory Pack Test"], { cwd: consumer });
  execFileSync("git", ["config", "user.email", "factory-pack@example.test"], { cwd: consumer });
  execFileSync("git", ["add", ".factory.json", ".gitignore", "operator.txt", "package.json", "package-lock.json"], { cwd: consumer });
  execFileSync("git", ["commit", "-m", "Create operator fixture"], { cwd: consumer, encoding: "utf8" });
  return realpathSync(consumer);
}

describe("what actually ships", () => {
  it("packs every file the entrypoints and the docs require", () => {
    const dir = mkdtempSync(join(tmpdir(), "ff-pack-files-"));
    try {
      const factory = pack("feature-factory", dir);
      const opencode = pack("opencode-feature-factory", dir);
      const prime = pack("prime-agent-feature-factory", dir);
      const opencode2 = pack("opencode2-feature-factory", dir);
      const claudeCode = pack("claude-code-feature-factory", dir);

      // The three packages release in lockstep from 0.7.0. Before that they drifted — 0.3.6, 0.5.6 and
      // 0.1.0 — and an adapter pinning an exact factory version means a half-applied bump publishes an
      // adapter that cannot resolve its dependency. This is enforcement rather than tidiness: it is the
      // check that fails when only some manifests were edited.
      const manifests = Object.fromEntries(PACKAGES.map((name) =>
        [name, JSON.parse(readFileSync(join(root, "packages", name, "package.json"), "utf8"))]));
      const versions = PACKAGES.map((name) => manifests[name].version);
      assert.equal(new Set(versions).size, 1, `every package must ship one version; found ${versions.join(", ")}`);
      for (const name of ["opencode-feature-factory", "prime-agent-feature-factory", "opencode2-feature-factory"]) {
        assert.equal(manifests[name].dependencies["feature-factory"], manifests["feature-factory"].version,
          `${name} must pin the factory version it ships beside`);
      }

      // The factory owns the host-neutral workflow and agents; each adapter owns its platform skill.
      for (const required of ["WORKFLOW.md", "bin/factory.js", "state/index.js", "README.md", "LICENSE"]) {
        assert.ok(factory.files.includes(required), `feature-factory must ship ${required}`);
      }
      assert.equal(factory.files.includes("skills/feature/SKILL.md"), false,
        "the host-neutral factory must not ship a platform skill");
      const agents = factory.files.filter((file) => file.startsWith("agents/"));
      assert.equal(agents.length, 10, `feature-factory must ship all ten agents, packed ${agents.length}`);
      for (const [name, { files }] of [["feature-factory", factory], ["opencode-feature-factory", opencode], ["prime-agent-feature-factory", prime], ["opencode2-feature-factory", opencode2], ["claude-code-feature-factory", claudeCode]]) {
        assert.deepEqual(files.filter((file) => file.startsWith(".factory/")), [],
          `${name} must not package operator-owned .factory content`);
        const repositoryCommandAssets = files.filter((file) => /(^|\/)(?:(?:factory[-_.]|generated[-_.])?(?:config|resolver)|config-resolver)(?:[./_-]|$)/u.test(file));
        assert.deepEqual(repositoryCommandAssets,
          name === "opencode-feature-factory" ? ["plugin/config.js"] : [],
          `${name} must not add a generated config or resolver asset`);
      }

      const sourceWorkflow = readFileSync(join(root, "packages", "feature-factory", "WORKFLOW.md"), "utf8");
      const sourceOpenCodeWorkflow = readFileSync(join(root, "packages", "opencode-feature-factory", "skills", "feature", "WORKFLOW.md"), "utf8");
      const sourcePrimeWorkflow = readFileSync(join(root, "packages", "prime-agent-feature-factory", "skills", "feature", "WORKFLOW.md"), "utf8");
      const sourcePackageReadme = readFileSync(join(root, "packages", "feature-factory", "README.md"), "utf8");
      const sourceRootReadme = readFileSync(join(root, "README.md"), "utf8");
      const sourceOpenCodeSkill = readFileSync(join(root, "packages", "opencode-feature-factory", "skills", "feature", "SKILL.md"), "utf8");
      const sourceChangelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");
      assertContracts(sourceWorkflow, SKILL_CONTRACTS, "source workflow");
      assertContracts(sourcePackageReadme, README_CONTRACTS, "source package README");
      assertContracts(sourceOpenCodeSkill, OPENCODE_SKILL_CONTRACTS, "OpenCode skill");
      assertContracts(sourceChangelog, CHANGELOG_CONTRACTS, "changelog");
      for (const [artifact, text] of [
        ["canonical workflow", sourceWorkflow],
        ["OpenCode packaged workflow", sourceOpenCodeWorkflow],
        ["Prime packaged workflow", sourcePrimeWorkflow],
        ["package README", sourcePackageReadme],
        ["root README", sourceRootReadme],
      ]) {
        assertResumeInvocations(text, artifact);
      }

      // observe/ is not an entrypoint, which is exactly why it was left out: both entrypoints import
      // it, and nothing that only reads `exports` would notice.
      for (const required of ["plugin/index.js", "tui/dist/index.js", "observe/runs.js", "README.md", "LICENSE"]) {
        assert.ok(opencode.files.includes(required), `opencode-feature-factory must ship ${required}`);
      }
      for (const required of ["plugin/index.js", "plugin/agents.js", "plugin/background.js", "tui/dist/index.js", "observe/runs.js"]) {
        assert.ok(opencode2.files.includes(required), `opencode2-feature-factory must ship ${required}`);
      }
      assert.deepEqual(opencode2.files.filter((file) => file.endsWith(".jsx")), [], "raw JSX must not ship; the host cannot transform it");
      for (const [name, packed] of [["opencode-feature-factory", opencode], ["prime-agent-feature-factory", prime], ["opencode2-feature-factory", opencode2]]) {
        for (const required of ["skills/feature/SKILL.md", "skills/feature/WORKFLOW.md", "README.md", "LICENSE"]) {
          assert.ok(packed.files.includes(required), `${name} must ship ${required}`);
        }
      }
      assert.ok(prime.files.includes("bin/context.js"), "Prime adapter must ship its context script");
      // The plugin's manifest, its registered subagents and the CLI it bundles are packed by prepack, not
      // committed, so only the tarball proves they ship. `bin/` would be put on the Bash PATH, so none may.
      for (const required of [".claude-plugin/plugin.json", "skills/feature/SKILL.md", "skills/feature/WORKFLOW.md", "launcher/launch.js",
        "agents/work-reviewer.md", "vendor/feature-factory/bin/factory.js", "vendor/feature-factory/WORKFLOW.md", "vendor/feature-factory/package.json", "README.md", "LICENSE"]) {
        assert.ok(claudeCode.files.includes(required), `claude-code-feature-factory must ship ${required}`);
      }
      assert.equal(claudeCode.files.filter((file) => file.startsWith("agents/")).length, 10, "the plugin must register all ten agents");
      assert.ok(!claudeCode.files.some((file) => file.startsWith("bin/")), "a plugin bin/ directory is put on the Bash PATH");
      assert.ok(!prime.files.some((file) => file.startsWith("extensions/")), "Prime 0.10 loads no extensions; none may ship");
      // The host loads the built bundle and does not transform JSX, so shipping source instead of
      // output would fail at load with a syntax error.
      assert.deepEqual(opencode.files.filter((file) => file.endsWith(".jsx")), [],
        "raw JSX must not ship; the host cannot transform it");

      // Tests are not a release artifact. Shipping them doubles the tarball and invites a consumer to
      // run a suite against their own repository.
      for (const { files } of [factory, opencode, prime, opencode2, claudeCode]) {
        assert.deepEqual(files.filter((file) => file.includes("test/")), []);
      }

      const readme = readFileSync(join(root, "README.md"), "utf8");
      const operating = readFileSync(join(root, "OPERATING.md"), "utf8");
      assertContracts(readme, ROOT_README_CONTRACTS, "root README");
      assertContracts(operating, OPERATING_CONTRACTS, "operator guide");
      assert.deepEqual(readme.split(/\r?\n/u).filter((line) => line.startsWith("factory init <run-id>")), [
        "factory init <run-id> [--branch B] [--worktree W] [--pr-base TARGET] [--issue KEY] [--mode interactive|headless|autonomous]",
      ]);
      assert.deepEqual(readme.split(/\r?\n/u).filter((line) => line.startsWith("factory effective-push ")), [
        "factory effective-push <bootstrap|check> <operator-repository> <sandbox-repository>",
      ]);
      const readmeContracts = [
        ["fresh init receives O", /canonical operator checkout `O` as `--repo O`/u],
        ["S is deterministic", /`S = O\/\.factory-sandboxes\/<run-id>`/u],
        ["init returns selected roots", /returns its canonical `sandbox_path` and absolute `run_dir`/u],
        ["later commands use S", /returned\s+`sandbox_path` as `--repo S`/u],
        ["the clone destination is pre-reserved", /pre-reserves an empty `S`/u],
        ["one local clone is attempted", /exactly one\s+`git clone --local -- O S` attempt/u],
        ["proof precedes publication", /physical containment proof before publishing\s+`run\.json`/u],
        ["collisions are retained", /collision is retained for inspection/u],
        ["collisions are not reused, retried, or deleted", /never\s+reused, retried, or deleted during bootstrap or refusal/u],
        ["branch recovery precedes lock and dispatch", /Branch creation or recovery and provenance checks finish\s+before a lock is claimed or an agent is dispatched/u],
        ["push-target mismatch is redacted", /neither effective target is printed, persisted, or included in an error cause/u],
        ["direct O state is legacy only", /`O\/\.factory\/<run-id>` is supported only as\s+a legacy direct-run location/u],
        ["deletion is Step 7 only", /Sandbox deletion is allowed only during the verified Step 7 completed\s+handoff/u],
      ];
      for (const [contract, pattern] of readmeContracts) {
        assert.match(readme, pattern, `README must document that ${contract}`);
      }
      assert.doesNotMatch(readme, /git clean -xdf/u,
        "README must not advertise an unverified deletion path outside Step 7");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("installs from local tarballs and imports by bare specifier", () => {
    const dir = mkdtempSync(join(tmpdir(), "ff-pack-install-"));
    try {
      const { consumer } = installConsumer(dir);

      // The dependency has to have resolved locally, or the install silently pulled something else.
      const manifest = JSON.parse(readFileSync(
        join(consumer, "node_modules", "opencode-feature-factory", "package.json"), "utf8"));
      const primeManifest = JSON.parse(readFileSync(
        join(consumer, "node_modules", "prime-agent-feature-factory", "package.json"), "utf8"));
      const factory = JSON.parse(readFileSync(
        join(consumer, "node_modules", "feature-factory", "package.json"), "utf8"));
      assert.equal(manifest.dependencies["feature-factory"], factory.version,
        "the installed OpenCode integration must be pinned to the installed factory");
      assert.equal(primeManifest.dependencies["feature-factory"], factory.version,
        "the installed Prime integration must be pinned to the installed factory");
      assert.deepEqual(primeManifest.pi.skills, ["./skills"]);
      assert.equal(primeManifest.pi.extensions, undefined, "Prime 0.10 loads no extensions");
      // The skill binds the agents and CLI from this script's stdout, so run the INSTALLED copy: it must name
      // the factory npm put beside it, not this checkout.
      const printed = execFileSync(process.execPath, [join(consumer, "node_modules", "prime-agent-feature-factory", "bin", "context.js")],
        { cwd: consumer, env: { ...process.env, HOME: consumer }, encoding: "utf8" });
      assert.deepEqual(Object.entries(JSON.parse(printed)).slice(0, 2).map(([key, value]) => [key, realpathSync(value)]),
        [["agents", realpathSync(join(consumer, "node_modules", "feature-factory", "agents"))],
          ["cli", realpathSync(join(consumer, "node_modules", "feature-factory", "bin", "factory.js"))]],
        "the installed context script must resolve the installed factory");
      assert.deepEqual(factory.exports, { ".": "./state/index.js" },
        "the existing package export must remain sufficient");
      assert.deepEqual(factory.files,
        ["bin", "core", "observe", "state", "WORKFLOW.md", "agents", "README.md", "LICENSE"],
        "the existing files allowlist must ship the contract without generated assets");
      // The integration depends on the factory and nothing else. It registers a tool as a plain
      // object literal rather than through `@opencode-ai/plugin`'s `tool()` helper — that helper is a
      // pass-through, and depending on it would pin a host-coupled package into the packed graph for
      // no behaviour. Both host packages stay absent, so a consumer installs neither.
      for (const absent of ["@opencode-ai/plugin", "@opencode-ai/sdk"]) {
        assert.equal(manifest.dependencies[absent], undefined,
          `the integration must not depend on ${absent}; the host supplies it`);
      }

      // Bare specifiers, so `exports` names and conditions are exercised. Importing a manifest's
      // target path directly — which this test used to do — passes even when the export map is wrong.
      const output = importInConsumer(consumer, `
        const factory = await import("feature-factory");
        const plugin = await import("opencode-feature-factory");
        const tui = await import("opencode-feature-factory/tui");
        const missing = ["readRun", "readRunUnchecked", "nextAction", "validateRun"]
          .filter((name) => typeof factory[name] !== "function");
        if (missing.length) throw new Error("feature-factory is missing: " + missing.join(", "));
        if (typeof plugin.default !== "function") throw new Error("plugin root must default-export a function");
        if (typeof tui.default !== "object" || typeof tui.default.tui !== "function") {
          throw new Error("the tui entry must default-export an object carrying a tui() hook");
        }
        if (factory.transition !== undefined) throw new Error("the write path must not be exported");
        console.log("ok");
      `);
      assert.match(output, /^ok$/mu);

      // The OpenCode 2.0 adapter, in its own consumer: a 2.0 plugin and CLI plugin each default-export
      // `{ id, setup }`, and the server plugin depends on nothing but the factory.
      const { consumer: consumer2 } = installConsumer(join(dir, "opencode2"), ["feature-factory", "opencode2-feature-factory"]);
      const manifest2 = JSON.parse(readFileSync(join(consumer2, "node_modules", "opencode2-feature-factory", "package.json"), "utf8"));
      assert.deepEqual(Object.keys(manifest2.dependencies), ["feature-factory"], "the 2.0 adapter depends on the factory alone");
      assert.match(importInConsumer(consumer2, `
        const plugin = await import("opencode2-feature-factory");
        const tui = await import("opencode2-feature-factory/tui");
        for (const [name, entry] of [["plugin", plugin.default], ["tui", tui.default]]) {
          if (entry?.id !== "feature-factory" || typeof entry.setup !== "function") throw new Error(name + " must default-export { id, setup }");
        }
        console.log("ok");
      `), /^ok$/mu);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("runs the CLI through the installed .bin symlink", () => {
    const dir = mkdtempSync(join(tmpdir(), "ff-pack-bin-"));
    try {
      const { consumer } = installConsumer(dir);
      const operator = commitOperatorRepository(consumer);
      // `.bin/factory` is a symlink into the package. Invoking the real path instead — which this
      // test used to do — skips the one shape that broke the entry guard: `process.argv[1]` is the
      // symlink as typed while `import.meta.url` is resolved, so a naive comparison of the two makes
      // the CLI exit 0 having done nothing.
      const shim = join(consumer, "node_modules", ".bin", "factory");
      const help = execFileSync("node", [shim, "--help"], { cwd: consumer, encoding: "utf8" });
      assert.match(help, /factory init <run-id>/u, "the CLI must run through the shim and print usage");
      assert.match(help, /--issue KEY/u, "the packed CLI must advertise the active issue flag");
      assert.doesNotMatch(help, /--jira/u, "the packed CLI must not advertise the obsolete flag");

      const init = spawnSync("node", [
        shim, "init", "packed-readme", "--branch", "feature/packed-readme", "--worktree", ".",
        "--pr-base", "main", "--issue", "ISSUE-214", "--mode", "headless", "--repo", operator, "--json",
      ], { cwd: consumer, encoding: "utf8" });
      assert.equal(init.status, 0, init.stderr);
      assert.match(init.stderr, /packed-bootstrap-out/u);
      assert.match(init.stderr, /packed-bootstrap-err/u);
      const initialized = JSON.parse(init.stdout);
      const sandbox = join(operator, ".factory-sandboxes", "packed-readme");
      const runDir = join(sandbox, ".factory", "packed-readme");
      assert.equal(initialized.sandbox_path, sandbox, "installed init must return deterministic S");
      assert.equal(initialized.run_dir, runDir, "installed init must return the absolute run directory in S");
      assert.equal(existsSync(join(operator, ".factory", "packed-readme", "run.json")), false,
        "fresh installed init must not publish a legacy direct record in O");
      const run = JSON.parse(readFileSync(join(initialized.run_dir, "run.json"), "utf8"));
      assert.equal(run.issue_key, "ISSUE-214");
      assert.equal(Object.hasOwn(run, "jira_key"), false);
      assert.equal(run.bootstrap_command, PACKED_BOOTSTRAP_COMMAND);
      assert.equal(run.bootstrap_exit, 0);
      assert.equal(readFileSync(join(sandbox, "packed-bootstrap-cwd"), "utf8"), sandbox);

      // And it must actually do work through the shim, not merely print. Later reads select the
      // returned sandbox explicitly rather than relying on the operator checkout to redirect them.
      const status = execFileSync("node", [
        shim, "status", "packed-readme", "--repo", initialized.sandbox_path, "--json",
      ],
        { cwd: consumer, encoding: "utf8" });
      const selected = JSON.parse(status);
      assert.equal(selected.valid, true, "status must read the initialized record from returned S");
      assert.equal(selected.sandbox_path, initialized.sandbox_path, "status must report the selected S");
      const absent = execFileSync("node", [
        shim, "status", "nope", "--repo", initialized.sandbox_path, "--json",
      ], { cwd: consumer, encoding: "utf8" });
      assert.match(absent, /"valid": false/u, "the CLI must report an absent run rather than crash");

      const workflow = readFileSync(
        join(consumer, "node_modules", "feature-factory", "WORKFLOW.md"), "utf8");
      const opencodeWorkflow = readFileSync(
        join(consumer, "node_modules", "opencode-feature-factory", "skills", "feature", "WORKFLOW.md"), "utf8");
      const primeWorkflow = readFileSync(
        join(consumer, "node_modules", "prime-agent-feature-factory", "skills", "feature", "WORKFLOW.md"), "utf8");
      const packageReadme = readFileSync(
        join(consumer, "node_modules", "feature-factory", "README.md"), "utf8");
      assert.equal(opencodeWorkflow, workflow, "OpenCode must ship the exact factory workflow");
      assert.equal(primeWorkflow, workflow, "Prime must ship the exact factory workflow");
      assertContracts(workflow, SKILL_CONTRACTS, "installed workflow");
      assertContracts(packageReadme, README_CONTRACTS, "installed package README");
      for (const [contract, pattern] of [
        ["init is requested with O", /factory init "\$R" --branch "\$FEATURE_BRANCH"[^\n]*--repo "\$O" --json/u],
        ["S comes from the response", /RUN_REPO="<exact response sandbox_path>"/u],
        ["one local clone follows reservation", /pre-reserves the deterministic sandbox, performs exactly one\s+`git clone --local -- O S`/u],
        ["physical proof precedes run.json", /completes the physical containment proof, and only then publishes\s+`run\.json`/u],
        ["failed init is not retried", /do not substitute another destination or repeat init/u],
        ["push mismatch omits targets", /never contains either target/u],
        ["completed removal is guarded", /Only after all ref and archive verification succeeds, guard the destructive removal/u],
      ]) {
        assert.match(workflow, pattern, `installed workflow must preserve the contract that ${contract}`);
      }
      const recovery = workflow.indexOf("### Feature branch provenance and crash recovery");
      const beforeLock = workflow.indexOf("Immediately before claiming or stealing a lock", recovery);
      const lock = workflow.indexOf('factory lock "$R" claim', beforeLock);
      const dispatch = workflow.indexOf("dispatch the planned ticket", lock);
      assert.ok(recovery >= 0 && recovery < beforeLock && beforeLock < lock && lock < dispatch,
        "installed workflow must recover/prove the branch before lock and dispatch");

      // Executed *directly*, not through `node`. That is the only way the shebang and the executable
      // bit get exercised: npm sets the mode when packing a `bin` entry, and a tarball missing either
      // gives "permission denied" or "syntax error" on a machine where nobody thought to prefix node.
      const direct = execFileSync(shim, ["--help"], { cwd: consumer, encoding: "utf8" });
      assert.match(direct, /factory init <run-id>/u, "the shim must be directly executable");
      const source = readFileSync(join(consumer, "node_modules", "feature-factory", "bin", "factory.js"), "utf8");
      assert.match(source, /^#!\/usr\/bin\/env node\n/u, "and carry a shebang, or direct execution is a syntax error");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
