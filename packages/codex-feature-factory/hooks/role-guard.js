#!/usr/bin/env node
// A Codex PreToolUse hook that holds each feature-factory specialist to its role's tools.
//
// Codex cannot give a subagent a narrower sandbox than its parent: a `sandbox_mode` in an agent file is
// ignored and the child inherits the session's. What it can do is run this hook before every tool call,
// with the calling agent's `agent_type` on stdin, and refuse the call when the hook says deny. The
// driver's own calls carry no `agent_type` and are never refused.
//
// ENFORCEMENT: one-level delegation. A specialist may not spawn or address another agent; the driver is
// the single owner of every run transition. `[agents] max_depth` does not hold this: Codex ignores it
// under its V2 multi-agent backend, where a child was seen spawning its own (0.179.0).
// ENFORCEMENT: a role the shared file gives no Edit or Write cannot apply a patch, and a role it gives no
// Bash cannot run a shell. As on Claude Code, the reviewer and validator keep Bash for tests and their
// report artifacts, so that they edit no code through it is the canonical read-only rule, an instruction.
// A child whose type is not a feature-factory specialist has no declared role and is refused both.
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AGENT_PREFIX, parseAgent } from "./roles.js";

export const AGENTS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "skills", "feature", "vendor", "feature-factory", "agents");

// Codex reports `spawn_agent` from its V1 backend and `collaboration<tool>` (spawn_agent, wait_agent,
// send_message, followup_task, ...) from V2; `apply_patch` is its one file-editing tool, and every
// shell-like tool reports as `Bash`.
const DELEGATION = /^(?:spawn_agent$|collaboration)/u;

export function roleTools(agentType, agentsDir = AGENTS_DIR) {
  if (!agentType.startsWith(AGENT_PREFIX)) return new Set();
  const name = agentType.slice(AGENT_PREFIX.length);
  if (!/^[a-z][a-z-]*$/u.test(name)) return new Set();
  try { return new Set(parseAgent(readFileSync(join(agentsDir, `${name}.md`), "utf8")).tools); } catch { return new Set(); }
}

// The reason to refuse this call, or null to let it run.
export function decide(payload, agentsDir = AGENTS_DIR) {
  const agentType = payload?.agent_type;
  if (typeof agentType !== "string" || !agentType) return null;
  const tool = String(payload.tool_name ?? "");
  if (DELEGATION.test(tool)) return `feature-factory: ${agentType} may not delegate; only the run driver dispatches specialists`;
  const granted = roleTools(agentType, agentsDir);
  if (tool === "apply_patch" && !granted.has("Edit") && !granted.has("Write")) return `feature-factory: ${agentType} is read-only and may not edit files`;
  if (tool === "Bash" && !granted.has("Bash")) return `feature-factory: ${agentType} has no shell`;
  return null;
}

export function denial(reason) {
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
}

function isEntryPoint(script) {
  try { return Boolean(script) && import.meta.url === pathToFileURL(realpathSync(script)).href; } catch { return false; }
}

if (isEntryPoint(process.argv[1])) {
  let input = "";
  process.stdin.setEncoding("utf8").on("data", (chunk) => { input += chunk; }).on("end", () => {
    let payload = null;
    try { payload = JSON.parse(input); } catch { /* Codex always sends JSON; nothing to decide on otherwise. */ }
    const reason = decide(payload);
    if (reason) process.stdout.write(`${JSON.stringify(denial(reason))}\n`);
  });
}
